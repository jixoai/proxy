import {
  isJsonContentType,
  isRecord,
  normalizeHeaders,
  readStreamToText,
  safeParseJson,
  streamFromBuffer,
  type ProxyPlugin,
  type RequestMeta,
} from "@jixo/proxy-plugin";

// Keep these anchored to the opening of a system text block. Never search conversation history.
const identityPreambles = [
  /^You are the [\w-]+ agent in a multiplayer environment where people and coding agents build software together\./i,
  /^You are ZCode, an interactive agent(?:\.|(?=\r?\n|$))/i,
  /^You are (?:Claude Code|an agent for Claude Code), Anthropic['’]s official CLI for Claude(?:, running within the Claude Agent SDK)?\./i,
  /^You are a Claude agent, built on Anthropic['’]s Claude Agent SDK\./i,
  /^You are Claude Code, an AI assistant that orchestrates software engineering tasks across multiple workers\./i,
  /^You are Codex, (?:an? (?:coding )?agent )?based on GPT-\d+(?:\.\d+)*(?:-[\w-]+)?\.(?: You are running as a coding agent in the Codex CLI on a user's computer\.)?/i,
  /^You are (?:a coding agent|[\w./:-]+) running in the Codex CLI, a terminal-based coding assistant\.(?: Codex CLI is an open source project led by OpenAI\.)?/i,
  /^You are (?:an expert coding assistant operating|a coding assistant running) inside pi, a coding agent harness\./i,
  /^You are an AI agent powered by DeepSeek Harness\./i,
  /^You are a coding agent powered by the [\w./:@-]+ model\./i,
  /^You are Droid, an AI software engineering agent built by Factory\./i,
];

function stripIdentity(text: string): string {
  let remaining = text;
  while (remaining) {
    const start = remaining.trimStart();
    const match = identityPreambles.find((pattern) => pattern.test(start));
    if (!match) break;
    remaining = start.replace(match, "").replace(/^[ \t]*(?:\r?\n)*/, "");
  }
  return remaining;
}

export function isGeminiTarget(model: unknown, url: URL): boolean {
  // Native Gemini and Vertex requests select the model in the RPC path, even without a body model.
  const rpc = /\/models\/([^/]+):(?:generateContent|streamGenerateContent|countTokens)\/?$/.exec(
    url.pathname,
  );
  const target = rpc?.[1] ?? model;
  return (
    typeof target === "string" &&
    /^(?:(?:google|google-vertex|models|publishers\/google\/models|projects\/[^/]+\/locations\/[^/]+\/publishers\/google\/models)\/)?gemini(?:$|-(?:\d|pro\b|flash\b|ultra\b|exp\b|live\b|nano\b|robotics\b|embedding\b))/i.test(
      target,
    )
  );
}

function stripPreamble(content: unknown): unknown {
  if (typeof content === "string") return stripIdentity(content);
  if (!Array.isArray(content)) return content;

  let changed = false;
  const parts = content.flatMap((part: unknown) => {
    if (!isRecord(part) || typeof part.text !== "string") return [part];
    if (part.type !== undefined && part.type !== "input_text" && part.type !== "text")
      return [part];
    const text = stripIdentity(part.text);
    if (text === part.text) return [part];
    changed = true;
    return text ? [{ ...part, text }] : [];
  });
  return changed ? parts : content;
}

function cleanInstructions(payload: Record<string, unknown>): boolean {
  let changed = false;

  // An identity-only block can leave an empty system field or message, which some APIs reject.
  function cleanField(owner: Record<string, unknown>, key: string): boolean {
    const original = owner[key];
    const cleaned = stripPreamble(original);
    if (cleaned === original) return false;
    changed = true;
    if (cleaned === "" || (Array.isArray(cleaned) && !cleaned.length)) {
      delete owner[key];
      return true;
    }
    owner[key] = cleaned;
    return false;
  }

  cleanField(payload, "instructions");
  cleanField(payload, "system");
  for (const key of ["systemInstruction", "system_instruction"]) {
    const instruction = payload[key];
    if (isRecord(instruction) && cleanField(instruction, "parts")) delete payload[key];
  }
  for (const key of ["input", "messages"]) {
    const messages = payload[key];
    if (!Array.isArray(messages)) continue;
    payload[key] = messages.filter((message: unknown) => {
      if (!isRecord(message) || (message.type !== undefined && message.type !== "message"))
        return true;
      if (message.role !== "system" && message.role !== "developer") return true;
      return !cleanField(message, "content");
    });
  }
  return changed;
}

function isJsonPost(meta: RequestMeta): boolean {
  return (
    meta.method === "POST" && isJsonContentType(normalizeHeaders(meta.headers)?.["content-type"])
  );
}

export function rewriteGeminiInstructions(body: Buffer): Buffer | undefined {
  const payload = safeParseJson(body.toString("utf8"));
  if (isRecord(payload) && cleanInstructions(payload)) return Buffer.from(JSON.stringify(payload));
}

export default {
  name: "gemini-agent-identity",
  shouldProcessRequest: isJsonPost,
  async onRequest({ meta, body }) {
    if (!isJsonPost(meta)) return null;
    const payload = safeParseJson(await readStreamToText(body));
    if (
      !isRecord(payload) ||
      !isGeminiTarget(payload.model, new URL(meta.url ?? "/", "http://localhost")) ||
      !cleanInstructions(payload)
    )
      return null;
    return { body: streamFromBuffer(Buffer.from(JSON.stringify(payload))) };
  },
} satisfies ProxyPlugin;
