# Tool result cache

Cache explicitly allowed tool results within each session and agent for a configurable time (five minutes by default). Works with MCP tools and individual calls inside Code Mode.

## Configure

Add this plugin last in your `plugins` array so it can wrap tools registered by earlier plugins:

```jsonc
{
  "plugins": [
    {
      "package": "/path/to/opencode-plugins/plugins/tool-result-cache",
      "options": {
        "ttl_ms": 300000,
        "allow": [
          "opencode.models",
          "docs.search*",
          { "tool": "github.get_issue", "ttl_ms": 1800000 }
        ]
      }
    }
  ]
}
```

`allow` defaults to `[]`, so nothing is cached until you select tools. Patterns accept `*` for any characters and `?` for one character, like OpenCode permissions. Match either the effective tool ID (`github_get_issue`) or its Code Mode path (`github.get_issue`). There is no exclusion list or automatic read-tool detection.

An `allow` entry is either a pattern string or `{ "tool": "<pattern>", "ttl_ms": <number> }`. `ttl_ms` at the top level sets the expiry for entries without their own and defaults to `300000` (five minutes). When several entries match a tool, the last matching entry decides its expiry, so put broad patterns first and specific overrides after them.

Select tools whose results can be reused for their expiry. Allowed tools are cached whether called directly or through Code Mode.

## Behavior

- Cache keys include the tool, arguments, session, and agent. Object key order does not matter.
- Results expire `ttl_ms` after successful completion. Cache hits do not extend the expiry.
- Errors, interrupted calls, and calls requiring permission approval are not cached. Cache hits repeat the original permission checks against current rules.
- Simultaneous cache misses execute independently.
- Overlapping Code Mode calls with permission checks are not cached because OpenCode gives them the same call ID.
- Results live in memory and are discarded when the plugin reloads or the session is deleted.

Run `/clear-tool-result-cache`, or select **Clear tool result cache** in **Ctrl+P**, to clear the current session. Calls already in flight do not refill the cleared cache.
