# awsom-harness

Hybrid coding harness combining **OpenCode v2** (TUI, sessions, permissions, diffs, LSP), **Google Antigravity (`agy`)** (Gemini 4 Neon harness, reasoning effort levels, quota, persistent sessions), and a **self-hosted Qwen deployment** for fast, autonomous coding execution in isolated git worktrees.

See [DESIGN.md](./DESIGN.md) for the full architecture specification.

## Packages

- `packages/core` (`@awsom/core`) — Config loader (`awsom-harness.json`), Zod delegation contracts (`TaskPacket`, `ExecutionReport`, `ResearchBrief`), git worktree manager (`head-plus-dirty` snapshots, atomic diffs, conflict-safe apply, discard), safety denylist, error fingerprinting, and atomic session/telemetry store.
- `packages/qwen-mcp` (`@awsom/qwen-mcp`) — Stdio MCP server exposed to `agy` (`qwen_explore`, `qwen_implement`, `qwen_iterate`, `qwen_verify`, `qwen_apply`, `qwen_discard`, `workspace_diff`), running auto-approved Qwen workers via `opencode run --auto` (or direct OpenAI-compatible API) inside isolated worktrees with retry & repeated-error early escalation.
- `packages/agy-bridge` (`@awsom/agy-bridge`) — Persistent warm `agy --input-format stream-json --output-format stream-json` process pool, Builder→Architect Sync Delta injector, and localhost OpenAI-compatible SSE server (`antigravity/*`).
- `packages/opencode-plugin` (`@awsom/opencode-plugin`) — OpenCode v2 `Plugin.define` plugin mapping Tab-switchable `Architect` (`antigravity/gemini-4-neon-high`) ↔ `Builder` (`litellm/qwen`), pinning housekeeping agents (`title`, `summary`, `compaction`) to local Qwen, injecting session headers, auto-starting the bridge, and registering `architect_consult`, `architect_review`, `awsom_status`, and `/awsom`.
- `packages/cli` (`@awsom/cli`) — `awsom` CLI (`init`, `serve`, `doctor`, `status`, `clean`, `service`).

## Quickstart

```bash
npm install
npm run build
npm test

# Optional: put `awsom` on PATH
npm link

# Preview or apply OpenCode + Antigravity MCP wiring (creates .bak backups before modifying)
node packages/cli/dist/index.js init --dry-run
node packages/cli/dist/index.js init

# Verify toolchain, wiring, and bridge health
node packages/cli/dist/index.js doctor
```

## Day-2 Commands

```bash
awsom serve                       # Run the local Antigravity SSE bridge in the foreground
awsom service install             # Optional: install systemd --user daemon (Linux)
awsom status                      # Inspect bridge health, active worktrees, and session telemetry
awsom clean                       # Prune orphaned .awsom-worktrees
awsom doctor                      # Full health & wiring check
```

## Configuration

Global defaults live at `~/.config/awsom-harness/config.json`, overridable per repository in `./awsom-harness.json`:

```json
{
  "architect": {
    "model": "gemini-4-neon-high",
    "effort": "high",
    "bridgeHost": "127.0.0.1",
    "bridgePort": 47821,
    "denyDirectEdits": true
  },
  "workers": {
    "driver": "opencode",
    "exploreModel": "litellm/qwen",
    "coderModel": "litellm/qwen",
    "verifyModel": "litellm/qwen",
    "housekeepingModel": "litellm/qwen",
    "autoApprove": true,
    "maxRetries": 3
  },
  "worktree": {
    "enabled": true,
    "dir": ".awsom-worktrees",
    "base": "head-plus-dirty",
    "autoApplyOnGreen": false,
    "fallbackToDirect": true
  }
}
```
