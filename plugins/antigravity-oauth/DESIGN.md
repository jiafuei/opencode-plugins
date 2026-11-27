# Antigravity OAuth design

How the plugin follows captured Antigravity clients. For installation and usage, see the [README](README.md).

Inference, control-plane, and token-refresh requests use the Linux CLI 1.5.18 identity captured on November 27, 2026.
OAuth login remains on the earlier Windows IDE identity.

## Login and provisioning

- The flow uses Google's installed-app OAuth client with offline access and a consent prompt. Like the native flow, it
  does not use PKCE; CSRF protection is the `state` parameter, validated locally before any token exchange.
- On first login the plugin calls `loadCodeAssist` once and, if the account has no tier yet, provisions the free tier
  through `onboardUser` (one long-running operation polled every second under a 30-second deadline). The resolved
  project is stored in the credential metadata.
- Login and provisioning requests (token exchange, userinfo, `loadCodeAssist`, `onboardUser`) carry the IDE's
  Electron-side identity: `google-api-nodejs-client` user agents, `x-goog-api-client: gl-node/22.21.1`, and the
  snake_case `ide_type` / `ide_version` / `ide_name` metadata.
- Token refreshes carry the language server's Go client identity (`Go-http-client/1.1` over HTTP/1.1, sorted form
  fields), since that client refreshes tokens for inference.
- These plugin-owned calls go through `node:https` rather than Bun's `fetch`, so header order, case, and `Connection`
  handling match the respective native client. Go-side calls send Host, User-Agent, Content-Length, then their other
  headers.

## Model discovery

The model list is the native agent picker: the `agentModelSorts` ids returned by `fetchAvailableModels` (sent with the
account's project), in picker order, without the Orchestrator entries (they depend on the native client's planning). Discovery uses the daily endpoint with a 5-second timeout, and the result is
bound to the connection that produced it. Failed discovery or an empty picker result falls back to the snapshot
table in the README.

Wire models whose display names differ only by a `(Low)` / `(Medium)` / `(High)` / `(XHigh)` suffix become one OpenCode model with
a variant per tier. Each variant selects its own wire id, and its thinking budget or level comes from the catalog
entry. Connected-account state always has a project, catalog, and web-search model; discovery defaults are resolved
when the account loads. Disabled tiers are excluded from selectable variants; a fully disabled family is registered as disabled,
and the request hook rejects its use. Web search uses the catalog's first `webSearchModelIds` entry when present.

## Generation requests

The provider uses OpenCode's native Gemini client (`@opencode/ai/providers/google`, `baseURL` set to the daily
endpoint). Session `http.request` / `http.response` hooks rewrite its `models/<id>:streamGenerateContent` requests
into the Cloud Code Assist envelope used by the native client. The target URL uses the fixed daily endpoint, never
the configured `baseURL`.

- URL: `POST <endpoint>/v1internal:streamGenerateContent?alt=sse` (or `:generateContent` for non-stream calls).
- Envelope: `project` (from the credential metadata), `model` (the variant's wire id), `userAgent: "antigravity"`,
  `requestType: "agent"`, and `requestId = agent/<agentId>/<timestamp>/<trajectoryId>/<step>`, with labels in key
  order: `cascade_id` and `root_cascade_id` (both the agent id), `last_execution_id`, `last_step_index`, `model_enum`
  (from the catalog), `request_id` (a fresh UUID per request), `trajectory_id`,
  `trajectory_source: "CORTEX_TRAJECTORY_SOURCE_CLI"`, `used_claude`, `used_claude_conservative`, and
  `used_non_gemini_model`.
- Per-session identity: stable `agentId`/`trajectoryId` and a random signed-decimal `sessionId`. The step index is
  derived from the conversation the way the native trajectory counts it (each user message, model message, and tool
  result is a step, plus one checkpoint step), so a retry of the same history repeats its step. Each new user turn
  starts a new execution id, and the previous one becomes `last_execution_id`. The model-family flags stay set once a
  session uses Claude or any non-Gemini model. Deleting a session or switching the active connection resets its
  identity.
- Headers are rebuilt from scratch with the language server's set: the bearer token (the OAuth access token OpenCode
  sends as `x-goog-api-key`), the IDE user agent, `Content-Type: application/json`, and `Accept-Encoding: gzip`. No
  OpenCode, Gemini-client, or plugin-private header reaches Cloud Code Assist.
