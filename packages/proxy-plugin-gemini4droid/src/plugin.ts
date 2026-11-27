/**
 * Bridges Anthropic Messages and OpenAI Responses requests to Gemini v1beta.
 * Droid-specific Messages requests retain the existing compatibility path.
 */

import { z } from "zod";
import { MessagesToGeminiConverter, ResponsesToGeminiConverter } from "@zenmux/rosetta-ai";
import type {
  PluginLogger,
  ProxyPlugin,
  RequestHookParams,
  RequestMeta,
  ResponseHookParams,
} from "@jixo/proxy-plugin";
import {
  createLogger,
  isEventStreamContentType,
  isJsonContentType,
  normalizeHeaders,
  readStreamToBuffer,
  safeParseJson,
  streamFromBuffer,
} from "@jixo/proxy-plugin";
import {
  buildGeminiUrl,
  convertHeaders,
  convertRequest,
  deriveGeminiBaseUrl,
  extractCwd,
  isDroidRequest,
} from "./request-converter";
import {
  convertErrorResponse,
  isGeminiError,
  isGeminiResponse,
  looksLikeSSE,
  rewriteResponse as rewriteDroidResponse,
} from "./response-converter";
import type { AnthropicRequestBody } from "./types";

const GeminiStoreSchema = z.object({
  activated: z.literal(true),
  protocol: z.enum(["messages", "responses"]),
  stream: z.boolean(),
  isDroid: z.boolean(),
  model: z.string(),
  cwd: z.string().nullable(),
  isWebSearch: z.boolean().optional(),
  searchQuery: z.string().nullable().optional(),
});

type GeminiStore = z.infer<typeof GeminiStoreSchema>;
type DownstreamProtocol = GeminiStore["protocol"];
type AnyRecord = Record<string, unknown>;
type GenerateContentParameters = {
  model: string;
  contents: unknown[];
  config?: AnyRecord;
};

// Keep Messages effort aligned with ResponsesToGeminiConverter's budget mapping.
const MESSAGES_EFFORT_THINKING_BUDGET: Record<string, number> = {
  low: 2048,
  medium: 5120,
  high: 10240,
  xhigh: 20480,
};

export interface GeminiPluginOptions {
  debug?: boolean;
  logDir?: string;
  upstreamBaseUrl?: string;
}

function isRecord(value: unknown): value is AnyRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function detectDownstreamProtocol(payload: unknown): DownstreamProtocol | null {
  if (!isRecord(payload) || typeof payload.model !== "string" || !payload.model.trim()) {
    return null;
  }
  if (Array.isArray(payload.messages)) return "messages";
  if (Object.hasOwn(payload, "input")) return "responses";
  return null;
}

function isUnsupportedResponsesRequest(payload: AnyRecord): boolean {
  return (
    typeof payload.previous_response_id === "string" && payload.previous_response_id.length > 0
  );
}

function responseError(statusCode: number, message: string, code: string | null = null) {
  const type =
    statusCode === 401
      ? "authentication_error"
      : statusCode === 403
        ? "permission_error"
        : statusCode === 429
          ? "rate_limit_error"
          : statusCode >= 500
            ? "server_error"
            : "invalid_request_error";
  return {
    error: {
      message,
      type,
      code,
      param: null,
    },
  };
}

function parseGeminiSse(body: Buffer): AnyRecord[] {
  const chunks: AnyRecord[] = [];
  let dataLines: string[] = [];

  const flush = () => {
    if (dataLines.length === 0) return;
    const data = dataLines.join("\n").trim();
    dataLines = [];
    if (!data || data === "[DONE]") return;
    const parsed = safeParseJson<unknown>(data);
    if (isRecord(parsed)) chunks.push(parsed);
  };

  for (const line of body.toString("utf8").split(/\r?\n/)) {
    if (line === "") {
      flush();
    } else if (line.startsWith("data:")) {
      dataLines.push(line.slice(5).replace(/^ /, ""));
    }
  }
  flush();
  return chunks;
}

