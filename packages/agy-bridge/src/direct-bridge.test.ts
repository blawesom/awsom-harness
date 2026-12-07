import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { SessionStore, getDefaultConfig } from "@awsom/core";
import { AgyBridgeServer } from "./server.js";
import { DirectArchitectPool } from "./direct-pool.js";
import { FakeCloudCodeUpstream } from "./test-upstream.js";

test("direct bridge streams tools and serves catalog and quota", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "awsom-direct-"));
  const primary = new FakeCloudCodeUpstream(true);
  const fallback = new FakeCloudCodeUpstream();
  await primary.start();
  await fallback.start();
  let server: AgyBridgeServer | undefined;
  try {
    const config = getDefaultConfig();
    config.architect.baseUrl = primary.baseURL;
    config.architect.baseUrlFallback = fallback.baseURL;
    config.architect.model = "fixture-gemini";
    config.architect.project = "fixture-project";
    config.architect.tokenFile = path.join(tmp, "token.json");
    fs.writeFileSync(config.architect.tokenFile, JSON.stringify({
      token: { access_token: "fixture-access", refresh_token: "fixture-refresh", expiry: "2099-01-01T00:00:00Z" },
      id_token_email: "fixture@example.com",
    }), "utf8");
    const store = new SessionStore(path.join(tmp, "sessions.json"));
    const pool = new DirectArchitectPool(config, store, { sessionFile: path.join(tmp, "direct.json") });
    server = new AgyBridgeServer({ config, directPool: pool, sessionStore: store, defaultCwd: tmp });
    await server.start(0);

    const response = await fetch(`${server.baseURL}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-opencode-session-id": "direct-1" },
      body: JSON.stringify({
        model: "antigravity/fixture-gemini",
        stream: true,
        messages: [{ role: "user", content: "Inspect this repository" }],
        tools: [{ type: "function", function: { name: "workspace_diff", description: "Inspect diffs" } }],
      }),
    });
    assert.equal(response.status, 200);
    const sse = await response.text();
    assert.match(sse, /workspace_diff/);
    assert.match(sse, /call_workspace_diff_/);
    assert.match(sse, /data: \[DONE\]/);

    const models = await (await fetch(`${server.baseURL}/v1/models`)).json() as any;
    assert.ok(models.data.some((model: any) => model.id === "fixture-gemini"));
    assert.equal(models.default_model, "fixture-gemini");

    const quotaResponse = await fetch(`${server.baseURL}/v1/quota`);
    assert.equal(quotaResponse.status, 200);
    const quota = await quotaResponse.json() as any;
    assert.equal(quota.project, "fixture-project");
    assert.equal(quota.email, "fixture@example.com");
    assert.equal(quota.groups[0].buckets[0].remainingFraction, 0.8);

    assert.equal(primary.streamBodies.length, 0);
    assert.equal(fallback.streamBodies.length, 1);
    const envelope = fallback.streamBodies[0];
    assert.equal(envelope.userAgent, config.architect.userAgent);
    assert.equal(envelope.requestType, "agent");
    assert.equal(envelope.request.tools[0].functionDeclarations[0].name, "workspace_diff");
    assert.ok(fallback.requests.every((request) => request.userAgent?.includes("antigravity")));
    assert.equal(store.get("direct-1")?.architectTurns, 1);
  } finally {
    await server?.stop();
    await primary.stop();
    await fallback.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
