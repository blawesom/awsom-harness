# Cloud Code protocol (`v1internal`)

Antigravity and the `agy` CLI use Google's **Cloud Code `v1internal` plane**, not the public
`generativelanguage.googleapis.com/v1beta` API. This document describes the native provider used by
`awsom-harness` instead of spawning an `agy` subprocess.

## Verification

Verified on **2026-12-07** against the installed binary at `~/.local/bin/agy` using binary strings,
`~/.gemini/antigravity-cli/log/cli-*.log`, and read-only/minimal requests with the user's own OAuth
credential. The integration tests use local fixtures; no test performs live requests unless
`AWSOM_LIVE=1` is set.

Prior reverse-engineering work used to cross-check the wire format:

- <https://github.com/codewith-aditya/agy-bridge>
- <https://github.com/aimod-cc/agent2api>
- <https://github.com/sipeed/picoclaw>
- <https://github.com/headroomlabs-ai/headroom>

## Authentication

### Shared agy credential

Default token file:

```text
~/.gemini/antigravity-cli/antigravity-oauth-token
```

Relevant shape (values intentionally not recorded here):

```json
{
  "token": {
    "access_token": "ya29....",
    "refresh_token": "1//....",
    "token_type": "Bearer",
    "expiry": "RFC3339 timestamp"
  },
  "auth_method": "consumer",
  "id_token_email": "account@example.com"
}
```

Set `architect.tokenFile` or `AWSOM_AGY_TOKEN_FILE` to use another location. The file must be created
by `agy login`; the provider does **not** implement a browser login or embed user credentials. Source
and destination permissions are `0600`.

### Refresh

```text
POST https://oauth2.googleapis.com/token
Content-Type: application/x-www-form-urlencoded

client_id=<architect.oauthClientId>
client_secret=<architect.oauthClientSecret>
refresh_token=<token.refresh_token>
grant_type=refresh_token
```

The AGY 1.5.25 client registration was extracted from the installed `agy` binary and successfully used
for a refresh. Its client ID/secret are **not committed to this repository**. Set
`architect.oauthClientId` and `architect.oauthClientSecret` in local config, or use
`AWSOM_AGY_OAUTH_CLIENT_ID` and `AWSOM_AGY_OAUTH_CLIENT_SECRET`; token refresh fails with an
actionable configuration error when they are absent. Other OAuth client constants found in the binary
did not refresh this consumer token. The returned scopes were:

```text
openid
https://www.googleapis.com/auth/cloud-platform
https://www.googleapis.com/auth/userinfo.email
https://www.googleapis.com/auth/userinfo.profile
https://www.googleapis.com/auth/aicode
https://www.googleapis.com/auth/cclog
https://www.googleapis.com/auth/experimentsandconfigs
```

Use `Authorization: Bearer <access_token>`. Refresh within five minutes of expiry. Concurrent bridge
requests use one refresh. A refreshed token is atomically written back to the token file, retaining
`auth_method`, `id_token_email`, and other fields, but **only if the refresh token is unchanged and a
concurrent agy refresh has not produced a newer credential**. This matches agy's support for external
token updates.

`invalid_grant` means the saved credential was revoked or expired: run `agy login` again; do not
silently attempt another account or authentication scheme.

## Hosts and required headers

```text
https://daily-cloudcode-pa.googleapis.com     # consumer chat and catalog
https://cloudcode-pa.googleapis.com           # production: loadCodeAssist, chat failover
```

`daily`, `prod`, and `sandbox` are environments, **not regions**. Consumer CLI traffic in the local logs
uses the daily host. Chat can fail over to prod. `loadCodeAssist`/`onboardUser` should use prod because
the daily host may reject account/onboarding calls.

Every call needs:

```text
Authorization: Bearer <OAuth access token>
Content-Type: application/json
User-Agent: antigravity/cli/1.5.25 (aidev_client; os_type=linux; arch=amd64; cl=1036773067; auth_method=consumer)
```