- The User-Agent is `antigravity/cli/1.5.18 (aidev_client; os_type=linux; arch=amd64; cl=1030252320; auth_method=consumer)`,
  regardless of the host platform. Environment overrides can change the CLI version, build, OS, and architecture.

### Bodies

Bodies use the native key order.

- The system prompt is a single `role: "user"` text part, in every request mode.
- Native Antigravity sends one XML-sectioned prompt to every model, Claude included. OpenCode's default base prompt
  (recognized by its opening sentence) is replaced for every model and mode with a trimmed native-style prompt: the
  native `<identity>`, `<guidelines>`, and `<work_efficiently>` sections, then OpenCode's communication, codebase,
  and `<system-update>`/`<background-result>` rules, and OpenCode's tool guidance for the declared `shell`, `write`,
  and `edit` tools. OpenCode's instructions part (Code Mode catalog, MCP, skills, instruction files, date,
  environment) follows unchanged, so Code Mode guidance stays top-level. OpenCode's model-specific additions (such as the Claude code-comment note) are dropped.
  Custom agent prompts are sent unchanged.
- `generationConfig` holds only the catalog's `maxOutputTokens` and thinking config. Catalog `thinkingLevel`
  (`LOW`/`MEDIUM`/`HIGH`, or an unknown numeric enum such as Hydrogen XHigh's `100`) takes precedence over `thinkingBudget`.
  OpenCode's sampling settings (temperature, topP, topK, stop sequences, seed) are not sent.
- Gemini and Claude agent requests omit `toolConfig`, matching the November captures, except OpenCode's step-limit
  `none`, which Claude gets as `NONE`. GPT-OSS retains `VALIDATED`. Earlier verification found GPT-OSS leaks raw
  harmony tokens under `NONE`, and Claude rejects `ANY` while thinking is on.
- Tools are sent as one `Tool` holding every declaration, in OpenCode's order. Schemas are converted from
  `parametersJsonSchema` into the native converter's shape: uppercase type names (enum numbers such as `6` for
  `OBJECT` on models whose thinking level has no enum name, such as XHigh), sorted `properties`, no `title` or
  `propertyOrdering`, with
  `format`, `pattern`, `minimum`/`maximum`, `minLength`/`maxLength`, and `minItems`/`maxItems` kept in proto field
  order (int64 bounds as strings). `anyOf`/`oneOf` are folded, null unions collapsed, and unsupported keywords
  stripped.
- User turns are wrapped as `<USER_REQUEST>…</USER_REQUEST>` followed by `<ADDITIONAL_METADATA>` with the local time
  the turn was first sent; the first turn and every model change also get the native `<USER_SETTINGS_CHANGE>` note.
  The metadata is cached per turn so replays stay byte-identical.
- OpenCode's `<system-update>` parts (which its Gemini client appends to the preceding user turn) and
  `<background-result>` messages are sent the way the native client sends agent and background-task messages: each is
  its own user turn, never inside `<USER_REQUEST>`, with the native preamble and
  `<SYSTEM_MESSAGE>\n[Message] timestamp=<UTC> sender=<id> priority=MESSAGE_PRIORITY_HIGH content=<OpenCode XML>`.
  The sender is the background result's `sessionID` or `id`, otherwise `system`. The timestamp is cached per turn
  like the metadata. These turns start a new execution, as most native ones do, but compaction rebasing still keys
  on the latest `<USER_REQUEST>`. The Gemini 3 and Argon signature bypass still treats them as user turns, as before.
- Assistant turns are replayed the native way: one joined thought part, one joined text part (dropped when
  whitespace-only), then function calls, with the message signature on the first non-thought part. Empty or trailing
  `<tool_code>` wrappers are removed from the text. Thinking is kept only when the message carries a signature
  and for Claude only when the same wire model produced it, so switching
  Claude tiers drops earlier thinking and signatures like the native client. The Gemini 3 and Argon signature bypass is added only
  to unsigned calls after the latest user turn; older calls replay bare.
