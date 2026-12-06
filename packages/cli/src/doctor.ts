import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { loadConfig, type AwsomConfig } from "@awsom/core";
import {
  getGlobalAgyMcpConfigPath,
  getOpenCodeConfigPath,
  getWorkspaceAgyMcpConfigPath,
  resolveHarnessPaths,
} from "./init.js";

export interface DoctorCheck {
  name: string;
  status: "ok" | "warn" | "fail";
  detail: string;
}

function checkBinary(binary: string, args: string[]): { ok: boolean; output: string } {
  const res = spawnSync(binary, args, { encoding: "utf8", timeout: 5_000 });
  if (res.error) return { ok: false, output: res.error.message };
  const out = `${res.stdout ?? ""} ${res.stderr ?? ""}`.trim().split(/\r?\n/)[0] ?? "";
  return { ok: res.status === 0, output: out || `exit ${res.status}` };
}

export async function runDoctor(cwd: string): Promise<{ checks: DoctorCheck[]; ok: boolean }> {
  const checks: DoctorCheck[] = [];
  const paths = resolveHarnessPaths();

  // 1. Node version
  const major = Number(process.versions.node.split(".")[0]);
  checks.push({
    name: "node",
    status: major >= 22 ? "ok" : "warn",
    detail: `v${process.versions.node}${major < 22 ? " (Node >= 22 recommended)" : ""}`,
  });

  // 2. Config load
  let config: AwsomConfig;
  try {
    config = loadConfig({ cwd });
    checks.push({
      name: "config",
      status: "ok",
      detail: `architect=${config.architect.model} (${config.architect.effort}), coder=${config.workers.coderModel}, bridge=${config.architect.bridgeHost}:${config.architect.bridgePort}`,
    });
  } catch (err) {
    checks.push({
      name: "config",
      status: "fail",
      detail: err instanceof Error ? err.message : String(err),
    });
    return { checks, ok: false };
  }

  // 3. git
  const gitRes = checkBinary("git", ["--version"]);
  checks.push({
    name: "git",
    status: gitRes.ok ? "ok" : "fail",
    detail: gitRes.output,
  });

  // 4. agy
  const agyRes = checkBinary(config.architect.agyBinary, ["--version"]);
  checks.push({
    name: "agy",
    status: agyRes.ok ? "ok" : "fail",
    detail: agyRes.ok ? `v${agyRes.output}` : `not runnable (${agyRes.output})`,
  });

  // 5. opencode
  const ocRes = checkBinary(config.workers.opencodeBinary, ["--version"]);
  checks.push({
    name: "opencode",
    status: ocRes.ok ? "ok" : "fail",
    detail: ocRes.output,
  });

  // 6. Built artifacts
  const mcpBuilt = fs.existsSync(paths.mcpServerEntry);
  const pluginBuilt = fs.existsSync(`${paths.pluginDir}/dist/index.js`);
  checks.push({
    name: "build-artifacts",
    status: mcpBuilt && pluginBuilt ? "ok" : "fail",
    detail:
      mcpBuilt && pluginBuilt
        ? "qwen-mcp and opencode-plugin built"
        : `missing build outputs (run 'npm run build' in ${paths.repoRoot})`,
  });

  // 7. OpenCode wiring
  const ocPath = getOpenCodeConfigPath();
  if (fs.existsSync(ocPath)) {
    try {
      const oc = JSON.parse(fs.readFileSync(ocPath, "utf8")) as {
        providers?: Record<string, unknown>;
        plugins?: unknown[];
      };
      const hasProvider = Boolean(oc.providers && "antigravity" in oc.providers);
      const hasPlugin =
        Array.isArray(oc.plugins) &&
        oc.plugins.some((p) => {
          const s = typeof p === "string" ? p : typeof p === "object" && p !== null ? (p as { package?: string }).package : "";
          return typeof s === "string" && s.includes("awsom-harness");
        });
      checks.push({
        name: "opencode-wiring",
        status: hasProvider && hasPlugin ? "ok" : "warn",
        detail:
          hasProvider && hasPlugin
            ? `antigravity provider & plugin registered in ${ocPath}`
            : `not fully wired in ${ocPath} (run 'awsom init')`,
      });
    } catch (err) {
      checks.push({
        name: "opencode-wiring",
        status: "fail",
        detail: `failed to parse ${ocPath}: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  } else {
    checks.push({
      name: "opencode-wiring",
      status: "warn",
      detail: `${ocPath} not found (run 'awsom init')`,
    });
  }

  // 8. Antigravity MCP registration
  const wsMcp = getWorkspaceAgyMcpConfigPath(cwd);
  const glMcp = getGlobalAgyMcpConfigPath();
  let mcpRegisteredWhere: string | null = null;
  for (const candidate of [wsMcp, glMcp]) {
    if (!fs.existsSync(candidate)) continue;
    try {
      const doc = JSON.parse(fs.readFileSync(candidate, "utf8")) as {
        mcpServers?: Record<string, unknown>;
      };
      if (doc.mcpServers && "awsom-qwen" in doc.mcpServers) {
        mcpRegisteredWhere = candidate;
        break;
      }
    } catch {
      // ignore
    }
  }
  checks.push({
    name: "agy-mcp-wiring",
    status: mcpRegisteredWhere ? "ok" : "warn",
    detail: mcpRegisteredWhere
      ? `awsom-qwen MCP registered in ${mcpRegisteredWhere}`
      : `awsom-qwen not found in ${wsMcp} or ${glMcp} (run 'awsom init')`,
  });

  // 9. Bridge health
  const healthUrl = `http://${config.architect.bridgeHost}:${config.architect.bridgePort}/health`;
  try {
    const res = await fetch(healthUrl, { signal: AbortSignal.timeout(1500) });
    if (res.ok) {
      const data = (await res.json()) as { pid?: number; activeWorkers?: number };
      checks.push({
        name: "bridge-health",
        status: "ok",
        detail: `running at ${healthUrl} (pid=${data.pid ?? "?"}, activeWorkers=${data.activeWorkers ?? 0})`,
      });
    } else {
      checks.push({
        name: "bridge-health",
        status: "warn",
        detail: `HTTP ${res.status} at ${healthUrl}`,
      });
    }
  } catch {
    checks.push({
      name: "bridge-health",
      status: "warn",
      detail: `not running at ${healthUrl} (start with 'awsom serve' or let OpenCode auto-start it)`,
    });
  }

  const ok = checks.every((c) => c.status !== "fail");
  return { checks, ok };
}