function mergeGeminiChunks(chunks: AnyRecord[]): AnyRecord | null {
  let merged: AnyRecord | null = null;

  for (const chunk of chunks) {
    if (isGeminiError(chunk)) return null;
    if (!merged) {
      merged = structuredClone(chunk);
      continue;
    }

    const candidate = Array.isArray(chunk.candidates) ? chunk.candidates[0] : undefined;
    const mergedCandidate = Array.isArray(merged.candidates) ? merged.candidates[0] : undefined;
    if (isRecord(candidate)) {
      if (!isRecord(mergedCandidate)) {
        merged.candidates = [structuredClone(candidate)];
      } else {
        const candidateContent = isRecord(candidate.content) ? candidate.content : {};
        const mergedContent = isRecord(mergedCandidate.content) ? mergedCandidate.content : {};
        const candidateParts = Array.isArray(candidateContent.parts) ? candidateContent.parts : [];
        const mergedParts = Array.isArray(mergedContent.parts) ? mergedContent.parts : [];
        mergedCandidate.content = {
          ...mergedContent,
          role: mergedContent.role ?? candidateContent.role ?? "model",
          parts: [...mergedParts, ...candidateParts],
        };
        for (const key of ["finishReason", "safetyRatings", "groundingMetadata"] as const) {
          if (candidate[key] !== undefined) mergedCandidate[key] = candidate[key];
        }
      }
    }
    if (isRecord(chunk.usageMetadata)) {
      merged.usageMetadata = {
        ...(isRecord(merged.usageMetadata) ? merged.usageMetadata : {}),
        ...chunk.usageMetadata,
      };
    }
    for (const key of ["promptFeedback", "responseId", "modelVersion"] as const) {
      if (chunk[key] !== undefined) merged[key] = chunk[key];
    }
  }
  return merged;
}

async function* toAsyncIterable<T>(values: Iterable<T>): AsyncGenerator<T> {
  for (const value of values) yield value;
}

function normalizeGeminiRequest(parameters: GenerateContentParameters): AnyRecord {
  const body: AnyRecord = { contents: parameters.contents };
  const generationConfig: AnyRecord = {};
  const rootConfigKeys = new Set([
    "systemInstruction",
    "tools",
    "toolConfig",
    "safetySettings",
    "cachedContent",
    "labels",
    "serviceTier",
  ]);

  for (const [key, value] of Object.entries(parameters.config ?? {})) {
    if (value === undefined || value === null) continue;
    if (rootConfigKeys.has(key)) {
      body[key] = value;
    } else if (key !== "httpOptions" && key !== "abortSignal") {
      generationConfig[key] = value;
    }
  }

  if (Object.keys(generationConfig).length > 0) {
    body.generationConfig = generationConfig;
  }
  return body;
}

function applyMessagesEffort(geminiRequestBody: string, payload: AnyRecord): string {
  const outputConfig = isRecord(payload.output_config) ? payload.output_config : null;
  const effort = outputConfig?.effort;
  if (typeof effort !== "string") return geminiRequestBody;
  if (!Object.hasOwn(MESSAGES_EFFORT_THINKING_BUDGET, effort)) return geminiRequestBody;

  const thinkingBudget = MESSAGES_EFFORT_THINKING_BUDGET[effort];

  const geminiBody = safeParseJson<unknown>(geminiRequestBody);
  if (!isRecord(geminiBody)) return geminiRequestBody;

  const generationConfig = isRecord(geminiBody.generationConfig)
    ? geminiBody.generationConfig
    : {};
  const thinkingConfig = isRecord(generationConfig.thinkingConfig)
    ? generationConfig.thinkingConfig
    : {};

  geminiBody.generationConfig = {
    ...generationConfig,
    thinkingConfig: {
      ...thinkingConfig,
      includeThoughts: true,
      thinkingBudget,
    },
  };

  return JSON.stringify(geminiBody);
}

function formatSseEvent(event: unknown): string {
  if (!isRecord(event) || typeof event.type !== "string") return "";
  return "event:" + event.type + "\ndata:" + JSON.stringify(event) + "\n\n";
}

async function formatSseEvents(events: AsyncIterable<unknown>): Promise<Buffer> {
  const output: string[] = [];
  for await (const event of events) {
    const formatted = formatSseEvent(event);
    if (formatted) output.push(formatted);
  }
  return Buffer.from(output.join(""), "utf8");
}

function isWebSearchRequest(body: AnthropicRequestBody): boolean {
  return (
    Array.isArray(body.tools) &&
    body.tools.some((tool) => "type" in tool && tool.type === "web_search_20250305")
  );
}

function extractSearchQuery(body: AnthropicRequestBody): string | null {
  const lastMessage = body.messages.at(-1);
  if (!lastMessage || lastMessage.role !== "user") return null;
  const content =
    typeof lastMessage.content === "string"
      ? lastMessage.content
      : lastMessage.content
          .filter((block) => block.type === "text")
          .map((block) => block.text)
          .join("\n");
  const match = content.match(/Search the web for:\s*(.+?)(?:\n|$)/i);
  return match?.[1]?.trim() || content || null;
}

