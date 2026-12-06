#!/usr/bin/env node
import { loadConfig } from "@awsom/core";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { QwenWorkerEngine } from "./engine.js";

function toToolText(payload: unknown): { content: Array<{ type: "text"; text: string }> } {
  return {
    content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
  };
}

export function createQwenMcpServer(defaultCwd: string, ocSessionId?: string): McpServer {
  const config = loadConfig({ cwd: defaultCwd });
  const engine = new QwenWorkerEngine({ config, ocSessionId });

  const server = new McpServer({
    name: "awsom-qwen",
    version: "0.1.0",
  });

  server.tool(
    "qwen_explore",
    "Delegate read-only codebase exploration and search to the self-hosted Qwen worker. Returns a compact Research Brief with relevant files, line numbers, symbols, and open questions.",
    {
      goal: z.string().min(1).describe("What you need to discover or understand in the codebase."),
      paths: z.array(z.string()).optional().describe("Optional relative directories or files to focus on."),
      thoroughness: z
        .enum(["quick", "medium", "thorough"])
        .optional()
        .describe("Search depth (default: medium)."),
    },
    async ({ goal, paths, thoroughness }) => {
      const brief = await engine.explore({
        cwd: defaultCwd,
        goal,
        paths,
        thoroughness,
      });
      return toToolText(brief);
    }
  );

  server.tool(
    "qwen_implement",
    "Delegate a self-contained coding task to the self-hosted Qwen worker inside an isolated git worktree (auto-approved). Returns an ExecutionReport with task_id, atomic diff, and verification results. Call qwen_apply(task_id) after reviewing, qwen_iterate(task_id, feedback) to refine, or qwen_discard(task_id) to drop.",
    {
      title: z.string().min(1).describe("Short slug/title for the task worktree."),
      objective: z.string().min(1).describe("Clear, self-contained specification of what to implement."),
      scope_files: z.array(z.string()).optional().describe("Files expected to be modified or created."),
      constraints: z.array(z.string()).optional().describe("Invariants, style rules, or things NOT to change."),
      acceptance_criteria: z.array(z.string()).optional().describe("Concrete verifiable criteria for completion."),
      verify_cmd: z.string().optional().describe("Shell command to run inside the worktree to verify edits (e.g. 'npm test')."),
      max_retries: z.number().int().min(1).max(10).optional().describe("Max edit/verify retry attempts."),
    },
    async (args) => {
      const report = await engine.implement({
        cwd: defaultCwd,
        task: {
          title: args.title,
          objective: args.objective,
          scope_files: args.scope_files ?? [],
          constraints: args.constraints ?? [],
          acceptance_criteria: args.acceptance_criteria ?? [],
          verify_cmd: args.verify_cmd,
          max_retries: args.max_retries,
        },
      });
      return toToolText(report);
    }
  );

  server.tool(
    "qwen_iterate",
    "Send review feedback back to the Qwen worker inside an existing task worktree without starting over.",
    {
      task_id: z.string().min(1).describe("Existing task_id returned by qwen_implement."),
      feedback: z.string().min(1).describe("Specific review comments or fixes to apply."),
      verify_cmd: z.string().optional().describe("Optional verification command to re-run."),
      max_retries: z.number().int().min(1).max(10).optional(),
    },
    async (args) => {
      const report = await engine.iterate({
        cwd: defaultCwd,
        task_id: args.task_id,
        feedback: args.feedback,
        verify_cmd: args.verify_cmd,
        max_retries: args.max_retries,
      });
      return toToolText(report);
    }
  );

  server.tool(
    "qwen_verify",
    "Run build, test, or lint commands inside a task worktree (if task_id is given) or the main workspace and return trimmed results.",
    {
      commands: z.array(z.string().min(1)).min(1).describe("Shell verification commands to execute in order."),
      task_id: z.string().optional().describe("Optional task_id to verify inside that task's worktree."),
    },
    async ({ commands, task_id }) => {
      const report = await engine.verify({ cwd: defaultCwd, commands, task_id });
      return toToolText(report);
    }
  );

  server.tool(
    "qwen_apply",
    "Cleanly apply a reviewed task worktree's patch onto the main working tree and remove the temporary worktree. Aborts without modifying the main tree on conflict.",
    {
      task_id: z.string().min(1).describe("task_id returned by qwen_implement."),
    },
    async ({ task_id }) => {
      const res = engine.apply({ cwd: defaultCwd, task_id });
      return toToolText(res);
    }
  );

  server.tool(
    "qwen_discard",
    "Discard an unapplied task worktree and its temporary branch cleanly.",
    {
      task_id: z.string().min(1).describe("task_id to discard."),
    },
    async ({ task_id }) => {
      const res = engine.discard({ cwd: defaultCwd, task_id });
      return toToolText(res);
    }
  );

  server.tool(
    "workspace_diff",
    "Inspect ground-truth git diff for a task worktree (if task_id is set) or the main working tree.",
    {
      task_id: z.string().optional().describe("Optional task_id to inspect a task worktree's diff."),
      ref: z.string().optional().describe("Optional git ref for main workspace diff (default: HEAD)."),
      max_lines: z.number().int().min(20).max(5000).optional().describe("Maximum diff lines to return."),
    },
    async ({ task_id, ref, max_lines }) => {
      const report = engine.workspaceDiff({ cwd: defaultCwd, task_id, ref, max_lines });
      return toToolText(report);
    }
  );

  return server;
}

async function main(): Promise<void> {
  const cwd = process.env.AWSOM_WORKSPACE_CWD || process.cwd();
  const ocSessionId = process.env.AWSOM_OC_SESSION_ID || undefined;
  const server = createQwenMcpServer(cwd, ocSessionId);
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

// Run when executed directly as an MCP stdio server.
const isDirect =
  typeof process.argv[1] === "string" &&
  (process.argv[1].endsWith("/server.js") ||
    process.argv[1].endsWith("\\server.js") ||
    process.argv[1].endsWith("awsom-qwen-mcp"));

if (isDirect) {
  main().catch((err) => {
    console.error(`[awsom-qwen-mcp] fatal: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
    process.exit(1);
  });
}