- Before Gemini serialization, message hooks restore stored Gemini signatures by message ID and text/tool-call
  identity across Gemini families. Completed, successful responses qualify; interrupted and failed responses keep
  core's replay restrictions. Claude signatures are not restored into Gemini, or Gemini signatures into Claude.
- Tool results are sent as `functionResponse.response.output` in the provider's native role (`user` for Claude,
  `model` otherwise), prefixed with `Created At:` / `Completed At:` local timestamps (call streamed, result first
  sent). Failed results use `response.error` without timestamps. Message hooks retain failed call IDs before
  OpenCode's Gemini serializer flattens their error status into text.

### Auxiliary requests

Titles and ordinary compaction use the `checkpoint` envelope (`requestId = checkpoint/<uuid>`, no labels)
with the conversation's session id. Titles preserve OpenCode's selected model, prompt, and generation settings.
Ordinary compaction preserves OpenCode's selected model, prompt, and generation settings; only its system prompt is
rewritten as described above. Its history and tool schemas
receive only the CCA compatibility conversion. The settings below apply only to opt-in native compaction.
Native compaction is a step of the primary trajectory: `requestId = checkpoint/<agentId>/<timestamp>/<trajectoryId>/<step>`
with the agent labels. It goes to the current model with its thinking config and the conversation's tools.
Gemini uses 32,768 output tokens and omits `toolConfig`; non-Gemini models retain 16,384 tokens and `toolConfig: NONE`.
The history replays with the
conversation's cached annotations and the summary prompt stays plain user text. A user-triggered compaction appends the
native `ON-DEMAND COMPACTION:` note to the prompt. Transient generation keeps its
selected model. Request rewriting has three modes: `agent`, `passthrough`, and `native-compaction`.
Only agent trajectories allocate replay maps and step counters. Native compaction uses the primary conversation's
state; passthrough requests need only its session ID.

### Compaction

Compaction continues the primary trajectory like the native client: the trajectory id stays, the next request's step
moves past the compaction's checkpoint step, and the execution only changes when the latest user turn does. Plain-text
summaries (the native `<CONTEXT_SUMMARY>` message, OpenCode's `<conversation-checkpoint>`) are not wrapped as user
requests.

With native compaction enabled, the full history goes out with the native summary prompt. The new window opens with
the native `<CONTEXT_SUMMARY>` message: its generation time, the last ten user requests, and the summary. After a
user-triggered compaction the summary stands alone and the user's next request follows it; after an automatic one the
request in progress follows it. The plugin tells the two apart from the `session.compaction.started` reason.

### Side calls

When enabled, `writeTrajectoryAcls` is sent for the trajectory before its first agent request (5 s timeout; a failed
grant is retried on the next request and never blocks generation).

### Responses

SSE events wrapping Gemini chunks under `response` are unwrapped incrementally for OpenCode's Gemini parser. In-band
error events surface as stream errors with sanitized messages. OpenCode handles retries against the same daily endpoint.

## Web search and usage

The `antigravity` web search provider sends the native client's dedicated `gemini-3.5-flash-lite` `web_search`
operation. `/antigravity-usage` sends the native `retrieveUserQuotaSummary` request for the connection's project to
the daily endpoint.

## Known differences from the native client

- Generation requests go through OpenCode's `fetch` (Bun): it sorts header names and adds `Accept: */*` and
  `Connection: keep-alive`. TLS handshakes differ for every call.
- Tool timestamps, per-turn metadata, and the signature-to-model map live in memory: after a restart, replayed history
  gets fresh timestamps and Claude tier-switch detection only covers new signatures.
- `<ADDITIONAL_METADATA>` has no editor-state section (open files, cursor), since OpenCode has no editor.
- OpenCode's summary compaction sends only the older part of the history with its own prompt, and later requests open
  with its `<conversation-checkpoint>` message.
- The native `<CONTEXT_SUMMARY>` message also lists subagents and points at local transcript files. OpenCode has
  neither, so those sections are left out. Native subagent labels (`parent_cascade_id`, `subagent_type`) are not sent.
- Only user-triggered native compactions were captured; the automatic window layout is inferred.
