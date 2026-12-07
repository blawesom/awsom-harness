import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  getDefaultConfig,
  getGlobalConfigPath,
  getProjectConfigPath,
  loadConfig,
  saveConfig,
  type AwsomConfig,
} from "@awsom/core";
import { ARCHITECT_PREAMBLE } from "@awsom/agy-bridge";

export const AWSOM_QWEN_MCP_NAME = "awsom-qwen";

export function resolveHarnessPaths(): {
  repoRoot: string;
  pluginDir: string;
  mcpServerEntry: string;
  cliEntry: string;
} {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = path.resolve(here, "../../..");
  return {
    repoRoot,
    pluginDir: path.join(repoRoot, "packages/opencode-plugin"),
    mcpServerEntry: path.join(repoRoot, "packages/qwen-mcp/dist/server.js"),
    cliEntry: path.join(repoRoot, "packages/cli/dist/index.js"),
  };
}

export function getOpenCodeConfigPath(): string {
  const xdg = process.env.XDG_CONFIG_HOME;
  return path.join(xdg || path.join(os.homedir(), ".config"), "opencode", "opencode.json");
}

export function getGlobalAgyMcpConfigPath(): string {
  return path.join(os.homedir(), ".gemini", "config", "mcp_config.json");
}

export function getWorkspaceAgyMcpConfigPath(cwd: string): string {
  return path.join(path.resolve(cwd), ".agents", "mcp_config.json");
}

function readJsonObject(filePath: string): Record<string, unknown> {
  if (!fs.existsSync(filePath)) return {};
  const raw = fs.readFileSync(filePath, "utf8").trim();
  if (!raw) return {};
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`Expected JSON object in ${filePath}`);
  }
  return parsed as Record<string, unknown>;
}

function writeJsonWithBackup(filePath: string, data: Record<string, unknown>): string | null {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  let backupPath: string | null = null;
  if (fs.existsSync(filePath)) {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    backupPath = `${filePath}.bak.${stamp}`;
    fs.copyFileSync(filePath, backupPath);
  }
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  fs.renameSync(tmpPath, filePath);
  return backupPath;
}

export function buildAntigravityProviderEntry(config: AwsomConfig): Record<string, unknown> {
  const baseURL = `http://${config.architect.bridgeHost}:${config.architect.bridgePort}/v1`;
  const models: Record<string, unknown> = {
    [config.architect.model]: {
      name: `${config.architect.model} (via awsom)`,
      limit: { context: 1_000_000 },
    },
    "gemini-4-neon-xhigh": {
      name: "gemini-4-neon-xhigh (via awsom)",
      limit: { context: 1_000_000 },
    },
    "gemini-4-neon-medium": {
      name: "gemini-4-neon-medium (via awsom)",
      limit: { context: 1_000_000 },
    },
  };

  return {
    package: "@opencode/ai/providers/openai-compatible",
    settings: {
      baseURL,
      apiKey: "awsom-local-bridge",
    },
    models,
  };
}

export function buildAwsomMcpEntry(mcpServerEntry: string, config: AwsomConfig): Record<string, unknown> {
  return {
    command: process.execPath,
    args: [mcpServerEntry],
    timeoutSeconds: config.architect.mcpTimeoutSeconds,
    tools: {
      qwen_explore: { eager: true },
      qwen_implement: { eager: true },
      qwen_iterate: { eager: true },
      qwen_verify: { eager: true },
      qwen_apply: { eager: true },
      qwen_discard: { eager: true },
      workspace_diff: { eager: true },
    },
  };
}

/**
 * OpenCode-local `awsom-qwen` MCP server entry. In `direct` mode this is how
 * Gemini's `qwen_*` function calls become real OpenCode tool executions.
 */
export function buildOpenCodeMcpServerEntry(
  mcpServerEntry: string,
  config: AwsomConfig
): Record<string, unknown> {
  return {
    type: "local",
    command: [process.execPath, mcpServerEntry],
    timeout: {
      startup: 30_000,
      catalog: 60_000,
      // Worker tasks (implement/verify) can run for minutes; default MCP
      // request timeouts are far too short for them.
      execution: config.architect.mcpTimeoutSeconds * 1000 + 60_000,
    },
  };
}