**The User-Agent must contain `antigravity` (case-insensitive).** Omitting it returned
`403 PERMISSION_DENIED` in a live verification request; adding it returned `200 OK`.

The **full client identity also controls the model catalog**. Re-verified on 2026-12-07: the generic
`antigravity-cli/awsom-harness` UA returned a reduced 17-model catalog with
`defaultAgentModelId: claude-opus-5-5-low`; the full AGY 1.5.25 UA above returned 33 models,
including all Gemini 4 Neon/Carbon variants and `defaultAgentModelId: gemini-4-neon-high`. Direct
inference with that UA returned `modelVersion: gemini-4-neon` for `gemini-4-neon-high`. Use the full
AGY-compatible UA for model parity with `agy models`, not merely any string containing `antigravity`.
Configure `architect.userAgent` when targeting a different installed AGY release.

Useful override points discovered in the client/binary:

- `agy` CLI: `CLOUD_CODE_URL` environment variable.
- Antigravity IDE: `jetski.cloudCodeUrl` user setting.
- Other agent-plane overrides: `AGY_LLM_GATEWAY_URL`, `AICODE_ENDPOINT_URL`.
- awsom-harness direct provider: `architect.baseUrl`, `architect.baseUrlFallback`, or
  `AWSOM_CLOUD_CODE_URL`.

## RPC surface used by awsom-harness

The `/v1internal` prefix is followed by `:` and the method. There is **no** `/models/{model}:` segment;
the model ID belongs in the request envelope.

| RPC | Purpose |
| --- | --- |
| `POST {chatBase}/v1internal:streamGenerateContent?alt=sse` | Streaming inference (SSE) |
| `POST {chatBase}/v1internal:generateContent` | Non-streaming inference; supported upstream, bridge currently consumes streaming internally |
| `POST {chatBase}/v1internal:fetchAvailableModels` | Live model catalog, capabilities, per-model quota |
| `POST {chatBase}/v1internal:retrieveUserQuotaSummary` | Grouped five-hour/weekly quota |
| `POST {prodBase}/v1internal:loadCodeAssist` | Account tier and `cloudaicompanionProject` discovery |
| `POST {chatBase}/v1internal:countTokens` | Token counting; not currently used by the harness |

Other reverse-engineering references list these environment exceptions and additional methods, but only
the verified calls above are needed for a native model provider.

## Inference envelope

Outer request:

```json
{
  "model": "gemini-3.5-flash-lite",
  "project": "aicode-consumers",
  "requestId": "awsom-16-hex-characters",
  "requestType": "agent",
  "userAgent": "antigravity/cli/1.5.25 (aidev_client; os_type=linux; arch=amd64; cl=1036773067; auth_method=consumer)",
  "request": {
    "contents": [
      { "role": "user", "parts": [{ "text": "Reply exactly: OK" }] }
    ],
    "generationConfig": {
      "temperature": 0,
      "maxOutputTokens": 64
    }
  }
}
```

`request` is a stock Gemini `GenerateContentRequest`. `systemInstruction` and tools are nested under
that same inner request. In live verification, `loadCodeAssist` returned project `aicode-consumers`
and tier `free-tier`; always prefer dynamic discovery unless `architect.project` overrides it.

Non-streaming responses wrap the normal Gemini response in `response`; streaming SSE emits the same
kind of envelope per event:

```json
{
  "response": {
    "candidates": [{
      "content": { "role": "model", "parts": [{ "text": "OK" }] },
      "finishReason": "STOP"
    }],
    "usageMetadata": {
      "promptTokenCount": 5,
      "candidatesTokenCount": 1,
      "totalTokenCount": 6
    },
    "modelVersion": "gemini-3.5-flash-lite",
    "responseId": "..."
  },
  "traceId": "..."
```

Parts observed in the live response include:

