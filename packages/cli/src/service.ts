import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AwsomConfig } from "@awsom/core";
import { resolveHarnessPaths } from "./init.js";

const SERVICE_NAME = "awsom-bridge.service";

export function getSystemdServicePath(): string {
  const xdg = process.env.XDG_CONFIG_HOME;
  return path.join(xdg || path.join(os.homedir(), ".config"), "systemd", "user", SERVICE_NAME);
}

export function renderSystemdUnit(config: AwsomConfig, cwd: string): string {
  const { cliEntry } = resolveHarnessPaths();
  return [
    "[Unit]",
    "Description=awsom-harness Antigravity (agy) OpenAI SSE Bridge",
    "After=network.target",
    "",
    "[Service]",
    "Type=simple",
    `WorkingDirectory=${cwd}`,
    `ExecStart=${process.execPath} ${cliEntry} serve --host ${config.architect.bridgeHost} --port ${config.architect.bridgePort} --cwd ${cwd}`,
    "Restart=on-failure",
    "RestartSec=2",
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
}

export function installSystemdService(config: AwsomConfig, cwd: string): {
  unitPath: string;
  enabled: boolean;
  detail: string;
} {
  const unitPath = getSystemdServicePath();
  fs.mkdirSync(path.dirname(unitPath), { recursive: true });
  fs.writeFileSync(unitPath, renderSystemdUnit(config, cwd), "utf8");

  const reload = spawnSync("systemctl", ["--user", "daemon-reload"], { encoding: "utf8" });
  if (reload.status !== 0) {
    return {
      unitPath,
      enabled: false,
      detail: `Unit written to ${unitPath}, but 'systemctl --user daemon-reload' failed: ${(reload.stderr || "").trim()}`,
    };
  }
  const enable = spawnSync("systemctl", ["--user", "enable", "--now", SERVICE_NAME], {
    encoding: "utf8",
  });
  return {
    unitPath,
    enabled: enable.status === 0,
    detail:
      enable.status === 0
        ? `Installed and started ${SERVICE_NAME} (${unitPath})`
        : `Unit written to ${unitPath}, enable failed: ${(enable.stderr || "").trim()}`,
  };
}

export function uninstallSystemdService(): { removed: boolean; detail: string } {
  const unitPath = getSystemdServicePath();
  spawnSync("systemctl", ["--user", "disable", "--now", SERVICE_NAME], { encoding: "utf8" });
  if (fs.existsSync(unitPath)) {
    fs.rmSync(unitPath, { force: true });
    spawnSync("systemctl", ["--user", "daemon-reload"], { encoding: "utf8" });
    return { removed: true, detail: `Removed ${unitPath}` };
  }
  return { removed: false, detail: `${unitPath} did not exist` };
}

export function statusSystemdService(): string {
  const res = spawnSync("systemctl", ["--user", "status", "--no-pager", SERVICE_NAME], {
    encoding: "utf8",
  });
  return `${res.stdout ?? ""}${res.stderr ?? ""}`.trim();
}
