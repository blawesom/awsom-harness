import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig, type AwsomConfig } from "@awsom/core";
import { Agent, Model, Plugin, Provider } from "@opencode/plugin";

const ANTIGRAVITY_PROVIDER_ID = "antigravity";

interface ParsedModelRef {
  providerID: Provider.ID;
  id: Model.ID;
}

function parseModelRef(raw: string): ParsedModelRef | null {
  const idx = raw.indexOf("/");
  if (idx <= 0 || idx >= raw.length - 1) return null;
  return {
    providerID: Provider.ID.make(raw.slice(0, idx)),
    id: Model.ID.make(raw.slice(idx + 1)),
  };
}

function getBridgeBaseURL(config: AwsomConfig): string {
  return `http://${config.architect.bridgeHost}:${config.architect.bridgePort}`;
}

async function isBridgeHealthy(baseURL: string, timeoutMs = 1500): Promise<boolean> {
  try {
    const res = await fetch(`${baseURL}/health`, { signal: AbortSignal.timeout(timeoutMs) });
    return res.ok;
  } catch {
    return false;
  }
}

function resolveNodeBinary(): string {
  if (process.env.AWSOM_NODE_BIN) return process.env.AWSOM_NODE_BIN;
  const base = path.basename(process.execPath).toLowerCase();
  if (base === "node" || base === "node.exe") return process.execPath;
  return "node";
}

function resolveCliEntry(): string | null {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidate = path.resolve(here, "../../cli/dist/index.js");
  return fs.existsSync(candidate) ? candidate : null;
}

async function ensureBridgeRunning(config: AwsomConfig, cwd: string): Promise<boolean> {
  const baseURL = getBridgeBaseURL(config);
  if (await isBridgeHealthy(baseURL)) return true;

  const cliEntry = resolveCliEntry();
  if (!cliEntry) {
    console.warn("[awsom-harness] Bridge is not running and CLI entry not found for auto-start.");
    return false;
  }

  try {
    const child = spawn(
      resolveNodeBinary(),
      [
        cliEntry,
        "serve",
        "--host",
        config.architect.bridgeHost,
        "--port",
        String(config.architect.bridgePort),
        "--cwd",
        cwd,
      ],
      {
        cwd,
        detached: true,
        stdio: "ignore",
        env: { ...process.env },
      }
    );
    child.unref();
  } catch (err) {
    console.warn(
      `[awsom-harness] Failed to auto-start agy bridge: ${err instanceof Error ? err.message : String(err)}`
    );
    return false;
  }

  for (let i = 0; i < 20; i++) {
    await new Promise((r) => setTimeout(r, 150));
    if (await isBridgeHealthy(baseURL, 800)) return true;
  }
  return false;
}

