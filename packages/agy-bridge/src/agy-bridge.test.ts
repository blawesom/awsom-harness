import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { SessionStore, getDefaultConfig } from "@awsom/core";
import { AgyBridgeServer, buildAgySessionSettings } from "./index.js";

function createFakeAgyBinary(dir: string): string {
  const scriptPath = path.join(dir, "fake-agy.mjs");
  const script = `#!/usr/bin/env node
import readline from "node:readline";

const convId = "conv-test-" + process.pid;
const rl = readline.createInterface({ input: process.stdin });
let turns = 0;
let totalIn = 0;
let totalOut = 0;

process.stdout.write(JSON.stringify({ event: "init", conversation_id: convId, init: { cwd: process.cwd() } }) + "\\n");

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  const content = msg?.message?.content ?? "";
  turns += 1;
  totalIn += 100;
  totalOut += 25;

  const hasSync = content.includes("[Sync Delta");
  const reply = \`pid=\${process.pid} turn=\${turns} sync=\${hasSync} len=\${content.length}\`;
  const mid = Math.floor(reply.length / 2);

  process.stdout.write(JSON.stringify({
    event: "step_update",
    step_update: { conversation_id: convId, step_index: turns * 2, state: "ACTIVE", step_type: "tool", tool_name: "qwen_explore" }
  }) + "\\n");
  process.stdout.write(JSON.stringify({
    event: "step_update",
    step_update: { conversation_id: convId, step_index: turns * 2 + 1, state: "ACTIVE", step_type: "agent_response", text_delta: reply.slice(0, mid) }
  }) + "\\n");
  process.stdout.write(JSON.stringify({
    event: "step_update",
    step_update: { conversation_id: convId, step_index: turns * 2 + 1, state: "DONE", step_type: "agent_response", text_delta: reply.slice(mid) }
  }) + "\\n");
  process.stdout.write(JSON.stringify({
    event: "result",
    result: {
      conversation_id: convId,
      status: "SUCCESS",
      response: reply,
      num_turns: turns,
      usage: { input_tokens: totalIn, output_tokens: totalOut, thinking_tokens: turns * 10, cache_read_tokens: 0 }
    }
  }) + "\\n");
});
`;
  fs.writeFileSync(scriptPath, script, "utf8");
  fs.chmodSync(scriptPath, 0o755);
  return scriptPath;
}

function initRepo(dir: string): void {
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: "tester",
    GIT_AUTHOR_EMAIL: "tester@example.com",
    GIT_COMMITTER_NAME: "tester",
    GIT_COMMITTER_EMAIL: "tester@example.com",
  };
  spawnSync("git", ["init", "-b", "main"], { cwd: dir, env, stdio: "pipe" });
  fs.writeFileSync(path.join(dir, "app.ts"), "export const v = 1;\n", "utf8");
  spawnSync("git", ["add", "."], { cwd: dir, env, stdio: "pipe" });
  spawnSync("git", ["commit", "-m", "init"], { cwd: dir, env, stdio: "pipe" });
}

test("buildAgySessionSettings enforces Architect deny rules and Qwen MCP allow rules", () => {
  const cfg = getDefaultConfig();
  const settings = buildAgySessionSettings(cfg) as {
    toolPermission: string;
    permissions: { allow: string[]; deny: string[] };
  };
  assert.equal(settings.toolPermission, "always-proceed");
  assert.deepEqual(settings.permissions.allow, ["mcp(awsom-qwen/*)", "read_file(*)"]);
  assert.deepEqual(settings.permissions.deny, ["write_file(*)", "command(*)"]);
});

test("AgyBridgeServer streams SSE, reuses warm agy process, injects Sync Delta, and serves /awsom/consult", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "awsom-bridge-"));
  const repo = path.join(tmp, "repo");
  fs.mkdirSync(repo);
  initRepo(repo);

  const fakeAgy = createFakeAgyBinary(tmp);
  const config = getDefaultConfig();
  config.architect.agyBinary = fakeAgy;
  config.architect.bridgePort = 0;

  const store = new SessionStore(path.join(tmp, "sessions.json"));
  const server = new AgyBridgeServer({ config, sessionStore: store, defaultCwd: repo });
  await server.start(0);

  try {
    // Turn 1: SSE stream.
    const r1 = await fetch(`${server.baseURL}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-opencode-session-id": "ses-bridge-1",
        "x-opencode-directory": repo,
      },
      body: JSON.stringify({
        model: "antigravity/gemini-4-neon-high",
        stream: true,
        messages: [{ role: "user", content: "Design module A" }],
      }),
    });
    assert.equal(r1.status, 200);
    const sseText = await r1.text();
    assert.match(sseText, /data: \[DONE\]/);

    const content1 = sseText
      .split("\n")
      .filter((l) => l.startsWith("data: ") && l !== "data: [DONE]")
      .map((l) => JSON.parse(l.slice(6)) as { choices?: Array<{ delta?: { content?: string } }> })
      .map((c) => c.choices?.[0]?.delta?.content ?? "")
      .join("");
    assert.match(content1, /pid=\d+ turn=1 sync=false/);
    const pidMatch = content1.match(/pid=(\d+)/);
    assert.ok(pidMatch);
    const firstPid = pidMatch[1];

    // Simulate Builder editing a file before switching back to Architect!
    fs.writeFileSync(path.join(repo, "app.ts"), "export const v = 2;\n", "utf8");

    // Turn 2: non-streaming, should reuse SAME warm agy PID and inject Sync Delta!
    const r2 = await fetch(`${server.baseURL}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-opencode-session-id": "ses-bridge-1",
        "x-opencode-directory": repo,
      },
      body: JSON.stringify({
        model: "gemini-4-neon-high",
        stream: false,
        messages: [
          { role: "user", content: "Design module A" },
          { role: "assistant", content: content1 },
          { role: "user", content: "Builder updated app.ts" },
          { role: "assistant", content: "Edited app.ts to v=2" },
          { role: "user", content: "Review what changed" },
        ],
      }),
    });
    assert.equal(r2.status, 200);
    const json2 = (await r2.json()) as { choices: Array<{ message: { content: string } }> };
    assert.match(json2.choices[0].message.content, new RegExp(`pid=${firstPid} turn=2 sync=true`));

    // Turn 3: /awsom/consult reuses the SAME warm agy process and conversation!
    const r3 = await fetch(`${server.baseURL}/awsom/consult`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        sessionId: "ses-bridge-1",
        cwd: repo,
        question: "Should v be a bigint?",
      }),
    });
    assert.equal(r3.status, 200);
    const json3 = (await r3.json()) as { response: string; conversationId: string };
    assert.match(json3.response, new RegExp(`pid=${firstPid} turn=3`));
    assert.equal(json3.conversationId, `conv-test-${firstPid}`);

    // Verify usage delta accounting (3 turns * 100 input = 300, NOT 100+200+300=600!).
    const rec = store.get("ses-bridge-1");
    assert.ok(rec);
    assert.equal(rec.architectTurns, 3);
    assert.equal(rec.usage.inputTokens, 300);
    assert.equal(rec.usage.outputTokens, 75);
    assert.equal(rec.usage.thinkingTokens, 30);
  } finally {
    await server.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
