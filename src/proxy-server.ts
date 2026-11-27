import * as http from "node:http";
import * as https from "node:https";
import * as fs from "node:fs";
import * as path from "node:path";
import { URL } from "node:url";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import createDebug from "debug";
import {
  createProxyRequest,
  updateProxyRequest,
  updateStreamingProgress,
  type AbortReason,
} from "./lib/db-requests";
import { dbNotifier } from "./lib/db-notifier";
import { setDataDir } from "./lib/runtime-paths";
import { initDatabase } from "./lib/db";
import { bufferToDataUrl } from "./lib/data-url";
import { handleWebSocketProxy } from "./lib/websocket-proxy";
import { HooksExecutor, stopAllHooks, type PrecheckSummary, type LoadedHook } from "./lib/hooks-executor";
import { streamFromBuffer, readStreamToBuffer, teeStream, isJsonContentType, isPluginStoreHeader } from "@jixo/proxy-plugin";
import geminiIdentity, { isGeminiTarget, rewriteGeminiInstructions } from "@jixo/proxy-plugin-gemini-agent-identity";
import { nodeReadableToWebStream, pipeWebStreamToNodeResponse } from "./lib/node-stream-adapter";
import type { HooksConfig, HookLayer, ProviderRoutingConfig } from "./types/proxy";
import { getProviderRoutingConfig } from "./lib/provider-routing-config";
import { hooksConfigToList } from "./lib/hooks-config";
import {
  hasProviderRouting,
  hasProviderModelAlias,
  inspectModelRequest,
  providerIncompatibility,
  resolveProviderModel,
  rewriteRequestModel,
} from "./lib/provider-routing";
import type {
  WorkerMessage,
  WorkerResponse,
  InstanceRuntimeConfig,
  ForwardRuleConfig,
} from "./types/worker-messages";
import { normalizeForwardGroups, normalizePathname } from "./lib/forward-utils";
import { createLogger, installGlobalErrorLogger } from "./lib/logger";
import { forwardStatsStore } from "./lib/forward-stats";

/** 私有 header 前缀，这些 headers 只记录到数据库，不转发到远程服务器 */
const PRIVATE_HEADER_PREFIX = "-x-jixo-proxy-";

/** 私有 header：原始 Proxy URL（用于插件发起回环请求，如心跳） */
const HEADER_PROXY_URL = "-x-jixo-proxy-url";

/** 过滤掉私有 headers */
function stripPrivateHeaders(headers: http.IncomingHttpHeaders): http.IncomingHttpHeaders {
  const result: http.IncomingHttpHeaders = {};
  for (const [key, value] of Object.entries(headers)) {
    if (!key.toLowerCase().startsWith(PRIVATE_HEADER_PREFIX)) {
      result[key] = value;
    }
  }
  return result;
}

/** 过滤掉不应发送给上游的内部 headers（私有 header + 插件 store header） */
function stripInternalHeadersForUpstream(headers: http.OutgoingHttpHeaders): http.OutgoingHttpHeaders {
  const result: http.OutgoingHttpHeaders = {};
  for (const [key, value] of Object.entries(headers)) {
    const normalizedKey = key.toLowerCase();
    if (normalizedKey.startsWith(PRIVATE_HEADER_PREFIX)) continue;
    if (isPluginStoreHeader(normalizedKey)) continue;
    if (normalizedKey === "x-target-model") {
      try {
        http.validateHeaderValue(key, String(value));
      } catch {
        continue;
      }
    }
    result[key] = value;
  }
  return result;
}

const debugNotifier = createDebug("plugins:db-notifier");

declare var self: Worker;
const parentPort = typeof self.postMessage === "function" ? self : null;
declare global {
  var __proxyServer: http.Server;
}

parentPort
  ? new Promise<string[]>((resolve) => {
      parentPort.postMessage({ type: "env-ready" });
      const handler = (event: MessageEvent) => {
        const msg = event.data as WorkerMessage;
        if (msg.type === "pre-init") {
          resolve(msg.argv);
          parentPort.removeEventListener("message", handler);
        }
      };
      parentPort.addEventListener("message", handler);
    })
      .then(main)
      .then(() => {
        parentPort.postMessage({ type: "pre-init-done" });
      })
  : main(process.argv.slice(2));

