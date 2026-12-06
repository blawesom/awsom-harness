import type { AwsomConfig, UsageCounters } from "@awsom/core";

export interface AgyUsageRaw {
  input_tokens?: number;
  output_tokens?: number;
  thinking_tokens?: number;
  cache_read_tokens?: number;
  total_tokens?: number;
}

export interface AgyInitEvent {
  event: "init";
  conversation_id?: string;
  init?: {
    cwd?: string;
    tools?: string[];
    permission_mode?: string;
    model?: string;
  };
}

export interface AgyStepUpdateEvent {
  event: "step_update";
  step_update: {
    conversation_id?: string;
    step_index?: number;
    state?: "ACTIVE" | "DONE" | string;
    step_type?: "user_input" | "agent_response" | "tool" | "checkpoint" | string;
    tool_name?: string;
    text_delta?: string;
    duration_seconds?: number;
    usage?: AgyUsageRaw;
    tool_info?: {
      name?: string;
      parameters?: Record<string, unknown>;
      output?: string;
      error?: { type?: string; message?: string };
    };
  };
}

export interface AgyResultEvent {
  event: "result";
  result: {
    conversation_id?: string;
    status: string;
    response?: string;
    error?: string;
    duration_seconds?: number;
    num_turns?: number;
    usage?: AgyUsageRaw;
  };
}

export type AgyStreamEvent = AgyInitEvent | AgyStepUpdateEvent | AgyResultEvent;

export function parseAgyEventLine(line: string): AgyStreamEvent | null {
  const trimmed = line.trim();
  if (!trimmed || !trimmed.startsWith("{")) return null;
  try {
    const obj = JSON.parse(trimmed) as { event?: string };
    if (obj.event === "init" || obj.event === "step_update" || obj.event === "result") {
      return obj as AgyStreamEvent;
    }
    return null;
  } catch {
    return null;
  }
}

export function normalizeAgyUsage(raw?: AgyUsageRaw): UsageCounters {
  return {
    inputTokens: Math.max(0, Math.floor(raw?.input_tokens ?? 0)),
    outputTokens: Math.max(0, Math.floor(raw?.output_tokens ?? 0)),
    thinkingTokens: Math.max(0, Math.floor(raw?.thinking_tokens ?? 0)),
    cacheReadTokens: Math.max(0, Math.floor(raw?.cache_read_tokens ?? 0)),
  };
}

export function diffUsage(current: UsageCounters, previous: UsageCounters): UsageCounters {
  return {
    inputTokens: Math.max(0, current.inputTokens - previous.inputTokens),
    outputTokens: Math.max(0, current.outputTokens - previous.outputTokens),
    thinkingTokens: Math.max(0, current.thinkingTokens - previous.thinkingTokens),
    cacheReadTokens: Math.max(0, current.cacheReadTokens - previous.cacheReadTokens),
  };
}

export function buildAgySessionSettings(config: AwsomConfig): Record<string, unknown> {
  const permissions: { allow: string[]; deny?: string[] } = {
    allow: ["mcp(awsom-qwen/*)", "read_file(*)"],
  };
  if (config.architect.denyDirectEdits) {
    permissions.deny = ["write_file(*)", "command(*)"];
  }
  return {
    toolPermission: "always-proceed",
    disableSlashCommands: true,
    permissions,
  };
}

export const ARCHITECT_PREAMBLE = [
  "[awsom-harness Architect Mode]",
  "You are the high-level Architect (Gemini Neon) operating inside OpenCode via awsom-harness.",
  "Your direct file-editing and shell tools are intentionally restricted so you stay focused on architecture, planning, task decomposition, review, and root-cause debugging.",
  "Delegate execution to your self-hosted Qwen worker MCP tools (server: awsom-qwen):",
  "- Use `qwen_explore` for codebase search and summarization instead of reading many files yourself.",
  "- Use `qwen_implement` with clear, self-contained Task Packets (objective, scope_files, constraints, acceptance_criteria, verify_cmd). Each task runs auto-approved inside an isolated git worktree.",
  "- Inspect the returned ExecutionReport and diff (or call `workspace_diff`), then call `qwen_apply(task_id)` to land approved changes, `qwen_iterate(task_id, feedback)` to refine in the same worktree, or `qwen_discard(task_id)` to drop.",
  "- Use `qwen_verify` to run checks safely.",
  "Keep replies concise, technical, and grounded in actual diffs and verification output.",
].join("\n");
