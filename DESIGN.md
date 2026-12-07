# awsom-harness — Architecture & Implementation Plan

## 1. Goal & Design Philosophy

**`awsom-harness`** combines the strengths of **OpenCode v2** (TUI/UX, sessions, diffs, permissions, LSP, multi-provider routing) and **Google Antigravity (`agy`)** (Gemini 4 Neon harness, reasoning effort controls, quota, persistent sessions) with a **self-hosted Qwen deployment** for fast, cheap, autonomous coding execution.

| Role | Runtime / Model | Responsibilities |
|---|---|---|
| **Strategist (`Architect`)** | Gemini 4 Neon via native Cloud Code `v1internal` client (default) or the `agy` CLI (`gemini-4-neon-high` default) | Requirements, architecture, task decomposition, diff review, root-cause unblocking |
| **Executor (`Builder` & Workers)** | Self-hosted Qwen via OpenCode (`litellm/qwen` default) | Codebase exploration, file editing, implementation, test/lint/build iteration loops |

### Core Principles
1. **Keep OpenCode's UX:** Live natively inside OpenCode v2's TUI (`Tab` between `Architect` and `Builder`) rather than building a competing UI.
2. **Preserve Antigravity's Gemini Harness:** Speak to Gemini through Cloud Code's own `v1internal` plane (the `agy` CLI's endpoints, OAuth credential, model catalog, quota, and effort-level model IDs) — first natively in-process (`architect.backend: "direct"`, no subprocess), or by driving `agy`'s documented multi-turn `stream-json` interface (`architect.backend: "agy"`). Either way Antigravity keeps control over Gemini prompting, thinking, and conversation state. Protocol reference: [docs/protocols/cloud-code-v1internal.md](./docs/protocols/cloud-code-v1internal.md).
3. **Coarse-Grained Delegation Over Micro-Tool Routing:** Neon never burns turns on raw `grep`/`edit` loops; it delegates self-contained explore/code/verify work packets to Qwen and reviews atomic ground-truth diffs.
4. **Isolated & Fast Execution:** Every `qwen_implement` task runs **auto-approved** inside a dedicated **git worktree**, preventing file collisions, enabling parallel tasks, and protecting the main working tree until verified and applied.
5. **Zero Quota Waste on Housekeeping:** OpenCode's auxiliary agents (`title`, `summary`, `compaction`) stay pinned to local Qwen.

---

## 2. System Architecture

```text
                      ┌─────────────────────────────────────────┐
                      │         OpenCode v2 TUI (Your UI)       │
                      │   [Tab] Architect  ◄──►  [Tab] Builder  │
                      └──────────┬───────────────────┬──────────┘
                                 │                   │
                 OpenAI SSE      │                   │ Native OpenCode tools
              (antigravity/*)    │                   │ (litellm/qwen + LSP/bash)
                                 ▼                   ▼
              ┌────────────────────────────┐   ┌────────────────────────────┐
              │   awsom-agy-bridge (TS)    │   │   Qwen Subagents / Builder │
              │  • Local OpenAI SSE shim   │   │  • qwen-explore (read-only)│
              │  • direct Cloud Code | agy │   │  • qwen-coder  (worktree)  │
              │  • Session map:            │   │  • qwen-verify (build/test)│
              │    oc_session ⇄ agy_conv   │   │  • architect_consult/review│
              │  • Sync-Delta injector     │   └─────────────▲──────────────┘
              └─────────────┬──────────────┘                 │
                            │                                │
         agy --input-format stream-json (legacy)             │ opencode run --auto
             --output-format stream-json                     │ (or direct OpenAI API)
             --settings <session-mcp+perms>                  │ inside git worktree
                            ▼                                │
              ┌──────────────────────────────────────────────┴──────────────┐
              │          Antigravity CLI (`agy` / Gemini 4 Neon)            │
              │  • Built-in write_file & command denied via permissions     │
              │  • Calls `awsom-qwen-mcp` tools (auto-allowed):             │
              │    qwen_explore | qwen_implement | qwen_iterate |           │
              │    qwen_verify  | qwen_apply     | qwen_discard |           │
              │    workspace_diff                                           │
              └─────────────────────────────────────────────────────────────┘
```

In the default `direct` backend the bridge short-circuits the `agy` subprocess: it calls Cloud Code
`v1internal:*` directly over HTTPS with the shared `agy` OAuth token, forwards OpenCode's tool
schemas to Gemini, executes returned `functionCall`s in OpenCode, and replays the results (with
`thoughtSignature` round-trips) back to the same conversation. The `agy` subprocess path above is
the legacy `architect.backend: "agy"` mode.

### Verified Platform Seams
- **Cloud Code `v1internal` (native/direct backend):**
  - Chat `streamGenerateContent?alt=sse` on the daily host with prod failover; `loadCodeAssist` on prod for project/tier discovery; `fetchAvailableModels` and `retrieveUserQuotaSummary` for catalog and quota (see [docs/protocols/cloud-code-v1internal.md](./docs/protocols/cloud-code-v1internal.md)).
  - Shared `agy login` OAuth credential (`~/.gemini/antigravity-cli/antigravity-oauth-token`), refreshed singleflight-style with atomic compare-and-write so the `agy` CLI and harness coexist.
  - Every request needs a `User-Agent` containing `antigravity` (upstream 403s otherwise). Use the full AGY client identity from the protocol reference: generic identities pass auth but receive a reduced model catalog without Gemini 4 Neon/Carbon.
  - Gemini `thoughtSignature` parts are stored per session and replayed with tool results; OpenCode executes the returned `functionCall`s and the bridge sends them back as `functionResponse` parts.
- **Antigravity (`agy`, legacy backend):**
  - Warm persistent multi-turn sessions via `agy --input-format stream-json --output-format stream-json`, avoiding per-turn cold starts while preserving `conversation_id` and cumulative token `usage`.
  - Session-scoped `--settings` override enforcing Neon's read-only/architect boundary (`deny: ["write_file(*)", "command(*)"]`) while auto-allowing our MCP server (`allow: ["mcp(awsom-qwen/*)", "read_file(*)"]`).
- **OpenCode v2 (`v2.3.2+`):**
  - Custom OpenAI-compatible provider (`antigravity/*`) pointing at `awsom-agy-bridge` for native token-by-token streaming in OpenCode's TUI; streaming responses always terminate with the OpenAI `data: [DONE]` sentinel (both backends).
  - `Plugin.define` v2 shim injecting per-session headers (session → Gemini conversation mapping) and auto-starting the bridge. Agent profiles and the `awsom-qwen` delegation tools are declarative `opencode.json` config written by `awsom init`.

---

## 3. Dual-Mode UX & Context Synchronization

### Tab-Switchable Primary Modes
1. **`Architect` (Primary — `antigravity/gemini-4-neon-high`):**
   - Primary conversational strategist in OpenCode's TUI.
   - Tool handling depends on `architect.backend`: with `agy` (legacy), OpenCode's tool schemas are stripped and `agy` orchestrates its own Gemini tool loop via `awsom-qwen-mcp`; with `direct` (default), OpenCode's tool schemas are forwarded to Gemini and OpenCode executes the returned `functionCall`s, with the bridge replaying results (and `thoughtSignature`s) back to Cloud Code.
2. **`Builder` (Primary — `litellm/qwen`):**
   - Direct, fast coding mode with OpenCode's full native toolset (file editing, bash, LSP, diffs).
   - Includes `architect_consult` and `architect_review` tools backed by the **exact same mapped Architect conversation** (Gemini session), so you or Qwen can pull Neon in without switching modes or losing context.

### Preventing Context Drift Between Modes
- **`Architect` → `Builder`:** OpenCode's session history already contains Neon's streamed replies and plans, so `Builder` sees them immediately.
- **`Builder` → `Architect`:** `awsom-agy-bridge` tracks the last synced OpenCode message ID and git state. When returning to `Architect`, it prepends a compact **Sync Delta** (summary of intervening `Builder` turns + `git diff --stat`) to the next prompt sent to the Architect backend.

---

## 4. Worktree Isolation & Auto-Approve Lifecycle

Every `qwen_implement` call runs isolated from the main working tree to eliminate collisions, enable concurrent tasks, and make auto-approve safe:

1. **Create Worktree:**
   - Creates `.awsom-worktrees/<task-id>` rooted at `HEAD`.
   - If the main working tree has uncommitted edits (`worktreeBase: "head-plus-dirty"`), snapshots and applies the current dirty diff into the worktree base commit so Qwen sees live local edits without mutating the main tree.
   - Falls back cleanly to direct execution (with an explicit warning) if the workspace is not a git repository.
2. **Execute & Verify (Auto-Approve):**
   - Runs `qwen-coder` (`opencode run --auto` or direct OpenAI-compatible loop) inside the worktree.
   - Safety denylist blocks out-of-repo or irreversible commands (e.g., `git push --force`, `rm -rf /`, modifying paths outside the worktree).
   - Runs `verify_cmd` and iterates autonomously up to `maxRetries` (default `3`), halting early with `status: "needs_escalation"` if identical verification failures repeat.
3. **Review:**
   - Computes the atomic `git diff <base>..HEAD` inside the worktree and returns a structured `ExecutionReport` to Neon.
4. **Land, Iterate, or Discard:**
   - **`qwen_apply(task_id)`** — Cleanly applies the verified patch onto the main working tree (escalating on merge conflict instead of clobbering) and removes the worktree.
   - **`qwen_iterate(task_id, feedback)`** — Reuses the *same* worktree to address review feedback without redoing work from scratch.
   - **`qwen_discard(task_id)`** — Removes the worktree and temporary branch cleanly.

---

## 5. Delegation & Tool Contracts

### Exposed to Neon via `awsom-qwen-mcp`

#### `qwen_explore`
- **Input:** `{ goal: string, paths?: string[], thoroughness?: "quick" | "medium" | "thorough" }`
- **Output:** Compressed Research Brief (`summary`, `relevant_files: [{ path, lines, role }]`, `key_symbols`, `open_questions`).

#### `qwen_implement`
- **Input (`TaskPacket`):**
  ```ts
  interface TaskPacket {
    title: string;
    objective: string;
    scope_files?: string[];
    constraints?: string[];
    acceptance_criteria: string[];
    verify_cmd?: string;
    max_retries?: number;
  }
  ```
- **Output (`ExecutionReport`):**
  ```ts
  interface ExecutionReport {
    task_id: string;
    status: "ready_for_review" | "needs_escalation" | "blocked";
    summary: string;
    files_changed: string[];
    diff_stat: string;
    diff_excerpt: string;
    verify_passed: boolean;
    verify_output: string;
    attempts: number;
    failure_diagnosis?: string;
  }
  ```

#### Additional MCP Tools
- **`qwen_iterate(task_id, feedback, verify_cmd?)`** — Continues work in an existing task worktree.
- **`qwen_verify(commands, task_id?)`** — Runs build/test/typecheck in either a worktree or the main tree and returns a trimmed failure digest.
- **`qwen_apply(task_id)`** — Applies the worktree patch onto the main working tree and cleans up.
- **`qwen_discard(task_id)`** — Discards a task worktree.
- **`workspace_diff(task_id?, ref?)`** — Fetches full or file-filtered diffs for Neon review.

### Exposed to `Builder` via OpenCode Plugin
- **`architect_consult(question, context_files?)`** — Sends a targeted high-level question to the mapped `agy` Neon session.
- **`architect_review(diff_ref?)`** — Sends the current working-tree diff + test status to Neon for review.

---

## 6. Configuration Schema

Stored in `awsom-harness.json` (project root) with fallback to `~/.config/awsom-harness/config.json`:

```json
{
  "architect": {
    "backend": "direct",
    "model": "gemini-4-neon-high",
    "effort": "high",
    "bridgeHost": "127.0.0.1",
    "bridgePort": 47821,
    "denyDirectEdits": true,
    "baseUrl": "https://daily-cloudcode-pa.googleapis.com",
    "baseUrlFallback": "https://cloudcode-pa.googleapis.com",
    "tokenFile": "<home>/.gemini/antigravity-cli/antigravity-oauth-token",
    "oauthTokenUrl": "https://oauth2.googleapis.com/token",
    "userAgent": "antigravity/cli/1.5.25 (aidev_client; os_type=linux; arch=amd64; cl=1036773067; auth_method=consumer)",
    "project": "",
    "catalogTtlMs": 360000,
    "historyLimit": 64
  },
  "workers": {
    "driver": "opencode",
    "exploreModel": "litellm/qwen",
    "coderModel": "litellm/qwen",
    "verifyModel": "litellm/qwen",
    "autoApprove": true,
    "maxRetries": 3,
    "commandDenylist": ["git push --force", "git reset --hard", "rm -rf /"]
  },
  "worktree": {
    "enabled": true,
    "dir": ".awsom-worktrees",
    "base": "head-plus-dirty",
    "autoApplyOnGreen": false,
    "fallbackToDirect": true
  },
  "guardrails": {
    "diffExcerptMaxLines": 250,
    "escalateOnRepeatedFailure": true
  }
}
```

`architect.backend` selects the Gemini transport: `direct` (default) uses the native Cloud Code
`v1internal` client with the shared `agy` OAuth token; `agy` runs the legacy `agy` subprocess pool.
Environment overrides: `AWSOM_ARCHITECT_BACKEND`, `AWSOM_AGY_TOKEN_FILE`, `AWSOM_AGY_OAUTH_CLIENT_ID`,
`AWSOM_AGY_OAUTH_CLIENT_SECRET`, `AWSOM_CLOUD_CODE_URL`, `AWSOM_ARCHITECT_MODEL`,
`AWSOM_ARCHITECT_EFFORT`, `AWSOM_BRIDGE_HOST`, `AWSOM_BRIDGE_PORT`, `AWSOM_AGY_BIN`. The OAuth client
registration intentionally has no repository defaults; keep it in local config or env rather than
committing it.

---

## 7. Repository & Package Layout

TypeScript monorepo (Node/Bun compatible):

```text
awsom-harness/
├── DESIGN.md
├── package.json
├── tsconfig.json
├── bin/
│   └── awsom.ts                 # CLI: init, serve, status, doctor, clean-worktrees
└── packages/
    ├── core/                    # Config loader, Zod schemas, git worktree manager,
    │                            # session store (oc_session <-> agy_conv), telemetry
    ├── qwen-mcp/                # Stdio MCP server injected into `agy` via --settings;
    │                            # drives Qwen via `opencode run --auto` (or direct API)
    ├── agy-bridge/              # OpenAI-compatible SSE server + Sync-Delta injector with
    │                            # two backends: native Cloud Code client (auth, catalog,
    │                            # quota, direct pool) and legacy `agy` process pool
    └── opencode-plugin/         # Thin shim: session headers + bridge auto-start;
                                 # agents/delegation tools are opencode.json config
```

---

## 8. Staged Implementation Plan

### Stage 0 — Smoke Verification (Pre-Build Check)
- Verify `agy --input-format stream-json --output-format stream-json --settings <tmp>` with a stub MCP tool and `write_file`/`command` deny rules.
- Verify exact installed OpenCode v2 `@opencode/plugin` / `opencode.json` schema for custom providers and primary agent overrides.

### Stage 1 — `packages/core`
- Config loader & validation (`awsom-harness.json` + global defaults).
- Typed `TaskPacket`, `ExecutionReport`, and `ResearchBrief` schemas.
- `WorktreeManager`: create (`head-plus-dirty`), diff, apply (conflict-safe), discard, garbage-collect stale worktrees, and non-git fallback.
- Persistent session mapping & token/turn telemetry store (`oc_session_id -> agy_conversation_id`).
- Unit tests for worktree lifecycle (clean tree, dirty tree, conflict detection, cleanup).

### Stage 2 — `packages/qwen-mcp`
- Stdio MCP server implementing `qwen_explore`, `qwen_implement`, `qwen_iterate`, `qwen_verify`, `qwen_apply`, `qwen_discard`, `workspace_diff`.
- Pluggable worker driver: `OpenCodeDriver` (`opencode run --auto --model ... --format json`) as default + optional `DirectOpenAIDriver` for lightweight utility calls.
- Retry loop with repeated-error early escalation and command denylist enforcement.
- Integration tests with mock driver + real git worktree.

### Stage 3 — `packages/agy-bridge`
- **Native direct backend (default):** `CloudCodeClient` speaking Cloud Code `v1internal` (daily/prod hosts, full AGY client `User-Agent` for the Neon/Carbon-capable catalog, bounded retry before the first SSE frame, no replay after streaming starts), `AntigravityAuth` (shared `agy login` token, singleflight refresh, atomic compare-and-write), `DirectArchitectPool` (per-session Gemini contents, `thoughtSignature`-safe tool replay), and OpenAI↔Gemini translation (`translate.ts`).
- OpenAI-compatible HTTP/SSE server (`/v1/models`, `/v1/quota`, `/v1/chat/completions`, `/awsom/*`) for both backends; streaming responses end with the `data: [DONE]` sentinel.
- Warm `AgyProcessPool` (legacy `architect.backend: "agy"`) managing persistent `agy --input-format stream-json --output-format stream-json` processes with idle TTL and crash recovery (`--conversation <id>` resume).
- Builder→Architect **Sync Delta** tracker and injector.
- Integration tests against local fixtures (`test-upstream.ts`), plus opt-in live smoke tests gated by `AWSOM_LIVE=1` (account discovery, catalog, quota, tiny streaming inference, bridge SSE end-to-end). Protocol reference: [docs/protocols/cloud-code-v1internal.md](./docs/protocols/cloud-code-v1internal.md).

### Stage 4 — `packages/opencode-plugin` & `bin/awsom`
- Thin OpenCode v2 plugin: per-session `x-opencode-*` header injection (keeps Gemini conversations separate per session), bridge health/auto-start from any repository, and `architect_consult`/`architect_review` Builder→Architect escalation tools (Neon plans/reviews, Qwen executes). Config load is fail-soft (defaults + warning).
- Declarative OpenCode wiring (written by `awsom init`):
  - `mcp.servers["awsom-qwen"]` so Gemini's `qwen_*` function calls execute as OpenCode tools in direct mode,
  - `architect` (`antigravity/*`, read-only, delegation system prompt) and `builder` (`litellm/qwen`) primary agents,
  - housekeeping agents pinned to Qwen; recursion guards deny `awsom-qwen_*` on worker agents (`build`, `explore`).
- CLI commands:
  - `awsom init` (writes `awsom-harness.json`, OpenCode provider/plugin/MCP/agents wiring, and — legacy `agy` backend only — the agy CLI MCP settings),
  - `awsom serve` (runs the localhost Architect bridge daemon),
  - `awsom doctor` (checks node, config, git, `agy`, opencode, build artifacts, OpenCode/MCP wiring, the shared Antigravity OAuth token for the direct backend, and bridge health/backend),
  - `awsom status` (bridge health/backend, Architect auth, live quota via `GET /v1/quota`, worktrees, session telemetry),
  - `awsom clean` (prunes orphaned `.awsom-worktrees`).
- End-to-end verification: `Architect` plans → delegates `qwen_explore` → delegates `qwen_implement` in worktree → reviews diff → `qwen_apply` → `Tab` to `Builder` → `architect_review`.
