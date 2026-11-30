/** @jsxImportSource @opentui/solid */
import { Plugin } from "@opencode/plugin/tui";
import { AntigravityRpc } from "./rpc.ts";

const WINDOW_LABELS: Record<string, string> = { "5h": "5-hour", weekly: "Weekly" };
const BAR_WIDTH = 20;

function untilReset(resetTime: string): string {
  const minutes = Math.max(0, Math.round((Date.parse(resetTime) - Date.now()) / 60_000));
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  if (days) return `${days}d ${hours}h`;
  if (hours) return `${hours}h ${minutes % 60}m`;
  return `${minutes}m`;
}

export default Plugin.define({
  id: "antigravity-oauth",
  setup(ctx) {
    return ctx.ui.slot({
      append: "app",
      render: () => {
        ctx.keymap.layer(() => ({
          mode: "global",
          commands: [{
            id: "antigravity-oauth.usage",
            title: "Antigravity usage",
            group: "Antigravity",
            palette: true,
            slash: { name: "antigravity-usage" },
            run: async () => {
              try {
                const location = ctx.location ?? ctx.data.location.default();
                const usage = await ctx.client.rpc(AntigravityRpc).usage({}, { location });
                const theme = ctx.theme;
                ctx.ui.dialog.show(() => {
                  ctx.keymap.layer(() => ({
                    mode: "modal",
                    commands: [{ bind: "return", title: "Close", run: () => ctx.ui.dialog.clear() }],
                  }));
                  return (
                    <box flexDirection="column" paddingX={2} paddingBottom={1} gap={1}>
                      <box flexDirection="row" justifyContent="space-between">
                        <text fg={theme.text.base}><b>Antigravity usage</b></text>
                        <text fg={theme.text.muted} onMouseUp={() => ctx.ui.dialog.clear()}>esc</text>
                      </box>
                      {usage.groups.map((group) => (
                        <box flexDirection="column">
                          <text fg={theme.text.base}><b>{group.name}</b></text>
                          <text fg={theme.text.muted} wrapMode="word">{group.description.replace(/^Models within this group: /, "")}</text>
                          {group.buckets.map((bucket) => {
                            const used = Math.round((1 - bucket.remainingFraction) * 100);
                            const filled = Math.round((used / 100) * BAR_WIDTH);
                            const level = used >= 90 ? "error" : used >= 70 ? "warning" : "success";
                            return (
                              <text wrapMode="none">
                                <span style={{ fg: theme.text.base }}>{(WINDOW_LABELS[bucket.window] ?? bucket.window).padEnd(7)}</span>
                                <span style={{ fg: theme.text.feedback[level].base }}>{"█".repeat(filled)}</span>
                                <span style={{ fg: theme.text.faint }}>{"░".repeat(BAR_WIDTH - filled)}</span>
                                <span style={{ fg: theme.text.base }}>{`${used}%`.padStart(5)}</span>
                                {bucket.resetTime && (
                                  <span style={{ fg: theme.text.muted }}>
                                    {`  resets in ${untilReset(bucket.resetTime)} · ${new Date(bucket.resetTime).toLocaleString(undefined, { weekday: "short", hour: "2-digit", minute: "2-digit" })}`}
                                  </span>
                                )}
                              </text>
                            );
                          })}
                        </box>
                      ))}
                    </box>
                  );
                });
                // show() resets the size, and a medium dialog is too narrow for a bar row.
                ctx.ui.dialog.set({ size: "large" });
              } catch (error) {
                const message = error && typeof error === "object" && "message" in error && typeof error.message === "string"
                  ? error.message
                  : typeof error === "object" ? Bun.inspect(error) : String(error);
                ctx.ui.toast.show({ variant: "error", title: "Antigravity usage", message });
              }
            },
          }],
        }));
        return null;
      },
    });
  },
});
