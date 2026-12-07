import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { SessionStore, loadConfig, type AwsomConfig } from "@awsom/core";
import { CloudCodeClient } from "./cloud-code.js";
import { DirectArchitectPool } from "./direct-pool.js";
import { AgyBridgeServer } from "./server.js";

/**
 * Opt-in live smoke tests against Google's Cloud Code `v1internal` plane.
 * Skipped unless AWSOM_LIVE=1 — the default suite is fully fixture-based:
 *
 *   AWSOM_LIVE=1 npm test
 *
 * Requires a real credential from `agy login` (see docs/protocols/cloud-code-v1internal.md).
 * These tests intentionally make minimal, tiny-token requests.
 */
const LIVE = process.env.AWSOM_LIVE === "1";
const SKIP = LIVE ? false : "set AWSOM_LIVE=1 to run live Cloud Code smoke tests";

function liveConfig(): AwsomConfig {
  const config = loadConfig({ cwd: process.cwd() });
  config.architect.backend = "direct"; // this file exists to exercise the native provider
  return config;
}

test(
  "live smoke: Cloud Code client auth, catalog, quota, and streaming inference",
  { skip: SKIP, timeout: 240_000 },
  async () => {
    const config = liveConfig();
    const client = new CloudCodeClient(config);
    console.log(`[live] baseUrl=${config.architect.baseUrl} tokenFile=${config.architect.tokenFile}`);

    const account = await client.loadCodeAssist(AbortSignal.timeout(60_000));
    assert.ok(account.cloudaicompanionProject, "loadCodeAssist must return a project id");
    console.log(
      `[live] account: project=${account.cloudaicompanionProject} tier=${account.tier?.name ?? account.tier?.id ?? "?"}`
    );

    const catalog = await client.fetchAvailableModels({ force: true, signal: AbortSignal.timeout(60_000) });
    const modelIds = Object.keys(catalog.models ?? {});
    assert.ok(modelIds.length > 0, "fetchAvailableModels must list at least one model");
    console.log(
      `[live] catalog: ${modelIds.length} models, default=${catalog.defaultAgentModelId ?? "?"} (e.g. ${modelIds.slice(0, 5).join(", ")})`
    );

    const quota = await client.retrieveUserQuotaSummary(AbortSignal.timeout(60_000));
    console.log(
      `[live] quota groups: ${(quota.groups ?? [])
        .map((g) => `${g.displayName ?? "?"}(${(g.buckets ?? []).map((b) => `${b.window ?? "?"}=${b.remainingFraction ?? "?"}`).join(",")})`)
        .join("; ") || "(none)"}`
    );

    const model = await client.resolveModel(config.architect.model);
    const result = await client.generateContent({
      model,
      contents: [{ role: "user", parts: [{ text: "Reply with exactly: OK" }] }],
      generationConfig: { temperature: 0, maxOutputTokens: 256 },
      signal: AbortSignal.timeout(120_000),
    });
    assert.ok(result.text.trim().length > 0, `expected a non-empty reply from ${model}`);
    assert.ok(result.usage.promptTokens > 0, "expected usageMetadata.promptTokenCount");
    console.log(
      `[live] ${model}: "${result.text.trim().slice(0, 80)}" (finish=${result.finishReason ?? "?"}, tokens in=${result.usage.promptTokens} out=${result.usage.outputTokens})`
    );
  }
);

test(
  "live smoke: bridge streams OpenAI SSE with [DONE] against live upstream",
  { skip: SKIP, timeout: 240_000 },
  async () => {
    const config = liveConfig();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "awsom-live-"));
    let server: AgyBridgeServer | undefined;
    try {
      const store = new SessionStore(path.join(tmp, "sessions.json"));
      const pool = new DirectArchitectPool(config, store, { sessionFile: path.join(tmp, "direct.json") });
      server = new AgyBridgeServer({ config, directPool: pool, sessionStore: store, defaultCwd: tmp });
      await server.start(0);

      const response = await fetch(`${server.baseURL}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-opencode-session-id": "live-smoke" },
        body: JSON.stringify({
          model: config.architect.model,
          stream: true,
          max_tokens: 256,
          messages: [{ role: "user", content: "Reply with exactly: OK" }],
        }),
        signal: AbortSignal.timeout(180_000),
      });
      assert.equal(response.status, 200);

      const sse = await response.text();
      const text = sse
        .split("\n")
        .filter((line) => line.startsWith("data: ") && !line.includes("[DONE]"))
        .map((line) => {
          try {
            const chunk = JSON.parse(line.slice(6)) as {
              choices?: Array<{ delta?: { content?: string } }>;
            };
            return chunk.choices?.[0]?.delta?.content ?? "";
          } catch {
            return "";
          }
        })
        .join("");
      assert.ok(text.trim().length > 0, `expected streamed content, got:\n${sse.slice(0, 2000)}`);
      assert.match(sse, /data: \[DONE\]\n\n$/, "stream must terminate with the [DONE] sentinel");
      console.log(`[live] bridge stream: "${text.trim().slice(0, 80)}"`);
    } finally {
      await server?.stop();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
);
