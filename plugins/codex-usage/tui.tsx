/** @jsxImportSource @opentui/solid */
import { Plugin } from "@opencode/plugin/tui";
import { CodexUsageRpc } from "./rpc.ts";

const WINDOW_LABELS: Record<number, string> = { 18000: "5-hour", 604800: "Weekly" };
const BAR_WIDTH = 20;

function untilReset(resetAt: number): string {
  const minutes = Math.max(0, Math.round((resetAt * 1000 - Date.now()) / 60_000));
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  if (days) return `${days}d ${hours}h`;
  if (hours) return `${hours}h ${minutes % 60}m`;
  return `${minutes}m`;
}

export default Plugin.define({
  id: "codex-usage",
  setup(ctx) {
    return ctx.ui.slot({
      append: "app",
      render: () => {
        ctx.keymap.layer(() => ({
          mode: "global",
          commands: [{
            id: "codex-usage.usage",
            title: "Codex usage",
            group: "OpenAI",
            palette: true,
            slash: { name: "codex-usage" },
            run: async () => {
              try {
                const location = ctx.location ?? ctx.data.location.default();
                const usage = await ctx.client.rpc(CodexUsageRpc).usage({}, { location });
                const theme = ctx.theme;
                ctx.ui.dialog.show(() => {
                  ctx.keymap.layer(() => ({
                    mode: "modal",
                    commands: [{ bind: "return", title: "Close", run: () => ctx.ui.dialog.clear() }],
                  }));
                  return (
                    <box flexDirection="column" paddingX={2} paddingBottom={1} gap={1}>
                      <box flexDirection="row" justifyContent="space-between">
                        <text fg={theme.text.base}><b>Codex usage</b></text>
                        <text fg={theme.text.muted} onMouseUp={() => ctx.ui.dialog.clear()}>esc</text>
                      </box>
                      <box flexDirection="column">
                        <text fg={theme.text.muted}>{`${usage.plan} plan`}</text>
                        {usage.windows.map((window) => {
                          const used = Math.round(window.usedPercent);
                          const filled = Math.min(BAR_WIDTH, Math.round((used / 100) * BAR_WIDTH));
                          const level = used >= 90 ? "error" : used >= 70 ? "warning" : "success";
                          const reset = new Date(window.resetAt * 1000).toLocaleString(undefined, { weekday: "short", hour: "2-digit", minute: "2-digit" });
                          return (
                            <text wrapMode="none">
                              <span style={{ fg: theme.text.base }}>{(WINDOW_LABELS[window.windowSeconds] ?? `${window.windowSeconds / 3600}-hour`).padEnd(7)}</span>
                              <span style={{ fg: theme.text.feedback[level].base }}>{"█".repeat(filled)}</span>
                              <span style={{ fg: theme.text.faint }}>{"░".repeat(BAR_WIDTH - filled)}</span>
                              <span style={{ fg: theme.text.base }}>{`${used}%`.padStart(5)}</span>
                              <span style={{ fg: theme.text.muted }}>{`  resets in ${untilReset(window.resetAt)} · ${reset}`}</span>
                            </text>
                          );
                        })}
                      </box>
                    </box>
                  );
                });
                // show() resets the size, and a medium dialog is too narrow for a bar row.
                ctx.ui.dialog.set({ size: "large" });
              } catch (error) {
                const message = error && typeof error === "object" && "message" in error && typeof error.message === "string"
                  ? error.message
                  : typeof error === "object" ? Bun.inspect(error) : String(error);
                ctx.ui.toast.show({ variant: "error", title: "Codex usage", message });
              }
            },
          }],
        }));
        return null;
      },
    });
  },
});