function createProtocolConverter(protocol: DownstreamProtocol) {
  return protocol === "responses"
    ? new ResponsesToGeminiConverter()
    : new MessagesToGeminiConverter();
}

async function convertGenericResponse(
  protocol: DownstreamProtocol,
  chunks: AnyRecord[],
  stream: boolean,
): Promise<{ body: Buffer; contentType: string } | null> {
  if (chunks.some((chunk) => isGeminiError(chunk))) return null;

  const converter = createProtocolConverter(protocol);
  if (stream) {
    const inputChunks =
      chunks.length > 0
        ? chunks
        : [{ candidates: [{ content: { role: "model", parts: [] }, finishReason: "STOP" }] }];
    const events =
      protocol === "responses"
        ? (converter as ResponsesToGeminiConverter).convertStream(
            toAsyncIterable(inputChunks as never[]),
          )
        : (converter as MessagesToGeminiConverter).convertStream(
            toAsyncIterable(inputChunks as never[]),
          );
    return {
      body: await formatSseEvents(events),
      contentType: "text/event-stream; charset=utf-8",
    };
  }

  const response = mergeGeminiChunks(chunks) ?? { candidates: [] };
  const converted =
    protocol === "responses"
      ? (converter as ResponsesToGeminiConverter).convertResponse(response as never)
      : (converter as MessagesToGeminiConverter).convertResponse(response as never);
  return {
    body: Buffer.from(JSON.stringify(converted), "utf8"),
    contentType: "application/json; charset=utf-8",
  };
}

