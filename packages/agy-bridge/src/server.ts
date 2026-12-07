import crypto from "node:crypto";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import {
  SessionStore,
  WorktreeManager,
  loadConfig,
  type AwsomConfig,
} from "@awsom/core";
import { AgyProcessPool, type AgyTurnResult } from "./agy-pool.js";
import { DirectArchitectPool } from "./direct-pool.js";
import { buildArchitectPromptWithSyncDelta, type OpenAIMessage as LegacyOpenAIMessage } from "./sync-delta.js";
import type { OpenAIChatRequest } from "./translate.js";

const DEFAULT_ADVERTISED_MODELS = [
  "gemini-4-neon-high",
  "gemini-4-neon-xhigh",
  "gemini-4-neon-medium",
  "gemini-4-neon-low",
  "gemini-4-carbon-high",
  "gemini-4-carbon-medium",
  "gemini-4-hydrogen-high",
];

function readJsonBody<T>(req: IncomingMessage): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("error", reject);
    req.on("end", () => {
      try {
        const raw = Buffer.concat(chunks).toString("utf8");
        resolve((raw ? JSON.parse(raw) : {}) as T);
      } catch (err) {
        reject(new Error(`Invalid JSON request body: ${err instanceof Error ? err.message : String(err)}`));
      }
    });
  });
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(body),
  });
  res.end(body);
}

function writeSseChunk(res: ServerResponse, payload: unknown): void {
  if (res.writableEnded || res.destroyed) return;
  res.write(`data: ${JSON.stringify(payload)}\n\n`);
}

