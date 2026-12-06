#!/usr/bin/env node
import path from "node:path";
import { AgyBridgeServer } from "@awsom/agy-bridge";
import { SessionStore, WorktreeManager, loadConfig } from "@awsom/core";
import { runDoctor } from "./doctor.js";
import { runInit } from "./init.js";
import {
  installSystemdService,
  statusSystemdService,
  uninstallSystemdService,
} from "./service.js";

function parseFlags(args: string[]): { positionals: string[]; flags: Record<string, string | boolean> } {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      if (eq > 2) {
        flags[a.slice(2, eq)] = a.slice(eq + 1);
      } else {
        const key = a.slice(2);
        const next = args[i + 1];
        if (next && !next.startsWith("--")) {
          flags[key] = next;
          i += 1;
        } else {
          flags[key] = true;
        }
      }
    } else {
      positionals.push(a);
    }
  }
  return { positionals, flags };
}

function printHelp(): void {
  console.log(`awsom — OpenCode v2 + Antigravity (Gemini Neon) + self-hosted Qwen harness

Usage:
  awsom <command> [options]

Commands:
  init [--global | --project] [--force] [--dry-run] [--skip-opencode] [--skip-mcp]
      Write awsom-harness config, wire the OpenCode v2 plugin + antigravity provider,
      and register the awsom-qwen MCP server for agy.
  serve [--host 127.0.0.1] [--port 47821] [--cwd <dir>]
      Start the local Antigravity OpenAI-compatible SSE bridge daemon.
  doctor [--cwd <dir>]
      Verify Node, git, agy, opencode, config, wiring, and bridge health.
  status [--cwd <dir>]
      Show saved session telemetry, active worktrees, and bridge status.
  clean [--cwd <dir>]
      Prune orphaned or unapplied .awsom-worktrees in the current repository.
  service <install | uninstall | status> [--cwd <dir>]
      Manage optional Linux systemd --user daemon for awsom-agy-bridge.
`);
}

