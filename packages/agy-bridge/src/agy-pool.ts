import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import readline from "node:readline";
import {
  SessionStore,
  type AwsomConfig,
  type UsageCounters,
} from "@awsom/core";
import {
  ARCHITECT_PREAMBLE,
  buildAgySessionSettings,
  diffUsage,
  normalizeAgyUsage,
  parseAgyEventLine,
  type AgyStreamEvent,
} from "./agy-stream.js";

export interface AgyTurnCallbacks {
  onTextDelta?: (delta: string) => void;
  onToolActivity?: (info: { name: string; state: string; detail?: string }) => void;
}

export interface AgyTurnResult {
  conversationId?: string;
  response: string;
  status: string;
  usageDelta: UsageCounters;
  cumulativeUsage: UsageCounters;
  error?: string;
}

interface PendingTurn {
  resolve: (res: AgyTurnResult) => void;
  reject: (err: Error) => void;
  callbacks: AgyTurnCallbacks;
  emittedAnyDelta: boolean;
  timer?: NodeJS.Timeout;
}

class AgyWorkerProcess {
  readonly key: string;
  readonly ocSessionId: string;
  readonly cwd: string;
  readonly model: string;
  readonly effort: string;

  private proc: ChildProcessWithoutNullStreams | null = null;
  private conversationId?: string;
  private persistedConversationId?: string;
  private sentPreamble = false;
  private readonly onConversationId?: (conversationId: string) => void;
  private lastCumulativeUsage: UsageCounters = {
    inputTokens: 0,
    outputTokens: 0,
    thinkingTokens: 0,
    cacheReadTokens: 0,
  };
  private pending: PendingTurn | null = null;
  private queue: Promise<void> = Promise.resolve();
  private lastUsedAt = Date.now();
  private stderrTail: string[] = [];

  constructor(
    private readonly config: AwsomConfig,
    params: {
      key: string;
      ocSessionId: string;
      cwd: string;
      model: string;
      effort: string;
      existingConversationId?: string;
      onConversationId?: (conversationId: string) => void;
    }
  ) {
    this.key = params.key;
    this.ocSessionId = params.ocSessionId;
    this.cwd = params.cwd;
    this.model = params.model;
    this.effort = params.effort;
    this.conversationId = params.existingConversationId;
    this.persistedConversationId = params.existingConversationId;
    this.onConversationId = params.onConversationId;
    if (params.existingConversationId) {
      this.sentPreamble = true;
    }
  }

  getLastUsedAt(): number {
    return this.lastUsedAt;
  }

  getConversationId(): string | undefined {
    return this.conversationId;
  }

  isRunning(): boolean {
    return this.proc !== null && this.proc.exitCode === null && !this.proc.killed;
  }

  isBusy(): boolean {
    return this.pending !== null;
  }

  private updateConversationId(id?: string): void {
    if (!id) return;
    this.conversationId = id;
    if (id !== this.persistedConversationId) {
      this.persistedConversationId = id;
      try {
        this.onConversationId?.(id);
      } catch {
        // Never let session persistence failure break active stream handling.
      }
    }
  }

  private armTurnTimer(pending: PendingTurn): void {
    if (pending.timer) {
      clearTimeout(pending.timer);
    }
    const timeoutMs = this.config.architect.turnTimeoutMs;
    pending.timer = setTimeout(() => {
      if (this.pending !== pending) return;
      this.kill();
      this.failPending(new Error(`agy turn timed out after ${timeoutMs}ms of inactivity`));
    }, timeoutMs);
  }

