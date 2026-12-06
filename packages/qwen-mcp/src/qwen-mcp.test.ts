import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { SessionStore, getDefaultConfig } from "@awsom/core";
import { QwenWorkerEngine, parseOpenCodeJsonOutput, type WorkerDriver, type WorkerRunInput } from "./index.js";

function initRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "awsom-mcp-"));
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: "tester",
    GIT_AUTHOR_EMAIL: "tester@example.com",
    GIT_COMMITTER_NAME: "tester",
    GIT_COMMITTER_EMAIL: "tester@example.com",
  };
  spawnSync("git", ["init", "-b", "main"], { cwd: dir, env, stdio: "pipe" });
  fs.writeFileSync(path.join(dir, "math.js"), "export const add = (a, b) => a - b;\n", "utf8");
  spawnSync("git", ["add", "."], { cwd: dir, env, stdio: "pipe" });
  spawnSync("git", ["commit", "-m", "init"], { cwd: dir, env, stdio: "pipe" });
  return dir;
}

test("parseOpenCodeJsonOutput handles NDJSON text events and single JSON payloads", () => {
  const ndjson = [
    JSON.stringify({ sessionID: "ses_1", type: "text", part: { type: "text", text: "Hello " } }),
    JSON.stringify({ sessionID: "ses_1", type: "text", part: { type: "text", text: "world!" } }),
  ].join("\n");
  const parsed = parseOpenCodeJsonOutput(ndjson);
  assert.equal(parsed.sessionId, "ses_1");
  assert.equal(parsed.text, "Hello world!");
});

test("QwenWorkerEngine retries on verify failure, succeeds, iterates, and applies cleanly", async () => {
  const repo = initRepo();
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "awsom-mcp-state-"));
  try {
    let calls = 0;
    const mockDriver: WorkerDriver = {
      async run(input: WorkerRunInput) {
        calls += 1;
        if (calls === 1) {
          // Attempt 1: still buggy!
          fs.writeFileSync(path.join(input.cwd, "math.js"), "export const add = (a, b) => a * b;\n", "utf8");
          return { text: "Tried fixing add", exitCode: 0, stderr: "" };
        }
        if (calls === 2) {
          // Attempt 2: correct fix!
          fs.writeFileSync(path.join(input.cwd, "math.js"), "export const add = (a, b) => a + b;\n", "utf8");
          return { text: "Fixed add to use +", exitCode: 0, stderr: "" };
        }
        // Attempt 3 (qwen_iterate): add comment requested in review!
        fs.writeFileSync(
          path.join(input.cwd, "math.js"),
          "// Sums two numbers\nexport const add = (a, b) => a + b;\n",
          "utf8"
        );
        return { text: "Added doc comment", exitCode: 0, stderr: "" };
      },
    };

    const config = getDefaultConfig();
    const engine = new QwenWorkerEngine({
      config,
      driver: mockDriver,
      sessionStore: new SessionStore(path.join(stateDir, "sessions.json")),
      ocSessionId: "oc-test-1",
    });

    const report = await engine.implement({
      cwd: repo,
      task: {
        title: "fix-add",
        objective: "Fix add(a, b) to return a + b",
        scope_files: ["math.js"],
        constraints: [],
        acceptance_criteria: ["add(2, 3) === 5"],
        verify_cmd: "node -e 'import(\"./math.js\").then(m => { if (m.add(2,3) !== 5) { console.error(\"wrong: \" + m.add(2,3)); process.exit(1); } })'",
      },
    });

    assert.equal(report.status, "ready_for_review");
    assert.equal(report.verify_passed, true);
    assert.equal(report.attempts, 2);
    assert.deepEqual(report.files_changed, ["math.js"]);
    // Main tree must STILL have the original buggy code before qwen_apply!
    assert.match(fs.readFileSync(path.join(repo, "math.js"), "utf8"), /a - b/);

    // Now test qwen_iterate in the SAME worktree!
    const iterReport = await engine.iterate({
      cwd: repo,
      task_id: report.task_id,
      feedback: "Add a short comment above add()",
      verify_cmd: "node -e 'import(\"./math.js\").then(m => { if (m.add(2,3) !== 5) process.exit(1); })'",
    });
    assert.equal(iterReport.status, "ready_for_review");
    assert.match(iterReport.diff_excerpt, /\/\/ Sums two numbers/);

    // Apply cleanly to main working tree!
    const applied = engine.apply({ cwd: repo, task_id: report.task_id });
    assert.equal(applied.applied, true);
    assert.match(fs.readFileSync(path.join(repo, "math.js"), "utf8"), /\/\/ Sums two numbers/);
    assert.match(fs.readFileSync(path.join(repo, "math.js"), "utf8"), /a \+ b/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test("QwenWorkerEngine escalates early on repeated identical verification error and blocks denied commands", async () => {
  const repo = initRepo();
  try {
    let calls = 0;
    const stuckDriver: WorkerDriver = {
      async run() {
        calls += 1;
        return { text: "No idea", exitCode: 0, stderr: "" };
      },
    };
    const config = getDefaultConfig();
    config.workers.maxRetries = 5;
    const engine = new QwenWorkerEngine({ config, driver: stuckDriver });

    const report = await engine.implement({
      cwd: repo,
      task: {
        title: "stuck-task",
        objective: "Make failing test pass",
        scope_files: [],
        constraints: [],
        acceptance_criteria: [],
        verify_cmd: "node -e 'console.error(\"Fatal: missing widget\"); process.exit(1)'",
      },
    });

    assert.equal(report.status, "needs_escalation");
    assert.equal(report.verify_passed, false);
    assert.equal(report.attempts, 2); // Stopped early instead of burning all 5 retries!
    assert.equal(calls, 2);
    assert.match(report.failure_diagnosis ?? "", /same error signature twice/);
    engine.discard({ cwd: repo, task_id: report.task_id });

    // Denylisted command must be blocked.
    const verifyBlocked = await engine.verify({ cwd: repo, commands: ["git push --force origin main"] });
    assert.equal(verifyBlocked.passed, false);
    assert.equal(verifyBlocked.results[0].blocked, true);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
