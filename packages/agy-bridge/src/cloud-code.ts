import crypto from "node:crypto";
import type { AwsomConfig } from "@awsom/core";
import { AntigravityAuth } from "./auth.js";

// ---------------------------------------------------------------------------
// Types — reverse-engineered from the Antigravity CLI (`agy` binary, logs,
// and live captures). See docs/protocols/cloud-code-v1internal.md.
// ---------------------------------------------------------------------------

/** v1internal request envelope wrapping a stock Gemini GenerateContentRequest. */
export interface V1InternalEnvelope {
  model: string;
  project?: string;
  requestId: string;
  requestType?: "agent" | string;
  userAgent?: string;
  request: GeminiGenerateContentRequest;
}

export interface GeminiGenerateContentRequest {
  contents: GeminiContent[];
  systemInstruction?: { parts: Array<{ text: string }> };
  tools?: Array<{ functionDeclarations: GeminiFunctionDeclaration[] }>;
  generationConfig?: {
    temperature?: number;
    maxOutputTokens?: number;
    topP?: number;
    [k: string]: unknown;
  };
}

export interface GeminiContent {
  role: "user" | "model";
  parts: GeminiPart[];
}

export type GeminiPart =
  | { text: string }
  | { thought?: boolean; text?: string }
  | { thoughtSignature?: string }
  | { functionCall: { name: string; args?: Record<string, unknown> } }
  | { functionResponse: { name: string; response: Record<string, unknown> } };

export interface GeminiFunctionDeclaration {
  name: string;
  description?: string;
  parameters?: Record<string, unknown>;
}

/** One SSE frame: `data: {"response": {…Gemini response…}, "traceId": …}`. */
export interface V1InternalFrame {
  response?: GeminiGenerateContentResponse;
  traceId?: string;
  [k: string]: unknown;
}

export interface GeminiGenerateContentResponse {
  candidates?: Array<{
    content?: { role?: string; parts?: GeminiPart[] };
    finishReason?: string;
    index?: number;
  }>;
  usageMetadata?: {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
    totalTokenCount?: number;
    thoughtsTokenCount?: number;
    cachedContentTokenCount?: number;
  };
  modelVersion?: string;
  responseId?: string;
  error?: { code?: number; message?: string; status?: string };
}

/** `v1internal:fetchAvailableModels` catalog (verified live, 2026-12-07). */
export interface CloudCodeModelCatalog {
  models: Record<
    string,
    {
      displayName?: string;
      supportsImages?: boolean;
      supportsThinking?: boolean;
      recommended?: boolean;
      maxTokens?: number;
      maxOutputTokens?: number;
      quotaInfo?: { remainingFraction?: number; resetTime?: string };
      model?: string;
      apiProvider?: string;
    }
  >;
  defaultAgentModelId?: string;
  groupedModels?: Record<string, { displayName?: string }>;
  commandModelIds?: string[];
  tieredModelIds?: Record<string, string[]>;
}

/** `v1internal:loadCodeAssist` (verified live). */
export interface CloudCodeAccount {
  cloudaicompanionProject?: string;
  tier?: { id?: string; name?: string; description?: string };
}

/** `v1internal:retrieveUserQuotaSummary` (verified live). */
export interface CloudCodeQuotaSummary {
  groups?: Array<{
    displayName?: string;
    description?: string;
    buckets?: Array<{
      bucketId?: string;
      displayName?: string;
      window?: string;
      remainingFraction?: number;
    }>;
  }>;
}

export class CloudCodeApiError extends Error {
  constructor(
    readonly status: number,
    readonly method: string,
    readonly bodyText: string
  ) {
    super(
      `Cloud Code ${method} failed (HTTP ${status}): ${bodyText.slice(0, 300) || "(no body)"}`
    );
    this.name = "CloudCodeApiError";
  }
}

const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504]);
const MAX_ATTEMPTS_PER_BASE = 3;

