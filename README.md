# awsom-harness

Hybrid coding harness combining **OpenCode v2** (TUI, sessions, permissions, diffs, LSP), **Google Antigravity / Gemini** (Gemini Neon harness, reasoning effort levels, quota, persistent sessions), and a **self-hosted Qwen deployment** for fast, autonomous coding execution in isolated git worktrees.

The Architect (Gemini) side has two interchangeable backends:

- **`direct` (default)** — a native client for Google's Cloud Code `v1internal` plane (the same endpoints the `agy` CLI uses), authenticated with the shared `agy` OAuth token. No `agy` subprocess; OpenCode forwards its tool schemas and the bridge replays tool results with Gemini `thoughtSignature` round-trips. Protocol details: [docs/protocols/cloud-code-v1internal.md](./docs/protocols/cloud-code-v1internal.md).
- **`agy` (legacy)** — drives the installed `agy` CLI via `--input-format stream-json` with a warm process pool.

See [DESIGN.md](./DESIGN.md) for the full architecture specification.

## Packages

- `packages/core` (`@awsom/core`) — Config loader (`awsom-harness.json`), Zod delegation contracts (`TaskPacket`, `ExecutionReport`, `ResearchBrief`), git worktree manager (`head-plus-dirty` snapshots, atomic diffs, conflict-safe apply, discard), safety denylist, error fingerprinting, and atomic session/telemetry store.
- `packages/qwen-mcp` (`@awsom/qwen-mcp`) — Stdio MCP server exposed to `agy` (`qwen_explore`, `qwen_implement`, `qwen_iterate`, `qwen_verify`, `qwen_apply`, `qwen_discard`, `workspace_diff`), running auto-approved Qwen workers via `opencode run --auto` (or direct OpenAI-compatible API) inside isolated worktrees with retry & repeated-error early escalation.
- `packages/agy-bridge` (`@awsom/agy-bridge`) — Localhost OpenAI-compatible SSE server (`antigravity/*`) with two backends: the native Cloud Code client (`CloudCodeClient`, `AntigravityAuth`, `DirectArchitectPool` — OAuth refresh, model catalog, quota, streaming translation) and the legacy warm `agy` process pool, plus the Builder→Architect Sync Delta injector.
- `packages/opencode-plugin` (`@awsom/opencode-plugin`) — a deliberately thin OpenCode v2 `Plugin.define` shim: injects per-session headers (so the bridge maps each OpenCode session to its own Gemini conversation), auto-starts the bridge from any repository, and registers the two Builder→Architect escalation tools (`architect_consult`, `architect_review`). Agent profiles, housekeeping model pinning, and the `awsom-qwen` MCP delegation tools are wired declaratively into `opencode.json` by `awsom init`; self-contained bundled build (inlines `@awsom/core`) so long-running OpenCode servers never load a stale core module.
- `packages/cli` (`@awsom/cli`) — `awsom` CLI (`init`, `serve`, `doctor`, `status`, `clean`, `service`).

## Quickstart

```bash
npm install
npm run build
npm test

# One-time credential for the native (direct) backend — shares the token with the agy CLI
agy login

# Optional: put `awsom` on PATH
npm link

# Preview or apply OpenCode + Antigravity MCP wiring (creates .bak backups before modifying)
node packages/cli/dist/index.js init --dry-run
node packages/cli/dist/index.js init

# Verify toolchain, wiring, auth, and bridge health
node packages/cli/dist/index.js doctor
```

## Daily use

`awsom init` writes into `opencode.json` (global by default):

- `providers.antigravity` → `http://127.0.0.1:47821/v1` (the bridge),
- `mcp.servers["awsom-qwen"]` → stdio MCP server, so in **direct** mode Gemini's `qwen_*` function calls execute as OpenCode tools (no `agy` binary involved),
- `agents.architect` (primary, `antigravity/gemini-4-neon-high`, read-only, system prompt pushing delegation to `qwen_explore` / `qwen_implement` / `qwen_verify` / `qwen_apply`), `agents.builder` (primary, `litellm/qwen`), and housekeeping models pinned to Qwen. Recursion guards deny `awsom-qwen_*` to the `build`/`explore` agents used by the worker sessions themselves.

Select **Architect** with Tab or `opencode run --agent architect`; Builder with `--agent builder`. From Builder turns, `architect_consult` (Neon planning/escalation) and `architect_review` (Neon diff review) run on the same Gemini conversation, so Neon steers while Qwen executes without switching modes.

## Day-2 Commands

```bash
awsom serve                       # Run the local Antigravity SSE bridge in the foreground
awsom service install             # Optional: install systemd --user daemon (Linux)
awsom status                      # Bridge health, backend/auth, live quota, worktrees, sessions
awsom clean                       # Prune orphaned .awsom-worktrees
awsom doctor                      # Full health & wiring check (incl. OAuth token for direct backend)
```

## Configuration

Global defaults live at `~/.config/awsom-harness/config.json`, overridable per repository in `./awsom-harness.json`:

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
    "baseUrlFallback": "https://cloudcode-pa.googleapis.com"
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

### Architect backends

| Key | Default | Meaning |
|---|---|---|
| `architect.backend` | `direct` | `direct` = native Cloud Code `v1internal` client (no `agy` subprocess). `agy` = legacy warm `agy` process pool. |
| `architect.baseUrl` | `https://daily-cloudcode-pa.googleapis.com` | Chat/catalog base (consumer accounts use the daily channel). |
| `architect.baseUrlFallback` | `https://cloudcode-pa.googleapis.com` | Prod base for `loadCodeAssist` and chat failover. |
| `architect.tokenFile` | `~/.gemini/antigravity-cli/antigravity-oauth-token` | Shared `agy login` OAuth credential (refreshed automatically). |
| `architect.oauthClientId` / `oauthClientSecret` | `""` | AGY OAuth client registration used for token refresh; keep these installation secrets in local config or env, not tracked files. |
| `architect.project` | `""` | Cloud Code project id; empty = discover via `loadCodeAssist`. |
| `architect.userAgent` | Full AGY client identity | Cloud Code selects the model catalog by client identity; use the AGY-compatible UA for Neon/Carbon model parity. |

Environment overrides: `AWSOM_ARCHITECT_BACKEND`, `AWSOM_AGY_TOKEN_FILE`, `AWSOM_AGY_OAUTH_CLIENT_ID`, `AWSOM_AGY_OAUTH_CLIENT_SECRET`, `AWSOM_CLOUD_CODE_URL`, `AWSOM_ARCHITECT_MODEL`, `AWSOM_ARCHITECT_EFFORT`, `AWSOM_BRIDGE_HOST`, `AWSOM_BRIDGE_PORT`, `AWSOM_AGY_BIN`.

`GET /v1/quota` on the bridge (and `awsom status` while the bridge is running) surfaces the live model catalog, account tier, and grouped five-hour/weekly quota windows.

## Testing

```bash
npm test                    # build + full fixture-based suite (no network)
AWSOM_LIVE=1 npm test       # additionally runs the opt-in live smoke tests
```

The live smoke tests (`packages/agy-bridge/src/live-smoke.test.ts`) are skipped unless `AWSOM_LIVE=1` is set. They exercise the real Cloud Code endpoints with your own credential: account discovery, model catalog, quota summary, a tiny streaming inference, and the bridge's OpenAI SSE path end-to-end (including the `[DONE]` sentinel). They require a token from `agy login`.
