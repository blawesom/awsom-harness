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

    if (!options.dryRun) {
      opencodeBackupPath = writeJsonWithBackup(opencodeConfigPath, oc);
    }
  }

  let mcpConfigPath: string | undefined;
  let mcpBackupPath: string | null | undefined;
  if (!options.skipMcp) {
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