export interface StreamCallbacks {
  onTextDelta?: (delta: string) => void;
  onThoughtDelta?: (delta: string) => void;
  onFunctionCall?: (call: { name: string; args?: Record<string, unknown> }) => void;
  onUsage?: (usage: {
    promptTokens: number;
    outputTokens: number;
    thinkingTokens: number;
    cacheReadTokens: number;
  }) => void;
}

export interface DirectTurnResult {
  text: string;
  functionCalls: Array<{ name: string; args?: Record<string, unknown> }>;
  finishReason?: string;
  usage: {
    promptTokens: number;
    outputTokens: number;
    thinkingTokens: number;
    cacheReadTokens: number;
  };
  raw: V1InternalFrame[];
}

/**
 * Native client for Google's Cloud Code `v1internal` plane — the same Gemini
 * endpoints the Antigravity CLI uses — authenticated with the `agy` OAuth
 * token. No `agy` subprocess involved.
 */
export class CloudCodeClient {
  readonly auth: AntigravityAuth;
  private readonly catalogCache = new Map<string, { at: number; catalog: CloudCodeModelCatalog }>();

  constructor(
    private readonly config: AwsomConfig,
    auth?: AntigravityAuth
  ) {
    this.auth = auth ?? new AntigravityAuth({ config });
  }

  /** Base for chat/catalog traffic (consumer accounts default to the daily channel). */
  get chatBase(): string {
    return this.config.architect.baseUrl.replace(/\/$/, "");
  }

  /** Prod base; used for loadCodeAssist and as chat failover. */
  get fallbackBase(): string {
    return this.config.architect.baseUrlFallback.replace(/\/$/, "");
  }

  private headers(accessToken: string): Record<string, string> {
    return {
      authorization: `Bearer ${accessToken}`,
      "content-type": "application/json",
      accept: "application/json",
      // Upstream 403s (PERMISSION_DENIED) unless the UA contains "antigravity".
      "user-agent": this.config.architect.userAgent,
    };
  }

  private async post(
    base: string,
    method: string,
    body: unknown,
    options: { sse?: boolean; signal?: AbortSignal } = {}
  ): Promise<Response> {
    const accessToken = await this.auth.getAccessToken();
    const headers = this.headers(accessToken);
    if (options.sse) headers.accept = "text/event-stream";
    return this.fetchWithRetry(base, method, headers, body, options.signal);
  }

