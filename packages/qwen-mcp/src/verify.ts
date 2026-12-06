import { spawn } from "node:child_process";
import { checkCommandSafety, truncateLines, type VerifyReport } from "@awsom/core";

export interface RunVerifyOptions {
  cwd: string;
  taskId?: string;
  commands: string[];
  denylist: readonly string[];
  timeoutMs: number;
  maxOutputLines: number;
}

async function runSingleCommand(
  cwd: string,
  command: string,
  timeoutMs: number,
  maxOutputLines: number
): Promise<{ exitCode: number; output: string; durationMs: number }> {
  const start = Date.now();
  return new Promise((resolve) => {
    const child = spawn("bash", ["-lc", command], {
      cwd,
      env: { ...process.env },
      stdio: ["ignore", "pipe", "pipe"],
    });

    const chunks: Buffer[] = [];
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 3_000).unref();
    }, timeoutMs);

    child.stdout.on("data", (d: Buffer) => chunks.push(d));
    child.stderr.on("data", (d: Buffer) => chunks.push(d));

    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({
        exitCode: 1,
        output: `Failed to execute command: ${err.message}`,
        durationMs: Date.now() - start,
      });
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      const timedPrefix = timedOut ? `[timed out after ${timeoutMs}ms]\n` : "";
      const { text } = truncateLines(`${timedPrefix}${raw}`.trim(), maxOutputLines);
      resolve({
        exitCode: timedOut ? 124 : (code ?? 1),
        output: text,
        durationMs: Date.now() - start,
      });
    });
  });
}

export async function runVerificationCommands(options: RunVerifyOptions): Promise<VerifyReport> {
  const results: VerifyReport["results"] = [];
  let allPassed = true;

  for (const command of options.commands) {
    const safety = checkCommandSafety(command, options.denylist);
    if (safety.denied) {
      allPassed = false;
      results.push({
        command,
        exit_code: 126,
        passed: false,
        blocked: true,
        output: `Blocked by commandDenylist rule: "${safety.matchedRule}"`,
        duration_ms: 0,
      });
      continue;
    }

    const res = await runSingleCommand(
      options.cwd,
      command,
      options.timeoutMs,
      options.maxOutputLines
    );
    const passed = res.exitCode === 0;
    if (!passed) allPassed = false;
    results.push({
      command,
      exit_code: res.exitCode,
      passed,
      blocked: false,
      output: res.output,
      duration_ms: res.durationMs,
    });
  }

  return {
    task_id: options.taskId,
    cwd: options.cwd,
    passed: allPassed,
    results,
  };
}
