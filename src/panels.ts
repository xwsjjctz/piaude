import { join } from "node:path";
import {
  SettingsManager,
  type ExtensionAPI,
  getAgentDir,
  type ExtensionContext,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import { matchesKey, truncateToWidth as clip, visibleWidth } from "@earendil-works/pi-tui";
import { blank, day, history, merge, number, price, short, summarize, type Totals } from "./usage.ts";

export const clean = (s: string) => s.replace(/[\x00-\x1f\x7f-\x9f]/g, " ");
export function pair(a: string, b: string, w: number) {
  if (visibleWidth(b) + 2 >= w) return clip(b, w);
  const left = clip(a, w - visibleWidth(b) - 1);
  return left + " ".repeat(Math.max(1, w - visibleWidth(left) - visibleWidth(b))) + b;
}
const labels = ["Cost", "Context", "Stats", "Keys"];
type Log = Awaited<ReturnType<typeof history>>;
function bill(t: Totals, w: number, th: Theme) {
  const row = (a: string, b: string) => pair(th.fg("muted", a), b, w);
  return [
    pair(th.bold("Total tokens"), th.fg("accent", number(t.total)), w),
    row("Input  ↑", number(t.input)),
    row("Output ↓", number(t.output)),
    ...(t.reasoning ? [row("  of which reasoning", number(t.reasoning))] : []),
    row("Cache read", number(t.read)),
    row("Cache write", number(t.write)),
    row("Cost · USD", price(t)),
    ...(t.unpriced ? [th.fg("dim", "— / *  Missing rates for " + t.unpriced + " usage records")] : []),
  ];
}
function stats(log: Log, n: number, w: number, th: Theme) {
  const today = new Date(),
    t = blank();
  const cutoff = new Date(today);
  cutoff.setDate(today.getDate() - n + 1);
  const series = Array.from(log.days)
    .filter(([key]) => !n || (key >= day(cutoff) && key <= day(today)))
    .sort(([a], [b]) => b.localeCompare(a));
  for (const [, v] of series) merge(t, v);
  const max = series.reduce((m, [, s]) => Math.max(m, s.total), 1);
  return [
    th.fg(
      "accent",
      ["7d", "30d", "All"].map((x, i) => ([7, 30, 0][i] === n ? "[" + x + "]" : x)).join("   ") +
        "   ·   press 7 / 3 / a",
    ),
    ...bill(t, w, th),
    "",
    pair(number(t.prompts) + " prompts", number(t.tools) + " tools", w),
    th.fg("dim", "Daily tokens · " + series.length + " active days"),
    ...series.map(([key, v]) =>
      pair(
        key +
          "  " +
          th.fg("accent", "▰".repeat(Math.max(0, Math.round(((Math.min(w, 54) - 22) * v.total) / max)))),
        short(v.total),
        w,
      ),
    ),
    th.fg("dim", log.files + " local logs · " + log.skipped + " skipped · local time"),
  ];
}
export async function panel(pi: ExtensionAPI, ctx: ExtensionContext, start: number, range = 7) {
  if (ctx.mode !== "tui") {
    ctx.ui.notify("Open Pi in interactive mode for this view.", "info");
    return;
  }
  await ctx.ui.custom<void>(
    (tui, th, _kb, done) => {
      let page = start,
        scroll = 0,
        log: Log | undefined,
        loading = false,
        failed = false;
      const stop = new AbortController();
      const compaction = SettingsManager.inMemory(pi.getSettings()).getCompactionSettings(ctx.model);
      const session = summarize(ctx.sessionManager.getEntries());
      function load() {
        if (page !== 2 || loading || log || failed) return;
        loading = true;
        void history(join(getAgentDir(), "sessions"), stop.signal)
          .then(
            (s) => {
              log = s;
            },
            () => {
              failed = true;
            },
          )
          .finally(() => {
            loading = false;
            if (!stop.signal.aborted) tui.requestRender();
          });
      }
      load();
      function rows(w: number) {
        const mute = (s: string) => th.fg("muted", s);
        if (page === 0)
          return [
            mute("Current session · all branches"),
            ...bill(session.total, w, th),
            "",
            pair("Prompts  " + session.total.prompts, "Tools  " + session.total.tools, w),
            ...Array.from(session.groups, ([name, v]) =>
              pair(clean(name), short(v.total) + "  " + price(v), w),
            ),
            "",
            mute("≈  Estimated cost · quota unavailable"),
          ];
        if (page === 1) {
          const u = ctx.getContextUsage(),
            cap = u?.contextWindow ?? ctx.model?.contextWindow,
            used = u?.tokens;
          const fraction = used == null || !cap ? undefined : Math.min(1, Math.max(0, used / cap));
          const limit = cap ? Math.max(0, cap - compaction.reserveTokens) : undefined;
          const cells = Math.max(1, Math.min(36, w)),
            fill = Math.round(cells * (fraction ?? 0));
          return [
            th.bold(clean(ctx.model?.id ?? "No model")),
            "",
            fraction === undefined
              ? mute("Waiting for a context estimate")
              : th.fg(fraction >= 0.9 ? "error" : fraction >= 0.7 ? "warning" : "accent", "█".repeat(fill)) +
                th.fg("dim", "░".repeat(cells - fill)),
            pair("Context used", fraction == null ? "—" : (fraction * 100).toFixed(1) + "%", w),
            pair("Tokens", used == null ? "—" : "≈" + number(used), w),
            pair("Window", cap ? number(cap) : "—", w),
            pair("Remaining", cap && used != null ? "≈" + number(Math.max(0, cap - used)) : "—", w),
            "",
            pair("Auto-compact", compaction.enabled ? th.fg("success", "On") : mute("Off"), w),
            ...(compaction.enabled
              ? [
                  pair("Trigger", limit != null ? "> " + number(limit) : "—", w),
                  pair(
                    "Until auto-compact",
                    limit != null && used != null ? "≈" + number(Math.max(0, limit - used)) : "—",
                    w,
                  ),
                  pair("Keep recent", number(compaction.keepRecentTokens), w),
                ]
              : []),
            pair("Compactions", String(session.total.compactions), w),
            "",
            mute("/compact   Summarize earlier messages"),
          ];
        }
        if (page === 2)
          return log
            ? stats(log, range, w, th)
            : [mute(failed ? "Cannot read local usage" : "Reading local usage…")];
        return [
          ["?  /help", "Keyboard shortcuts"],
          ["Ctrl+O", "Expand tool details"],
          ["Alt+G  /diff", "Review latest file change"],
          ["Alt+I  /images", "Preview latest image · ← → browse"],
          ["Ctrl+T", "Show / hide tasks"],
          ["/todo side · bottom", "Right column / above editor"],
          ["Alt+T / Alt+O", "Cycle / toggle thinking"],
          ["Ctrl+R", "Search saved prompts and commands"],
          ["Ctrl+S", "Stash / restore text"],
          ["Enter / Tab", "While working: steer / queue follow-up"],
          ["Alt+↑", "Restore all queued messages to editor"],
          ["Esc", "Interrupt current run"],
          ["Ctrl+L", "Redraw"],
          ["↑ ↓  Ctrl+P / N", "Prompt and command history"],
          ["/history  /history clear", "Saved inputs for this directory"],
          ["Ctrl+G", "External editor"],
          ["Alt+Shift+↑ / ↓", "Jump between prompts"],
          ["Esc · Esc  /rewind", "Restore files or conversation"],
          ["/rewind undo", "Undo last rewind"],
          ["/checkpoint", "Save named checkpoint"],
          ["/tree", "Session tree"],
          ["Shift+Tab  /permissions", "Change permission mode"],
          ["/acceptmode  /automode", "Ask each time / act directly"],
          ["/todo  /todos", "Manage checklist"],
          ["/ask", "Try a question form"],
          ["!  @  /", "Shell · files · commands"],
          ["/agents", "Manage subagents"],
          ["/clear  /resume", "New / resume session"],
          ["/cost  /stats", "Session / local history"],
          ["/context", "Context window"],
          ["/hotkeys", "All Pi bindings"],
        ].map(([key, hint]) => pair(th.fg("accent", key), hint, w));
      }
      return {
        invalidate() {},
        dispose() {
          stop.abort();
        },
        handleInput(data: string) {
          if (
            matchesKey(data, "escape") ||
            matchesKey(data, "enter") ||
            data === "q" ||
            data === "?" ||
            matchesKey(data, "ctrl+c")
          ) {
            stop.abort();
            done();
            return;
          }
          if (matchesKey(data, "right") || matchesKey(data, "tab")) {
            page = (page + 1) % 4;
            scroll = 0;
          }
          if (matchesKey(data, "left") || matchesKey(data, "shift+tab")) {
            page = (page + 3) % 4;
            scroll = 0;
          }
          if (matchesKey(data, "up") || data === "k") scroll--;
          if (matchesKey(data, "down") || data === "j") scroll++;
          if (page === 2 && ["7", "3", "a"].includes(data)) {
            range = data === "7" ? 7 : data === "3" ? 30 : 0;
            scroll = 0;
          }
          load();
          tui.requestRender();
        },
        render(width: number) {
          const w = Math.max(1, width - 6),
            height = Math.max(1, tui.terminal.rows - 9);
          const line = (s: string) =>
            clip(th.fg("accent", "│") + "  " + clip(s, w, "…", true) + "  " + th.fg("accent", "│"), width);
          const rule = (a: string, b: string) => th.fg("accent", a + "─".repeat(Math.max(0, width - 2)) + b);
          const content = rows(w);
          scroll = Math.max(0, Math.min(scroll, content.length - height));
          const tabs =
            w < 32
              ? th.bold(labels[page])
              : labels.map((l, i) => (page === i ? th.fg("accent", th.bold(l)) : th.fg("dim", l))).join("   ");
          return [
            rule("╭", "╮"),
            line(tabs),
            line(""),
            ...content.slice(scroll, scroll + height).map(line),
            line(""),
            line(th.fg("dim", "← → tabs" + (height < content.length ? "   ↑ ↓ scroll" : "") + "   Esc close")),
            rule("╰", "╯"),
          ];
        },
      };
    },
    { overlay: true, overlayOptions: { width: 64, margin: 1, anchor: "center" } },
  );
}
