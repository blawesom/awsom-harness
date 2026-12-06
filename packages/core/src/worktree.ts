import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { AwsomConfig } from "./config.js";
import type { ApplyResult, DiscardResult, WorkspaceDiffReport } from "./contracts.js";
import { sanitizeTaskId, truncateLines } from "./safety.js";

const GIT_SNAPSHOT_ENV: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: "awsom-harness",
  GIT_AUTHOR_EMAIL: "awsom@localhost",
  GIT_COMMITTER_NAME: "awsom-harness",
  GIT_COMMITTER_EMAIL: "awsom@localhost",
};

interface GitResult {
  status: number;
  stdout: Buffer;
  stderr: Buffer;
}

function runGit(
  cwd: string,
  args: string[],
  options: { input?: Buffer | string; env?: NodeJS.ProcessEnv } = {}
): GitResult {
  const res = spawnSync("git", args, {
    cwd,
    input: options.input,
    env: options.env ?? process.env,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (res.error) {
    throw res.error;
  }
  return {
    status: res.status ?? 1,
    stdout: res.stdout ?? Buffer.alloc(0),
    stderr: res.stderr ?? Buffer.alloc(0),
  };
}

function runGitOrThrow(
  cwd: string,
  args: string[],
  options: { input?: Buffer | string; env?: NodeJS.ProcessEnv } = {}
): Buffer {
  const res = runGit(cwd, args, options);
  if (res.status !== 0) {
    const errText = res.stderr.toString("utf8").trim() || res.stdout.toString("utf8").trim();
    throw new Error(`git ${args.join(" ")} failed (exit ${res.status}): ${errText}`);
  }
  return res.stdout;
}

export interface WorktreeTaskMeta {
  taskId: string;
  mode: "worktree" | "direct";
  repoRoot: string;
  worktreePath: string;
  branchName?: string;
  baseSha?: string;
  hadDirtyBase: boolean;
  createdAt: string;
  warning?: string;
}

export interface WorkingTreeFingerprint {
  isGit: boolean;
  repoRoot?: string;
  headSha?: string;
  diffStat: string;
  diffHash: string;
}

export class WorktreeManager {
  private readonly worktreeDirName: string;
  private readonly baseMode: "head-plus-dirty" | "head";
  private readonly fallbackToDirect: boolean;
  private readonly diffExcerptMaxLines: number;

  constructor(config?: Pick<AwsomConfig, "worktree" | "guardrails">) {
    this.worktreeDirName = config?.worktree.dir ?? ".awsom-worktrees";
    this.baseMode = config?.worktree.base ?? "head-plus-dirty";
    this.fallbackToDirect = config?.worktree.fallbackToDirect ?? true;
    this.diffExcerptMaxLines = config?.guardrails.diffExcerptMaxLines ?? 250;
  }

  getRepoRoot(cwd: string): string | null {
    const res = runGit(cwd, ["rev-parse", "--show-toplevel"]);
    if (res.status !== 0) return null;
    const out = res.stdout.toString("utf8").trim();
    return out || null;
  }

  hasHeadCommit(repoRoot: string): boolean {
    return runGit(repoRoot, ["rev-parse", "--verify", "HEAD"]).status === 0;
  }

  private getMetaDir(repoRoot: string): string {
    return path.join(repoRoot, this.worktreeDirName, ".meta");
  }

  private getMetaPath(repoRoot: string, taskId: string): string {
    return path.join(this.getMetaDir(repoRoot), `${taskId}.json`);
  }

  private saveMeta(meta: WorktreeTaskMeta): void {
    const metaDir = this.getMetaDir(meta.repoRoot);
    fs.mkdirSync(metaDir, { recursive: true });
    const metaPath = this.getMetaPath(meta.repoRoot, meta.taskId);
    const tmpPath = `${metaPath}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmpPath, `${JSON.stringify(meta, null, 2)}\n`, "utf8");
    fs.renameSync(tmpPath, metaPath);
  }

  getTaskMeta(cwd: string, taskId: string): WorktreeTaskMeta | null {
    const root = this.getRepoRoot(cwd) ?? path.resolve(cwd);
    const metaPath = this.getMetaPath(root, taskId);
    if (!fs.existsSync(metaPath)) return null;
    try {
      return JSON.parse(fs.readFileSync(metaPath, "utf8")) as WorktreeTaskMeta;
    } catch {
      return null;
    }
  }

  listTasks(cwd: string): WorktreeTaskMeta[] {
    const root = this.getRepoRoot(cwd) ?? path.resolve(cwd);
    const metaDir = this.getMetaDir(root);
    if (!fs.existsSync(metaDir)) return [];
    const results: WorktreeTaskMeta[] = [];
    for (const entry of fs.readdirSync(metaDir)) {
      if (!entry.endsWith(".json")) continue;
      try {
        const meta = JSON.parse(fs.readFileSync(path.join(metaDir, entry), "utf8")) as WorktreeTaskMeta;
        results.push(meta);
      } catch {
        // Skip corrupt meta file.
      }
    }
    return results.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  /**
   * Creates an isolated git worktree for a task. If baseMode is "head-plus-dirty",
   * uncommitted working-tree changes are snapshotted into the worktree base commit
   * so diffs only capture edits made by the worker.
   */
  createTask(cwd: string, rawTaskId?: string): WorktreeTaskMeta {
    const resolvedCwd = path.resolve(cwd);
    const uniqueSuffix = crypto.randomBytes(3).toString("hex");
    const taskId = rawTaskId ? sanitizeTaskId(rawTaskId) : `task-${Date.now()}-${uniqueSuffix}`;

    const repoRoot = this.getRepoRoot(resolvedCwd);
    if (!repoRoot) {
      if (!this.fallbackToDirect) {
        throw new Error(`Not a git repository: ${resolvedCwd}`);
      }
      const directMeta: WorktreeTaskMeta = {
        taskId,
        mode: "direct",
        repoRoot: resolvedCwd,
        worktreePath: resolvedCwd,
        hadDirtyBase: false,
        createdAt: new Date().toISOString(),
        warning: "Workspace is not a git repository; running directly on workspace without worktree isolation.",
      };
      this.saveMeta(directMeta);
      return directMeta;
    }

    if (!this.hasHeadCommit(repoRoot)) {
      if (!this.fallbackToDirect) {
        throw new Error(`Git repository has no commits yet: ${repoRoot}`);
      }
      const directMeta: WorktreeTaskMeta = {
        taskId,
        mode: "direct",
        repoRoot,
        worktreePath: repoRoot,
        hadDirtyBase: false,
        createdAt: new Date().toISOString(),
        warning: "Git repository has no commits yet; running directly without worktree isolation.",
      };
      this.saveMeta(directMeta);
      return directMeta;
    }

    const worktreeBaseDir = path.join(repoRoot, this.worktreeDirName);
    fs.mkdirSync(worktreeBaseDir, { recursive: true });

    let finalTaskId = taskId;
    if (fs.existsSync(path.join(worktreeBaseDir, finalTaskId))) {
      finalTaskId = `${taskId}-${uniqueSuffix}`;
    }

    const worktreePath = path.join(worktreeBaseDir, finalTaskId);
    const branchName = `awsom/${finalTaskId}`;
    const headSha = runGitOrThrow(repoRoot, ["rev-parse", "HEAD"]).toString("utf8").trim();

    runGitOrThrow(repoRoot, ["worktree", "add", "-b", branchName, worktreePath, headSha]);

    let baseSha = headSha;
    let hadDirtyBase = false;

    if (this.baseMode === "head-plus-dirty") {
      try {
        // 1. Apply tracked diffs (both staged and unstaged relative to HEAD).
        const trackedDiff = runGitOrThrow(repoRoot, ["diff", "HEAD", "--binary"]);
        if (trackedDiff.length > 0) {
          runGitOrThrow(worktreePath, ["apply", "--whitespace=nowarn"], { input: trackedDiff });
          hadDirtyBase = true;
        }

        // 2. Copy untracked non-ignored files (excluding the worktree directory itself).
        const untrackedBuf = runGitOrThrow(repoRoot, ["ls-files", "--others", "--exclude-standard", "-z"]);
        const relFiles = untrackedBuf
          .toString("utf8")
          .split("\0")
          .filter((p) => p.length > 0);

        const ignoredPrefix = `${this.worktreeDirName.replace(/\/+$/, "")}/`;
        for (const rel of relFiles) {
          if (rel === this.worktreeDirName || rel.startsWith(ignoredPrefix)) continue;
          const src = path.join(repoRoot, rel);
          const dst = path.join(worktreePath, rel);
          if (!fs.existsSync(src)) continue;
          const stat = fs.lstatSync(src);
          fs.mkdirSync(path.dirname(dst), { recursive: true });
          if (stat.isSymbolicLink()) {
            const linkTarget = fs.readlinkSync(src);
            if (fs.existsSync(dst)) fs.rmSync(dst, { force: true });
            fs.symlinkSync(linkTarget, dst);
            hadDirtyBase = true;
          } else if (stat.isFile()) {
            fs.copyFileSync(src, dst);
            fs.chmodSync(dst, stat.mode);
            hadDirtyBase = true;
          }
        }

        // 3. Snapshot dirty base as a commit inside the worktree so worker diff stays clean.
        if (hadDirtyBase) {
          runGitOrThrow(worktreePath, ["add", "-A"], { env: GIT_SNAPSHOT_ENV });
          const status = runGitOrThrow(worktreePath, ["status", "--porcelain"]).toString("utf8").trim();
          if (status.length > 0) {
            runGitOrThrow(
              worktreePath,
              ["commit", "--no-verify", "-m", "awsom: baseline snapshot (pre-task)"],
              { env: GIT_SNAPSHOT_ENV }
            );
            baseSha = runGitOrThrow(worktreePath, ["rev-parse", "HEAD"]).toString("utf8").trim();
          }
        }
      } catch (err) {
        // Clean up the worktree on failure so no orphan remains.
        runGit(repoRoot, ["worktree", "remove", "--force", worktreePath]);
        runGit(repoRoot, ["branch", "-D", branchName]);
        throw err;
      }
    }

    const meta: WorktreeTaskMeta = {
      taskId: finalTaskId,
      mode: "worktree",
      repoRoot,
      worktreePath,
      branchName,
      baseSha,
      hadDirtyBase,
      createdAt: new Date().toISOString(),
    };
    this.saveMeta(meta);
    return meta;
  }

  private stageIntentToAdd(dir: string): void {
    // Include new untracked non-ignored files in `git diff <base>` without committing.
    const untracked = runGit(dir, ["ls-files", "--others", "--exclude-standard", "-z"]);
    if (untracked.status !== 0) return;
    const files = untracked.stdout
      .toString("utf8")
      .split("\0")
      .filter((p) => p.length > 0 && !p.startsWith(`${this.worktreeDirName}/`) && p !== this.worktreeDirName);
    if (files.length === 0) return;
    runGit(dir, ["add", "-N", "--", ...files]);
  }

  getTaskDiff(
    cwd: string,
    taskId: string,
    options: { maxLines?: number } = {}
  ): WorkspaceDiffReport & { binaryPatch: Buffer } {
    const meta = this.getTaskMeta(cwd, taskId);
    if (!meta) {
      throw new Error(`Unknown task_id: ${taskId}`);
    }
    if (meta.mode === "direct" || !meta.baseSha) {
      const report = this.getWorkspaceDiff(meta.repoRoot, undefined, options);
      return { ...report, task_id: taskId, binaryPatch: Buffer.from(report.diff, "utf8") };
    }
    if (!fs.existsSync(meta.worktreePath)) {
      throw new Error(`Worktree path missing for task ${taskId}: ${meta.worktreePath}`);
    }

    this.stageIntentToAdd(meta.worktreePath);

    const filesChanged = runGitOrThrow(meta.worktreePath, ["diff", "--name-only", meta.baseSha])
      .toString("utf8")
      .split(/\r?\n/)
      .filter(Boolean);
    const diffStat = runGitOrThrow(meta.worktreePath, ["diff", "--stat", meta.baseSha])
      .toString("utf8")
      .trim();
    const binaryPatch = runGitOrThrow(meta.worktreePath, ["diff", "--binary", meta.baseSha]);
    const textDiff = runGitOrThrow(meta.worktreePath, ["diff", meta.baseSha]).toString("utf8");

    const maxLines = options.maxLines ?? this.diffExcerptMaxLines;
    const { text, truncated } = truncateLines(textDiff, maxLines);

    return {
      task_id: taskId,
      cwd: meta.worktreePath,
      files_changed: filesChanged,
      diff_stat: diffStat,
      diff: text,
      truncated,
      binaryPatch,
    };
  }

  getWorkspaceDiff(
    cwd: string,
    ref?: string,
    options: { maxLines?: number } = {}
  ): WorkspaceDiffReport {
    const repoRoot = this.getRepoRoot(cwd);
    if (!repoRoot) {
      return {
        cwd: path.resolve(cwd),
        files_changed: [],
        diff_stat: "",
        diff: "",
        truncated: false,
      };
    }

    const baseArgs = ref ? [ref] : this.hasHeadCommit(repoRoot) ? ["HEAD"] : [];
    const filesChanged = runGit(repoRoot, ["diff", "--name-only", ...baseArgs])
      .stdout.toString("utf8")
      .split(/\r?\n/)
      .filter(Boolean);
    const diffStat = runGit(repoRoot, ["diff", "--stat", ...baseArgs])
      .stdout.toString("utf8")
      .trim();
    const rawDiff = runGit(repoRoot, ["diff", ...baseArgs]).stdout.toString("utf8");

    const maxLines = options.maxLines ?? this.diffExcerptMaxLines;
    const { text, truncated } = truncateLines(rawDiff, maxLines);
    return {
      cwd: repoRoot,
      files_changed: filesChanged,
      diff_stat: diffStat,
      diff: text,
      truncated,
    };
  }

  applyTask(cwd: string, taskId: string): ApplyResult {
    const meta = this.getTaskMeta(cwd, taskId);
    if (!meta) {
      return {
        task_id: taskId,
        applied: false,
        conflict: false,
        files_changed: [],
        message: `Task '${taskId}' not found.`,
        worktree_retained: false,
      };
    }

    if (meta.mode === "direct") {
      this.removeMetaFile(meta.repoRoot, taskId);
      return {
        task_id: taskId,
        applied: true,
        conflict: false,
        files_changed: [],
        message: `Task '${taskId}' ran in direct mode; changes are already in the working tree.`,
        worktree_retained: false,
      };
    }

    const { binaryPatch, files_changed } = this.getTaskDiff(cwd, taskId);
    if (binaryPatch.length === 0) {
      this.cleanupWorktreeInternal(meta);
      return {
        task_id: taskId,
        applied: true,
        conflict: false,
        files_changed: [],
        message: `Task '${taskId}' had no changes to apply; worktree cleaned up.`,
        worktree_retained: false,
      };
    }

    // Dry-run check first so we NEVER leave the main tree half-patched on conflict.
    const check = runGit(meta.repoRoot, ["apply", "--check", "--whitespace=nowarn"], {
      input: binaryPatch,
    });
    if (check.status !== 0) {
      const errMsg = check.stderr.toString("utf8").trim() || "Patch failed to apply cleanly.";
      return {
        task_id: taskId,
        applied: false,
        conflict: true,
        files_changed,
        message: `Conflict detected while checking patch for '${taskId}'. Main tree untouched; worktree retained at ${meta.worktreePath}. Details: ${errMsg}`,
        worktree_retained: true,
      };
    }

    runGitOrThrow(meta.repoRoot, ["apply", "--whitespace=nowarn"], { input: binaryPatch });
    this.cleanupWorktreeInternal(meta);

    return {
      task_id: taskId,
      applied: true,
      conflict: false,
      files_changed,
      message: `Applied ${files_changed.length} file(s) from task '${taskId}' onto ${meta.repoRoot} and removed worktree.`,
      worktree_retained: false,
    };
  }

  discardTask(cwd: string, taskId: string): DiscardResult {
    const meta = this.getTaskMeta(cwd, taskId);
    if (!meta) {
      return {
        task_id: taskId,
        discarded: false,
        message: `Task '${taskId}' not found.`,
      };
    }
    this.cleanupWorktreeInternal(meta);
    return {
      task_id: taskId,
      discarded: true,
      message: `Discarded task '${taskId}' and cleaned up worktree.`,
    };
  }

  private removeMetaFile(repoRoot: string, taskId: string): void {
    const metaPath = this.getMetaPath(repoRoot, taskId);
    if (fs.existsSync(metaPath)) {
      fs.rmSync(metaPath, { force: true });
    }
  }

  private cleanupWorktreeInternal(meta: WorktreeTaskMeta): void {
    if (meta.mode === "worktree") {
      if (fs.existsSync(meta.worktreePath)) {
        const res = runGit(meta.repoRoot, ["worktree", "remove", "--force", meta.worktreePath]);
        if (res.status !== 0) {
          fs.rmSync(meta.worktreePath, { recursive: true, force: true });
          runGit(meta.repoRoot, ["worktree", "prune"]);
        }
      } else {
        runGit(meta.repoRoot, ["worktree", "prune"]);
      }
      if (meta.branchName) {
        runGit(meta.repoRoot, ["branch", "-D", meta.branchName]);
      }
    }
    this.removeMetaFile(meta.repoRoot, meta.taskId);
  }

  cleanStale(cwd: string, maxAgeMs = 0): { removed: string[] } {
    const root = this.getRepoRoot(cwd);
    if (!root) return { removed: [] };

    const now = Date.now();
    const removed: string[] = [];
    for (const meta of this.listTasks(root)) {
      const age = now - Date.parse(meta.createdAt);
      if (maxAgeMs <= 0 || age >= maxAgeMs) {
        this.cleanupWorktreeInternal(meta);
        removed.push(meta.taskId);
      }
    }
    runGit(root, ["worktree", "prune"]);
    return { removed };
  }

  getWorkingTreeFingerprint(cwd: string): WorkingTreeFingerprint {
    const repoRoot = this.getRepoRoot(cwd);
    if (!repoRoot || !this.hasHeadCommit(repoRoot)) {
      return { isGit: false, diffStat: "", diffHash: "" };
    }
    const headSha = runGit(repoRoot, ["rev-parse", "HEAD"]).stdout.toString("utf8").trim();
    const statusPorcelain = runGit(repoRoot, ["status", "--porcelain"]).stdout.toString("utf8");
    const diffStat = runGit(repoRoot, ["diff", "--stat", "HEAD"]).stdout.toString("utf8").trim();
    const diffRaw = runGit(repoRoot, ["diff", "HEAD"]).stdout;
    const hash = crypto
      .createHash("sha256")
      .update(headSha)
      .update("\0")
      .update(statusPorcelain)
      .update("\0")
      .update(diffRaw)
      .digest("hex")
      .slice(0, 16);

    return {
      isGit: true,
      repoRoot,
      headSha,
      diffStat,
      diffHash: hash,
    };
  }
}
