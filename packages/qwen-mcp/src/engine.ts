import {
  SessionStore,
  TaskPacketSchema,
  WorktreeManager,
  checkCommandSafety,
  fingerprintError,
  truncateLines,
  type ApplyResult,
  type AwsomConfig,
  type DiscardResult,
  type ExecutionReport,
  type ResearchBrief,
  type TaskPacket,
  type VerifyReport,
  type WorkspaceDiffReport,
} from "@awsom/core";
import { createWorkerDriver, type WorkerDriver } from "./driver.js";
import { runVerificationCommands } from "./verify.js";

function extractJsonBlock(text: string): unknown | null {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : text.trim();
  try {
    return JSON.parse(candidate);
  } catch {
    const firstBrace = candidate.indexOf("{");
    const lastBrace = candidate.lastIndexOf("}");
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      try {
        return JSON.parse(candidate.slice(firstBrace, lastBrace + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}

function buildExplorePrompt(goal: string, paths: string[], thoroughness: string): string {
  const scope = paths.length > 0 ? `Focus on paths: ${paths.join(", ")}` : "Search across the workspace.";
  return [
    "You are Qwen Explore, a read-only codebase research specialist reporting to the Architect (Gemini Neon).",
    `Thoroughness: ${thoroughness}`,
    `Goal: ${goal}`,
    scope,
    "",
    "Instructions:",
    "- Do NOT modify any files.",
    "- Inspect only what is needed to answer the goal accurately.",
    "- Return a concise JSON object with this exact shape:",
    '  { "summary": string, "relevant_files": [{ "path": string, "lines": string, "role": string }], "key_symbols": string[], "open_questions": string[] }',
  ].join("\n");
}

function buildImplementPrompt(
  task: TaskPacket,
  attempt: number,
  maxRetries: number,
  previousFailure?: string
): string {
  const sections: string[] = [
    "You are Qwen Coder, an autonomous implementation worker operating inside an isolated git worktree.",
    `Task: ${task.title}`,
    `Attempt: ${attempt} of ${maxRetries}`,
    "",
    "Objective:",
    task.objective,
  ];

  if (task.scope_files.length > 0) {
    sections.push("", "Target / Scope Files:", ...task.scope_files.map((f) => `- ${f}`));
  }
  if (task.constraints.length > 0) {
    sections.push("", "Constraints:", ...task.constraints.map((c) => `- ${c}`));
  }
  if (task.acceptance_criteria.length > 0) {
    sections.push("", "Acceptance Criteria:", ...task.acceptance_criteria.map((a) => `- ${a}`));
  }
  if (task.verify_cmd) {
    sections.push("", `Verification Command (will be checked after your edits): \`${task.verify_cmd}\``);
  }
  if (previousFailure) {
    sections.push(
      "",
      "Previous Attempt Verification Failure — diagnose and fix the root cause:",
      "```",
      previousFailure,
      "```"
    );
  }
  sections.push(
    "",
    "Rules:",
    "- Make clean, minimal edits only within this worktree.",
    "- Do NOT run git push, git reset --hard, or touch files outside the repository.",
    "- End with a concise summary (3-6 bullets) of what you changed and why."
  );

  return sections.join("\n");
}

function buildIteratePrompt(feedback: string, verifyCmd?: string, previousFailure?: string): string {
  const sections = [
    "You are Qwen Coder continuing work inside an existing task worktree based on Architect review feedback.",
    "",
    "Architect Review Feedback:",
    feedback,
  ];
  if (verifyCmd) {
    sections.push("", `Verification Command: \`${verifyCmd}\``);
  }
  if (previousFailure) {
    sections.push("", "Latest Verification Failure:", "```", previousFailure, "```");
  }
  sections.push("", "Apply the requested adjustments cleanly and finish with a concise summary.");
  return sections.join("\n");
}

export interface QwenWorkerEngineOptions {
  config: AwsomConfig;
  driver?: WorkerDriver;
  worktrees?: WorktreeManager;
  sessionStore?: SessionStore;
  ocSessionId?: string;
}

export class QwenWorkerEngine {
  readonly config: AwsomConfig;
  readonly driver: WorkerDriver;
  readonly worktrees: WorktreeManager;
  readonly sessionStore: SessionStore;
  readonly ocSessionId?: string;

  constructor(options: QwenWorkerEngineOptions) {
    this.config = options.config;
    this.driver = options.driver ?? createWorkerDriver(options.config);
    this.worktrees = options.worktrees ?? new WorktreeManager(options.config);
    this.sessionStore = options.sessionStore ?? new SessionStore();
    this.ocSessionId = options.ocSessionId;
  }

  async explore(input: {
    cwd: string;
    goal: string;
    paths?: string[];
    thoroughness?: "quick" | "medium" | "thorough";
  }): Promise<ResearchBrief> {
    const thoroughness = input.thoroughness ?? "medium";
    const prompt = buildExplorePrompt(input.goal, input.paths ?? [], thoroughness);
    const run = await this.driver.run({
      cwd: input.cwd,
      model: this.config.workers.exploreModel,
      agent: this.config.workers.driver === "opencode" ? "explore" : undefined,
      prompt,
      autoApprove: this.config.workers.autoApprove,
      timeoutMs: this.config.workers.workerTimeoutMs,
    });

    if (this.ocSessionId) {
      this.sessionStore.recordQwenTask(this.ocSessionId, input.cwd);
    }

    const parsed = extractJsonBlock(run.text) as Partial<ResearchBrief> | null;
    if (parsed && typeof parsed.summary === "string") {
      return {
        goal: input.goal,
        thoroughness,
        summary: parsed.summary,
        relevant_files: Array.isArray(parsed.relevant_files) ? parsed.relevant_files : [],
        key_symbols: Array.isArray(parsed.key_symbols) ? parsed.key_symbols : [],
        open_questions: Array.isArray(parsed.open_questions) ? parsed.open_questions : [],
      };
    }

    const fallbackText = run.text || run.stderr || "No output from Qwen explore worker.";
    return {
      goal: input.goal,
      thoroughness,
      summary: truncateLines(fallbackText, 40).text,
      relevant_files: [],
      key_symbols: [],
      open_questions: [],
      raw_fallback: truncateLines(fallbackText, 120).text,
    };
  }

  async implement(input: { cwd: string; task: TaskPacket }): Promise<ExecutionReport> {
    const task = TaskPacketSchema.parse(input.task);

    if (task.verify_cmd) {
      const check = checkCommandSafety(task.verify_cmd, this.config.workers.commandDenylist);
      if (check.denied) {
        return {
          task_id: "blocked",
          mode: "direct",
          status: "blocked",
          summary: `verify_cmd blocked by safety denylist rule: "${check.matchedRule}"`,
          files_changed: [],
          diff_stat: "",
          diff_excerpt: "",
          diff_truncated: false,
          verify_passed: false,
          verify_output: `Blocked command: ${task.verify_cmd}`,
          attempts: 1,
          failure_diagnosis: `Command violated denylist rule "${check.matchedRule}".`,
          warnings: [],
        };
      }
    }

    const meta = this.worktrees.createTask(input.cwd, task.title);
    const warnings = meta.warning ? [meta.warning] : [];
    const maxRetries = task.max_retries ?? this.config.workers.maxRetries;

    const loopResult = await this.runEditVerifyLoop({
      workDir: meta.worktreePath,
      taskId: meta.taskId,
      maxRetries,
      verifyCmd: task.verify_cmd,
      makePrompt: (attempt, prevFailure) => buildImplementPrompt(task, attempt, maxRetries, prevFailure),
    });

    if (this.ocSessionId) {
      this.sessionStore.recordQwenTask(this.ocSessionId, input.cwd);
    }

    const diff = this.worktrees.getTaskDiff(input.cwd, meta.taskId);

    let status: ExecutionReport["status"] = loopResult.verifyPassed
      ? "ready_for_review"
      : "needs_escalation";

    if (loopResult.verifyPassed && this.config.worktree.autoApplyOnGreen && meta.mode === "worktree") {
      const applyRes = this.worktrees.applyTask(input.cwd, meta.taskId);
      if (applyRes.applied) {
        status = "applied";
      } else {
        status = "needs_escalation";
        warnings.push(applyRes.message);
      }
    }

    return {
      task_id: meta.taskId,
      mode: meta.mode,
      worktree_path: status === "applied" ? undefined : meta.worktreePath,
      status,
      summary: loopResult.summary,
      files_changed: diff.files_changed,
      diff_stat: diff.diff_stat,
      diff_excerpt: diff.diff,
      diff_truncated: diff.truncated,
      verify_passed: loopResult.verifyPassed,
      verify_output: loopResult.verifyOutput,
      attempts: loopResult.attempts,
      failure_diagnosis: loopResult.failureDiagnosis,
      warnings,
    };
  }

  async iterate(input: {
    cwd: string;
    task_id: string;
    feedback: string;
    verify_cmd?: string;
    max_retries?: number;
  }): Promise<ExecutionReport> {
    const meta = this.worktrees.getTaskMeta(input.cwd, input.task_id);
    if (!meta) {
      return {
        task_id: input.task_id,
        mode: "direct",
        status: "blocked",
        summary: `Task worktree '${input.task_id}' not found.`,
        files_changed: [],
        diff_stat: "",
        diff_excerpt: "",
        diff_truncated: false,
        verify_passed: false,
        verify_output: "",
        attempts: 1,
        failure_diagnosis: `Unknown task_id '${input.task_id}'.`,
        warnings: [],
      };
    }

    const maxRetries = input.max_retries ?? this.config.workers.maxRetries;
    const loopResult = await this.runEditVerifyLoop({
      workDir: meta.worktreePath,
      taskId: meta.taskId,
      maxRetries,
      verifyCmd: input.verify_cmd,
      makePrompt: (_attempt, prevFailure) => buildIteratePrompt(input.feedback, input.verify_cmd, prevFailure),
    });

    if (this.ocSessionId) {
      this.sessionStore.recordQwenTask(this.ocSessionId, input.cwd);
    }

    const diff = this.worktrees.getTaskDiff(input.cwd, meta.taskId);
    return {
      task_id: meta.taskId,
      mode: meta.mode,
      worktree_path: meta.worktreePath,
      status: loopResult.verifyPassed ? "ready_for_review" : "needs_escalation",
      summary: loopResult.summary,
      files_changed: diff.files_changed,
      diff_stat: diff.diff_stat,
      diff_excerpt: diff.diff,
      diff_truncated: diff.truncated,
      verify_passed: loopResult.verifyPassed,
      verify_output: loopResult.verifyOutput,
      attempts: loopResult.attempts,
      failure_diagnosis: loopResult.failureDiagnosis,
      warnings: meta.warning ? [meta.warning] : [],
    };
  }

  private async runEditVerifyLoop(params: {
    workDir: string;
    taskId: string;
    maxRetries: number;
    verifyCmd?: string;
    makePrompt: (attempt: number, prevFailure?: string) => string;
  }): Promise<{
    summary: string;
    verifyPassed: boolean;
    verifyOutput: string;
    attempts: number;
    failureDiagnosis?: string;
  }> {
    let attempts = 0;
    let lastSummary = "";
    let lastVerifyOutput = "";
    let verifyPassed = !params.verifyCmd;
    let failureDiagnosis: string | undefined;
    const seenErrorFingerprints = new Set<string>();
    let prevFailure: string | undefined;

    for (let attempt = 1; attempt <= params.maxRetries; attempt++) {
      attempts = attempt;
      const run = await this.driver.run({
        cwd: params.workDir,
        model: this.config.workers.coderModel,
        prompt: params.makePrompt(attempt, prevFailure),
        autoApprove: this.config.workers.autoApprove,
        timeoutMs: this.config.workers.workerTimeoutMs,
      });

      lastSummary = run.text || run.stderr || "(no worker summary returned)";

      if (run.exitCode !== 0 && !params.verifyCmd) {
        verifyPassed = false;
        lastVerifyOutput = run.stderr || `Worker exited with code ${run.exitCode}`;
        failureDiagnosis = `Worker process exited with non-zero status ${run.exitCode}.`;
        prevFailure = lastVerifyOutput;
        continue;
      }

      if (!params.verifyCmd) {
        verifyPassed = true;
        break;
      }

      const verifyReport = await runVerificationCommands({
        cwd: params.workDir,
        taskId: params.taskId,
        commands: [params.verifyCmd],
        denylist: this.config.workers.commandDenylist,
        timeoutMs: this.config.workers.workerTimeoutMs,
        maxOutputLines: this.config.guardrails.verifyOutputMaxLines,
      });

      const first = verifyReport.results[0];
      lastVerifyOutput = first?.output ?? "";
      verifyPassed = verifyReport.passed;

      if (verifyPassed) {
        failureDiagnosis = undefined;
        break;
      }

      const fp = fingerprintError(lastVerifyOutput || `exit:${first?.exit_code ?? 1}`);
      if (this.config.guardrails.escalateOnRepeatedFailure && seenErrorFingerprints.has(fp)) {
        failureDiagnosis = `Escalated early on attempt ${attempt}: verification failed with the same error signature twice (${fp}).`;
        break;
      }
      seenErrorFingerprints.add(fp);
      prevFailure = lastVerifyOutput || `Command exited with code ${first?.exit_code ?? 1}`;
      failureDiagnosis = `Verification command failed after ${attempt} attempt(s) (exit ${first?.exit_code ?? 1}).`;
    }

    return {
      summary: truncateLines(lastSummary, 60).text,
      verifyPassed,
      verifyOutput: lastVerifyOutput,
      attempts,
      failureDiagnosis,
    };
  }

  async verify(input: { cwd: string; commands: string[]; task_id?: string }): Promise<VerifyReport> {
    let targetDir = input.cwd;
    if (input.task_id) {
      const meta = this.worktrees.getTaskMeta(input.cwd, input.task_id);
      if (!meta) {
        return {
          task_id: input.task_id,
          cwd: input.cwd,
          passed: false,
          results: [
            {
              command: input.commands.join(" && "),
              exit_code: 1,
              passed: false,
              blocked: false,
              output: `Unknown task_id '${input.task_id}'.`,
              duration_ms: 0,
            },
          ],
        };
      }
      targetDir = meta.worktreePath;
    }

    return runVerificationCommands({
      cwd: targetDir,
      taskId: input.task_id,
      commands: input.commands,
      denylist: this.config.workers.commandDenylist,
      timeoutMs: this.config.workers.workerTimeoutMs,
      maxOutputLines: this.config.guardrails.verifyOutputMaxLines,
    });
  }

  apply(input: { cwd: string; task_id: string }): ApplyResult {
    return this.worktrees.applyTask(input.cwd, input.task_id);
  }

  discard(input: { cwd: string; task_id: string }): DiscardResult {
    return this.worktrees.discardTask(input.cwd, input.task_id);
  }

  workspaceDiff(input: {
    cwd: string;
    task_id?: string;
    ref?: string;
    max_lines?: number;
  }): WorkspaceDiffReport {
    if (input.task_id) {
      const res = this.worktrees.getTaskDiff(input.cwd, input.task_id, {
        maxLines: input.max_lines,
      });
      return {
        task_id: res.task_id,
        cwd: res.cwd,
        files_changed: res.files_changed,
        diff_stat: res.diff_stat,
        diff: res.diff,
        truncated: res.truncated,
      };
    }
    return this.worktrees.getWorkspaceDiff(input.cwd, input.ref, { maxLines: input.max_lines });
  }
}
