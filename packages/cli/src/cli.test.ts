import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { runInit } from "./init.js";

test("runInit preserves existing opencode.json and mcp_config.json entries while wiring awsom-harness", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "awsom-init-"));
  try {
    const ocPath = path.join(tmp, "opencode.json");
    const mcpPath = path.join(tmp, "mcp_config.json");
    const cfgPath = path.join(tmp, "awsom-config.json");

    fs.writeFileSync(
      ocPath,
      JSON.stringify({
        providers: { litellm: { package: "@opencode/ai/providers/openai-compatible" } },
        plugins: ["/existing/plugin"],
      }),
      "utf8"
    );
    fs.writeFileSync(
      mcpPath,
      JSON.stringify({
        mcpServers: { existingServer: { command: "echo", args: ["hi"] } },
      }),
      "utf8"
    );

    const res = runInit({
      cwd: tmp,
      scope: "global",
      opencodeConfigPath: ocPath,
      agyMcpConfigPath: mcpPath,
      harnessConfigPath: cfgPath,
      pluginDir: "/fake/awsom/packages/opencode-plugin",
      mcpServerEntry: "/fake/awsom/packages/qwen-mcp/dist/server.js",
    });

    assert.equal(res.configAction, "created");
    assert.ok(res.opencodeBackupPath && fs.existsSync(res.opencodeBackupPath));
    assert.ok(res.mcpBackupPath && fs.existsSync(res.mcpBackupPath));

    const oc = JSON.parse(fs.readFileSync(ocPath, "utf8")) as {
      providers: Record<string, unknown>;
      plugins: string[];
    };
    assert.ok("litellm" in oc.providers);
    assert.ok("antigravity" in oc.providers);
    assert.deepEqual(oc.plugins, ["/existing/plugin", "/fake/awsom/packages/opencode-plugin"]);

    const mcp = JSON.parse(fs.readFileSync(mcpPath, "utf8")) as {
      mcpServers: Record<string, { timeoutSeconds?: number }>;
    };
    assert.ok("existingServer" in mcp.mcpServers);
    assert.equal(mcp.mcpServers["awsom-qwen"].timeoutSeconds, 600);

    // Second run must be idempotent (no duplicate plugin entry).
    runInit({
      cwd: tmp,
      scope: "global",
      opencodeConfigPath: ocPath,
      agyMcpConfigPath: mcpPath,
      harnessConfigPath: cfgPath,
      pluginDir: "/fake/awsom/packages/opencode-plugin",
      mcpServerEntry: "/fake/awsom/packages/qwen-mcp/dist/server.js",
    });
    const oc2 = JSON.parse(fs.readFileSync(ocPath, "utf8")) as { plugins: string[] };
    assert.equal(oc2.plugins.length, 2);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