export function createGeminiPlugin(options: GeminiPluginOptions = {}): ProxyPlugin<GeminiStore> {
  const { debug, logDir, upstreamBaseUrl } = options;
  const logger: PluginLogger = createLogger({ name: "gemini4droid", debug, logDir });

  return {
    name: "gemini4droid",
    storeSchema: GeminiStoreSchema,

    shouldProcessRequest(meta: RequestMeta) {
      const headers = normalizeHeaders(meta.headers);
      if (meta.method !== "POST" || !isJsonContentType(headers?.["content-type"])) {
        return false;
      }
      const pathname = meta.url ? new URL(meta.url).pathname : "";
      return /\/v1\/(?:messages|responses)\/?$/.test(pathname);
    },

    async onRequest(params: RequestHookParams<GeminiStore>) {
      const headers = normalizeHeaders(params.meta.headers) ?? {};
      const bodyBuffer = await readStreamToBuffer(params.body);
      const payload = safeParseJson<unknown>(bodyBuffer.toString("utf8"));
      const protocol = detectDownstreamProtocol(payload);
      if (!protocol || !isRecord(payload)) return null;

      if (protocol === "responses" && isUnsupportedResponsesRequest(payload)) {
        return {
          respondWith: {
            statusCode: 400,
            headers: { "content-type": "application/json; charset=utf-8" },
            body: Buffer.from(
              JSON.stringify(
                responseError(
                  400,
                  "previous_response_id is not supported by the Gemini v1beta bridge",
                  "unsupported_parameter",
                ),
              ),
              "utf8",
            ),
          },
        };
      }

      const messagesBody =
        protocol === "messages" ? (payload as unknown as AnthropicRequestBody) : null;
      const droidRequest = messagesBody !== null && isDroidRequest(messagesBody);
      const effectiveBaseUrl =
        upstreamBaseUrl ?? (params.meta.url ? deriveGeminiBaseUrl(params.meta.url) : undefined);
      let model = typeof payload.model === "string" ? payload.model : "gemini-2.5-pro";
      const stream = payload.stream === true;
      let geminiRequestBody: string;
      let geminiHeaders: Record<string, string>;
      let geminiUrl: string | undefined;

      if (droidRequest && messagesBody) {
        const result = convertRequest({
          headers,
          body: bodyBuffer.toString("utf8"),
          upstreamBaseUrl: effectiveBaseUrl,
        });
        if (!result.body) return null;
        geminiRequestBody = result.body;
        geminiHeaders = result.headers ?? convertHeaders(headers, { model });
        geminiUrl = result.url;
        model = messagesBody.model || model;
      } else {
        const converted = createProtocolConverter(protocol).convertRequest(payload as never);
        const normalized = normalizeGeminiRequest(converted as GenerateContentParameters);
        model = converted.model || model;
        geminiRequestBody = JSON.stringify(normalized);
        geminiHeaders = convertHeaders(headers, { model });
        if (effectiveBaseUrl) {
          geminiUrl = buildGeminiUrl(effectiveBaseUrl, model, stream);
        }
      }

      if (protocol === "messages") {
        geminiRequestBody = applyMessagesEffort(geminiRequestBody, payload);
      }

      const cwd = droidRequest && messagesBody ? extractCwd(messagesBody) : null;
      const isWebSearch = droidRequest && messagesBody && isWebSearchRequest(messagesBody);
      const storeData: GeminiStore = {
        activated: true,
        protocol,
        stream,
        isDroid: droidRequest,
        model,
        cwd,
        isWebSearch,
        searchQuery: isWebSearch && messagesBody ? extractSearchQuery(messagesBody) : null,
      };
      const finalHeaders = params.store
        ? params.store.set(storeData, geminiHeaders)
        : geminiHeaders;
      const meta: { headers?: Record<string, string | string[]>; url?: string } = {
        headers: finalHeaders,
      };
      if (geminiUrl) meta.url = geminiUrl;

      if (debug) {
        logger.logToFile("request-convert", {
          protocol,
          stream,
          model,
          targetUrl: geminiUrl,
          requestBytes: bodyBuffer.length,
          upstreamBytes: Buffer.byteLength(geminiRequestBody),
        });
      }

      return {
        meta,
        body: streamFromBuffer(Buffer.from(geminiRequestBody, "utf8")),
      };
    },

    async onResponse(params: ResponseHookParams<GeminiStore>) {
      const storeData = params.store?.get();
      if (!storeData?.activated) return null;

      const body = await readStreamToBuffer(params.body);
      if (storeData.isDroid) {
        const result = rewriteDroidResponse({
          meta: params.meta,
          body,
          model: storeData.model,
          cwd: storeData.cwd,
          isWebSearch: storeData.isWebSearch,
          searchQuery: storeData.searchQuery,
        });
        if (!result.converted) return null;
        return {
          meta: { statusCode: result.statusCode, headers: result.headers },
          body: result.body ? streamFromBuffer(result.body) : undefined,
        };
      }

      const statusCode = params.meta.statusCode ?? 200;
      const contentType = normalizeHeaders(params.meta.headers)?.["content-type"] ?? "";
      const isSse = isEventStreamContentType(contentType) || looksLikeSSE(body.toString("utf8"));
      let chunks: AnyRecord[];

      if (isSse) {
        chunks = parseGeminiSse(body);
      } else {
        const parsed = safeParseJson<unknown>(body.toString("utf8"));
        if (isGeminiError(parsed)) {
          const convertedError =
            storeData.protocol === "responses"
              ? responseError(statusCode, parsed.error.message, parsed.error.status)
              : convertErrorResponse(parsed);
          return {
            meta: {
              statusCode,
              headers: { "content-type": "application/json; charset=utf-8" },
            },
            body: streamFromBuffer(Buffer.from(JSON.stringify(convertedError), "utf8")),
          };
        }
        if (!isGeminiResponse(parsed)) return null;
        chunks = [parsed];
      }

      const upstreamError = chunks.find((chunk) => isGeminiError(chunk));
      if (upstreamError && isGeminiError(upstreamError)) {
        const convertedError =
          storeData.protocol === "responses"
            ? responseError(statusCode, upstreamError.error.message, upstreamError.error.status)
            : convertErrorResponse(upstreamError);
        if (!storeData.stream) {
          return {
            meta: {
              statusCode,
              headers: { "content-type": "application/json; charset=utf-8" },
            },
            body: streamFromBuffer(Buffer.from(JSON.stringify(convertedError), "utf8")),
          };
        }
        const errorEvent =
          storeData.protocol === "responses"
            ? {
                type: "error",
                message: convertedError.error.message,
                code: convertedError.error.code,
                param: "param" in convertedError.error ? convertedError.error.param : null,
              }
            : convertedError;
        return {
          meta: {
            statusCode,
            headers: { "content-type": "text/event-stream; charset=utf-8" },
          },
          body: streamFromBuffer(Buffer.from(formatSseEvent(errorEvent), "utf8")),
        };
      }

      const converted = await convertGenericResponse(storeData.protocol, chunks, storeData.stream);
      if (!converted) return null;

      return {
        meta: {
          statusCode: statusCode >= 400 ? statusCode : 200,
          headers: {
            "content-type": converted.contentType,
            ...(storeData.stream ? { "cache-control": "no-cache" } : {}),
          },
        },
        body: streamFromBuffer(converted.body),
      };
    },
  };
}

export function createPlugin(options: GeminiPluginOptions = {}): ProxyPlugin {
  return createGeminiPlugin(options);
}