  private async fetchWithRetry(
    base: string,
    method: string,
    headers: Record<string, string>,
    body: unknown,
    signal?: AbortSignal
  ): Promise<Response> {
    let lastError: unknown = null;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS_PER_BASE; attempt++) {
      try {
        const res = await fetch(`${base}/v1internal:${method}`, {
          method: "POST",
          headers,
          body: JSON.stringify(body ?? {}),
          signal,
        });
        if (res.ok || !RETRYABLE_STATUS.has(res.status)) return res;
        lastError = new CloudCodeApiError(res.status, method, await res.text().catch(() => ""));
        if (attempt < MAX_ATTEMPTS_PER_BASE) {
          const retryAfter = Number(res.headers.get("retry-after"));
          const waitMs = Number.isFinite(retryAfter) && retryAfter > 0
            ? Math.min(retryAfter * 1000, 10_000)
            : Math.min(500 * 2 ** (attempt - 1), 8_000);
          await new Promise((r) => setTimeout(r, waitMs));
        }
      } catch (err) {
        lastError = err;
        if (signal?.aborted) throw err;
        if (attempt < MAX_ATTEMPTS_PER_BASE) {
          await new Promise((r) => setTimeout(r, Math.min(500 * 2 ** (attempt - 1), 8_000)));
        }
      }
    }
    throw lastError instanceof Error ? lastError : new Error(`Cloud Code ${method} failed`);
  }

  /** `loadCodeAssist` — project + tier discovery (always on the prod base). */
  async loadCodeAssist(signal?: AbortSignal): Promise<CloudCodeAccount> {
    const res = await this.post(this.fallbackBase, "loadCodeAssist", {}, { signal });
    if (!res.ok) throw new CloudCodeApiError(res.status, "loadCodeAssist", await res.text());
    return (await res.json()) as CloudCodeAccount;
  }

  /**
   * Resolves the Cloud Code project for the envelope: explicit config wins,
   * otherwise discovered via `loadCodeAssist` and cached for the process.
   */
  private projectCache: string | null | undefined;
  async resolveProject(signal?: AbortSignal): Promise<string | undefined> {
    if (this.config.architect.project) return this.config.architect.project;
    if (this.projectCache !== undefined) return this.projectCache ?? undefined;
    try {
      const account = await this.loadCodeAssist(signal);
      this.projectCache = account.cloudaicompanionProject ?? "aicode-consumers";
    } catch {
      this.projectCache = null; // fall back to omitting the field
    }
    return this.projectCache ?? undefined;
  }

  /** Uses the account default when the configured model is absent from the catalog. */
  async resolveModel(requested: string): Promise<string> {
    try {
      const catalog = await this.fetchAvailableModels();
      if (catalog.models?.[requested]) return requested;
      if (
        requested === this.config.architect.model &&
        catalog.defaultAgentModelId &&
        catalog.models?.[catalog.defaultAgentModelId]
      ) {
        return catalog.defaultAgentModelId;
      }
    } catch {
      // Inference will return the upstream model/auth error if discovery is unavailable.
    }
    return requested;
  }

  /** `fetchAvailableModels` — model catalog + per-model quota (TTL-cached). */
  async fetchAvailableModels(options: { force?: boolean; signal?: AbortSignal } = {}): Promise<CloudCodeModelCatalog> {
    const key = this.chatBase;
    const cached = this.catalogCache.get(key);
    if (!options.force && cached && Date.now() - cached.at < this.config.architect.catalogTtlMs) {
      return cached.catalog;
    }
    const res = await this.post(this.chatBase, "fetchAvailableModels", {}, { signal: options.signal });
    if (!res.ok) throw new CloudCodeApiError(res.status, "fetchAvailableModels", await res.text());
    const catalog = (await res.json()) as CloudCodeModelCatalog;
    this.catalogCache.set(key, { at: Date.now(), catalog });
    return catalog;
  }

  /** `retrieveUserQuotaSummary` — grouped weekly / 5-hour quota windows. */
  async retrieveUserQuotaSummary(signal?: AbortSignal): Promise<CloudCodeQuotaSummary> {
    const res = await this.post(this.chatBase, "retrieveUserQuotaSummary", {}, { signal });
    if (!res.ok) throw new CloudCodeApiError(res.status, "retrieveUserQuotaSummary", await res.text());
    return (await res.json()) as CloudCodeQuotaSummary;
  }

  /**
   * `streamGenerateContent?alt=sse` — streams parsed SSE frames. Retries /
   * fails over between the daily and prod bases until the first frame arrives;
   * once streaming has begun the stream is passed through untouched.
   */
  async *streamGenerateContent(params: {
    model: string;
    contents: GeminiContent[];
    systemInstruction?: { parts: Array<{ text: string }> };
    tools?: Array<{ functionDeclarations: GeminiFunctionDeclaration[] }>;
    generationConfig?: GeminiGenerateContentRequest["generationConfig"];
    signal?: AbortSignal;
  }): AsyncGenerator<V1InternalFrame> {
    const project = await this.resolveProject(params.signal);
    const envelope: V1InternalEnvelope = {
      model: params.model,
      project,
      requestId: `awsom-${crypto.randomBytes(8).toString("hex")}`,
      requestType: "agent",
      userAgent: this.config.architect.userAgent,
      request: {
        contents: params.contents,
        ...(params.systemInstruction ? { systemInstruction: params.systemInstruction } : {}),
        ...(params.tools && params.tools.length > 0 ? { tools: params.tools } : {}),
        ...(params.generationConfig ? { generationConfig: params.generationConfig } : {}),
      },
    };

    let started = false;
    let lastError: unknown = null;
    for (const base of [this.chatBase, this.fallbackBase]) {
      try {
        for await (const frame of this.openSseStream(base, envelope, params.signal)) {
          if (!started) started = true;
          yield frame;
        }
        if (started) return;
      } catch (err) {
        if (started) throw err; // mid-stream: nothing we can safely retry
        if (params.signal?.aborted) throw err;
        lastError = err;
        this.auth.invalidate();
      }
    }
    throw lastError instanceof Error ? lastError : new Error("streamGenerateContent failed on all bases");
  }

  private async *openSseStream(
    base: string,
    envelope: V1InternalEnvelope,
    signal?: AbortSignal
  ): AsyncGenerator<V1InternalFrame> {
    const accessToken = await this.auth.getAccessToken();
    const headers = this.headers(accessToken);
    headers.accept = "text/event-stream";
    let res: Response;
    try {
      res = await this.fetchWithRetry(base, "streamGenerateContent?alt=sse", headers, envelope, signal);
    } catch (err) {
      throw err;
    }
    if (!res.ok || !res.body) {
      throw new CloudCodeApiError(res.status, "streamGenerateContent", await res.text().catch(() => ""));
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let idx: number;
        while ((idx = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, idx).replace(/\r$/, "");
          buffer = buffer.slice(idx + 1);
          if (!line.startsWith("data:")) continue;
          const payload = line.slice(5).trim();
          if (!payload) continue;
          try {
            yield JSON.parse(payload) as V1InternalFrame;
          } catch {
            // ignore malformed keepalive frames
          }
        }
      }
      const tail = buffer.trim();
      if (tail.startsWith("data:")) {
        const payload = tail.slice(5).trim();
        if (payload) {
          try {
            yield JSON.parse(payload) as V1InternalFrame;
          } catch {
            // ignore
          }
        }
      }
    } finally {
      reader.releaseLock();
      try {
        await res.body.cancel();
      } catch {
        // ignore
      }
    }
  }

  /** Convenience: consume a full stream into a DirectTurnResult. */
  async generateContent(params: {
    model: string;
    contents: GeminiContent[];
    systemInstruction?: { parts: Array<{ text: string }> };
    tools?: Array<{ functionDeclarations: GeminiFunctionDeclaration[] }>;
    generationConfig?: GeminiGenerateContentRequest["generationConfig"];
    signal?: AbortSignal;
  }): Promise<DirectTurnResult> {
    let text = "";
    const functionCalls: DirectTurnResult["functionCalls"] = [];
    let finishReason: string | undefined;
    const usage = { promptTokens: 0, outputTokens: 0, thinkingTokens: 0, cacheReadTokens: 0 };
    const raw: V1InternalFrame[] = [];

    for await (const frame of this.streamGenerateContent(params)) {
      raw.push(frame);
      const resp = frame.response;
      if (!resp) continue;
      const candidate = resp.candidates?.[0];
      if (candidate?.finishReason) finishReason = candidate.finishReason;
      const u = resp.usageMetadata;
      if (u) {
        usage.promptTokens = Math.max(usage.promptTokens, u.promptTokenCount ?? 0);
        usage.outputTokens = Math.max(usage.outputTokens, u.candidatesTokenCount ?? 0);
        usage.thinkingTokens = Math.max(usage.thinkingTokens, u.thoughtsTokenCount ?? 0);
        usage.cacheReadTokens = Math.max(usage.cacheReadTokens, u.cachedContentTokenCount ?? 0);
      }
      for (const part of candidate?.content?.parts ?? []) {
        if ("functionCall" in part && part.functionCall) {
          functionCalls.push(part.functionCall);
        } else if ("text" in part && typeof part.text === "string") {
          if ((part as { thought?: boolean }).thought) continue;
          text += part.text;
        }
      }
    }

    return { text, functionCalls, finishReason, usage, raw };
  }
}
