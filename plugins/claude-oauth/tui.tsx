/** @jsxImportSource @opentui/solid */
import { Plugin } from "@opencode/plugin/tui";
import { ClaudeOAuthRpc } from "./rpc.ts";

const LIMIT_LABELS: Record<string, string> = { session: "5-hour session", weekly_all: "Weekly (all models)", weekly_scoped: "Weekly" };
const GROUP_LABELS: Record<string, string> = { session: "Session limits", weekly: "Weekly limits" };
const BAR_WIDTH = 20;
const DATE_OPTIONS = { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" } as const;

function untilReset(resetsAt: string): string {
  const minutes = Math.max(0, Math.round((Date.parse(resetsAt) - Date.now()) / 60_000));
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  if (days) return `${days}d ${hours}h`;
  if (hours) return `${hours}h ${minutes % 60}m`;
  return `${minutes}m`;
}

export default Plugin.define({
  id: "claude-oauth",
  setup(ctx) {
    // One bar row: label column, bar, percent, then muted detail and a highlighted alert.
    const Row = (props: { label: string; width: number; percent: number; detail?: string; alert?: string; neutral?: boolean }) => {
      const theme = ctx.theme;
      const used = Math.round(props.percent);
      const filled = Math.min(BAR_WIDTH, Math.round((used / 100) * BAR_WIDTH));
      const fill = props.neutral ? theme.text.action.primary.base : theme.text.feedback[used >= 90 ? "error" : used >= 70 ? "warning" : "success"].base;
      return (
        <text wrapMode="none">
          <span style={{ fg: theme.text.base }}>{props.label.padEnd(props.width + 1)}</span>
          <span style={{ fg: fill }}>{"█".repeat(filled)}</span>
          <span style={{ fg: theme.text.faint }}>{"░".repeat(BAR_WIDTH - filled)}</span>
          <span style={{ fg: theme.text.base }}>{`${used}%`.padStart(5)}</span>
          {props.detail && <span style={{ fg: theme.text.muted }}>{`  ${props.detail}`}</span>}
          {props.alert && <span style={{ fg: theme.text.feedback.warning.base }}>{`  ${props.alert}`}</span>}
        </text>
      );
    };

    return ctx.ui.slot({
      append: "app",
      render: () => {
        ctx.keymap.layer(() => ({
          mode: "global",
          commands: [{
            id: "claude-oauth.usage",
            title: "Anthropic usage",
            group: "Anthropic",
            palette: true,
            slash: { name: "anthropic-usage" },
            run: async () => {
              try {
                const location = ctx.location ?? ctx.data.location.default();
                const usage = await ctx.client.rpc(ClaudeOAuthRpc).usage({}, { location });
                const theme = ctx.theme;
                const percent = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });
                const money = (amount: { amountMinor: number; currency: string; exponent: number }) =>
                  new Intl.NumberFormat(undefined, {
                    style: "currency", currency: amount.currency,
                    minimumFractionDigits: amount.exponent, maximumFractionDigits: amount.exponent,
                  }).format(amount.amountMinor / 10 ** amount.exponent);

                const limits = usage.limits.map((limit) => {
                  const scope = [limit.model, limit.surface].filter(Boolean).join(", ");
                  return { ...limit, label: `${LIMIT_LABELS[limit.kind] ?? limit.kind}${scope ? ` (${scope})` : ""}` };
                });
                const breakdown = usage.weeklyBreakdown;
                const width = Math.max(7, ...limits.map((limit) => limit.label.length), ...(breakdown?.rows ?? []).map((row) => row.displayName.length));
                const extra = usage.extraUsage;
                const extraStatus = [
                  extra.enabled ? "enabled" : "disabled",
                  extra.disabledReason?.replaceAll("_", " "),
                  extra.userDisabled && "disabled by you",
                  extra.spendLimitReached && "spending limit reached",
                ].filter(Boolean).join(" · ");

                ctx.ui.dialog.show(() => {
                  ctx.keymap.layer(() => ({
                    mode: "modal",
                    commands: [{ bind: "return", title: "Close", run: () => ctx.ui.dialog.clear() }],
                  }));
                  return (
                    <box flexDirection="column" paddingX={2} paddingBottom={1} gap={1}>
                      <box flexDirection="row" justifyContent="space-between">
                        <text fg={theme.text.base}><b>Anthropic usage</b></text>
                        <text fg={theme.text.muted} onMouseUp={() => ctx.ui.dialog.clear()}>esc</text>
                      </box>
                      {[...new Set(limits.map((limit) => limit.group))].map((group) => (
                        <box flexDirection="column">
                          <text fg={theme.text.base}><b>{GROUP_LABELS[group] ?? group}</b></text>
                          {limits.filter((limit) => limit.group === group).flatMap((limit) => [
                            <Row
                              label={limit.label}
                              width={width}
                              percent={limit.percent}
                              detail={[
                                limit.resetsAt && `resets in ${untilReset(limit.resetsAt)} · ${new Date(limit.resetsAt).toLocaleString(undefined, DATE_OPTIONS)}`,
                                limit.isActive && "current limit",
                              ].filter(Boolean).join(" · ")}
                              alert={limit.severity === "normal" ? undefined : limit.severity}
                            />,
                            limit.weeklyShare && (
                              <text fg={theme.text.muted} wrapMode="none">
                                {`${" ".repeat(width + 1)}${percent.format(limit.weeklyShare.usedPercent)}% of weekly total used · ${percent.format(limit.weeklyShare.allowancePercent)}% allowance`}
                              </text>
                            ),
                          ])}
                        </box>
                      ))}
                      {breakdown && (
                        <box flexDirection="column">
                          <text fg={theme.text.base}><b>Weekly usage breakdown</b></text>
                          <text fg={theme.text.muted}>
                            {`Since ${new Date(breakdown.windowStartedAt).toLocaleString(undefined, DATE_OPTIONS)} · as of ${new Date(breakdown.asOf).toLocaleString(undefined, DATE_OPTIONS)}`}
                          </text>
                          {breakdown.rows.map((row) => <Row label={row.displayName} width={width} percent={row.percent} neutral />)}
                        </box>
                      )}
                      <box flexDirection="column">
                        <text fg={theme.text.base}>
                          <b>Extra usage</b>
                          <span style={{ fg: theme.text.muted }}>{`  ${extraStatus}`}</span>
                        </text>
                        {usage.spend.limit ? (
                          <Row
                            label="Spent"
                            width={width}
                            percent={usage.spend.percent}
                            detail={`${money(usage.spend.used)} of ${money(usage.spend.limit)}`}
                            alert={usage.spend.severity === "normal" ? undefined : usage.spend.severity}
                          />
                        ) : (
                          <text fg={theme.text.muted}>{`Spent ${money(usage.spend.used)}`}</text>
                        )}
                      </box>
                    </box>
                  );
                });
                // show() resets the size; scoped limit labels need the extra width.
                ctx.ui.dialog.set({ size: "xlarge" });
              } catch (error) {
                const message = error && typeof error === "object" && "message" in error && typeof error.message === "string"
                  ? error.message
                  : typeof error === "object" ? Bun.inspect(error) : String(error);
                ctx.ui.toast.show({ variant: "error", title: "Anthropic usage", message });
              }
            },
          }],
        }));
        return null;
      },
    });
  },
});
