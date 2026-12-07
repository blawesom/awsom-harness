import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getDefaultConfig, loadConfig, type AwsomConfig } from "@awsom/core";
import { Plugin } from "@opencode/plugin";

const ANTIGRAVITY_PROVIDER_ID = "antigravity";

/**
 * Thin awsom-harness shim.
 *
 * Everything declarative lives in `opencode.json` (written by `awsom init`):
 * the `antigravity` provider, the `awsom-qwen` MCP server (Neon -> Qwen
 * delegation in direct mode), the architect/builder agents, and housekeeping
 * model pinning. This plugin only keeps the behavior that cannot be expressed
 * in config:
 *
 *  1. per-request session headers so the bridge maps each OpenCode session to
 *     its own persistent Gemini conversation (contents + thoughtSignatures);
 *  2. best-effort bridge health check / auto-start from any repository;
 *  3. `architect_consult` / `architect_review` Builder→Architect escalation
 *     tools (they need the live sessionID, so they cannot be config).
 */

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

interface CliLaunch {
  /** Executable to spawn. */
  cmd: string;
  /** Args before the `serve` subcommand (CLI entry file, or empty for a binary). */
  prefix: string[];
  label: string;
}

function findOnPath(name: string): string | null {
  for (const dir of (process.env.PATH ?? "").split(path.delimiter).filter(Boolean)) {
    const candidate = path.join(dir, name);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // keep looking
    }
  }
  return null;
}

/**
 * Locate the awsom CLI to auto-start the bridge with:
 *  1. `AWSOM_CLI_ENTRY` override (absolute path to the CLI entry),
 *  2. the monorepo layout (`../../cli/dist/index.js` next to this plugin),
 *  3. `awsom` on PATH (npm link / global install — works from any repo).
 */
function resolveCliLaunch(): CliLaunch | null {
  if (process.env.AWSOM_CLI_ENTRY) {
    const entry = path.resolve(process.env.AWSOM_CLI_ENTRY);
    if (fs.existsSync(entry)) {
      return { cmd: resolveNodeBinary(), prefix: [entry], label: entry };
    }
  }
  const here = path.dirname(fileURLToPath(import.meta.url));
  const repoEntry = path.resolve(here, "../../cli/dist/index.js");
  if (fs.existsSync(repoEntry)) {
    return { cmd: resolveNodeBinary(), prefix: [repoEntry], label: repoEntry };
  }
  const awsomBin = findOnPath("awsom");
  if (awsomBin) {
    return { cmd: awsomBin, prefix: [], label: awsomBin };
  }
  return null;
}

async function ensureBridgeRunning(config: AwsomConfig, cwd: string): Promise<boolean> {
  const baseURL = getBridgeBaseURL(config);
  if (await isBridgeHealthy(baseURL)) return true;

  const launch = resolveCliLaunch();
  if (!launch) {
    console.warn(
      "[awsom-harness] Bridge is not running and no awsom CLI entry found for auto-start (set AWSOM_CLI_ENTRY or put `awsom` on PATH)."
    );
    return false;
  }

  try {
    const child = spawn(
      launch.cmd,
      [
        ...launch.prefix,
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
  init?: { body?: unknown; timeoutMs?: number }
): Promise<T> {
  const res = await fetch(`${baseURL}${pathname}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(init?.body ?? {}),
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
    let config: AwsomConfig;
    try {
      config = loadConfig({
        cwd: directory,
        overrides: typeof pluginOpts.config === "object" && pluginOpts.config !== null
          ? (pluginOpts.config as Record<string, unknown>)
          : undefined,
      });
    } catch (err) {
      // A schema/config mismatch must not take the whole plugin down (e.g. a
      // long-running OpenCode server re-importing after a harness rebuild).
      // Fall back to defaults and tell the user how to get the real config.
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(
        `[awsom-harness] Config validation failed (${msg}); falling back to defaults. ` +
          "If this appeared right after a rebuild, restart the OpenCode server so it loads the new harness modules."
      );
      config = getDefaultConfig();
    }
    const baseURL = getBridgeBaseURL(config);

    const disposers: Array<() => void | Promise<void>> = [];

    if (autoStartBridge) {
      void ensureBridgeRunning(config, directory).then((ok) => {
        if (ok) {
          console.log(`[awsom-harness] bridge ready at ${baseURL}`);
        }
      });
    }

    // 1. Inject deterministic session + workspace headers on every
    //    `antigravity` model request. Without these the bridge collapses all
    //    sessions of a directory into one Gemini conversation.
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

    // 2. Legacy `agy` backend orchestrates its own Gemini tool loop; in that
    //    mode OpenCode's tool schemas must not be forwarded. In the default
    //    direct mode they are passed through so OpenCode executes Gemini's
    //    function calls (including the awsom-qwen delegation tools).
    const ctxReg = await ctx.session.hook("context", async (req) => {
      if (String(req.model.providerID) !== ANTIGRAVITY_PROVIDER_ID) return;
      if (config.architect.backend !== "direct") req.tools = {};
    });
    disposers.push(() => ctxReg.dispose());

    // 3. Builder -> Architect escalation on the SAME Gemini conversation:
    //    Neon plans/reviews, the Qwen Builder executes the low-level work.
    const toolReg = await ctx.tool.transform((editor) => {
      editor.add({
        name: "architect_consult",
        description:
          "Ask the Architect (Gemini Neon via the awsom bridge) for high-level architecture advice, task decomposition, or debugging root-cause analysis on this same session. Use from Builder turns when the user wants Neon involved without switching agents.",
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
          "Request a ground-truth git diff review from the Architect (Gemini Neon via the awsom bridge) on this same session. Use from Builder turns before landing substantial edits.",
        input: {
          type: "object",
          properties: {
            ref: {
              type: "string",
              description: "Optional git ref to diff against (default: HEAD).",
            },
            focus: {
              type: "string",
              description: "Optional review focus area (e.g. correctness, concurrency, security, edge cases).",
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
    });
    disposers.push(() => toolReg.dispose());

    console.log(
      `[awsom-harness] ready (architect model=${ANTIGRAVITY_PROVIDER_ID}/${config.architect.model}, bridge=${baseURL})`
    );

    return () => {
      for (const dispose of disposers) void dispose();
    };
  },
});
