# @jiafuei/opencode-claude-oauth

Use your Claude Pro/Max subscription in OpenCode. The plugin adds a **Claude Pro/Max** login to the built-in
`anthropic` integration and sends requests the way Claude Code does, so they draw from your plan limits instead of
API billing. OpenCode's API-key methods for Anthropic are unaffected.

## Install

```json
{
  "plugins": ["@jiafuei/opencode-claude-oauth"]
}
```

Requires OpenCode ≥ 2.4.3 and [Bun](https://bun.sh) (OpenCode's runtime).

## Login

Connect the **Anthropic** integration and choose **Claude Pro/Max**. Claude's sign-in page opens in your browser;
after login, paste the authorization code it shows (`code#state` or the full redirect URL also work). The login
attempt expires after 5 minutes.

OpenCode stores the credential and refreshes it before it expires. The connection is labeled with your account email.
The login typically stays valid for around 30 days; when a refresh fails with `invalid_grant`, the error asks you to
reconnect.

While the Claude Pro/Max connection is active, Anthropic model costs show as zero, since usage is billed to the
subscription.

## Options

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `spoofingProfile` | `"cli" \| "sdk-cli" \| "claude-desktop"` | `"sdk-cli"` | Which Claude Code client requests imitate. |
| `attributionHeader` | `boolean` | `true` | Send Claude Code's billing header. The rest of the profile stays when false. |
| `prevToolDurations` | `boolean` | `true` | Send `x-claude-code-prev-tool-durations` on primary turns after tool execution. |

| Profile | Imitates |
| --- | --- |
| `sdk-cli` | Claude Code run through the Claude Agent SDK |
| `cli` | The interactive Claude Code CLI |
| `claude-desktop` | Claude Desktop's Agent SDK session (macOS arm64) |

```json
{
  "plugins": [
    { "package": "@jiafuei/opencode-claude-oauth", "options": { "spoofingProfile": "cli" } }
  ]
}
```

All profiles imitate Claude Code 2.1.332: its headers, beta flags, system prompt identity, billing header, and tool naming. See [DESIGN.md](DESIGN.md) for exactly what each request carries.

## Usage limits

Run `/anthropic-usage` (or **Anthropic usage** in the command palette) to see your plan's 5-hour and weekly
utilization with reset times, model and surface limits, and the current limiting window. The dialog also shows
the weekly usage breakdown and scoped limits' shares of the weekly total when reported by Anthropic.

Extra usage includes its enabled status, spending amounts and limits in the reported currency, and any reported
reason it is disabled or capped.

## Server-side compaction

Anthropic server-side compaction through
[`@jiafuei/opencode-anthropic-compaction`](../anthropic-compaction/README.md) works over the subscription with both
of its mechanisms.

## Web search

Load [`@jiafuei/opencode-websearch`](../websearch/README.md) and select its `anthropic` search provider to search with your subscription. The websearch plugin configures the model and parses results; this plugin resolves the current OAuth credential and prepares the request using your selected client profile.

Searches are auxiliary requests that carry the calling conversation's session ID and tool history, as Claude Code's do. They do not advance a conversation's request chain or change its prompt indexes. Searches from sessions on other providers get a session ID of their own.

## Troubleshooting

If requests fail with HTTP 400 "Third-party apps now draw from your extra usage, not your plan limits.", Anthropic
has classified the request as coming from a third-party app. The known trigger was OpenCode's environment preamble,
which the plugin rewrites; a new failure most likely comes from content in the system prompt. To inspect the exact
requests sent, set `HTTPS_PROXY` to a debugging proxy and trust its CA through `NODE_EXTRA_CA_CERTS`.

## Limitations

- **Pinned to one Claude Code version.** The profiles must be updated as Claude Code changes. The TLS handshake is not
  Claude Code's.
- **Request coverage.** The rewrite covers session agent turns, compaction, titles, generation, and searches from
  `@jiafuei/opencode-websearch`.
- **OpenCode owns retries.** Claude Code's own stream watchdogs, retry loop, and recovery paths are not reproduced.
- **No model filtering.** OpenCode's full Anthropic catalog stays visible. A model the subscription can't use fails
  when you call it. A model released after the pinned version needs no plugin update: once OpenCode lists it, its
  requests use the current profile.

## Storage

Credentials live only in OpenCode's credential store. The plugin keeps a random install ID in
`claude-oauth-install-id` under OpenCode's data directory (`~/.local/share/opencode` by default, mode 0600), used to
derive stable device IDs.

## Development

From the repo root:

```sh
bun install
bun test plugins/claude-oauth
bun run typecheck
```
