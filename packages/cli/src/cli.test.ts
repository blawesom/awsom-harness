import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { runInit } from "./init.js";

function makePaths() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "awsom-init-"));
  return {
    tmp,
    options: {
      cwd: tmp,
      scope: "global" as const,
      opencodeConfigPath: path.join(tmp, "opencode.json"),
      agyMcpConfigPath: path.join(tmp, "mcp_config.json"),
      harnessConfigPath: path.join(tmp, "awsom-config.json"),
      pluginDir: "/fake/awsom/packages/opencode-plugin",
      mcpServerEntry: "/fake/awsom/packages/qwen-mcp/dist/server.js",
    },
  };
}

test("runInit (direct backend) wires provider, plugin, OpenCode MCP server and declarative agents", () => {
  const { tmp, options } = makePaths();
  try {
    fs.writeFileSync(
      options.opencodeConfigPath,
      JSON.stringify({
        providers: { litellm: { package: "@opencode/ai/providers/openai-compatible" } },
        plugins: ["/existing/plugin"],
        agents: { build: { permissions: [{ action: "shell", resource: "git push *", effect: "ask" }] } },
      }),
      "utf8"
    );

    const res = runInit(options);

    assert.equal(res.configAction, "created");
    assert.ok(res.opencodeBackupPath && fs.existsSync(res.opencodeBackupPath));
    // Default direct backend must not touch the agy CLI's MCP settings.
    assert.equal(res.mcpConfigPath, undefined);
    assert.equal(res.mcpBackupPath, undefined);
    assert.equal(fs.existsSync(options.agyMcpConfigPath), false);

    const oc = JSON.parse(fs.readFileSync(options.opencodeConfigPath, "utf8")) as any;
    assert.ok("litellm" in oc.providers);
    assert.ok("antigravity" in oc.providers);
    assert.deepEqual(oc.plugins, ["/existing/plugin", "/fake/awsom/packages/opencode-plugin"]);

    const server = oc.mcp.servers["awsom-qwen"];
    assert.equal(server.type, "local");
    assert.ok(server.command.includes("/fake/awsom/packages/qwen-mcp/dist/server.js"));
    assert.ok(server.timeout.execution >= 660_000);

    assert.equal(oc.agents.architect.mode, "primary");
    assert.equal(oc.agents.architect.model, "antigravity/gemini-4-neon-high");
    assert.match(oc.agents.architect.system, /Architect/);
    assert.deepEqual(
      oc.agents.architect.permissions.map((r: any) => r.effect),
      ["allow", "deny", "deny"]
    );
    assert.equal(oc.agents.builder.model, "litellm/qwen");
    for (const id of ["title", "summary", "compaction"]) {
      assert.equal(oc.agents[id].model, "litellm/qwen");
    }

    // Recursion guard appended without dropping the user's existing rules.
    assert.deepEqual(oc.agents.build.permissions, [
      { action: "shell", resource: "git push *", effect: "ask" },
      { action: "awsom-qwen_*", resource: "*", effect: "deny" },
    ]);
    assert.deepEqual(oc.agents.explore.permissions, [{ action: "awsom-qwen_*", resource: "*", effect: "deny" }]);

    // Second run is idempotent: no duplicate plugin entry, no duplicate rules.
    runInit(options);
    const oc2 = JSON.parse(fs.readFileSync(options.opencodeConfigPath, "utf8")) as any;
    assert.equal(oc2.plugins.length, 2);
    assert.equal(oc2.agents.build.permissions.length, 2);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("runInit with legacy agy backend also writes the agy CLI MCP settings", () => {
  const { tmp, options } = makePaths();
  try {
    fs.writeFileSync(
      options.harnessConfigPath,
      JSON.stringify({ architect: { backend: "agy" } }),
      "utf8"
    );
    fs.writeFileSync(
      options.agyMcpConfigPath,
      JSON.stringify({ mcpServers: { existingServer: { command: "echo", args: ["hi"] } } }),
      "utf8"
    );

    const res = runInit(options);
    assert.equal(res.configAction, "kept");
    assert.ok(res.mcpBackupPath && fs.existsSync(res.mcpBackupPath));

    const mcp = JSON.parse(fs.readFileSync(options.agyMcpConfigPath, "utf8")) as any;
    assert.ok("existingServer" in mcp.mcpServers);
    assert.equal(mcp.mcpServers["awsom-qwen"].timeoutSeconds, 600);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