/**
 * Declarative OpenCode agent wiring (replaces the old plugin agent remapping):
 * - `architect`: primary Neon agent, read-only, delegates via awsom-qwen tools.
 * - `builder`: primary Qwen agent with full native tools.
 * - `build`/`explore`: deny the worker tools so Qwen worker sessions spawned
 *   by awsom-qwen itself cannot recursively delegate.
 * - housekeeping agents pinned to the cheap local model (no Neon quota burn).
 */
export function buildOpenCodeAgentEntries(config: AwsomConfig): Record<string, unknown> {
  const denyQwen = { action: `${AWSOM_QWEN_MCP_NAME}_*`, resource: "*", effect: "deny" };
  return {
    architect: {
      mode: "primary",
      model: `antigravity/${config.architect.model}`,
      description:
        "Architect (Gemini Neon via awsom bridge): read-only strategist that delegates exploration and implementation to Qwen workers.",
      system: ARCHITECT_PREAMBLE,
      permissions: [
        { action: `${AWSOM_QWEN_MCP_NAME}_*`, resource: "*", effect: "allow" },
        { action: "edit", resource: "*", effect: "deny" },
        { action: "shell", resource: "*", effect: "deny" },
      ],
    },
    builder: {
      mode: "primary",
      model: config.workers.coderModel,
      description: "Builder (self-hosted Qwen): fast local coding with OpenCode's full native toolset.",
      permissions: [denyQwen],
    },
    build: { permissions: [denyQwen] },
    explore: { permissions: [denyQwen] },
    title: { model: config.workers.housekeepingModel },
    summary: { model: config.workers.housekeepingModel },
    compaction: { model: config.workers.housekeepingModel },
  };
}

function isJsonObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Merge our agent entry without clobbering unrelated user customizations. */
function mergeAgentEntry(id: string, existing: unknown, ours: Record<string, unknown>): Record<string, unknown> {
  if (!isJsonObject(existing)) return ours;
  const merged: Record<string, unknown> = { ...existing, ...ours };
  // For built-in worker agents we only append our recursion guard; preserve
  // the user's other permission rules instead of replacing them.
  if ((id === "build" || id === "explore") && Array.isArray(existing.permissions)) {
    const mergedPerms = [...existing.permissions] as Array<Record<string, unknown>>;
    for (const rule of (ours.permissions ?? []) as Array<Record<string, unknown>>) {
      const key = JSON.stringify(rule);
      if (!mergedPerms.some((r) => JSON.stringify(r) === key)) mergedPerms.push(rule);
    }
    merged.permissions = mergedPerms;
  }
  return merged;
}

export interface InitOptions {
  cwd: string;
  scope: "global" | "project";
  force?: boolean;
  dryRun?: boolean;
  skipOpencode?: boolean;
  skipMcp?: boolean;
  opencodeConfigPath?: string;
  agyMcpConfigPath?: string;
  harnessConfigPath?: string;
  pluginDir?: string;
  mcpServerEntry?: string;
}

export interface InitActionReport {
  configPath: string;
  configAction: "created" | "updated" | "kept";
  opencodeConfigPath?: string;
  opencodeBackupPath?: string | null;
  mcpConfigPath?: string;
  mcpBackupPath?: string | null;
  dryRun: boolean;
}