  private ensureStarted(): ChildProcessWithoutNullStreams {
    if (this.proc && this.proc.exitCode === null && !this.proc.killed) {
      return this.proc;
    }

    const settingsJson = JSON.stringify(buildAgySessionSettings(this.config));
    const args = [
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--model",
      this.model,
      "--effort",
      this.effort,
      "--settings",
      settingsJson,
    ];
    if (this.conversationId) {
      args.push("--conversation", this.conversationId);
    }

    // Reset cumulative tracking whenever a fresh agy process starts.
    this.lastCumulativeUsage = {
      inputTokens: 0,
      outputTokens: 0,
      thinkingTokens: 0,
      cacheReadTokens: 0,
    };
    this.stderrTail = [];

    const child = spawn(this.config.architect.agyBinary, args, {
      cwd: this.cwd,
      env: {
        ...process.env,
        AWSOM_WORKSPACE_CWD: this.cwd,
        AWSOM_OC_SESSION_ID: this.ocSessionId,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });

    this.proc = child;

    const rl = readline.createInterface({ input: child.stdout });
    rl.on("line", (line) => {
      if (this.proc !== child) return;
      const event = parseAgyEventLine(line);
      if (event) this.handleEvent(event);
    });

    child.stderr.on("data", (chunk: Buffer) => {
      if (this.proc !== child) return;
      const lines = chunk.toString("utf8").split(/\r?\n/).filter(Boolean);
      for (const l of lines) {
        this.stderrTail.push(l);
        if (this.stderrTail.length > 30) this.stderrTail.shift();
      }
    });

    child.on("error", (err) => {
      if (this.proc !== child) return;
      this.proc = null;
      this.failPending(new Error(`Failed to spawn agy (${this.config.architect.agyBinary}): ${err.message}`));
    });

    child.on("close", (code, signal) => {
      rl.close();
      if (this.proc !== child) return;
      this.proc = null;
      if (this.pending) {
        const tail = this.stderrTail.slice(-6).join(" | ");
        this.failPending(
          new Error(
            `agy process exited before completing turn (code=${code ?? "null"}, signal=${signal ?? "null"})${tail ? `: ${tail}` : ""}`
          )
        );
      }
    });

    return child;
  }

  private handleEvent(event: AgyStreamEvent): void {
    if (event.event === "init") {
      this.updateConversationId(event.conversation_id);
      if (this.pending) {
        this.lastUsedAt = Date.now();
        this.armTurnTimer(this.pending);
      }
      return;
    }

    const pending = this.pending;
    if (!pending) return;

    if (event.event === "step_update") {
      const su = event.step_update;
      this.updateConversationId(su.conversation_id);
      this.lastUsedAt = Date.now();
      this.armTurnTimer(pending);
      if (su.step_type === "agent_response" && typeof su.text_delta === "string" && su.text_delta.length > 0) {
        pending.emittedAnyDelta = true;
        pending.callbacks.onTextDelta?.(su.text_delta);
      } else if (su.step_type === "tool") {
        const toolName = su.tool_name ?? su.tool_info?.name ?? "tool";
        pending.callbacks.onToolActivity?.({
          name: toolName,
          state: su.state ?? "ACTIVE",
          detail: su.tool_info?.error?.message,
        });
      }
      return;
    }

    if (event.event === "result") {
      const res = event.result;
      this.updateConversationId(res.conversation_id);
      const responseText = res.response ?? "";
      if (!pending.emittedAnyDelta && responseText.length > 0) {
        pending.callbacks.onTextDelta?.(responseText);
      }

      const cumulative = normalizeAgyUsage(res.usage);
      const usageDelta = diffUsage(cumulative, this.lastCumulativeUsage);
      this.lastCumulativeUsage = cumulative;

      clearTimeout(pending.timer);
      this.pending = null;
      this.lastUsedAt = Date.now();

      if (res.status && res.status !== "SUCCESS" && res.error) {
        pending.reject(new Error(`agy returned status ${res.status}: ${res.error}`));
        return;
      }

      pending.resolve({
        conversationId: this.conversationId,
        response: responseText,
        status: res.status || "SUCCESS",
        usageDelta,
        cumulativeUsage: cumulative,
        error: res.error,
      });
    }
  }

  private failPending(err: Error): void {
    const pending = this.pending;
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pending = null;
    if (!this.conversationId) {
      this.sentPreamble = false;
    }
    pending.reject(err);
  }

  sendTurn(prompt: string, callbacks: AgyTurnCallbacks = {}): Promise<AgyTurnResult> {
    const run = async (): Promise<AgyTurnResult> => {
      this.lastUsedAt = Date.now();
      const child = this.ensureStarted();

      const fullPrompt = this.sentPreamble ? prompt : `${ARCHITECT_PREAMBLE}\n\n---\n\n${prompt}`;
      this.sentPreamble = true;

      return new Promise<AgyTurnResult>((resolve, reject) => {
        const pending: PendingTurn = {
          resolve,
          reject,
          callbacks,
          emittedAnyDelta: false,
        };
        this.pending = pending;
        this.armTurnTimer(pending);

        const payload = JSON.stringify({
          event: "user",
          message: { content: fullPrompt },
        });
        child.stdin.write(`${payload}\n`, "utf8", (err) => {
          if (err) {
            this.failPending(new Error(`Failed to write to agy stdin: ${err.message}`));
          }
        });
      });
    };

    const next = this.queue.then(run, run);
    this.queue = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  }

  kill(): void {
    if (this.proc) {
      try {
        this.proc.stdin.end();
      } catch {
        // ignore
      }
      this.proc.kill("SIGTERM");
      const p = this.proc;
      setTimeout(() => {
        if (p.exitCode === null) p.kill("SIGKILL");
      }, 3_000).unref();
      this.proc = null;
    }
  }
}

function inferEffortFromModel(model: string, fallbackEffort: string): string {
  const m = model.match(/-(low|medium|high|xhigh|max)$/i);
  return m ? m[1].toLowerCase() : fallbackEffort;
}

export class AgyProcessPool {
  private readonly workers = new Map<string, AgyWorkerProcess>();
  private readonly reaper: NodeJS.Timeout;