function normalizeModelId(requested: string | undefined, defaultModel: string): string {
  if (!requested) return defaultModel;
  return requested.replace(/^antigravity\//, "");
}

function deriveSessionId(req: IncomingMessage, cwd: string): string {
  const header = req.headers["x-opencode-session-id"];
  if (typeof header === "string" && header.trim().length > 0) {
    return header.trim();
  }
  return `default-${crypto.createHash("sha256").update(cwd).digest("hex").slice(0, 12)}`;
}

export interface BridgeServerOptions {
  config?: AwsomConfig;
  sessionStore?: SessionStore;
  worktrees?: WorktreeManager;
  defaultCwd?: string;
  /** Test seam for the native Cloud Code backend. */
  directPool?: DirectArchitectPool;
}

export class AgyBridgeServer {
  readonly config: AwsomConfig;
  readonly sessionStore: SessionStore;
  readonly worktrees: WorktreeManager;
  readonly pool: AgyProcessPool | DirectArchitectPool;
  private readonly defaultCwd: string;
  private server: http.Server | null = null;
  private actualPort = 0;

  constructor(options: BridgeServerOptions = {}) {
    this.defaultCwd = options.defaultCwd ?? process.cwd();
    this.config = options.config ?? loadConfig({ cwd: this.defaultCwd });
    this.sessionStore = options.sessionStore ?? new SessionStore();
    this.worktrees = options.worktrees ?? new WorktreeManager(this.config);
    this.pool =
      this.config.architect.backend === "direct"
        ? options.directPool ?? new DirectArchitectPool(this.config, this.sessionStore)
        : new AgyProcessPool(this.config, this.sessionStore);
  }

  get port(): number {
    return this.actualPort;
  }

  get baseURL(): string {
    return `http://${this.config.architect.bridgeHost}:${this.actualPort}`;
  }

  async start(portOverride?: number): Promise<{ host: string; port: number }> {
    const host = this.config.architect.bridgeHost;
    const port = portOverride ?? this.config.architect.bridgePort;

    this.server = http.createServer((req, res) => {
      void this.handleRequest(req, res).catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        if (!res.headersSent) {
          sendJson(res, 500, { error: { message: msg, type: "bridge_error" } });
        } else {
          try {
            res.end();
          } catch {
            // ignore
          }
        }
      });
    });

    await new Promise<void>((resolve, reject) => {
      this.server!.once("error", reject);
      this.server!.listen(port, host, () => {
        const addr = this.server!.address();
        if (addr && typeof addr === "object") {
          this.actualPort = addr.port;
        } else {
          this.actualPort = port;
        }
        resolve();
      });
    });

    return { host, port: this.actualPort };
  }

  async stop(): Promise<void> {
    this.pool.shutdown();
    if (!this.server) return;
    await new Promise<void>((resolve) => {
      this.server!.close(() => resolve());
    });
    this.server = null;
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url || "/", `http://${req.headers.host || "127.0.0.1"}`);
    const pathname = url.pathname;

    if (req.method === "GET" && pathname === "/health") {
      sendJson(res, 200, {
        ok: true,
        pid: process.pid,
        version: "0.1.0",
        backend: this.config.architect.backend,
        activeWorkers: this.pool.activeCount(),
        architectModel: this.config.architect.model,
        effort: this.config.architect.effort,
      });
      return;
    }

    if (req.method === "GET" && (pathname === "/v1/models" || pathname === "/models")) {
      let modelIds = Array.from(new Set([this.config.architect.model, ...DEFAULT_ADVERTISED_MODELS]));
      let defaultModelId: string | undefined;
      const metadata = new Map<string, { displayName?: string; maxTokens?: number; maxOutputTokens?: number }>();
      if (this.pool instanceof DirectArchitectPool) {
        try {
          const catalog = await this.pool.client.fetchAvailableModels({
            signal: AbortSignal.timeout(15_000),
          });
          modelIds = Array.from(new Set([this.config.architect.model, ...Object.keys(catalog.models ?? {})]));
          defaultModelId = catalog.defaultAgentModelId;
          for (const [id, model] of Object.entries(catalog.models ?? {})) {
            metadata.set(id, {
              displayName: model.displayName,
              maxTokens: model.maxTokens,
              maxOutputTokens: model.maxOutputTokens,
            });
          }
        } catch {
          // Keep the bridge usable while catalog auth/network recovers.
        }
      }
      sendJson(res, 200, {
        object: "list",
        ...(defaultModelId ? { default_model: defaultModelId } : {}),
        data: modelIds.map((id) => ({
          id,
          object: "model",
          created: Math.floor(Date.now() / 1000),
          owned_by: "antigravity",
          ...(metadata.get(id)?.displayName ? { display_name: metadata.get(id)!.displayName } : {}),
          ...(metadata.get(id)?.maxTokens ? { context_length: metadata.get(id)!.maxTokens } : {}),
        })),
      });
      return;
    }

    if (req.method === "GET" && pathname === "/v1/quota") {
      if (!(this.pool instanceof DirectArchitectPool)) {
        sendJson(res, 400, {
          error: { message: "Quota is only available with architect.backend=direct", type: "invalid_request" },
        });
        return;
      }
      try {
        const [account, catalog, summary] = await Promise.all([
          this.pool.client.loadCodeAssist(AbortSignal.timeout(20_000)),
          this.pool.client.fetchAvailableModels({ signal: AbortSignal.timeout(20_000) }),
          this.pool.client.retrieveUserQuotaSummary(AbortSignal.timeout(20_000)),
        ]);
        const models = Object.fromEntries(
          Object.entries(catalog.models ?? {}).map(([id, model]) => [
            id,
            {
              displayName: model.displayName,
              remainingFraction: model.quotaInfo?.remainingFraction,
              resetTime: model.quotaInfo?.resetTime,
            },
          ])
        );
        sendJson(res, 200, {
          object: "awsom.quota",
          email: this.pool.client.auth.getAccountEmail(),
          project: account.cloudaicompanionProject,
          tier: account.tier?.name ?? account.tier?.id,
          defaultAgentModelId: catalog.defaultAgentModelId,
          models,
          groups: summary.groups ?? [],
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        sendJson(res, 502, { error: { message, type: "cloud_code_error" } });
      }
      return;
    }

    if (req.method === "GET" && pathname === "/awsom/status") {
      const cwd = url.searchParams.get("cwd") || this.defaultCwd;
      sendJson(res, 200, {
        ok: true,
        backend: this.config.architect.backend,
        activeWorkers: this.pool.activeCount(),
        sessions: this.sessionStore.list(),
        worktrees: this.worktrees.listTasks(cwd),
        config: {
          architectModel: this.config.architect.model,
          effort: this.config.architect.effort,
          exploreModel: this.config.workers.exploreModel,
          coderModel: this.config.workers.coderModel,
        },
      });
      return;
    }

    if (req.method === "POST" && (pathname === "/v1/chat/completions" || pathname === "/chat/completions")) {
      await this.handleChatCompletions(req, res);
      return;
    }

    if (req.method === "POST" && pathname === "/awsom/consult") {
      await this.handleConsult(req, res);
      return;
    }

    if (req.method === "POST" && pathname === "/awsom/review") {
      await this.handleReview(req, res);
      return;
    }

    sendJson(res, 404, { error: { message: `Route not found: ${req.method} ${pathname}`, type: "not_found" } });
  }

  private async handleChatCompletions(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readJsonBody<OpenAIChatRequest & { effort?: string }>(req);

    const cwdHeader = req.headers["x-opencode-directory"];
    const cwd = typeof cwdHeader === "string" && cwdHeader.trim() ? cwdHeader.trim() : this.defaultCwd;
    const ocSessionId = deriveSessionId(req, cwd);
    const model = normalizeModelId(body.model, this.config.architect.model);

    if (this.pool instanceof DirectArchitectPool) {
      await this.handleDirectChatCompletions(body, res, { cwd, ocSessionId, model });
      return;
    }

    const messages = (Array.isArray(body.messages) ? body.messages : []) as LegacyOpenAIMessage[];
    const workspace = this.worktrees.getWorkingTreeFingerprint(cwd);
    const sessionRecord = this.sessionStore.get(ocSessionId);

    const { promptToSend, nonSystemCount } = buildArchitectPromptWithSyncDelta({
      messages,
      sessionRecord,
      workspace,
    });

    if (!promptToSend) {
      sendJson(res, 400, { error: { message: "No user message found in messages[]", type: "invalid_request" } });
      return;
    }

    const completionId = `chatcmpl-${crypto.randomBytes(10).toString("hex")}`;
    const created = Math.floor(Date.now() / 1000);

    if (body.stream) {
      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });

      // Emit initial assistant role chunk per OpenAI SSE convention.
      writeSseChunk(res, {
        id: completionId,
        object: "chat.completion.chunk",
        created,
        model,
        choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }],
      });

      const heartbeat = setInterval(() => {
        if (!res.writableEnded && !res.destroyed) {
          res.write(": keepalive\n\n");
        }
      }, 20_000);
      heartbeat.unref();
      res.once("close", () => clearInterval(heartbeat));

      try {
        const result = await this.pool.sendTurn({
          ocSessionId,
          cwd,
          prompt: promptToSend,
          model,
          effort: body.effort,
          syncedMessageCount: nonSystemCount,
          syncedHeadSha: workspace.headSha,
          syncedDiffHash: workspace.diffHash,
          callbacks: {
            onTextDelta: (delta) => {
              writeSseChunk(res, {
                id: completionId,
                object: "chat.completion.chunk",
                created,
                model,
                choices: [{ index: 0, delta: { content: delta }, finish_reason: null }],
              });
            },
            onToolActivity: (info) => {
              if (info.state === "ACTIVE") {
                writeSseChunk(res, {
                  id: completionId,
                  object: "chat.completion.chunk",
                  created,
                  model,
                  choices: [
                    {
                      index: 0,
                      delta: { reasoning_content: `[Architect -> ${info.name}]\n` },
                      finish_reason: null,
                    },
                  ],
                });
              }
            },
          },
        });

        writeSseChunk(res, {
          id: completionId,
          object: "chat.completion.chunk",
          created,
          model,
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
          usage: {
            prompt_tokens: result.usageDelta.inputTokens,
            completion_tokens: result.usageDelta.outputTokens,
            total_tokens: result.usageDelta.inputTokens + result.usageDelta.outputTokens,
          },
        });
        if (!res.writableEnded && !res.destroyed) {
          res.write("data: [DONE]\n\n");
          res.end();
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        writeSseChunk(res, {
          id: completionId,
          object: "chat.completion.chunk",
          created,
          model,
          choices: [
            {
              index: 0,
              delta: { content: `\n\n[awsom-agy-bridge error: ${msg}]` },
              finish_reason: "stop",
            },
          ],
        });
        if (!res.writableEnded && !res.destroyed) {
          res.write("data: [DONE]\n\n");
          res.end();
        }
      } finally {
        clearInterval(heartbeat);
      }
      return;
    }

    // Non-streaming JSON response.
    const result = await this.pool.sendTurn({
      ocSessionId,
      cwd,
      prompt: promptToSend,
      model,
      effort: body.effort,
      syncedMessageCount: nonSystemCount,
      syncedHeadSha: workspace.headSha,
      syncedDiffHash: workspace.diffHash,
    });

    sendJson(res, 200, {
      id: completionId,
      object: "chat.completion",
      created,
      model,
      choices: [
        {
          index: 0,
          message: { role: "assistant", content: result.response },
          finish_reason: "stop",
        },
      ],
      usage: {
        prompt_tokens: result.usageDelta.inputTokens,
        completion_tokens: result.usageDelta.outputTokens,
        total_tokens: result.usageDelta.inputTokens + result.usageDelta.outputTokens,
      },
    });
  }

  private async handleDirectChatCompletions(
    body: OpenAIChatRequest,
    res: ServerResponse,
    context: { cwd: string; ocSessionId: string; model: string }
  ): Promise<void> {
    const messages = Array.isArray(body.messages) ? body.messages : [];
    if (messages.length === 0) {
      sendJson(res, 400, { error: { message: "messages[] is required", type: "invalid_request" } });
      return;
    }
    const pool = this.pool;
    if (!(pool instanceof DirectArchitectPool)) return;
    if (!body.stream) {
      const result = await pool.chat({
        ocSessionId: context.ocSessionId,
        cwd: context.cwd,
        request: { ...body, model: context.model },
      });
      sendJson(res, 200, result.completionBody);
      return;
    }

    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
      connection: "keep-alive",
    });

    const heartbeat = setInterval(() => {
      if (!res.writableEnded && !res.destroyed) res.write(": keepalive\n\n");
    }, 20_000);
    heartbeat.unref();
    try {
      await pool.chat({
        ocSessionId: context.ocSessionId,
        cwd: context.cwd,
        request: { ...body, model: context.model },
        onChunk: (chunk) => writeSseChunk(res, chunk),
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      writeSseChunk(res, { error: { message, type: "cloud_code_error" } });
    } finally {
      clearInterval(heartbeat);
      if (!res.writableEnded && !res.destroyed) {
        // OpenAI SSE convention: terminate the stream with the [DONE] sentinel
        // (mirrors the legacy agy backend path above).
        res.write("data: [DONE]\n\n");
        res.end();
      }
    }
  }

  private async handleConsult(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readJsonBody<{
      sessionId?: string;
      cwd?: string;
      question?: string;
      context?: string;
    }>(req);

    if (!body.question?.trim()) {
      sendJson(res, 400, { error: "question is required" });
      return;
    }
    const cwd = body.cwd || this.defaultCwd;
    const ocSessionId = body.sessionId || deriveSessionId(req, cwd);
    const workspace = this.worktrees.getWorkingTreeFingerprint(cwd);

    const prompt = [
      "[Builder -> Architect Consultation]",
      body.context ? `Context:\n${body.context}` : "",
      `Question:\n${body.question}`,
      "Respond concisely with actionable architectural guidance.",
    ]
      .filter(Boolean)
      .join("\n\n");

    const result = await this.pool.sendTurn({
      ocSessionId,
      cwd,
      prompt,
      syncedHeadSha: workspace.headSha,
      syncedDiffHash: workspace.diffHash,
    });

    sendJson(res, 200, {
      conversationId: result.conversationId,
      response: result.response,
      usageDelta: result.usageDelta,
    });
  }

  private async handleReview(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readJsonBody<{
      sessionId?: string;
      cwd?: string;
      ref?: string;
      focus?: string;
    }>(req);

    const cwd = body.cwd || this.defaultCwd;
    const ocSessionId = body.sessionId || deriveSessionId(req, cwd);
    const diff = this.worktrees.getWorkspaceDiff(cwd, body.ref);
    const workspace = this.worktrees.getWorkingTreeFingerprint(cwd);

    if (diff.files_changed.length === 0 && !diff.diff) {
      sendJson(res, 200, {
        response: "No working-tree changes found to review.",
        filesChanged: [],
      });
      return;
    }

    const prompt = [
      "[Builder -> Architect Diff Review]",
      body.focus ? `Focus: ${body.focus}` : "",
      `Changed files (${diff.files_changed.length}): ${diff.files_changed.join(", ")}`,
      diff.diff_stat ? `Diff stat:\n${diff.diff_stat}` : "",
      "Diff:",
      "```diff",
      diff.diff,
      "```",
      "Review for bugs, edge cases, regressions, and architectural alignment. Return APPROVE or REQUEST_CHANGES with a concise prioritized list.",
    ]
      .filter(Boolean)
      .join("\n\n");

    const result = await this.pool.sendTurn({
      ocSessionId,
      cwd,
      prompt,
      syncedHeadSha: workspace.headSha,
      syncedDiffHash: workspace.diffHash,
    });

    sendJson(res, 200, {
      conversationId: result.conversationId,
      filesChanged: diff.files_changed,
      response: result.response,
      usageDelta: result.usageDelta,
    });
  }
}
