import { expect, test } from "bun:test";
import { readStreamToText, streamFromBuffer } from "@jixo/proxy-plugin";
import { HooksExecutor } from "../src/lib/hooks-executor";

const opener =
  "You are the Delta agent in a multiplayer environment where people and coding agents build software together.";

async function forward(
  text: string,
  contentType = "application/json",
  url = "http://localhost/v1/responses",
) {
  const executor = new HooksExecutor("test", null);
  const hooks = await executor.loadForwardHooks({
    type: "http",
    command: "bunx",
    args: ["@jixo/proxy-plugin-gemini-agent-identity"],
  });
  const result = await executor.executeRequestHooksWithLayers(
    {
      method: "POST",
      url,
      headers: { "content-type": contentType },
      body: streamFromBuffer(Buffer.from(text)),
    },
    () => null,
    hooks,
  );
  return { changed: result.hasChanges, text: await readStreamToText(result.params.body) };
}

test("strips the Responses developer preamble while preserving project instructions and conversation data", async () => {
  const remainder =
    "Participants may review your work.\n\n## Project context\nUse the Delta worktree.";
  const message = (role: string, text: string) => ({
    type: "message",
    role,
    content: [{ type: "input_text", text }],
  });
  const history = [
    message("developer", "When documenting the launcher, quote: " + opener),
    message("user", opener),
    message("assistant", opener),
    { type: "function_call", name: "shell", arguments: opener },
    { type: "function_call_output", call_id: "call_1", output: opener },
  ];
  const body = {
    model: "gemini-4-neon-xhigh",
    input: [message("developer", opener + " " + remainder), ...history],
    tools: [{ type: "function", name: "shell", description: opener }],
    stream: true,
  };
  const result = await forward(JSON.stringify(body));
  expect(result.changed).toBe(true);
  expect(JSON.parse(result.text)).toEqual({
    ...body,
    input: [message("developer", remainder), ...history],
  });
  expect(await forward(result.text)).toEqual({ changed: false, text: result.text });
});

test("cleans system fields across APIs and drops only the parts emptied by the rewrite", async () => {
  const opaquePart = { type: "image", text: opener };
  for (const [body, expected] of [
    [{ instructions: opener, input: "hello" }, { input: "hello" }],
    [
      {
        messages: [
          { role: "system", content: opener },
          { role: "user", content: "hello" },
        ],
      },
      { messages: [{ role: "user", content: "hello" }] },
    ],
    [{ system: [{ type: "text", text: opener }, opaquePart] }, { system: [opaquePart] }],
    [
      { systemInstruction: { parts: [{ text: opener + "\r\n    keep indentation" }] } },
      { systemInstruction: { parts: [{ text: "    keep indentation" }] } },
    ],
    [{ system_instruction: { parts: [{ text: opener }] }, contents: [] }, { contents: [] }],
  ]) {
    const model = "gemini-2.5-pro";
    expect(JSON.parse((await forward(JSON.stringify({ model, ...body }))).text)).toEqual({
      model,
      ...expected,
    });
  }
});

test("passes unmatched requests through byte for byte", async () => {
  for (const text of [
    "invalid JSON",
    "null",
    "[]",
    JSON.stringify({ input: opener, messages: [{ role: "user", content: opener }] }, null, 2),
    JSON.stringify({ instructions: "You are the release agent. Review changes." }, null, 2),
  ]) {
    expect(await forward(text)).toEqual({ changed: false, text });
  }
  const text = JSON.stringify({ model: "gemini-2.5-pro", instructions: opener });
  expect(await forward(text, "text/plain")).toEqual({ changed: false, text });
});

test.each([
  "You are ZCode, an interactive agent",
  "You are Claude Code, Anthropic's official CLI for Claude.",
  "You are Claude Code, Anthropic’s official CLI for Claude, running within the Claude Agent SDK.",
  "You are a Claude agent, built on Anthropic's Claude Agent SDK.",
  "You are an agent for Claude Code, Anthropic's official CLI for Claude.",
  "You are Claude Code, an AI assistant that orchestrates software engineering tasks across multiple workers.",
  "You are Codex, based on GPT-5. You are running as a coding agent in the Codex CLI on a user's computer.",
  "You are Codex, an agent based on GPT-6.",
  "You are Codex, a coding agent based on GPT-5.",
  "You are GEMINI-2.5-PRO running in the Codex CLI, a terminal-based coding assistant. Codex CLI is an open source project led by OpenAI.",
  "You are a coding agent running in the Codex CLI, a terminal-based coding assistant. Codex CLI is an open source project led by OpenAI.",
  "You are a coding assistant running inside pi, a coding agent harness.",
  "You are an expert coding assistant operating inside pi, a coding agent harness.",
  "You are an AI agent powered by DeepSeek Harness.\n\nYou are a coding agent powered by the google/gemini-2.5-pro model.",
  "You are Droid, an AI software engineering agent built by Factory.",
])("removes the verified opener %s", async (identity) => {
  const keep = "  Review this example: " + identity;
  const model = "google/gemini-2.5-pro";
  const result = await forward(
    JSON.stringify({ model, system: identity + "\n" + keep, input: identity }),
  );
  expect(JSON.parse(result.text)).toEqual({ model, system: keep, input: identity });
});

test("a Gemini-looking route alone cannot change non-Gemini or unidentified requests", async () => {
  for (const model of [
    undefined,
    "glm-5.3-flash",
    "gemini-claude-opus-4-5-thinking",
    "not-gemini-2.5-pro",
  ]) {
    const text = JSON.stringify({ model, system: opener }, null, 2);
    expect(await forward(text, "application/json", "http://localhost/gemini/v1/messages")).toEqual({
      changed: false,
      text,
    });
  }
});

test("native Gemini and Vertex use the model from the RPC path", async () => {
  const body = { systemInstruction: { parts: [{ text: opener }] }, contents: [] };
  for (const url of [
    "https://example.com/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse",
    "https://example.com/v1/projects/p/locations/global/publishers/google/models/gemini-2.5-pro:generateContent",
  ]) {
    expect(JSON.parse((await forward(JSON.stringify(body), "application/json", url)).text)).toEqual(
      { contents: [] },
    );
  }
  const contradictory = JSON.stringify({ model: "gemini-2.5-pro", ...body });
  expect(
    await forward(
      contradictory,
      "application/json",
      "https://example.com/v1/models/gemma-3:generateContent",
    ),
  ).toEqual({ changed: false, text: contradictory });
});
