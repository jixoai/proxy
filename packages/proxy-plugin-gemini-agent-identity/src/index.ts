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

// Match the launcher's opening sentence only. The rest of the prompt contains task instructions.
const identityPreamble =
  /^\s*You are the [\w-]+ agent in a multiplayer environment where people and coding agents build software together\.[ \t]*(?:\r?\n)*/i;

function stripPreamble(content: unknown): unknown {
  if (typeof content === "string") return content.replace(identityPreamble, "");
  if (!Array.isArray(content)) return content;

  let changed = false;
  const parts = content.flatMap((part: unknown) => {
    if (!isRecord(part) || typeof part.text !== "string") return [part];
    if (part.type !== undefined && part.type !== "input_text" && part.type !== "text")
      return [part];
    const text = part.text.replace(identityPreamble, "");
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

export default {
  name: "gemini-agent-identity",
  shouldProcessRequest: isJsonPost,
  async onRequest({ meta, body }) {
    if (!isJsonPost(meta)) return null;
    const payload = safeParseJson(await readStreamToText(body));
    if (!isRecord(payload) || !cleanInstructions(payload)) return null;
    return { body: streamFromBuffer(Buffer.from(JSON.stringify(payload))) };
  },
} satisfies ProxyPlugin;