async function main(argv: string[]) {
  const args = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      port: { type: "string", short: "p", default: "0" },
      config: { type: "string", short: "c" },
      instance: { type: "string", short: "i" },
    },
  });

  const PROXY_PORT = args.values.port;
  const INSTANCE_NAME = args.values.instance ?? "default";
  const log = createLogger(`proxy:server:${INSTANCE_NAME}`);
  installGlobalErrorLogger(`proxy-server:${INSTANCE_NAME}`);

  const CLIENT_DISCONNECT: AbortReason = "client_disconnect";
  const USER_ABORT: AbortReason = "user_abort";
  const TIMEOUT: AbortReason = "timeout";

  function isAbortReason(value: unknown): value is AbortReason {
    return value === CLIENT_DISCONNECT || value === USER_ABORT || value === TIMEOUT;
  }

  function getAbortReasonFromSignal(signal: AbortSignal): AbortReason {
    return isAbortReason(signal.reason) ? signal.reason : CLIENT_DISCONNECT;
  }

  class ProxyRequestAbortedError extends Error {
    readonly abortReason: AbortReason;

    constructor(abortReason: AbortReason) {
      super("Request aborted");
      this.name = "ProxyRequestAbortedError";
      this.abortReason = abortReason;
    }
  }
  // 在 worker 模式下，将日志透传给父线程以便 UI 实时展示
  if (parentPort) {
    const originalConsole = { ...console };
    (["log", "info", "warn", "error"] as const).forEach((level) => {
      const original = originalConsole[level];
      console[level] = (...payload: unknown[]) => {
        const message = payload
          .map((v) => (typeof v === "string" ? v : JSON.stringify(v)))
          .join(" ");
        parentPort.postMessage({
          type: "log",
          level,
          message,
          timestamp: Date.now(),
          instanceName: INSTANCE_NAME,
        });
        original.apply(originalConsole, payload as never);
      };
    });
  }

  interface ForwardRule extends ProviderRoutingConfig {
    id: string;
    name: string;
    target: string;
    enabled: boolean;
    description?: string | null;
    path?: string | null;
    methods?: string[];
    headers?: Record<string, string> | null;
    hooks?: HooksConfig | null;
    timeout?: number | null;
  }

  interface ForwardAttempt {
    transportRule: ForwardRule;
    hookRule: ForwardRule;
    targetRequestUrl: URL;
  }

  let forwards: ForwardRule[] = [];
  let instanceHeaders: Record<string, string> | null = null;
  let instanceHooks: HooksConfig | null = null;
  let hooksExecutor: HooksExecutor | null = null;

  if (args.values.config) {
    try {
      const content = fs.readFileSync(args.values.config, "utf-8");
      // 读取 InstanceRuntimeConfig 格式（单一数据源）
      const instanceConfig = JSON.parse(content) as {
        name: string;
        headers?: Record<string, string> | null;
        hooks?: HooksConfig | null;
        forwards: ForwardRule[];
      };

      if (instanceConfig.name !== INSTANCE_NAME) {
        console.error(
          `[Config] Config file instance name "${instanceConfig.name}" does not match "${INSTANCE_NAME}"`,
        );
        process.exit(1);
      }
      forwards = normalizeForwardGroups((instanceConfig.forwards ?? []).filter((f) => f));
      instanceHeaders = instanceConfig.headers ?? null;
      instanceHooks = instanceConfig.hooks ?? null;
      const enabledCount = forwards.filter((f) => f.enabled).length;
      log.info(
        `[Config] Loaded ${forwards.length} forward rules (${enabledCount} enabled) for "${INSTANCE_NAME}"`,
      );
      // 详细日志：显示每个 forward 的 enabled 状态
      forwards.forEach((f, idx) => {
        log.info(`[Config]   [${idx}] ${f.name}: enabled=${f.enabled}, path=${f.path || "(default)"}`);
      });

      // 初始化 hooks 执行器
      if (instanceHooks || forwards.some((f) => f.hooks)) {
        hooksExecutor = new HooksExecutor(INSTANCE_NAME, instanceHooks, geminiIdentity.name);
        hooksExecutor.start().catch((err) => {
          console.error("[Hooks] Failed to start hooks executor:", err);
        });
      }
    } catch (error) {
      console.error("[Config] Failed to load config:", error);
      process.exit(1);
    }
  }

  /** 获取当前运行时配置 */
  function getCurrentConfig(): InstanceRuntimeConfig {
    return {
      name: INSTANCE_NAME,
      headers: instanceHeaders,
      hooks: instanceHooks,
      forwards: forwards.map((f) => ({
        id: f.id,
        name: f.name,
        target: f.target,
        enabled: f.enabled,
        description: f.description,
        path: f.path,
        methods: f.methods,
        headers: f.headers,
        hooks: f.hooks,
        timeout: f.timeout ?? null,
        ...getProviderRoutingConfig(f),
      })),
    };
  }

  /** 热更新配置（不重启服务器） */
  async function reloadConfig(newConfig: InstanceRuntimeConfig): Promise<void> {
    log.info(`[Reload] Applying new config for "${INSTANCE_NAME}"...`);

    // 停止旧的 hooks executor
    if (hooksExecutor) {
      await hooksExecutor.stop();
      hooksExecutor = null;
    }

    // 更新配置
    instanceHeaders = newConfig.headers;
    instanceHooks = newConfig.hooks;
    forwards = normalizeForwardGroups(newConfig.forwards.filter((f) => f));

    // 启动新的 hooks executor
    if (instanceHooks || forwards.some((f) => f.hooks)) {
      hooksExecutor = new HooksExecutor(INSTANCE_NAME, instanceHooks, geminiIdentity.name);
      await hooksExecutor.start();
    }

    const enabledCount = forwards.filter((f) => f.enabled).length;
    log.info(
      `[Reload] Config updated: ${forwards.length} forward rules (${enabledCount} enabled), headers: ${instanceHeaders ? Object.keys(instanceHeaders).length : 0}`,
    );
    // 详细日志：显示每个 forward 的 enabled 状态
    forwards.forEach((f, idx) => {
      log.info(`[Reload]   [${idx}] ${f.name}: enabled=${f.enabled}, path=${f.path || "(default)"}`);
    });
  }

  // Worker 消息处理
  if (parentPort) {
    parentPort.addEventListener("message", async (event) => {
      const message: WorkerMessage = event.data;
      try {
        switch (message.type) {
          case "init": {
            // 初始化数据目录和数据库
            setDataDir(message.dataDir);
            await initDatabase();

            const response: WorkerResponse = {
              type: "init-result",
              success: true,
            };
            parentPort.postMessage(response);
            log.info(`[Init] Database initialized with dataDir: ${message.dataDir}`);
            break;
          }
          case "reload": {
            await reloadConfig(message.config);
            const response: WorkerResponse = {
              type: "reload-result",
              success: true,
            };
            parentPort.postMessage(response);
            break;
          }
          case "get-config": {
            const response: WorkerResponse = {
              type: "config",
              config: getCurrentConfig(),
            };
            parentPort.postMessage(response);
            break;
          }
          case "ping": {
            const response: WorkerResponse = { type: "pong" };
            parentPort.postMessage(response);
            break;
          }
          case "abort-request": {
            const controller = activeRequests.get(message.dbRecordId);
            const success = !!controller;
            if (controller) {
              controller.abort(USER_ABORT);
              log.info(`[Abort] Request #${message.dbRecordId} aborted by user`);
            }
            const response: WorkerResponse = {
              type: "abort-result",
              success,
              dbRecordId: message.dbRecordId,
            };
            parentPort.postMessage(response);
            break;
          }
          case "shutdown": {
            log.info(`[Shutdown] Received shutdown message, closing server...`);
            // server 会在后面定义，这里用 globalThis 延迟访问
            const srv = globalThis.__proxyServer;
            if (srv) {
              srv.close(() => {
                log.info(`[Shutdown] Server closed`);
                process.exit(0);
              });
            } else {
              process.exit(0);
            }
            break;
          }
        }
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        const stack = error instanceof Error ? error.stack : undefined;

        switch (message.type) {
          case "init": {
            const response: WorkerResponse = {
              type: "init-result",
              success: false,
              error: errorMessage,
            };
            parentPort.postMessage(response);
            break;
          }
          case "reload": {
            const response: WorkerResponse = {
              type: "reload-result",
              success: false,
              error: errorMessage,
            };
            parentPort.postMessage(response);
            break;
          }
          case "abort-request": {
            const response: WorkerResponse = {
              type: "abort-result",
              success: false,
              dbRecordId: message.dbRecordId,
            };
            parentPort.postMessage(response);
            break;
          }
          default: {
            const response: WorkerResponse = {
              type: "server-error",
              error: errorMessage,
              stack,
              port: Number(PROXY_PORT),
            };
            parentPort.postMessage(response);
            break;
          }
        }
      }
    });
  }

  function matchMethod(ruleMethods: string[] | undefined, requestMethod: string): boolean {
    const method = (requestMethod || "GET").toUpperCase();
    if (!ruleMethods || ruleMethods.length === 0) return true;
    if (ruleMethods.includes("*")) return true;
    return ruleMethods.map((m) => m.toUpperCase()).includes(method);
  }

  function matchForwardRule(
    requestMethod: string,
    pathname: string,
  ): { rule: ForwardRule; index: number } | null {
    if (forwards.length === 0) return null;
    const normalizedPath = normalizePathname(pathname);
    const method = (requestMethod || "GET").toUpperCase();

    let fallback: { rule: ForwardRule; index: number } | null = null;
    for (let idx = 0; idx < forwards.length; idx++) {
      const rule = forwards[idx]!;
      // 跳过禁用的规则
      if (!rule.enabled) continue;
      if (!matchMethod(rule.methods, method)) continue;
      const rulePath = normalizePathname(rule.path || "");
      if (!rule.path || rule.path.trim() === "") {
        if (!fallback) fallback = { rule, index: idx };
        continue;
      }
      if (normalizedPath.startsWith(rulePath)) return { rule, index: idx };
    }
    return fallback;
  }

  function joinPaths(basePath: string, suffix: string): string {
    const base = normalizePathname(basePath);
    if (!suffix || suffix === "/") return base;
    const b = base.endsWith("/") ? base.slice(0, -1) : base;
    const s = suffix.startsWith("/") ? suffix : `/${suffix}`;
    return `${b}${s}`;
  }

  function buildTargetUrl(rule: ForwardRule, requestUrl: URL): URL {
    const targetBase = new URL(rule.target);
    const incomingPath = normalizePathname(requestUrl.pathname);
    const rulePathRaw = rule.path ? normalizePathname(rule.path) : "";

    let finalPath: string;
    if (rulePathRaw && incomingPath.startsWith(rulePathRaw)) {
      const suffix = incomingPath.slice(rulePathRaw.length) || "/";
      finalPath =
        suffix === "/" ? targetBase.pathname || "/" : joinPaths(targetBase.pathname || "/", suffix);
    } else if (!rulePathRaw) {
      const basePath = targetBase.pathname || "/";
      finalPath = basePath === "/" || basePath === "" ? incomingPath : basePath;
    } else {
      finalPath = joinPaths(targetBase.pathname || "/", incomingPath);
    }
    targetBase.pathname = finalPath;
    targetBase.search = requestUrl.search;
    return targetBase;
  }

  function buildAliasedRequestUrl(
    requestUrl: URL,
    fromPath: string | null | undefined,
    toPath: string | null | undefined,
  ): URL | null {
    const sourcePath = normalizePathname(fromPath);
    const targetPath = normalizePathname(toPath);
    const incomingPath = normalizePathname(requestUrl.pathname);

    if (!sourcePath || !targetPath || !incomingPath.startsWith(sourcePath)) {
      return null;
    }

    const suffix = incomingPath.slice(sourcePath.length) || "/";
    const nextUrl = new URL(requestUrl.href);
    nextUrl.pathname = suffix === "/" ? targetPath : joinPaths(targetPath, suffix);
    return nextUrl;
  }

  function buildForwardAttempts(
    requestUrl: URL,
    matchedRule: ForwardRule,
    candidateIndexes: number[],
  ): ForwardAttempt[] {
    const attempts: ForwardAttempt[] = candidateIndexes.map((idx) => ({
      transportRule: forwards[idx]!,
      hookRule: forwards[idx]!,
      targetRequestUrl: new URL(requestUrl.href),
    }));

    if (normalizePathname(matchedRule.path) !== "/droid") {
      return attempts;
    }

    // Let Droid requests fall back to enabled Anthropic routes while still using the Droid rewrite hook.
    for (const rule of forwards) {
      if (!rule.enabled) continue;
      if (normalizePathname(rule.path) !== "/anthropic") continue;
      if (attempts.some((attempt) => attempt.transportRule.id === rule.id)) continue;

      const aliasedRequestUrl = buildAliasedRequestUrl(requestUrl, matchedRule.path, rule.path);
      if (!aliasedRequestUrl) continue;

      attempts.push({
        transportRule: rule,
        hookRule: matchedRule,
        targetRequestUrl: aliasedRequestUrl,
      });
    }

    return attempts;
  }

  function applyCustomHeaders(
    headers: http.OutgoingHttpHeaders,
    additions: Record<string, string> | null | undefined,
  ): void {
    if (!additions) return;
    for (const [rawKey, value] of Object.entries(additions)) {
      const isRegex = rawKey.startsWith("/") && rawKey.endsWith("/") && rawKey.length > 2;
      const targetKeys: string[] = [];
      if (isRegex) {
        const pattern = rawKey.slice(1, -1);
        const regex = new RegExp(pattern, "i");
        for (const existing of Object.keys(headers)) {
          if (regex.test(existing)) targetKeys.push(existing);
        }
        if (targetKeys.length === 0) continue;
      } else {
        targetKeys.push(rawKey.toLowerCase());
      }
      for (const key of targetKeys) {
        if (value === "/DELETE") {
          delete headers[key];
        } else {
          headers[key] = value;
        }
      }
    }
  }

  let requestCounter = 0;

  // 存储活跃请求的 AbortController，用于支持请求中断
  const activeRequests = new Map<number, AbortController>();
  const activeCompactions = new Map<string, { dbRecordId: number | null; controller: AbortController }>();

  const server = http.createServer(async (req, res) => {
    const startTime = Date.now();
    const requestId = `${++requestCounter}`;
    const timestamp = new Date().toISOString();

    // 创建 AbortController 用于级联取消整个请求链路
    const abortController = new AbortController();
    const { signal: abortSignal } = abortController;
    let isClientDisconnected = false;
    let didStreamResponseToClient = false;
    let compactionConversationId: string | null = null;

    // 监听上游客户端断开连接
    const handleClientClose = () => {
      if (!res.writableEnded && !isClientDisconnected) {
        // 如果是用户主动 abort 导致的下游关闭，不应被视为 client_disconnect
        if (abortSignal.aborted && getAbortReasonFromSignal(abortSignal) === USER_ABORT) {
          return;
        }
        isClientDisconnected = true;
        abortController.abort(CLIENT_DISCONNECT);
        log.info(`[Abort] Client disconnected for request #${requestId}`);
      }
    };
    req.on("aborted", handleClientClose);
    res.on("close", handleClientClose);

    const protocol = req.headers["x-forwarded-proto"] || "http";
    const requestUrl = new URL(
      req.url || "/",
      `${protocol}://${req.headers.host || `localhost:${PROXY_PORT}`}`,
    );
    const method = (req.method || "GET").toUpperCase();

    // CORS support: browsers send `origin` header, terminals don't.
    if (req.headers.origin) {
      if (method === "OPTIONS") {
        res.writeHead(204, {
          "access-control-allow-origin": req.headers.origin,
          "access-control-allow-methods": "GET, POST, PUT, DELETE, PATCH, OPTIONS",
          "access-control-allow-headers": req.headers["access-control-request-headers"] || "*",
          "access-control-max-age": "86400",
        });
        res.end();
        return;
      }
      res.setHeader("access-control-allow-origin", req.headers.origin);
      res.setHeader("access-control-expose-headers", "*");
    }

    const matched = matchForwardRule(method, requestUrl.pathname);
    if (!matched) {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "No forward rules configured" }));
      return;
    }

    const candidateIndexes: number[] = forwards
      .map((rule, idx) => ({ rule, idx }))
      .filter(({ rule }) => {
        // 跳过禁用的规则
        if (!rule.enabled) return false;
        if (rule.name !== matched.rule.name) return false;
        if (!matchMethod(rule.methods, method)) return false;
        const rulePath = normalizePathname(rule.path || "");
        const normalizedPath = normalizePathname(requestUrl.pathname);
        if (!rule.path || rule.path.trim() === "") return true;
        return normalizedPath.startsWith(rulePath);
      })
      .map(({ idx }) => idx);

    if (candidateIndexes.length === 0) {
      candidateIndexes.push(matched.index);
    }

    const requestBodyChunks: Buffer[] = [];
    for await (const chunk of req) {
      requestBodyChunks.push(chunk as Buffer);
    }
    const originalRequestBody = Buffer.concat(requestBodyChunks);
    const modelRequest = inspectModelRequest(
      originalRequestBody, method, requestUrl.pathname, matched.rule.path,
    );
    const excludedProviders: { reason: string }[] = [];
    const hasActiveHooks = (hooks: HooksConfig | undefined) =>
      hooksConfigToList(hooks).some((hook) => !hook.disabled);
    const candidateAttempts = buildForwardAttempts(requestUrl, matched.rule, candidateIndexes).filter(
      (candidate) => {
        const rule = candidate.transportRule;
        const mappedModel = resolveProviderModel(rule, modelRequest.model);
        const hasMapping = hasProviderModelAlias(rule, modelRequest.model);
        const deferModel = !hasMapping &&
          (hasActiveHooks(instanceHooks) || hasActiveHooks(candidate.hookRule.hooks));
        const reason = providerIncompatibility(
          rule, modelRequest, mappedModel, deferModel,
        );
        if (reason) excludedProviders.push({ reason });
        return !reason;
      },
    );
    const sendRoutingError = () => {
      if (isClientDisconnected || res.writableEnded) return;
      const missingModel = excludedProviders.length > 0 &&
        excludedProviders.every((provider) => provider.reason === "missing_model");
      res.writeHead(missingModel ? 400 : 422, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        error: {
          code: missingModel ? "invalid_model_request" : "no_compatible_provider",
          message: missingModel
            ? (modelRequest.invalidJson
                ? "Invalid JSON for a model-restricted provider"
                : "A nonempty string model is required")
            : "No enabled provider supports the requested model and API in this group",
          group: matched.rule.name,
          model: modelRequest.model,
          apiFormat: modelRequest.apiFormat,
          reasons: [...new Set(excludedProviders.map((provider) => provider.reason))],
        },
      }));
    };
    if (!candidateAttempts.length) {
      sendRoutingError();
      return;
    }
    const requestContentType = (req.headers["content-type"] as string) || null;
    const originalRequestBodyDataUrl =
      originalRequestBody.length > 0
        ? bufferToDataUrl(originalRequestBody, requestContentType)
        : null;

    const hopByHopKeys = [
      "connection",
      "keep-alive",
      "proxy-authenticate",
      "proxy-authorization",
      "te",
      "trailers",
      "transfer-encoding",
      "upgrade",
    ];

    const sanitizeResponseHeadersForStreaming = (
      headers: http.IncomingHttpHeaders,
    ): http.OutgoingHttpHeaders => {
      const clean: http.OutgoingHttpHeaders = { ...headers };
      for (const key of hopByHopKeys) {
        delete (clean as Record<string, unknown>)[key as string];
      }
      return clean;
    };

    const sanitizeResponseHeadersForBuffered = (
      headers: http.IncomingHttpHeaders,
      bodyLength: number,
    ): http.OutgoingHttpHeaders => {
      const clean = sanitizeResponseHeadersForStreaming(headers);
      clean["content-length"] = bodyLength;
      return clean;
    };

    let dbRecordId: number | null = null;
    let forwardHooksLoadedForFinalResult: LoadedHook[] = [];
    let finalResult: {
      statusCode: number;
      statusMessage: string;
      headers: http.OutgoingHttpHeaders;
      bodyBuffer: Buffer;
      contentType: string | null;
      ttfbMs: number;
      bodyMs: number;
      errorMessage?: string;
      abortReason?: AbortReason;
      forwardRule: ForwardRule;
      hasResponseHookChanges?: boolean;
      responseHookLayers?: HookLayer[];
      originalStatusCode?: number;
      originalStatusMessage?: string;
      originalHeaders?: http.IncomingHttpHeaders;
      originalBodyBuffer?: Buffer;
      originalContentType?: string | null;
      requestMeta: {
        method: string;
        url: string;
        headers: Record<string, string | string[]>;
      };
      responseHooksExecuted?: boolean;
    } | null = null;

    for (let i = 0; i < candidateAttempts.length; i++) {
      const candidate = candidateAttempts[i]!;
      const forwardRule = candidate.transportRule;
      const hookRule = candidate.hookRule;
      const targetRequestUrl = candidate.targetRequestUrl;

      // 为当前请求加载 forward hooks（避免并发竞态）
      let forwardHooksLoaded: LoadedHook[] = [];
      if (hooksExecutor && (instanceHooks || hookRule.hooks)) {
        try {
          forwardHooksLoaded = await hooksExecutor.loadForwardHooks(hookRule.hooks ?? null);
        } catch (err) {
          console.error("[Hooks] Failed to load forward hooks:", err);
        }
      }

      let targetUrl = buildTargetUrl(forwardRule, targetRequestUrl);
      // 过滤掉私有 headers（x-proxy-* 前缀），这些只记录到数据库，不转发
      const forwardHeaders: http.OutgoingHttpHeaders = { ...stripPrivateHeaders(req.headers) };
      forwardHeaders.host = targetUrl.host;
      applyCustomHeaders(forwardHeaders, instanceHeaders);
      applyCustomHeaders(forwardHeaders, forwardRule.headers ?? null);

      let hookedMethod = method;
      let hookedTargetUrl = targetUrl;
      let hookedRequestBody: Buffer<ArrayBufferLike> = originalRequestBody;
      let hookedForwardHeaders: http.OutgoingHttpHeaders = { ...forwardHeaders };
      let hasRequestHookChanges = false;
      let requestHookLayers: HookLayer[] | undefined;

      const mappedModel = resolveProviderModel(forwardRule, modelRequest.model);
      const hasMapping =
        modelRequest.requiresModel && modelRequest.model !== null &&
        hasProviderModelAlias(forwardRule, modelRequest.model);
      if (hasMapping && mappedModel !== null) {
        hookedRequestBody = rewriteRequestModel(originalRequestBody, mappedModel);
        hookedForwardHeaders["x-target-model"] = mappedModel;
      }

      if (hooksExecutor?.hasRequestHooksFor(forwardHooksLoaded)) {
        try {
          // 添加 proxy URL header，让插件知道如何发起回环请求（如心跳）
          const headersForHooks: Record<string, string | string[]> = {
            ...(hookedForwardHeaders as Record<string, string | string[]>),
            [HEADER_PROXY_URL]: requestUrl.href,
          };
          const hookExecResult = await hooksExecutor.executeRequestHooksWithLayers(
            {
              method,
              url: targetUrl.href,
              headers: headersForHooks,
              body: streamFromBuffer(hookedRequestBody),
              signal: abortSignal,
            },
            (body) => body.length > 0 ? bufferToDataUrl(body, requestContentType) : null,
            forwardHooksLoaded,
          );
          // 检查是否是 respondWith - 短路请求，直接返回响应
          if (hookExecResult.respondWith) {
            const shortcutReason = providerIncompatibility(
              forwardRule, modelRequest, mappedModel,
            );
            if (shortcutReason) {
              excludedProviders.push({ reason: shortcutReason });
              continue;
            }
            const { statusCode, headers, body } = hookExecResult.respondWith;
            res.writeHead(statusCode, headers as http.OutgoingHttpHeaders);
            if (body && body.length > 0) {
              res.end(body);
            } else {
              res.end();
            }
            return;
          }

          const hookResult = hookExecResult.params;
          hasRequestHookChanges = hookExecResult.hasChanges;
          requestHookLayers = hookExecResult.layers.length > 0 ? hookExecResult.layers : undefined;

          if (hasRequestHookChanges) {
            hookedMethod = hookResult.method;
            hookedTargetUrl = new URL(hookResult.url);
            hookedForwardHeaders = hookResult.headers as http.OutgoingHttpHeaders;
            hookedForwardHeaders.host = hookedTargetUrl.host;
            hookedRequestBody = await readStreamToBuffer(hookResult.body);
          }
        } catch (err) {
          console.error("[Hooks] Request hook error:", err);
        }
      }

      if (hasMapping && mappedModel !== null && hasRequestHookChanges) {
        try {
          hookedRequestBody = rewriteRequestModel(hookedRequestBody, mappedModel);
        } catch {
          excludedProviders.push({ reason: "mapping_requires_json_body" });
          continue;
        }
      }
      // Gemini v1beta carries the model in the target URL rather than the JSON body.
      const finalModel = hasMapping
        ? mappedModel
        : hasRequestHookChanges
          ? inspectModelRequest(hookedRequestBody, method, requestUrl.pathname, matched.rule.path)
              .model ?? (isGeminiTarget(modelRequest.model, hookedTargetUrl)
                ? modelRequest.model
                : null)
          : modelRequest.model;
      const finalReason = providerIncompatibility(
        forwardRule, modelRequest, finalModel,
      );
      if (finalReason) {
        excludedProviders.push({ reason: finalReason });
        continue;
      }
      if (hasMapping) {
        hasRequestHookChanges = true;
        requestHookLayers ??= [];
        requestHookLayers.push({ pluginName: "provider-model-mapping", modified: true });
      }

      // Only the final upstream target identifies the model after aliases and format-conversion hooks.
      if (
        hookedMethod === "POST" &&
        isGeminiTarget(finalModel, hookedTargetUrl) &&
        isJsonContentType(String(hookedForwardHeaders["content-type"] ?? ""))
      ) {
        const cleaned = rewriteGeminiInstructions(hookedRequestBody);
        if (cleaned) {
          hookedRequestBody = cleaned;
          hasRequestHookChanges = true;
          requestHookLayers ??= [];
          requestHookLayers.push({ pluginName: geminiIdentity.name, modified: true });
        }
      }

      const hookedRequestBodyDataUrl =
        hookedRequestBody.length > 0
          ? bufferToDataUrl(hookedRequestBody, requestContentType)
          : null;

      // 将 hooked body 填充到 requestHookLayers 的最后一个 modified=true 的 layer
      if (requestHookLayers && hookedRequestBodyDataUrl) {
        for (let i = requestHookLayers.length - 1; i >= 0; i--) {
          if (requestHookLayers[i]!.modified) {
            requestHookLayers[i]!.bodyDataUrl = hookedRequestBodyDataUrl;
            break;
          }
        }
      }

      if (hookedForwardHeaders["content-length"] !== undefined) {
        if (hookedRequestBody.length > 0) {
          hookedForwardHeaders["content-length"] = hookedRequestBody.length;
        } else {
          delete hookedForwardHeaders["content-length"];
        }
      }

      try {
        const storeRaw = hookedForwardHeaders["-x-jixo-store-proxy-plugin-openai4droid"];
        const storeText = Array.isArray(storeRaw) ? storeRaw[0] : storeRaw;
        const conversationIdRaw = hookedForwardHeaders["conversation_id"];
        const conversationId = Array.isArray(conversationIdRaw)
          ? conversationIdRaw[0]
          : conversationIdRaw;

        if (typeof storeText === "string" && typeof conversationId === "string") {
          const store = JSON.parse(storeText) as { requestKind?: string };
          if (store.requestKind === "compaction") {
            compactionConversationId = conversationId;
            const prev = activeCompactions.get(conversationId);
            if (prev && prev.controller !== abortController) {
              log.info(
                `[Compaction] Superseding previous compaction for conversation ${conversationId} (prev db=${prev.dbRecordId ?? "unknown"})`,
              );
              prev.controller.abort(USER_ABORT);
              activeCompactions.delete(conversationId);
            }
          }
        }
      } catch (err) {
        log.info(`[Compaction] Failed to inspect compaction headers: ${String(err)}`);
      }

      if (dbRecordId === null) {
        dbRecordId = createProxyRequest({
          request_id: requestId,
          timestamp,
          instance_name: INSTANCE_NAME,
          forward_name: forwardRule.name,
          forward_id: forwardRule.id,
          group_name: `${INSTANCE_NAME}/${forwardRule.name}`,
          status: "pending",
          abort_reason: null,
          is_websocket: false,
          websocket_direction: null,
          error_message: null,
          request: {
            method,
            url: requestUrl.href,
            headers: req.headers as Record<string, string | string[]>,
            forwardedHeaders: forwardHeaders as Record<string, string | string[]>,
            targetUrl: targetUrl.href,
            bodyDataUrl: originalRequestBodyDataUrl,
            bodySize: originalRequestBody.length,
          },
          hookedRequest: hasRequestHookChanges
            ? {
                method: hookedMethod,
                url: hookedTargetUrl.href,
                headers: hookedForwardHeaders as Record<string, string | string[]>,
                bodyDataUrl: hookedRequestBodyDataUrl,
                bodySize: hookedRequestBody.length,
              }
            : undefined,
          requestHookLayers,
          response: undefined,
        });
        // 注册到活跃请求 Map，支持外部中断
        activeRequests.set(dbRecordId, abortController);
        if (compactionConversationId) {
          activeCompactions.set(compactionConversationId, {
            dbRecordId,
            controller: abortController,
          });
        }
        debugNotifier("about to notify insert, dbRecordId: %d", dbRecordId);
        dbNotifier.notify("insert", "requests", dbRecordId);
        debugNotifier("notify insert completed");
      }

      const attemptStart = Date.now();
      const isHttps = hookedTargetUrl.protocol === "https:";
      const requestModule = isHttps ? https : http;
      const defaultPort = isHttps ? 443 : 80;

      // 将响应数据提升到 Promise 外部作用域，以便在 abort 时可以访问已收集的数据
      let collectedResponseChunks: Buffer[] = [];
      let collectedStatusCode: number | null = null;
      let collectedStatusMessage: string | null = null;
      let collectedResponseHeaders: http.IncomingHttpHeaders | null = null;
      let collectedTtfbMs: number | null = null;

      const attemptResult = await new Promise<{
        statusCode: number;
        statusMessage: string;
        headers: http.OutgoingHttpHeaders;
        bodyBuffer: Buffer;
        contentType: string | null;
        errorMessage?: string;
        abortReason?: AbortReason;
        ttfbMs: number;
        bodyMs: number;
        hasResponseHookChanges?: boolean;
        responseHookLayers?: HookLayer[];
        originalStatusCode?: number;
        originalStatusMessage?: string;
        originalHeaders?: http.IncomingHttpHeaders;
        originalBodyBuffer?: Buffer;
        originalContentType?: string | null;
        responseHooksExecuted?: boolean;
      }>((resolve, reject) => {
        // 检查是否已经被中断
        if (abortSignal.aborted) {
          reject(new ProxyRequestAbortedError(getAbortReasonFromSignal(abortSignal)));
          return;
        }

        // 设置超时定时器
        let timeoutId: ReturnType<typeof setTimeout> | null = null;
        const timeoutSeconds = forwardRule.timeout;
        if (timeoutSeconds && timeoutSeconds > 0) {
          timeoutId = setTimeout(() => {
            log.info(`[Timeout] Request timed out after ${timeoutSeconds}s`);
            abortController.abort(TIMEOUT);
          }, timeoutSeconds * 1000);
        }

        let proxyResRef: http.IncomingMessage | null = null;
        
        const upstreamHeaders = stripInternalHeadersForUpstream(hookedForwardHeaders);
        const proxyReq = requestModule.request(
          {
            hostname: hookedTargetUrl.hostname,
            port: hookedTargetUrl.port || defaultPort,
            path: hookedTargetUrl.pathname + hookedTargetUrl.search,
            method: hookedMethod,
            headers: upstreamHeaders,
          },
          async (proxyRes) => {
            proxyResRef = proxyRes;

            const upstreamContentType =
              (proxyRes.headers["content-type"] as string | undefined)?.toLowerCase() ?? "";
            if (timeoutId && (compactionConversationId || upstreamContentType.includes("text/event-stream"))) {
              clearTimeout(timeoutId);
              timeoutId = null;
            }

            // TTFB: 收到响应头的时间
            const responseStartTime = Date.now();
            const ttfbMs = responseStartTime - attemptStart;
            
            // 保存到外部作用域
            collectedTtfbMs = ttfbMs;
            collectedStatusCode = proxyRes.statusCode || 502;
            collectedStatusMessage = proxyRes.statusMessage || "";
            collectedResponseHeaders = { ...proxyRes.headers };

            const responseChunks: Buffer[] = [];
            // 让 collectedResponseChunks 指向同一个数组
            collectedResponseChunks = responseChunks;

            let responseHeaders = { ...proxyRes.headers };
            let statusCode = proxyRes.statusCode || 502;
            let statusMessage = proxyRes.statusMessage || "";

            // Streaming rule:
            // - If we might retry (failover), we must not stream.
            // - Otherwise we can stream even with hooks (hooks are streaming-native).
            const isFailureStatus = statusCode >= 400 && statusCode <= 599;
            const hasMoreCandidates = i < candidateAttempts.length - 1;
            const shouldRetryOnFailure = isFailureStatus && hasMoreCandidates;
            const shouldStreamToClient = !shouldRetryOnFailure;

            // 流式进度更新（每秒最多更新一次）
            let totalReceivedBytes = 0;
            let lastProgressUpdate = 0;
            const PROGRESS_THROTTLE_MS = 1000;

            if (shouldStreamToClient && !didStreamResponseToClient && !isClientDisconnected) {
              didStreamResponseToClient = true;

              try {
                const upstreamStream = nodeReadableToWebStream(proxyRes);
                const requestMeta = {
                  method: hookedMethod,
                  url: hookedTargetUrl.href,
                  headers: hookedForwardHeaders as Record<string, string | string[]>,
                };

                // 预检：决定是否需要处理响应 body
                let responsePrecheckResult: PrecheckSummary = { needsBuffer: false, activePlugins: [], canPassthrough: true };
                if (hooksExecutor?.hasResponseHooksFor(forwardHooksLoaded)) {
                  responsePrecheckResult = await hooksExecutor.precheckResponse(
                    { statusCode, statusMessage, headers: responseHeaders as Record<string, string | string[]> },
                    requestMeta,
                    forwardHooksLoaded,
                  );
                }

                let outStatusCode = statusCode;
                let outStatusMessage = statusMessage;
                let outHeaders: http.IncomingHttpHeaders = { ...responseHeaders };
                let outStream: ReadableStream<Uint8Array>;
                let storageStream: ReadableStream<Uint8Array> | null = null;
                let skipOriginalStorageCapture = false;
                let hasResponseHookChanges = false;
                let responseHookLayers: HookLayer[] | undefined;
                const originalChunks: Buffer[] = [];

                if (responsePrecheckResult.needsBuffer && hooksExecutor?.hasResponseHooksFor(forwardHooksLoaded)) {
                  // 需要处理：tee stream，一份存储原始，一份给 hook
                  const { left: forStorage, right: forHooks } = teeStream(upstreamStream);
                  storageStream = forStorage;

                  const hookExecResult = await hooksExecutor.executeResponseHooksWithLayers(
                    {
                      statusCode,
                      statusMessage,
                      headers: responseHeaders as Record<string, string | string[]>,
                      body: forHooks,
                      signal: abortSignal,
                      requestMeta,
                    },
                    () => null,
                    (headers) => (headers["content-type"] as string) ?? null,
                    forwardHooksLoaded,
                  );
                  const hookResult = hookExecResult.params;
                  hasResponseHookChanges = hookExecResult.hasChanges;
                  responseHookLayers = hookExecResult.layers.length > 0 ? hookExecResult.layers : undefined;

                  outStatusCode = hookResult.statusCode;
                  outStatusMessage = hookResult.statusMessage;
                  outHeaders = hookResult.headers as http.IncomingHttpHeaders;
                  outStream = hookResult.body;

                  const upstreamContentType =
                    (responseHeaders["content-type"] as string | undefined)?.toLowerCase() ?? "";
                  const outputContentType =
                    (outHeaders["content-type"] as string | undefined)?.toLowerCase() ?? "";

                  // 对 compaction 这类“上游 SSE -> 本地聚合成 JSON”的场景，
                  // 不要继续等待原始 SSE tee 分支完整读完，否则请求会在客户端收到正文后
                  // 仍长时间停留在 streaming 状态，直到上游真正结束。
                  if (
                    hasResponseHookChanges &&
                    upstreamContentType.includes("text/event-stream") &&
                    outputContentType.includes("application/json")
                  ) {
                    skipOriginalStorageCapture = true;
                  }
                } else {
                  // 不需要处理：直接透传
                  outStream = upstreamStream;
                }

                const streamingHeaders = sanitizeResponseHeadersForStreaming(outHeaders);
                res.writeHead(outStatusCode, outStatusMessage, streamingHeaders);

                // 并行：pipe 到客户端 + 收集原始数据（如果有 storageStream）
                const storagePromise = storageStream
                  ? (async () => {
                      if (skipOriginalStorageCapture) {
                        void storageStream!
                          .cancel("skip_original_capture_after_json_aggregation")
                          .catch(() => undefined);
                        return;
                      }
                      const reader = storageStream!.getReader();
                      while (true) {
                        const { value, done } = await reader.read();
                        if (done) break;
                        if (value) originalChunks.push(Buffer.from(value));
                      }
                    })()
                  : Promise.resolve();

                await pipeWebStreamToNodeResponse({
                  stream: outStream,
                  res,
                  onChunk: (chunk) => {
                    responseChunks.push(Buffer.from(chunk));
                    totalReceivedBytes += chunk.byteLength;

                    const now = Date.now();
                    if (dbRecordId !== null && now - lastProgressUpdate >= PROGRESS_THROTTLE_MS) {
                      lastProgressUpdate = now;
                      updateStreamingProgress(
                        dbRecordId,
                        totalReceivedBytes,
                        ttfbMs,
                        outStatusCode,
                        outStatusMessage,
                        outHeaders as Record<string, string | string[]>,
                      );
                      dbNotifier.notify("update", "requests", dbRecordId);
                    }
                  },
                });

                await storagePromise;

                const bodyMs = Date.now() - responseStartTime;
                const bodyBuffer = Buffer.concat(responseChunks);
                const originalBodyBuffer = originalChunks.length > 0 ? Buffer.concat(originalChunks) : undefined;
                const contentType = (outHeaders["content-type"] as string) ?? null;
                const originalContentType = (responseHeaders["content-type"] as string) ?? null;
                const cleanedHeaders = sanitizeResponseHeadersForBuffered(outHeaders, bodyBuffer.length);

                resolve({
                  statusCode: outStatusCode,
                  statusMessage: outStatusMessage,
                  headers: cleanedHeaders,
                  bodyBuffer,
                  contentType,
                  ttfbMs,
                  bodyMs,
                  hasResponseHookChanges,
                  responseHookLayers,
                  originalStatusCode: hasResponseHookChanges ? statusCode : undefined,
                  originalStatusMessage: hasResponseHookChanges ? statusMessage : undefined,
                  originalHeaders: hasResponseHookChanges ? responseHeaders : undefined,
                  originalBodyBuffer,
                  originalContentType: hasResponseHookChanges ? originalContentType : undefined,
                  responseHooksExecuted: responsePrecheckResult.needsBuffer,
                });
                return;
              } catch (error) {
                if (!res.writableEnded) {
                  res.destroy(error as Error);
                }
                const bodyMs = Date.now() - responseStartTime;
                resolve({
                  statusCode: 502,
                  statusMessage: "Bad Gateway",
                  headers: { "content-type": "application/json" },
                  bodyBuffer: Buffer.alloc(0),
                  contentType: "application/json",
                  errorMessage: error instanceof Error ? error.message : String(error),
                  ttfbMs,
                  bodyMs,
                  responseHooksExecuted: false,
                });
                return;
              }
            }

            proxyRes.on("data", (chunk: Buffer) => {
              responseChunks.push(Buffer.from(chunk));
              totalReceivedBytes += chunk.length;

              const now = Date.now();
              if (dbRecordId !== null && now - lastProgressUpdate >= PROGRESS_THROTTLE_MS) {
                lastProgressUpdate = now;
                updateStreamingProgress(
                  dbRecordId,
                  totalReceivedBytes,
                  ttfbMs,
                  statusCode,
                  statusMessage,
                  responseHeaders as Record<string, string | string[]>,
                );
                dbNotifier.notify("update", "requests", dbRecordId);
              }
            });

            proxyRes.on("end", async () => {
              const bodyMs = Date.now() - responseStartTime;
              let bodyBuffer: Buffer<ArrayBufferLike> = Buffer.concat(responseChunks);
              let contentType = (responseHeaders["content-type"] as string) ?? null;

              // 保存原始响应数据（用于与 hooked 对比）
              const originalStatusCode = statusCode;
              const originalStatusMessage = statusMessage;
              const originalHeaders = { ...responseHeaders };
              const originalBodyBuffer = bodyBuffer;
              const originalContentType = contentType;
              let hasResponseHookChanges = false;
              let responseHookLayers: HookLayer[] | undefined;

              if (hooksExecutor?.hasResponseHooksFor(forwardHooksLoaded)) {
                try {
                  const hookExecResult = await hooksExecutor.executeResponseHooksWithLayers(
                    {
                      statusCode,
                      statusMessage,
                      headers: responseHeaders as Record<string, string | string[]>,
                      body: streamFromBuffer(bodyBuffer),
                      signal: abortSignal,
                      // 传递请求元数据给响应 hooks
                      requestMeta: {
                        method: hookedMethod,
                        url: hookedTargetUrl.href,
                        headers: hookedForwardHeaders as Record<string, string | string[]>,
                      },
                    },
                    (body) => body.length > 0 ? bufferToDataUrl(body, contentType) : null,
                    (headers) => (headers["content-type"] as string) ?? null,
                    forwardHooksLoaded,
                  );
                  const hookResult = hookExecResult.params;
                  hasResponseHookChanges = hookExecResult.hasChanges;
                  responseHookLayers = hookExecResult.layers.length > 0 ? hookExecResult.layers : undefined;

                  if (hasResponseHookChanges) {
                    statusCode = hookResult.statusCode;
                    statusMessage = hookResult.statusMessage;
                    responseHeaders = hookResult.headers as http.IncomingHttpHeaders;
                    bodyBuffer = await readStreamToBuffer(hookResult.body);
                  }
                  contentType = (responseHeaders["content-type"] as string) ?? contentType;
                } catch (err) {
                  console.error("[Hooks] Response hook error:", err);
                }
              }

              const cleanedHeaders = sanitizeResponseHeadersForBuffered(responseHeaders, bodyBuffer.length);

              resolve({
                statusCode,
                statusMessage,
                headers: cleanedHeaders,
                bodyBuffer,
                contentType,
                ttfbMs,
                bodyMs,
                // 原始响应数据（如果有 hook 变更）
                hasResponseHookChanges,
                responseHookLayers,
                originalStatusCode: hasResponseHookChanges ? originalStatusCode : undefined,
                originalStatusMessage: hasResponseHookChanges ? originalStatusMessage : undefined,
                originalHeaders: hasResponseHookChanges ? originalHeaders : undefined,
                originalBodyBuffer: hasResponseHookChanges ? originalBodyBuffer : undefined,
                originalContentType: hasResponseHookChanges ? originalContentType : undefined,
                responseHooksExecuted: true,
              });
            });

            // 响应流传输过程中出错（如上游中途断开），error 和 end 互斥，必须处理
            proxyRes.on("error", (error) => {
              const errorTtfb = Date.now() - attemptStart;
              const errorBody = Buffer.from(
                JSON.stringify({
                  error: "上游响应流错误",
                  message: error.message,
                }),
              );
              // 如果已经开始流式写回，则无法再发送一个 502 body，只能直接断开下游连接
              if (didStreamResponseToClient && !res.writableEnded) {
                res.destroy(error);
              }
              resolve({
                statusCode: 502,
                statusMessage: "Bad Gateway",
                headers: {
                  "content-type": "application/json",
                  "content-length": errorBody.length,
                },
                bodyBuffer: errorBody,
                contentType: "application/json",
                errorMessage: error.message,
                ttfbMs: errorTtfb,
                bodyMs: 0,
              });
            });
          },
        );

        const cleanup = () => {
          if (timeoutId) {
            clearTimeout(timeoutId);
            timeoutId = null;
          }
          abortSignal.removeEventListener("abort", handleAbort);
        };

        proxyReq.on("error", (error) => {
          cleanup();
          const errorTtfb = Date.now() - attemptStart;
          const errorBody = Buffer.from(
            JSON.stringify({
              error: "代理请求失败",
              message: error.message,
            }),
          );
          resolve({
            statusCode: 502,
            statusMessage: "Bad Gateway",
            headers: {
              "content-type": "application/json",
              "content-length": errorBody.length,
            },
            bodyBuffer: errorBody,
            contentType: "application/json",
            errorMessage: error.message,
            ttfbMs: errorTtfb,
            bodyMs: 0,
            responseHooksExecuted: false,
          });
        });

        // 监听 abort 信号，中断代理请求
        const handleAbort = () => {
          const abortReason = getAbortReasonFromSignal(abortSignal);
          proxyReq.destroy();
          proxyResRef?.destroy();
          // 如果已经开始写回给客户端，需要及时关闭下游连接，避免悬挂
          if (didStreamResponseToClient && !res.writableEnded) {
            res.destroy();
          }
          cleanup();
          reject(new ProxyRequestAbortedError(abortReason));
        };
        abortSignal.addEventListener("abort", handleAbort);

        // 如果在绑定 listener 之前就已触发 abort，确保立刻中断
        if (abortSignal.aborted) {
          handleAbort();
          return;
        }

        if (hookedRequestBody.length > 0) proxyReq.write(hookedRequestBody);
        proxyReq.end();
      }).catch((err) => {
        // 处理中断异常
        if (err instanceof ProxyRequestAbortedError) {
          let statusMessage: string;
          let errorMessage: string;
          let statusCode = 499;

          switch (err.abortReason) {
            case USER_ABORT:
              statusMessage = "User Aborted Request";
              errorMessage = "Request aborted by user";
              break;
            case TIMEOUT:
              statusMessage = "Gateway Timeout";
              errorMessage = "Request timed out";
              statusCode = 504;
              break;
            default:
              statusMessage = "Client Closed Request";
              errorMessage = "Client disconnected";
          }

          // 如果已经收到上游响应数据，保留它而不是返回空 buffer
          const hasCollectedResponse = collectedStatusCode !== null && collectedResponseChunks.length > 0;
          
          if (hasCollectedResponse) {
            const collectedBodyBuffer = Buffer.concat(collectedResponseChunks);
            const collectedContentType = (collectedResponseHeaders?.["content-type"] as string) ?? null;
            return {
              statusCode: collectedStatusCode!,
              statusMessage: collectedStatusMessage || statusMessage,
              headers: collectedResponseHeaders as http.OutgoingHttpHeaders,
              bodyBuffer: collectedBodyBuffer,
              contentType: collectedContentType,
              errorMessage,
              abortReason: err.abortReason,
              ttfbMs: collectedTtfbMs ?? (Date.now() - attemptStart),
              bodyMs: 0,
              responseHooksExecuted: false,
            };
          }

          return {
            statusCode,
            statusMessage,
            headers: {} as http.OutgoingHttpHeaders,
            bodyBuffer: Buffer.alloc(0),
            contentType: null,
            errorMessage,
            abortReason: err.abortReason,
            ttfbMs: Date.now() - attemptStart,
            bodyMs: 0,
            responseHooksExecuted: false,
          };
        }
        throw err;
      });

      const wasAborted = attemptResult.abortReason !== undefined;

      // 上报统计数据
      const isFailureStatus = attemptResult.statusCode >= 400 && attemptResult.statusCode <= 599;
      const success = !attemptResult.errorMessage && !isFailureStatus;

      if (!wasAborted) {
        forwardStatsStore.sendReport(forwardRule.id, startTime, attemptResult.ttfbMs, success);
      }

      finalResult = {
        ...attemptResult,
        forwardRule,
        requestMeta: {
          method: hookedMethod,
          url: hookedTargetUrl.href,
          headers: hookedForwardHeaders as Record<string, string | string[]>,
        },
      };

      // 保存当前请求的 forwardHooksLoaded，用于后续的响应处理
      forwardHooksLoadedForFinalResult = forwardHooksLoaded;

      if (wasAborted) {
        break;
      }

      if (!isFailureStatus) {
        break;
      }

      const hasMore = i < candidateAttempts.length - 1;
      if (!hasMore) break;
    }

    if (!finalResult || !finalResult.forwardRule || dbRecordId === null) {
      if (excludedProviders.length) {
        sendRoutingError();
        return;
      }
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "No available forward result" }));
      return;
    }

    if (
      hooksExecutor?.hasResponseHooksFor(forwardHooksLoadedForFinalResult) &&
      !didStreamResponseToClient &&
      !isClientDisconnected &&
      !finalResult.responseHooksExecuted
    ) {
      try {
        const responsePrecheckResult = await hooksExecutor.precheckResponse(
          {
            statusCode: finalResult.statusCode,
            statusMessage: finalResult.statusMessage,
            headers: finalResult.headers as Record<string, string | string[]>,
          },
          finalResult.requestMeta,
          forwardHooksLoadedForFinalResult,
        );

        if (responsePrecheckResult.needsBuffer) {
          const originalStatusCode = finalResult.statusCode;
          const originalStatusMessage = finalResult.statusMessage;
          const originalHeaders = { ...(finalResult.headers as http.IncomingHttpHeaders) };
          const originalBodyBuffer = finalResult.bodyBuffer;
          const originalContentType = finalResult.contentType;

          const hookExecResult = await hooksExecutor.executeResponseHooksWithLayers(
            {
              statusCode: finalResult.statusCode,
              statusMessage: finalResult.statusMessage,
              headers: finalResult.headers as Record<string, string | string[]>,
              body: streamFromBuffer(finalResult.bodyBuffer),
              requestMeta: finalResult.requestMeta,
            },
            (body) =>
              body.length > 0 ? bufferToDataUrl(body, finalResult.contentType ?? undefined) : null,
            (headers) => (headers["content-type"] as string) ?? null,
            forwardHooksLoadedForFinalResult,
          );

          finalResult.responseHooksExecuted = true;

          if (hookExecResult.hasChanges) {
            const hookResult = hookExecResult.params;
            const bodyBuffer = await readStreamToBuffer(hookResult.body);
            const headers = hookResult.headers as http.IncomingHttpHeaders;
            const contentType = (headers["content-type"] as string) ?? finalResult.contentType;

            finalResult.statusCode = hookResult.statusCode;
            finalResult.statusMessage = hookResult.statusMessage;
            finalResult.headers = sanitizeResponseHeadersForBuffered(headers, bodyBuffer.length);
            finalResult.bodyBuffer = bodyBuffer;
            finalResult.contentType = contentType;
            finalResult.hasResponseHookChanges = true;
            finalResult.responseHookLayers =
              hookExecResult.layers.length > 0 ? hookExecResult.layers : undefined;
            finalResult.originalStatusCode = originalStatusCode;
            finalResult.originalStatusMessage = originalStatusMessage;
            finalResult.originalHeaders = originalHeaders;
            finalResult.originalBodyBuffer = originalBodyBuffer;
            finalResult.originalContentType = originalContentType;
          }
        }
      } catch (err) {
        console.error("[Hooks] Buffered response hook error:", err);
      }
    }

    // 构建响应体 data URL
    const responseBodyDataUrl =
      finalResult.bodyBuffer.length > 0
        ? bufferToDataUrl(finalResult.bodyBuffer, finalResult.contentType ?? undefined)
        : null;

    // 如果有 response hook 变更，保存原始响应和 hooked 响应
    const originalResponseBodyDataUrl =
      finalResult.hasResponseHookChanges && finalResult.originalBodyBuffer
        ? finalResult.originalBodyBuffer.length > 0
          ? bufferToDataUrl(finalResult.originalBodyBuffer, finalResult.originalContentType ?? undefined)
          : null
        : null;

    const isRequestAborted = finalResult.abortReason !== undefined;
    updateProxyRequest(dbRecordId, {
      status: isRequestAborted ? "aborted" : finalResult.errorMessage ? "error" : "completed",
      abort_reason: isRequestAborted ? finalResult.abortReason! : null,
      client_aborted: isClientDisconnected && !isRequestAborted,
      error_message: finalResult.errorMessage ?? null,
      forward_name: finalResult.forwardRule.name,
      // 原始响应（如果有 hook 则是原始数据，否则就是最终数据）
      response: finalResult.hasResponseHookChanges
        ? {
            statusCode: finalResult.originalStatusCode!,
            statusMessage: finalResult.originalStatusMessage!,
            headers: finalResult.originalHeaders as Record<string, string | string[]>,
            bodyDataUrl: originalResponseBodyDataUrl,
            bodySize: finalResult.originalBodyBuffer?.length ?? 0,
            ttfbMs: finalResult.ttfbMs,
            bodyMs: finalResult.bodyMs,
            contentType: finalResult.originalContentType ?? null,
          }
        : {
            statusCode: finalResult.statusCode,
            statusMessage: finalResult.statusMessage,
            headers: finalResult.headers as Record<string, string | string[]>,
            bodyDataUrl: responseBodyDataUrl,
            bodySize: finalResult.bodyBuffer.length,
            ttfbMs: finalResult.ttfbMs,
            bodyMs: finalResult.bodyMs,
            contentType: finalResult.contentType ?? null,
          },
      // Hooked 响应（仅当有变更时）
      hookedResponse: finalResult.hasResponseHookChanges
        ? {
            statusCode: finalResult.statusCode,
            statusMessage: finalResult.statusMessage,
            headers: finalResult.headers as Record<string, string | string[]>,
            bodyDataUrl: responseBodyDataUrl,
            bodySize: finalResult.bodyBuffer.length,
            ttfbMs: finalResult.ttfbMs,
            bodyMs: finalResult.bodyMs,
            contentType: finalResult.contentType ?? null,
          }
        : undefined,
      // 将 hooked body 填充到 responseHookLayers 的最后一个 modified=true 的 layer
      responseHookLayers: (() => {
        const layers = finalResult.responseHookLayers;
        if (layers && responseBodyDataUrl && finalResult.hasResponseHookChanges) {
          for (let i = layers.length - 1; i >= 0; i--) {
            if (layers[i]!.modified) {
              layers[i]!.bodyDataUrl = responseBodyDataUrl;
              break;
            }
          }
        }
        return layers;
      })(),
    });
    dbNotifier.notify("update", "requests", dbRecordId);

    // 清理活跃请求 Map
    activeRequests.delete(dbRecordId);
    if (compactionConversationId) {
      const current = activeCompactions.get(compactionConversationId);
      if (current?.controller === abortController) {
        activeCompactions.delete(compactionConversationId);
      }
    }

    // 如果已经被中断，不再发送响应
    if (isClientDisconnected) {
      return;
    }

    // 如果上游响应已经在请求过程中被流式写回，则这里不再重复发送
    if (didStreamResponseToClient) {
      return;
    }

    res.writeHead(finalResult.statusCode, finalResult.statusMessage, finalResult.headers);
    res.end(finalResult.bodyBuffer);
  });

  server.on("upgrade", (req, socket, head) => {
    const protocol = req.headers["x-forwarded-proto"] || "http";
    const requestUrl = new URL(
      req.url || "/",
      `${protocol}://${req.headers.host || `localhost:${PROXY_PORT}`}`,
    );

    const matched = matchForwardRule("GET", requestUrl.pathname);
    if (!matched) {
      socket.write("HTTP/1.1 500 Internal Server Error\r\n\r\n");
      socket.destroy();
      return;
    }

    const targetUrl = buildTargetUrl(matched.rule, requestUrl);

    if (forwards.some((rule) =>
      rule.enabled && rule.name === matched.rule.name && hasProviderRouting(rule),
    )) {
      const body = JSON.stringify({
        error: {
          code: "websocket_model_routing_not_supported",
          message: "WebSocket model routing is not supported for groups with model, mapping or API restrictions; use HTTP/SSE",
        },
      });
      socket.end(`HTTP/1.1 422 Unprocessable Content\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`);
      return;
    }

    handleWebSocketProxy(req, socket, head, targetUrl, INSTANCE_NAME, matched.rule.name, matched.rule.id);
  });

  server.on("error", (error) => {
    console.error("服务器错误:", error);
    const resp: WorkerResponse = {
      type: "server-error",
      error: String(error),
      code: (error as NodeJS.ErrnoException).code,
      stack: error instanceof Error ? error.stack : undefined,
      port: Number(PROXY_PORT),
    };
    parentPort?.postMessage(resp);
  });

  dbNotifier.init();
  forwardStatsStore.init();

  // 注册 server 到 globalThis，以便 shutdown 消息处理可以访问
  globalThis.__proxyServer = server;

  server.listen(PROXY_PORT, () => {
    console.log(`Proxy running on http://localhost:${PROXY_PORT} (instance: ${INSTANCE_NAME})`);
  });

  // 优雅关闭：当 Worker 被 terminate 时，关闭 server 并释放端口
  process.on("SIGTERM", () => {
    log.info(`[Shutdown] Received SIGTERM, closing server...`);
    server.close(() => {
      log.info(`[Shutdown] Server closed`);
      process.exit(0);
    });
  });

  process.on("SIGINT", () => {
    log.info(`[Shutdown] Received SIGINT, closing server...`);
    server.close(() => {
      log.info(`[Shutdown] Server closed`);
      process.exit(0);
    });
  });
}