```json
{ "thought": true, "text": "" }
{ "thoughtSignature": "opaque-signature" }
{ "functionCall": { "name": "workspace_diff", "args": { "path": "src" } } }
```

A live `functionCall` can also have `thoughtSignature` attached to the **same part**. Process both
fields; never stop processing a part just because it carries a signature.

The bridge turns visible `text` into OpenAI `delta.content`, `thought` text into
`delta.reasoning_content`, and `functionCall` into `delta.tool_calls`. Response parts are stored for
the session because **Gemini thinking models may require `thoughtSignature` to be replayed when their
tool results are submitted**. Unknown assistant tool-call IDs cannot have their signature
reconstructed; the bridge falls back to a plain `functionCall`.

OpenAI tools become:

```json
{
  "tools": [{
    "functionDeclarations": [{
      "name": "workspace_diff",
      "description": "Inspect a repository diff",
      "parameters": { "type": "object", "properties": {} }
    }]
  }]
}
```

Tool results are sent back as user-role `functionResponse` parts with the original function name and a
JSON response object. Multiple calls in one turn retain their own call ID/name mapping.

Upstream accepts Gemini's restricted Schema vocabulary, not arbitrary JSON Schema: unknown keywords
such as `exclusiveMinimum` produce HTTP 400. The bridge recursively strips unsupported keys
(`$schema`, `$defs`, `additionalProperties`, `uniqueItems`, numeric exclusivity bounds, etc.), maps
`type: [T, "null"]` to `nullable`, `const` to `enum`, and `oneOf` to `anyOf`. This is required for
OpenCode's native tool schemas.

## Model catalog and effort IDs

`fetchAvailableModels` returns an object rather than an array. Relevant fields verified live:

```json
{
  "models": {
    "gemini-3.5-flash-lite": {
      "displayName": "Gemini 3.5 Flash Lite",
      "maxTokens": 1048576,
      "maxOutputTokens": 65535,
      "supportsThinking": true,
      "quotaInfo": { "remainingFraction": 0.95, "resetTime": "2026-12-07T15:23:57Z" }
    }
  },
  "defaultAgentModelId": "gemini-4-neon-high",
  "groupedModels": {},
  "tieredModelIds": {}
}
```

The catalog is account/tier/client-identity dependent and changes. With the full AGY UA, examples at
verification included `gemini-4-neon-*`, `gemini-4-carbon-*`, `gemini-4-hydrogen-*`, orchestrators,
`claude-opus-5-5-*`, and `claude-sonnet-5-5-*`; `agentModelSorts` supplies the curated recommended set
shown by `agy models`. Do not treat a hard-coded model list as authoritative. Suffixes such as `-low`,
`-medium`, `-high`, and `-xhigh` are model/effort-level IDs exposed by `groupedModels`, not a separate
API parameter.

`retrieveUserQuotaSummary` groups models and exposes `remainingFraction` in five-hour and weekly
windows. Models in a group share quota, and expensive tokens consume more of it. `awsom status` and
`GET /v1/quota` surface this information.

## Error handling and retry

- Refresh once per expiry boundary, not for every request.
- Retry `429`, `500`, `502`, `503`, and `504` with bounded exponential backoff before the first frame.
- Honor a sane `Retry-After` when present.
- For chat only, try daily host first, then prod. The harness uses the configured base and fallback.
- Never replay a stream after any SSE frame has been yielded: partial output is not safely retryable.
- An upstream HTTP error, not a synthetic local success, must reach the caller. In particular,
  permission/quota errors must not be hidden by local fixture/fallback data.

## Privacy and terms

This uses the user's own Antigravity/Code Assist authentication and quota, not the public free Gemini
API key tier. On the verified `free-tier`, Google's notice says prompts, code, output, edits, and
related feature-use information may be collected, reviewed by humans, de-identified, and used to
improve Google products and machine-learning models. Review and comply with Google's terms and your
organization's source-code policy before enabling this provider on proprietary repositories.
