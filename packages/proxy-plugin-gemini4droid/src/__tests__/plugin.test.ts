import { describe, expect, test } from "bun:test";
import { createMockStore, readStreamToBuffer, streamFromBuffer } from "@jixo/proxy-plugin";
import {
  isGeminiTarget,
  rewriteGeminiInstructions,
} from "@jixo/proxy-plugin-gemini-agent-identity";
import { createGeminiPlugin } from "../plugin";

const opener = "You are Codex, an agent based on GPT-6.";
const plugin = createGeminiPlugin();

async function invokeRequest(
  payload: unknown,
  url = "https://apikey.casa/v1/responses",
  headers: Record<string, string> = {},
) {
  const store = createMockStore<Record<string, unknown>>();
  const result = await plugin.onRequest!({
    meta: {
      method: "POST",
      url,
      headers: { "content-type": "application/json", ...headers },
    },
    body: streamFromBuffer(Buffer.from(JSON.stringify(payload))),
    store,
  });
  return { result, store };
}

async function readResultBody(result: any): Promise<any> {
  return JSON.parse((await readStreamToBuffer(result.body)).toString("utf8"));
}

async function invokeResponse(
  store: ReturnType<typeof createMockStore<Record<string, unknown>>>,
  responseBody: unknown,
  contentType = "application/json",
  statusCode = 200,
) {
  return plugin.onResponse!({
    meta: {
      statusCode,
      statusMessage: statusCode === 200 ? "OK" : "Bad Request",
      headers: { "content-type": contentType },
    },
    body: streamFromBuffer(
      Buffer.isBuffer(responseBody)
        ? responseBody
        : Buffer.from(
            typeof responseBody === "string" ? responseBody : JSON.stringify(responseBody),
          ),
    ),
    store,
  });
}

function parseSse(text: string): Array<{ event: string; data: any }> {
  return text
    .split("\n\n")
    .filter((block) => block.trim())
    .map((block) => {
      const event = block.match(/^event:(.+)$/m)?.[1];
      const data = block.match(/^data:(.+)$/m)?.[1];
      return { event: event ?? "", data: data ? JSON.parse(data) : null };
    });
}