  constructor(
    private readonly config: AwsomConfig,
    private readonly sessionStore: SessionStore
  ) {
    this.reaper = setInterval(() => this.evictIdle(), 30_000);
    this.reaper.unref();
  }

  private makeKey(ocSessionId: string, cwd: string, model: string): string {
    return `${ocSessionId}::${cwd}::${model}`;
  }

  async sendTurn(params: {
    ocSessionId: string;
    cwd: string;
    prompt: string;
    model?: string;
    effort?: string;
    callbacks?: AgyTurnCallbacks;
    syncedMessageCount?: number;
    syncedHeadSha?: string;
    syncedDiffHash?: string;
  }): Promise<AgyTurnResult> {
    const model = params.model || this.config.architect.model;
    const effort = params.effort || inferEffortFromModel(model, this.config.architect.effort);
    const key = this.makeKey(params.ocSessionId, params.cwd, model);

    let worker = this.workers.get(key);
    if (!worker) {
      const existing = this.sessionStore.get(params.ocSessionId);
      worker = new AgyWorkerProcess(this.config, {
        key,
        ocSessionId: params.ocSessionId,
        cwd: params.cwd,
        model,
        effort,
        existingConversationId: existing?.agyConversationId,
        onConversationId: (conversationId) => {
          this.sessionStore.upsert(params.ocSessionId, {
            cwd: params.cwd,
            agyConversationId: conversationId,
            architectModel: model,
          });
        },
      });
      this.workers.set(key, worker);
    }

    const result = await worker.sendTurn(params.prompt, params.callbacks);

    this.sessionStore.recordArchitectTurn(params.ocSessionId, {
      cwd: params.cwd,
      agyConversationId: result.conversationId,
      architectModel: model,
      usageDelta: result.usageDelta,
      syncedMessageCount: params.syncedMessageCount,
      syncedHeadSha: params.syncedHeadSha,
      syncedDiffHash: params.syncedDiffHash,
    });

    return result;
  }

  activeCount(): number {
    let count = 0;
    for (const w of this.workers.values()) {
      if (w.isRunning()) count += 1;
    }
    return count;
  }

  evictIdle(): void {
    const now = Date.now();
    const ttl = this.config.architect.idleTimeoutMs;
    for (const [key, worker] of this.workers.entries()) {
      if (worker.isBusy()) continue;
      if (now - worker.getLastUsedAt() > ttl) {
        worker.kill();
        this.workers.delete(key);
      }
    }
  }

  shutdown(): void {
    clearInterval(this.reaper);
    for (const worker of this.workers.values()) {
      worker.kill();
    }
    this.workers.clear();
  }
}