async function callBridgeJson<T>(
  baseURL: string,
  pathname: string,
  init?: { method?: string; body?: unknown; timeoutMs?: number }
): Promise<T> {
  const res = await fetch(`${baseURL}${pathname}`, {
    method: init?.method ?? (init?.body ? "POST" : "GET"),
    headers: init?.body ? { "content-type": "application/json" } : undefined,
    body: init?.body ? JSON.stringify(init.body) : undefined,
    signal: AbortSignal.timeout(init?.timeoutMs ?? 600_000),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Bridge ${pathname} failed (HTTP ${res.status}): ${text.slice(0, 400)}`);
  }
  return (text ? JSON.parse(text) : {}) as T;
}

export default Plugin.define({
  id: "awsom-harness",
  async setup(ctx) {
    const directory = String(ctx.location.directory);
    const pluginOpts = (ctx.options ?? {}) as Record<string, unknown>;
    const autoStartBridge = pluginOpts.autoStartBridge !== false;
    const config = loadConfig({
      cwd: directory,
      overrides: typeof pluginOpts.config === "object" && pluginOpts.config !== null
        ? (pluginOpts.config as Record<string, unknown>)
        : undefined,
    });
    const baseURL = getBridgeBaseURL(config);

    const disposers: Array<() => void | Promise<void>> = [];

    if (autoStartBridge) {
      void ensureBridgeRunning(config, directory).then((ok) => {
        if (ok) {
          console.log(`[awsom-harness] bridge ready at ${baseURL}`);
        }
      });
    }

    // 1. Update primary and housekeeping agents:
    //    - `plan` (and `architect` if present) -> Architect (Gemini Neon via antigravity bridge)
    //    - `build` (and `builder` if present) -> Builder (self-hosted Qwen)
    //    - `explore` -> Qwen explore model
    //    - `title`, `summary`, `compaction` -> pinned to local Qwen (zero Neon quota waste)
    const architectModelRef: ParsedModelRef = {
      providerID: Provider.ID.make(ANTIGRAVITY_PROVIDER_ID),
      id: Model.ID.make(config.architect.model),
    };
    const builderModelRef = parseModelRef(config.workers.coderModel);
    const exploreModelRef = parseModelRef(config.workers.exploreModel);
    const housekeepingModelRef = parseModelRef(config.workers.housekeepingModel);

    const agentReg = await ctx.agent.transform((editor) => {
      const architectIds = editor.get("architect") ? ["architect"] : ["plan"];
      for (const id of architectIds) {
        if (!editor.get(id)) continue;
        editor.update(id, (agent) => {
          agent.name = Agent.Name.make("Architect");
          agent.description =
            "High-level strategist (Gemini Neon via Antigravity bridge) orchestrating Qwen workers in isolated git worktrees.";
          agent.model = architectModelRef;
        });
      }

      if (builderModelRef) {
        const builderIds = editor.get("builder") ? ["builder"] : ["build"];
        for (const id of builderIds) {
          if (!editor.get(id)) continue;
          editor.update(id, (agent) => {
            agent.name = Agent.Name.make("Builder");
            agent.description =
              "Fast local coder (self-hosted Qwen) with full OpenCode editing/LSP tools + Architect escalation tools.";
            agent.model = builderModelRef;
          });
        }
      }

      if (exploreModelRef && editor.get("explore")) {
        editor.update("explore", (agent) => {
          agent.model = exploreModelRef;
        });
      }

      if (housekeepingModelRef) {
        for (const id of ["title", "summary", "compaction"]) {
          if (!editor.get(id)) continue;
          editor.update(id, (agent) => {
            agent.model = housekeepingModelRef;
          });
        }
      }
    });
    disposers.push(() => agentReg.dispose());

    // 2. Inject deterministic session + workspace headers on every `antigravity` model request.
    const modelReqReg = await ctx.session.hook("model.request", async (req) => {
      if (String(req.model.providerID) !== ANTIGRAVITY_PROVIDER_ID) return;
      if (autoStartBridge) {
        await ensureBridgeRunning(config, directory);
      }
      req.headers["x-opencode-session-id"] = String(req.sessionID);
      req.headers["x-opencode-directory"] = directory;
      req.headers["x-opencode-agent"] = String(req.agent);
      req.headers["x-opencode-request-kind"] = String(req.kind);
    });
    disposers.push(() => modelReqReg.dispose());

    // The legacy agy backend orchestrates its own Gemini tool loop. In direct
    // mode, forward OpenCode's tool schemas to Cloud Code; OpenCode executes
    // returned function calls and the bridge replays their results.
    const ctxReg = await ctx.session.hook("context", async (req) => {
      if (String(req.model.providerID) !== ANTIGRAVITY_PROVIDER_ID) return;
      if (config.architect.backend !== "direct") req.tools = {};
    });
    disposers.push(() => ctxReg.dispose());

    // 4. Register Builder -> Architect escalation tools (`architect_consult`, `architect_review`, `awsom_status`).
    const toolReg = await ctx.tool.transform((editor) => {
      editor.add({
        name: "architect_consult",
        description:
          "Consult the Architect (Gemini 4 Neon via Antigravity) on the shared session for high-level architecture advice, debugging root-cause analysis, or unblocking stuck loops.",
        input: {
          type: "object",
          properties: {
            question: {
              type: "string",
              description: "The architectural question, trade-off, or failure trace you need help with.",
            },
            context: {
              type: "string",
              description: "Optional concise context (relevant snippets, error digest, constraints).",
            },
          },
          required: ["question"],
        },
        async execute(rawInput, toolCtx) {
          const input = rawInput as { question: string; context?: string };
          if (autoStartBridge) await ensureBridgeRunning(config, directory);
          const data = await callBridgeJson<{ response: string; conversationId?: string }>(
            baseURL,
            "/awsom/consult",
            {
              body: {
                sessionId: String(toolCtx.sessionID),
                cwd: directory,
                question: input.question,
                context: input.context,
              },
              timeoutMs: config.architect.turnTimeoutMs,
            }
          );
          return { content: data.response };
        },
      });

      editor.add({
        name: "architect_review",
        description:
          "Request a ground-truth git diff review from the Architect (Gemini 4 Neon via Antigravity) on the shared session.",
        input: {
          type: "object",
          properties: {
            ref: {
              type: "string",
              description: "Optional git ref to diff against (default: HEAD).",
            },
            focus: {
              type: "string",
              description: "Optional review focus area (e.g. concurrency, security, edge cases).",
            },
          },
        },
        async execute(rawInput, toolCtx) {
          const input = (rawInput ?? {}) as { ref?: string; focus?: string };
          if (autoStartBridge) await ensureBridgeRunning(config, directory);
          const data = await callBridgeJson<{ response: string; filesChanged?: string[] }>(
            baseURL,
            "/awsom/review",
            {
              body: {
                sessionId: String(toolCtx.sessionID),
                cwd: directory,
                ref: input.ref,
                focus: input.focus,
              },
              timeoutMs: config.architect.turnTimeoutMs,
            }
          );
          return { content: data.response };
        },
      });

      editor.add({
        name: "awsom_status",
        description: "Show awsom-harness bridge status, active worktrees, and Neon vs Qwen session telemetry.",
        input: { type: "object", properties: {} },
        async execute() {
          const healthy = await isBridgeHealthy(baseURL);
          if (!healthy) {
            return {
              content: `awsom-agy-bridge is not reachable at ${baseURL}. Run \`awsom serve\` or check \`awsom doctor\`.`,
            };
          }
          const status = await callBridgeJson<unknown>(
            baseURL,
            `/awsom/status?cwd=${encodeURIComponent(directory)}`
          );
          return { content: JSON.stringify(status, null, 2) };
        },
      });
    });
    disposers.push(() => toolReg.dispose());

    // 5. Register `/awsom` slash command for quick status & manual Architect review from any mode.
    const cmdReg = await ctx.command.transform((editor) => {
      editor.add({
        name: "awsom",
        description: "Inspect awsom-harness status or invoke Architect review (/awsom status | review [focus] | consult <question>)",
        async execute({ sessionID, prompt }) {
          const rawText = prompt.text.trim();
          const [sub = "status", ...rest] = rawText.length > 0 ? rawText.split(/\s+/) : ["status"];
          const arg = rest.join(" ").trim();

          try {
            if (autoStartBridge) await ensureBridgeRunning(config, directory);
            if (sub === "review") {
              const data = await callBridgeJson<{ response: string }>(baseURL, "/awsom/review", {
                body: { sessionId: String(sessionID), cwd: directory, focus: arg || undefined },
                timeoutMs: config.architect.turnTimeoutMs,
              });
              await ctx.session.synthetic({
                sessionID,
                text: `## Architect Review (Gemini Neon)\n\n${data.response}`,
                description: "awsom architect review",
                resume: false,
              });
              return;
            }
            if (sub === "consult" && arg) {
              const data = await callBridgeJson<{ response: string }>(baseURL, "/awsom/consult", {
                body: { sessionId: String(sessionID), cwd: directory, question: arg },
                timeoutMs: config.architect.turnTimeoutMs,
              });
              await ctx.session.synthetic({
                sessionID,
                text: `## Architect Consultation (Gemini Neon)\n\n${data.response}`,
                description: "awsom architect consultation",
                resume: false,
              });
              return;
            }

            const status = await callBridgeJson<{
              activeWorkers: number;
              worktrees: Array<{ taskId: string; mode: string }>;
              sessions: Array<{
                ocSessionId: string;
                architectTurns: number;
                qwenTasks: number;
                usage: { inputTokens: number; outputTokens: number; thinkingTokens: number };
              }>;
              config: Record<string, string>;
            }>(baseURL, `/awsom/status?cwd=${encodeURIComponent(directory)}`);
            const current = status.sessions.find((s) => s.ocSessionId === String(sessionID));
            const lines = [
              `### awsom-harness status`,
              `- Bridge: \`${baseURL}\` (active warm \`agy\` workers: ${status.activeWorkers})`,
              `- Architect: \`${status.config.architectModel}\` (effort: \`${status.config.effort}\`)`,
              `- Qwen workers: explore=\`${status.config.exploreModel}\`, coder=\`${status.config.coderModel}\``,
              `- Active worktrees in repo: ${status.worktrees.length}`,
            ];
            if (current) {
              lines.push(
                `- This session: ${current.architectTurns} Architect turn(s), ${current.qwenTasks} Qwen task(s), Neon tokens in=${current.usage.inputTokens} out=${current.usage.outputTokens} think=${current.usage.thinkingTokens}`
              );
            }
            await ctx.session.synthetic({
              sessionID,
              text: lines.join("\n"),
              description: "awsom status",
              resume: false,
            });
          } catch (err) {
            await ctx.session.synthetic({
              sessionID,
              text: `awsom-harness error: ${err instanceof Error ? err.message : String(err)}`,
              description: "awsom error",
              resume: false,
            });
          }
        },
      });
    });
    disposers.push(() => cmdReg.dispose());

    console.log(
      `[awsom-harness] ready (Architect=${ANTIGRAVITY_PROVIDER_ID}/${config.architect.model}, Builder=${config.workers.coderModel}, bridge=${baseURL})`
    );

    return () => {
      for (const dispose of disposers) void dispose();
    };
  },
});