export function runInit(options: InitOptions): InitActionReport {
  const paths = resolveHarnessPaths();
  const pluginDir = options.pluginDir ?? paths.pluginDir;
  const mcpServerEntry = options.mcpServerEntry ?? paths.mcpServerEntry;

  const configPath =
    options.harnessConfigPath ??
    (options.scope === "project" ? getProjectConfigPath(options.cwd) : getGlobalConfigPath());

  let config: AwsomConfig;
  let configAction: InitActionReport["configAction"] = "kept";

  if (!fs.existsSync(configPath) || options.force) {
    config = getDefaultConfig();
    configAction = fs.existsSync(configPath) ? "updated" : "created";
    if (!options.dryRun) {
      saveConfig(configPath, config);
    }
  } else {
    config = loadConfig({ cwd: options.cwd, globalConfigPath: options.scope === "global" ? configPath : undefined });
  }

  let opencodeConfigPath: string | undefined;
  let opencodeBackupPath: string | null | undefined;
  if (!options.skipOpencode) {
    opencodeConfigPath = options.opencodeConfigPath ?? getOpenCodeConfigPath();
    const oc = readJsonObject(opencodeConfigPath);

    const providers =
      typeof oc.providers === "object" && oc.providers !== null && !Array.isArray(oc.providers)
        ? { ...(oc.providers as Record<string, unknown>) }
        : {};
    providers.antigravity = buildAntigravityProviderEntry(config);
    oc.providers = providers;

    const existingPlugins = Array.isArray(oc.plugins) ? [...oc.plugins] : [];
    const alreadyHasPlugin = existingPlugins.some((entry) => {
      if (typeof entry === "string") return path.resolve(entry) === path.resolve(pluginDir);
      if (typeof entry === "object" && entry !== null && typeof (entry as Record<string, unknown>).package === "string") {
        return path.resolve((entry as Record<string, unknown>).package as string) === path.resolve(pluginDir);
      }
      return false;
    });
    if (!alreadyHasPlugin) {
      existingPlugins.push(pluginDir);
    }
    oc.plugins = existingPlugins;

    // Direct (agy-free) delegation path: expose the Qwen worker tools to
    // OpenCode itself so Gemini's function calls execute as OpenCode tools.
    const existingMcp = isJsonObject(oc.mcp) ? oc.mcp : {};
    const existingServers = isJsonObject(existingMcp.servers) ? existingMcp.servers : {};
    oc.mcp = {
      ...existingMcp,
      servers: {
        ...existingServers,
        [AWSOM_QWEN_MCP_NAME]: buildOpenCodeMcpServerEntry(mcpServerEntry, config),
      },
    };

    const existingAgents = isJsonObject(oc.agents) ? oc.agents : {};
    const mergedAgents: Record<string, unknown> = { ...existingAgents };
    for (const [id, entry] of Object.entries(buildOpenCodeAgentEntries(config))) {
      mergedAgents[id] = mergeAgentEntry(id, existingAgents[id], entry as Record<string, unknown>);
    }
    oc.agents = mergedAgents;

    if (!options.dryRun) {
      opencodeBackupPath = writeJsonWithBackup(opencodeConfigPath, oc);
    }
  }

  let mcpConfigPath: string | undefined;
  let mcpBackupPath: string | null | undefined;
  // The agy CLI's own MCP settings are only needed by the legacy `agy` backend;
  // in the default direct mode OpenCode drives qwen_* tools itself (above).
  if (!options.skipMcp && config.architect.backend === "agy") {
    mcpConfigPath =
      options.agyMcpConfigPath ??
      (options.scope === "project"
        ? getWorkspaceAgyMcpConfigPath(options.cwd)
        : getGlobalAgyMcpConfigPath());

    const mcpDoc = readJsonObject(mcpConfigPath);
    const servers =
      typeof mcpDoc.mcpServers === "object" && mcpDoc.mcpServers !== null && !Array.isArray(mcpDoc.mcpServers)
        ? { ...(mcpDoc.mcpServers as Record<string, unknown>) }
        : {};
    servers["awsom-qwen"] = buildAwsomMcpEntry(mcpServerEntry, config);
    mcpDoc.mcpServers = servers;

    if (!options.dryRun) {
      mcpBackupPath = writeJsonWithBackup(mcpConfigPath, mcpDoc);
    }
  }

  return {
    configPath,
    configAction,
    opencodeConfigPath,
    opencodeBackupPath,
    mcpConfigPath,
    mcpBackupPath,
    dryRun: Boolean(options.dryRun),
  };
}
