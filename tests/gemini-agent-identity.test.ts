import { expect, test } from "bun:test";
import { readStreamToText, streamFromBuffer } from "@jixo/proxy-plugin";
import { HooksExecutor } from "../src/lib/hooks-executor";

const opener =
  "You are the Delta agent in a multiplayer environment where people and coding agents build software together.";

async function forward(text: string, contentType = "application/json") {
  const executor = new HooksExecutor("test", null);
  const hooks = await executor.loadForwardHooks({
    type: "http",
    command: "bunx",
    args: ["@jixo/proxy-plugin-gemini-agent-identity"],
  });
  const result = await executor.executeRequestHooksWithLayers(
    {
      method: "POST",
      url: "http://localhost/v1/responses",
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
    expect(JSON.parse((await forward(JSON.stringify(body))).text)).toEqual(expected);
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
  const text = JSON.stringify({ instructions: opener });
  expect(await forward(text, "text/plain")).toEqual({ changed: false, text });
});