describe("Gemini Messages and Responses bridge", () => {
  test("converts Responses to v1beta, preserves gateway authorization, and composes with identity cleanup", async () => {
    const remainingInstructions = "Keep the repository-specific instructions.";
    const { result, store } = await invokeRequest(
      {
        model: "gemini-4-neon",
        instructions: opener + "\n\n" + remainingInstructions,
        input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "Hi" }] }],
        tools: [
          {
            type: "function",
            name: "lookup",
            description: "Look something up",
            parameters: { type: "object", properties: { query: { type: "string" } } },
          },
        ],
        tool_choice: "auto",
        reasoning: { effort: "high" },
        max_output_tokens: 123,
        stream: true,
      },
      "https://apikey.casa/custom/v1/responses",
      { authorization: "Bearer upstream-secret", "x-upstream-region": "us" },
    );

    expect(result).not.toBeNull();
    if (!result || "respondWith" in result || ("modified" in result && result.modified === false)) {
      throw new Error("Expected converted request");
    }
    const targetUrl = result.meta?.url;
    expect(targetUrl).toBe(
      "https://apikey.casa/custom/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse",
    );
    if (!targetUrl) throw new Error("Expected translated Gemini URL");
    expect(isGeminiTarget(null, new URL(targetUrl))).toBe(true);
    expect(result.meta?.headers?.authorization).toBe("Bearer upstream-secret");
    expect(result.meta?.headers?.["x-upstream-region"]).toBe("us");

    const geminiBody = await readResultBody(result);
    expect(geminiBody.model).toBeUndefined();
    expect(geminiBody.contents).toEqual([{ role: "user", parts: [{ text: "Hi" }] }]);
    expect(geminiBody.systemInstruction.parts[0].text).toContain(opener);
    expect(geminiBody.generationConfig.maxOutputTokens).toBe(123);
    expect(geminiBody.generationConfig.thinkingConfig).toMatchObject({
      includeThoughts: true,
      thinkingBudget: 10240,
    });
    expect(geminiBody.tools[0].functionDeclarations[0].name).toBe("lookup");

    const rewritten = rewriteGeminiInstructions(Buffer.from(JSON.stringify(geminiBody)));
    expect(rewritten).toBeDefined();
    const upstreamBody = JSON.parse(rewritten!.toString("utf8"));
    expect(upstreamBody.systemInstruction.parts[0].text).toBe(remainingInstructions);
    expect(store.get()).toMatchObject({
      protocol: "responses",
      stream: true,
      model: "gemini-4-neon",
    });
  });

  test("converts generic Anthropic Messages requests and removes identity from the translated system prompt", async () => {
    const remainingInstructions = "Use the project-specific instructions.";
    const { result, store } = await invokeRequest(
      {
        model: "gemini-2.5-pro",
        system: opener + "\n\n" + remainingInstructions,
        messages: [{ role: "user", content: "Hi" }],
        max_tokens: 99,
        stream: false,
      },
      "https://apikey.casa/v1/messages",
      { authorization: "Bearer upstream-secret" },
    );

    expect(result).not.toBeNull();
    if (!result || "respondWith" in result || ("modified" in result && result.modified === false)) {
      throw new Error("Expected converted request");
    }
    const targetUrl = result.meta?.url;
    expect(targetUrl).toBe("https://apikey.casa/v1beta/models/gemini-2.5-pro:generateContent");
    if (!targetUrl) throw new Error("Expected translated Gemini URL");
    expect(isGeminiTarget(null, new URL(targetUrl))).toBe(true);
    const geminiBody = await readResultBody(result);
    expect(geminiBody.systemInstruction.parts[0].text).toContain(opener);
    expect(geminiBody.generationConfig.maxOutputTokens).toBe(99);

    const rewritten = rewriteGeminiInstructions(Buffer.from(JSON.stringify(geminiBody)));
    expect(JSON.parse(rewritten!.toString("utf8")).systemInstruction.parts[0].text).toBe(
      remainingInstructions,
    );
    expect(store.get()).toMatchObject({ protocol: "messages", stream: false, isDroid: false });
  });

  test("maps Anthropic Messages effort to Gemini thinking budgets", async () => {
    const budgets = [
      ["low", 2048],
      ["medium", 5120],
      ["high", 10240],
      ["xhigh", 20480],
    ] as const;

    for (const [effort, thinkingBudget] of budgets) {
      const { result } = await invokeRequest(
        {
          model: "gemini-4-neon",
          messages: [{ role: "user", content: "Hi" }],
          max_tokens: 32,
          thinking: { type: "adaptive" },
          output_config: { effort },
        },
        "https://apikey.casa/v1/messages",
      );

      expect(result).not.toBeNull();
      if (!result || "respondWith" in result || ("modified" in result && result.modified === false)) {
        throw new Error("Expected converted request");
      }

      const geminiBody = await readResultBody(result);
      expect(geminiBody.generationConfig.thinkingConfig).toMatchObject({
        includeThoughts: true,
        thinkingBudget,
      });
    }
  });

  test("keeps the existing Droid request converter selected for Droid messages", async () => {
    const { result, store } = await invokeRequest(
      {
        model: "gemini-2.5-pro",
        system: "You are Droid, an AI software engineering agent built by Factory.",
        messages: [{ role: "user", content: "Read the project." }],
        max_tokens: 100,
      },
      "https://apikey.casa/v1/messages",
    );

    expect(result).not.toBeNull();
    if (!result || "respondWith" in result || ("modified" in result && result.modified === false)) {
      throw new Error("Expected converted request");
    }
    expect((await readResultBody(result)).contents[0].parts[0].text).toBe("Read the project.");
    expect(store.get()).toMatchObject({ protocol: "messages", isDroid: true });
  });

  test("applies Messages effort when the Droid-specific converter is selected", async () => {
    const { result } = await invokeRequest(
      {
        model: "gemini-4-neon",
        system: "You are Droid, an AI software engineering agent built by Factory.",
        messages: [{ role: "user", content: "Hi" }],
        thinking: { type: "adaptive" },
        output_config: { effort: "high" },
      },
      "https://apikey.casa/v1/messages",
    );

    expect(result).not.toBeNull();
    if (!result || "respondWith" in result || ("modified" in result && result.modified === false)) {
      throw new Error("Expected converted request");
    }

    const geminiBody = await readResultBody(result);
    expect(geminiBody.generationConfig.thinkingConfig).toMatchObject({
      includeThoughts: true,
      thinkingBudget: 10240,
    });
  });

  test("converts Gemini JSON with text and function calls back to Responses JSON", async () => {
    const { result, store } = await invokeRequest({
      model: "gemini-2.5-pro",
      input: [{ role: "user", content: "Hi" }],
      stream: false,
    });
    expect(result).not.toBeNull();

    const response = await invokeResponse(store, {
      modelVersion: "gemini-2.5-pro",
      candidates: [
        {
          content: {
            role: "model",
            parts: [
              { text: "I'll check." },
              { functionCall: { name: "lookup", id: "call_lookup", args: { query: "weather" } } },
            ],
          },
          finishReason: "STOP",
        },
      ],
      usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 7, totalTokenCount: 19 },
    });

    expect(response).not.toBeNull();
    if (!response || "modified" in response) throw new Error("Expected converted response");
    const body = await readResultBody(response);
    expect(body.object).toBe("response");
    expect(body.status).toBe("completed");
    expect(
      body.output.some(
        (item: any) =>
          item.type === "function_call" && item.name === "lookup" && item.call_id === "call_lookup",
      ),
    ).toBe(true);
    expect(
      body.output.some(
        (item: any) => item.type === "message" && item.content[0].text === "I'll check.",
      ),
    ).toBe(true);
    expect(body.usage.input_tokens).toBe(12);
  });

  test("converts Gemini JSON responses back to Anthropic Messages", async () => {
    const { store } = await invokeRequest(
      {
        model: "gemini-2.5-pro",
        system: "Use the project instructions.",
        messages: [{ role: "user", content: "Hi" }],
      },
      "https://apikey.casa/v1/messages",
    );

    const response = await invokeResponse(store, {
      modelVersion: "gemini-2.5-pro",
      candidates: [
        {
          content: { role: "model", parts: [{ text: "Hello" }] },
          finishReason: "STOP",
        },
      ],
      usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 2 },
    });
    expect(response).not.toBeNull();
    if (!response || "modified" in response) throw new Error("Expected converted response");
    const body = await readResultBody(response);
    expect(body.type).toBe("message");
    expect(body.content[0].text).toBe("Hello");
    expect(body.usage.input_tokens).toBe(4);
  });

  test("converts Gemini streaming chunks to valid Responses events", async () => {
    const { result, store } = await invokeRequest({
      model: "gemini-2.5-pro",
      input: "Say hello",
      stream: true,
    });
    expect(result).not.toBeNull();

    const firstChunk = {
      candidates: [{ content: { role: "model", parts: [{ text: "Hel" }] } }],
    };
    const finalChunk = {
      candidates: [
        {
          content: { role: "model", parts: [{ text: "lo" }] },
          finishReason: "STOP",
        },
      ],
      usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 2, totalTokenCount: 5 },
    };
    const upstreamSse = [
      "data: " + JSON.stringify(firstChunk),
      "data: " + JSON.stringify(finalChunk),
      "data: [DONE]",
      "",
    ].join("\n\n");
    const response = await invokeResponse(store, upstreamSse, "text/event-stream");
    expect(response).not.toBeNull();
    if (!response || "modified" in response) throw new Error("Expected converted response");
    if (!response.body) throw new Error("Expected a response body");
    const text = (await readStreamToBuffer(response.body)).toString("utf8");
    const events = parseSse(text);
    expect(events[0]?.event).toBe("response.created");
    expect(events.some((event) => event.event === "response.output_text.delta")).toBe(true);
    expect(events.at(-1)?.event).toBe("response.completed");
    expect(events.at(-1)?.data.response.usage.output_tokens).toBe(2);
  });

  test("converts streaming Gemini function calls to Responses function-call events", async () => {
    const { store } = await invokeRequest({
      model: "gemini-2.5-pro",
      input: "Look it up",
      stream: true,
    });
    const callChunk = {
      candidates: [
        {
          content: {
            role: "model",
            parts: [{ functionCall: { name: "lookup", id: "call_1", args: { query: "weather" } } }],
          },
        },
      ],
    };
    const finishChunk = {
      candidates: [
        {
          content: { role: "model", parts: [] },
          finishReason: "STOP",
        },
      ],
      usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 3, totalTokenCount: 7 },
    };
    const upstreamSse = [
      "data: " + JSON.stringify(callChunk),
      "data: " + JSON.stringify(finishChunk),
      "data: [DONE]",
      "",
    ].join("\n\n");
    const response = await invokeResponse(store, upstreamSse, "text/event-stream");
    expect(response).not.toBeNull();
    if (!response || "modified" in response) throw new Error("Expected converted response");
    if (!response.body) throw new Error("Expected a response body");
    const events = parseSse((await readStreamToBuffer(response.body)).toString("utf8"));
    expect(
      events.some(
        (event) =>
          event.event === "response.output_item.added" && event.data.item.type === "function_call",
      ),
    ).toBe(true);
    expect(events.some((event) => event.event === "response.function_call_arguments.done")).toBe(
      true,
    );
    expect(events.at(-1)?.event).toBe("response.completed");
  });

  test("translates Gemini errors to the downstream protocol", async () => {
    const { store: responsesStore } = await invokeRequest({
      model: "gemini-2.5-pro",
      input: "Hi",
    });
    const responsesError = await invokeResponse(
      responsesStore,
      {
        error: { code: 400, message: "Invalid request parameter", status: "INVALID_ARGUMENT" },
      },
      "application/json",
      400,
    );
    const responseErrorBody = await readResultBody(responsesError);
    expect(responseErrorBody.error.message).toBe("Invalid request parameter");
    expect(responseErrorBody.error.type).toBe("invalid_request_error");

    const { store: messagesStore } = await invokeRequest(
      {
        model: "gemini-2.5-pro",
        system: "system",
        messages: [{ role: "user", content: "Hi" }],
      },
      "https://apikey.casa/v1/messages",
    );
    const messagesError = await invokeResponse(
      messagesStore,
      {
        error: { code: 429, message: "Rate limit exceeded", status: "RESOURCE_EXHAUSTED" },
      },
      "application/json",
      429,
    );
    const messagesErrorBody = await readResultBody(messagesError);
    expect(messagesErrorBody.type).toBe("error");
    expect(messagesErrorBody.error.type).toBe("rate_limit_error");
  });

  test("rejects stateful Responses requests that Gemini cannot resume", async () => {
    const { result } = await invokeRequest({
      model: "gemini-2.5-pro",
      input: "Continue",
      previous_response_id: "resp_previous",
    });
    expect(result && "respondWith" in result ? result.respondWith.statusCode : null).toBe(400);
  });

  test("passes unrecognized JSON requests through without conversion", async () => {
    const { result } = await invokeRequest({
      model: "gemini-2.5-pro",
      text: "leave this request untouched",
    });
    expect(result).toBeNull();

    const shouldProcess = await plugin.shouldProcessRequest!({
      method: "GET",
      url: "https://apikey.casa/v1/responses",
      headers: { "content-type": "application/json" },
    });
    expect(shouldProcess).toBe(false);

    const countTokens = await plugin.shouldProcessRequest!({
      method: "POST",
      url: "https://apikey.casa/v1/messages/count_tokens",
      headers: { "content-type": "application/json" },
    });
    expect(countTokens).toBe(false);
  });
});
