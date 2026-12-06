import { z } from "zod";

export const TaskPacketSchema = z.object({
  title: z.string().min(1),
  objective: z.string().min(1),
  scope_files: z.array(z.string()).default([]),
  constraints: z.array(z.string()).default([]),
  acceptance_criteria: z.array(z.string()).default([]),
  verify_cmd: z.string().optional(),
  max_retries: z.number().int().min(1).max(10).optional(),
});
export type TaskPacket = z.infer<typeof TaskPacketSchema>;

export const ExecutionReportSchema = z.object({
  task_id: z.string(),
  mode: z.enum(["worktree", "direct"]),
  worktree_path: z.string().optional(),
  status: z.enum(["ready_for_review", "applied", "needs_escalation", "blocked"]),
  summary: z.string(),
  files_changed: z.array(z.string()),
  diff_stat: z.string(),
  diff_excerpt: z.string(),
  diff_truncated: z.boolean().default(false),
  verify_passed: z.boolean(),
  verify_output: z.string(),
  attempts: z.number().int().min(1),
  failure_diagnosis: z.string().optional(),
  warnings: z.array(z.string()).default([]),
});
export type ExecutionReport = z.infer<typeof ExecutionReportSchema>;

export const ResearchBriefSchema = z.object({
  goal: z.string(),
  thoroughness: z.enum(["quick", "medium", "thorough"]),
  summary: z.string(),
  relevant_files: z
    .array(
      z.object({
        path: z.string(),
        lines: z.string().optional(),
        role: z.string(),
      })
    )
    .default([]),
  key_symbols: z.array(z.string()).default([]),
  open_questions: z.array(z.string()).default([]),
  raw_fallback: z.string().optional(),
});
export type ResearchBrief = z.infer<typeof ResearchBriefSchema>;

export const VerifyReportSchema = z.object({
  task_id: z.string().optional(),
  cwd: z.string(),
  passed: z.boolean(),
  results: z.array(
    z.object({
      command: z.string(),
      exit_code: z.number().int(),
      passed: z.boolean(),
      blocked: z.boolean().default(false),
      output: z.string(),
      duration_ms: z.number().nonnegative(),
    })
  ),
});
export type VerifyReport = z.infer<typeof VerifyReportSchema>;

export const WorkspaceDiffReportSchema = z.object({
  task_id: z.string().optional(),
  cwd: z.string(),
  files_changed: z.array(z.string()),
  diff_stat: z.string(),
  diff: z.string(),
  truncated: z.boolean(),
});
export type WorkspaceDiffReport = z.infer<typeof WorkspaceDiffReportSchema>;

export const ApplyResultSchema = z.object({
  task_id: z.string(),
  applied: z.boolean(),
  conflict: z.boolean().default(false),
  files_changed: z.array(z.string()).default([]),
  message: z.string(),
  worktree_retained: z.boolean().default(false),
});
export type ApplyResult = z.infer<typeof ApplyResultSchema>;

export const DiscardResultSchema = z.object({
  task_id: z.string(),
  discarded: z.boolean(),
  message: z.string(),
});
export type DiscardResult = z.infer<typeof DiscardResultSchema>;

export const UsageCountersSchema = z.object({
  inputTokens: z.number().int().nonnegative().default(0),
  outputTokens: z.number().int().nonnegative().default(0),
  thinkingTokens: z.number().int().nonnegative().default(0),
  cacheReadTokens: z.number().int().nonnegative().default(0),
});
export type UsageCounters = z.infer<typeof UsageCountersSchema>;

export const SessionRecordSchema = z.object({
  ocSessionId: z.string(),
  agyConversationId: z.string().optional(),
  cwd: z.string(),
  architectModel: z.string().optional(),
  architectTurns: z.number().int().nonnegative().default(0),
  qwenTasks: z.number().int().nonnegative().default(0),
  lastSyncedMessageCount: z.number().int().nonnegative().default(0),
  lastSyncedHeadSha: z.string().optional(),
  lastSyncedDiffHash: z.string().optional(),
  usage: UsageCountersSchema.default({}),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type SessionRecord = z.infer<typeof SessionRecordSchema>;