async function cmdServe(flags: Record<string, string | boolean>): Promise<void> {
  const cwd = typeof flags.cwd === "string" ? path.resolve(flags.cwd) : process.cwd();
  const config = loadConfig({ cwd });
  if (typeof flags.host === "string") config.architect.bridgeHost = flags.host;
  if (typeof flags.port === "string") {
    const p = Number(flags.port);
    if (!Number.isInteger(p) || p < 0 || p > 65535) {
      throw new Error(`Invalid --port value: ${flags.port}`);
    }
    config.architect.bridgePort = p;
  }

  const server = new AgyBridgeServer({ config, defaultCwd: cwd });
  const { host, port } = await server.start(config.architect.bridgePort);
  console.log(
    `[awsom-agy-bridge] listening on http://${host}:${port} (model=${config.architect.model}, effort=${config.architect.effort}, cwd=${cwd})`
  );

  const shutdown = async (signal: string) => {
    console.log(`[awsom-agy-bridge] received ${signal}, shutting down...`);
    await server.stop();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

async function cmdInit(flags: Record<string, string | boolean>): Promise<void> {
  const cwd = typeof flags.cwd === "string" ? path.resolve(flags.cwd) : process.cwd();
  const scope = flags.project ? "project" : "global";
  const report = runInit({
    cwd,
    scope,
    force: Boolean(flags.force),
    dryRun: Boolean(flags["dry-run"]),
    skipOpencode: Boolean(flags["skip-opencode"]),
    skipMcp: Boolean(flags["skip-mcp"]),
  });

  const prefix = report.dryRun ? "[dry-run] " : "";
  console.log(`${prefix}Config (${report.configAction}): ${report.configPath}`);
  if (report.opencodeConfigPath) {
    console.log(
      `${prefix}OpenCode wired: ${report.opencodeConfigPath}${report.opencodeBackupPath ? ` (backup: ${report.opencodeBackupPath})` : ""}`
    );
  }
  if (report.mcpConfigPath) {
    console.log(
      `${prefix}Antigravity MCP wired: ${report.mcpConfigPath}${report.mcpBackupPath ? ` (backup: ${report.mcpBackupPath})` : ""}`
    );
  }
  console.log("Next: run `awsom doctor` (and `awsom serve` or let OpenCode auto-start the bridge).");
}

async function cmdDoctor(flags: Record<string, string | boolean>): Promise<void> {
  const cwd = typeof flags.cwd === "string" ? path.resolve(flags.cwd) : process.cwd();
  const { checks, ok } = await runDoctor(cwd);
  for (const c of checks) {
    const icon = c.status === "ok" ? "OK  " : c.status === "warn" ? "WARN" : "FAIL";
    console.log(`[${icon}] ${c.name}: ${c.detail}`);
  }
  if (!ok) process.exitCode = 1;
}

async function cmdStatus(flags: Record<string, string | boolean>): Promise<void> {
  const cwd = typeof flags.cwd === "string" ? path.resolve(flags.cwd) : process.cwd();
  const config = loadConfig({ cwd });
  const store = new SessionStore();
  const wt = new WorktreeManager(config);
  const baseURL = `http://${config.architect.bridgeHost}:${config.architect.bridgePort}`;

  let bridgeInfo = "stopped";
  try {
    const res = await fetch(`${baseURL}/health`, { signal: AbortSignal.timeout(1500) });
    if (res.ok) {
      const h = (await res.json()) as { pid?: number; activeWorkers?: number };
      bridgeInfo = `running (pid=${h.pid}, activeWorkers=${h.activeWorkers})`;
    }
  } catch {
    // not running
  }

  console.log(`Bridge: ${baseURL} — ${bridgeInfo}`);
  console.log(`Architect: ${config.architect.model} (effort=${config.architect.effort})`);
  console.log(
    `Workers: explore=${config.workers.exploreModel}, coder=${config.workers.coderModel}, maxRetries=${config.workers.maxRetries}`
  );

  const tasks = wt.listTasks(cwd);
  console.log(`Active worktrees (${tasks.length}):`);
  for (const t of tasks) {
    console.log(`  - ${t.taskId} [${t.mode}] ${t.worktreePath} (${t.createdAt})`);
  }

  const sessions = store.list();
  console.log(`Tracked sessions (${sessions.length}):`);
  for (const s of sessions.slice(0, 10)) {
    console.log(
      `  - ${s.ocSessionId} -> agy=${s.agyConversationId ?? "none"} | architectTurns=${s.architectTurns} qwenTasks=${s.qwenTasks} | tokens in=${s.usage.inputTokens} out=${s.usage.outputTokens} think=${s.usage.thinkingTokens}`
    );
  }
}

async function cmdClean(flags: Record<string, string | boolean>): Promise<void> {
  const cwd = typeof flags.cwd === "string" ? path.resolve(flags.cwd) : process.cwd();
  const config = loadConfig({ cwd });
  const wt = new WorktreeManager(config);
  const { removed } = wt.cleanStale(cwd);
  if (removed.length === 0) {
    console.log("No active or stale worktrees found.");
  } else {
    console.log(`Cleaned ${removed.length} worktree(s): ${removed.join(", ")}`);
  }
}

async function cmdService(sub: string | undefined, flags: Record<string, string | boolean>): Promise<void> {
  const cwd = typeof flags.cwd === "string" ? path.resolve(flags.cwd) : process.cwd();
  const config = loadConfig({ cwd });

  if (sub === "install") {
    const res = installSystemdService(config, cwd);
    console.log(res.detail);
    if (!res.enabled) process.exitCode = 1;
    return;
  }
  if (sub === "uninstall") {
    console.log(uninstallSystemdService().detail);
    return;
  }
  if (sub === "status") {
    console.log(statusSystemdService());
    return;
  }
  console.error("Usage: awsom service <install|uninstall|status>");
  process.exitCode = 1;
}

async function main(): Promise<void> {
  const { positionals, flags } = parseFlags(process.argv.slice(2));
  const [cmd, sub] = positionals;

  if (!cmd || cmd === "help" || flags.help) {
    printHelp();
    return;
  }

  switch (cmd) {
    case "serve":
      await cmdServe(flags);
      break;
    case "init":
      await cmdInit(flags);
      break;
    case "doctor":
      await cmdDoctor(flags);
      break;
    case "status":
      await cmdStatus(flags);
      break;
    case "clean":
      await cmdClean(flags);
      break;
    case "service":
      await cmdService(sub, flags);
      break;
    default:
      console.error(`Unknown command: ${cmd}`);
      printHelp();
      process.exitCode = 1;
  }
}

const isDirect =
  typeof process.argv[1] === "string" &&
  (process.argv[1].endsWith("/index.js") ||
    process.argv[1].endsWith("\\index.js") ||
    process.argv[1].endsWith("/awsom") ||
    process.argv[1].endsWith("\\awsom"));

if (isDirect) {
  main().catch((err) => {
    console.error(`[awsom] error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}

export * from "./doctor.js";
export * from "./init.js";
export * from "./service.js";
