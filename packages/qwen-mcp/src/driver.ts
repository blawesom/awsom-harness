import { spawn } from "node:child_process";
import type { AwsomConfig } from "@awsom/core";

export interface WorkerRunInput {
  cwd: string;
  model: string;
  prompt: string;
  agent?: string;
  autoApprove: boolean;
  timeoutMs: number;
}

export interface WorkerRunOutput {
  text: string;
  exitCode: number;
  stderr: string;
  sessionId?: string;
}

export interface WorkerDriver {
  run(input: WorkerRunInput): Promise<WorkerRunOutput>;
}

/**
 * Extracts assistant text from `opencode run --format json` output, supporting
 * both NDJSON event streams and single JSON envelope payloads.
 */
export function parseOpenCodeJsonOutput(raw: string): { text: string; sessionId?: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { text: "" };

  const lines = trimmed.split(/\r?\n/).filter((l) => l.trim().length > 0);
  const textParts: string[] = [];
  let sessionId: string | undefined;
  let parsedAny = false;

  for (const line of lines) {
    try {
      const obj = JSON.parse(line) as Record<string, unknown>;
      parsedAny = true;
      if (typeof obj.sessionID === "string") sessionId = obj.sessionID;
      if (typeof obj.session_id === "string") sessionId = obj.session_id;
      if (typeof obj.sessionId === "string") sessionId = obj.sessionId;

      if (typeof obj.response === "string") {
        textParts.push(obj.response);
      } else if (typeof obj.text === "string") {
        textParts.push(obj.text);
      } else if (
        obj.type === "text" &&
        typeof obj.part === "object" &&
        obj.part !== null &&
        typeof (obj.part as Record<string, unknown>).text === "string"
      ) {
        textParts.push((obj.part as Record<string, unknown>).text as string);
      } else if (
        typeof obj.part === "object" &&
        obj.part !== null &&
        (obj.part as Record<string, unknown>).type === "text" &&
        typeof (obj.part as Record<string, unknown>).text === "string"
      ) {
        textParts.push((obj.part as Record<string, unknown>).text as string);
      } else if (typeof obj.delta === "string") {
        textParts.push(obj.delta);
      } else if (
        typeof obj.content === "string" &&
        (obj.role === "assistant" || obj.type === "message")
      ) {
        textParts.push(obj.content);
      }
    } catch {
      // Non-JSON line; ignore when other lines are JSON.
    }
  }

  if (parsedAny && textParts.length > 0) {
    return { text: textParts.join("").trim(), sessionId };
  }
  return { text: trimmed, sessionId };
}

export class OpenCodeDriver implements WorkerDriver {
  private readonly binary: string;

  constructor(binary = "opencode") {
    this.binary = binary;
  }

  async run(input: WorkerRunInput): Promise<WorkerRunOutput> {
    const args = [
      "run",
      "--model",
      input.model,
      "--format",
      "json",
      "--archived",
    ];
    if (input.autoApprove) {
      args.push("--auto");
    }
    if (input.agent) {
      args.push("--agent", input.agent);
    }
    args.push(input.prompt);

    return new Promise<WorkerRunOutput>((resolve, reject) => {
      const child = spawn(this.binary, args, {
        cwd: input.cwd,
        env: { ...process.env },
        stdio: ["ignore", "pipe", "pipe"],
      });

      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      let timedOut = false;

      const timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGTERM");
        setTimeout(() => child.kill("SIGKILL"), 5_000).unref();
      }, input.timeoutMs);

      child.stdout.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
      child.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk));

      child.on("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });

      child.on("close", (code) => {
        clearTimeout(timer);
        const stdoutText = Buffer.concat(stdoutChunks).toString("utf8");
        const stderrText = Buffer.concat(stderrChunks).toString("utf8");
        if (timedOut) {
          resolve({
            text: "",
            exitCode: 124,
            stderr: `OpenCode worker timed out after ${input.timeoutMs}ms.\n${stderrText}`.trim(),
          });
          return;
        }
        const parsed = parseOpenCodeJsonOutput(stdoutText);
        resolve({
          text: parsed.text,
          exitCode: code ?? 1,
          stderr: stderrText.trim(),
          sessionId: parsed.sessionId,
        });
      });
    });
  }
}

export class DirectOpenAIDriver implements WorkerDriver {
  private readonly baseURL: string;
  private readonly apiKeyEnv: string;
  private readonly fallbackModel?: string;

  constructor(config: AwsomConfig["workers"]["directEndpoint"]) {
    if (!config.baseURL) {
      throw new Error("workers.directEndpoint.baseURL is required when workers.driver is 'direct'");
    }
    this.baseURL = config.baseURL.replace(/\/+$/, "");
    this.apiKeyEnv = config.apiKeyEnv ?? "OPENAI_API_KEY";
    this.fallbackModel = config.model;
  }

  async run(input: WorkerRunInput): Promise<WorkerRunOutput> {
    const apiKey = process.env[this.apiKeyEnv] ?? "";
    const modelName = this.fallbackModel ?? input.model.replace(/^[^/]+\//, "");
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), input.timeoutMs);
    try {
      const res = await fetch(`${this.baseURL}/chat/completions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
        },
        body: JSON.stringify({
          model: modelName,
          messages: [{ role: "user", content: input.prompt }],
        }),
        signal: controller.signal,
      });

      if (!res.ok) {
        const body = await res.text();
        return {
          text: "",
          exitCode: 1,
          stderr: `HTTP ${res.status} from ${this.baseURL}/chat/completions: ${body.slice(0, 500)}`,
        };
      }
      const data = (await res.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
      };
      const text = data.choices?.[0]?.message?.content ?? "";
      return { text, exitCode: 0, stderr: "" };
    } catch (err) {
      return {
        text: "",
        exitCode: 1,
        stderr: err instanceof Error ? err.message : String(err),
      };
    } finally {
      clearTimeout(timer);
    }
  }
}

export function createWorkerDriver(config: AwsomConfig): WorkerDriver {
  if (config.workers.driver === "direct") {
    return new DirectOpenAIDriver(config.workers.directEndpoint);
  }
  return new OpenCodeDriver(config.workers.opencodeBinary);
}
