import { basename } from "node:path";
import type { ExtensionAPI, ExtensionContext, Theme, SessionEntry } from "@earendil-works/pi-coding-agent";
import {
  Text,
  Container,
  matchesKey as key,
  parseColor,
  truncateToWidth as clip,
  sliceByColumn,
  visibleWidth,
  type TUI,
  type Component,
} from "@earendil-works/pi-tui";
import { diffSize, parseRow, safeText, stats, type Stats } from "./changes.ts";
import type { Previews } from "./preview.ts";

type Review = Stats & { path: string; load: () => string };
type Reader = (ref: string) => string;
function file(args: any) {
  return safeText(String(args?.path ?? args?.file_path ?? "…"));
}
const counts = new WeakMap<object, Stats>();
function review(name: string, path: string, details: any, read: Reader): Review | undefined {
  if (name === "edit" && typeof details?.diff === "string") {
    if (!counts.has(details)) counts.set(details, stats(details.diff));
    return { path, ...counts.get(details)!, load: () => details.diff };
  }
  const info = details?.piClaudeWrite;
  if (
    name !== "write" ||
    !Number.isSafeInteger(info?.added) ||
    !Number.isSafeInteger(info?.removed) ||
    info.added < 0 ||
    info.removed < 0
  )
    return;
  return { path, added: info.added, removed: info.removed, load: () => (info.ref ? read(info.ref) : "") };
}
function list(branch: SessionEntry[], read: Reader) {
  const paths = new Map<string, string>(),
    out: Review[] = [];
  for (const e of branch) {
    if (e.type !== "message") continue;
    const m = e.message;
    if (m.role === "assistant") {
      for (const c of m.content)
        if (c.type === "toolCall" && (c.name === "write" || c.name === "edit"))
          paths.set(c.id, file(c.arguments));
    } else if (m.role === "toolResult" && !m.isError) {
      const change = review(m.toolName, paths.get(m.toolCallId) ?? m.toolName, m.details, read);
      if (change) out.push(change);
    }
  }
  return out;
}
function totals(th: Theme, r: Stats) {
  return th.fg("toolDiffAdded", "+" + r.added) + " " + th.fg("toolDiffRemoved", "−" + r.removed);
}
function summary(th: Theme, r: Review, pad: number, open: () => void): Component {
  let end = 0;
  return {
    invalidate() {},
    render(w) {
      const count = totals(th, r),
        prefix = " ".repeat(pad) + th.fg("accent", "▸ ");
      const path = clip(
        basename(r.path) || r.path,
        Math.max(1, w - visibleWidth(prefix) - visibleWidth(count) - 2),
      );
      const line = clip(prefix + th.bold(path) + "  " + count, w);
      end = visibleWidth(line);
      return [line];
    },
    handleMouse(e) {
      if (e.type === "click" && e.button === "left" && e.x >= pad && e.x < end) {
        open();
        return { handled: true };
      }
    },
  };
}
function diffView(tui: TUI, th: Theme, changes: Review[], initial: number, close: () => void): Component {
  let at = initial,
    top = 0,
    left = 0,
    page = 1,
    maxLeft = 0,
    digits = 1;
  let lines: string[] = [];
  const light = th.appearance === "light";
  const plus = parseColor(light ? "#dcf5e2" : "#132d21"),
    minus = parseColor(light ? "#fce1e2" : "#381c20");
  function select(i: number) {
    at = (i + changes.length) % changes.length;
    top = 0;
    left = 0;
    digits = 1;
    try {
      const diff = changes[at].load();
      lines = diff ? diff.split("\n") : ["No line changes"];
      // Keep the gutter fixed when scrolling between hunks.
      for (const l of lines) {
        const n = /^[ +\-] *(\d+) /.exec(l)?.[1];
        if (n) digits = Math.max(digits, n.length);
      }
    } catch {
      lines = ["Snapshot unavailable or too large to preview."];
    }
  }
  select(at);
  function scroll(delta: number) {
    top = Math.max(0, Math.min(Math.max(0, lines.length - page), top + delta));
    tui.requestRender();
  }
  return {
    invalidate() {},
    handleInput(d) {
      if (key(d, "escape") || key(d, "ctrl+c") || d === "q" || key(d, "enter")) {
        close();
        return;
      }
      if (key(d, "up") || d === "k") scroll(-1);
      else if (key(d, "down") || d === "j") scroll(1);
      else if (key(d, "pageUp")) scroll(-page);
      else if (key(d, "pageDown") || d === " ") scroll(page);
      else if (key(d, "home") || d === "g") scroll(-lines.length);
      else if (key(d, "end") || d === "G") scroll(lines.length);
      else if (key(d, "left") || d === "h") left = Math.max(0, left - 12);
      else if (key(d, "right") || d === "l") left = Math.min(maxLeft, left + 12);
      else if (changes.length > 1 && (d === "[" || d === "]")) select(at + (d === "[" ? -1 : 1));
      tui.requestRender();
    },
    handleMouse(e) {
      if (e.type === "wheel") {
        scroll(e.wheelDelta ?? 0);
        return { handled: true };
      }
      if (e.type === "click" && e.button === "left") {
        if (e.y === 0 && e.x >= e.width - 4) close();
        else if (e.y === e.height - 1 && changes.length > 1) {
          select(at + (e.x < e.width / 2 ? -1 : 1));
          tui.requestRender();
        }
        return { handled: true };
      }
    },
    render(w) {
      const h = diffSize(tui.terminal.columns, tui.terminal.rows).height;
      if (w < 18 || h < 5) return [clip("Diff · Esc close", w)];
      const active = changes[at],
        border = th.fg("dim", "│"),
        rule = th.fg("dim", "├" + "─".repeat(w - 1));
      const count = totals(th, active);
      const room = Math.max(1, w - visibleWidth(count) - 8);
      const title =
        visibleWidth(active.path) <= room
          ? active.path
          : "…" + sliceByColumn(active.path, visibleWidth(active.path) - room + 1, Math.max(0, room - 1), true);
      const header =
        border +
        " " +
        th.bold(title) +
        " ".repeat(Math.max(1, w - visibleWidth(title) - visibleWidth(count) - 6)) +
        count +
        th.fg("accent", "  × ");
      page = Math.min(lines.length, h - 4);
      top = Math.min(top, lines.length - page);
      const rows = lines.slice(top, top + page).map(parseRow);
      const width = Math.max(1, w - digits - 5);
      const widths = rows.map((r) => visibleWidth(r.text));
      maxLeft = Math.max(0, Math.max(...widths) - width);
      left = Math.max(0, Math.min(left, maxLeft));
      const body = rows.map((r, i) => {
        const more = widths[i] > width + left;
        const body = sliceByColumn(r.text, left, Math.max(1, width - (more ? 1 : 0)), true) + (more ? "…" : "");
        const label = " " + r.number.padStart(digits) + " " + r.sign + " ";
        const full = clip(label + body, w - 1, "", true);
        if (r.sign === "+") return border + th.style(full, { fg: "toolDiffAdded", bg: plus });
        if (r.sign === "-") return border + th.style(full, { fg: "toolDiffRemoved", bg: minus });
        return border + th.fg("muted", full);
      });
      const progress =
        (changes.length > 1 ? at + 1 + "/" + changes.length + " [ ]  " : "") +
        (top + 1) +
        "–" +
        (top + page) +
        "/" +
        lines.length;
      const hint = (lines.length > page ? "↑↓ " : "") + (maxLeft > 0 ? "←→ " : "") + "Esc close";
      const footer =
        border +
        th.fg(
          "dim",
          clip(" " + progress, Math.max(1, w - visibleWidth(hint) - 3)).padEnd(
            Math.max(1, w - visibleWidth(hint) - 2),
          ) +
            hint +
            " ",
        );
      return [clip(header, w), rule, ...body, rule, clip(footer, w)];
    },
  };
}

export function installDiff(pi: ExtensionAPI, panel: Previews, read: Reader) {
  const show = (rows: Review[], at: number, theme: Theme) =>
    panel.open("diff", diffSize, (tui, close) => diffView(tui, theme, rows, at, close));
  pi.registerToolRenderer((name, next) => {
    if (name !== "edit" && name !== "write") return next();
    return {
      renderShell: "self",
      renderCall(args, th, ctx) {
        if (!ctx.isPartial) return new Container();
        return new Text(
          th.fg("dim", "● " + (name === "edit" ? "Editing " : "Writing ") + file(args)),
          ctx.outputPad,
          0,
        );
      },
      renderResult(result, options, th, ctx) {
        if (options.isPartial) return new Container();
        const path = file(ctx.args);
        if (ctx.isError) {
          const reason =
            result.content
              .filter((c) => c.type === "text")
              .map((c) => c.text)
              .join("\n") || "Change failed";
          const lines = options.expanded ? reason.split("\n") : [reason.split("\n")[0]];
          return new Text(
            th.fg("error", "● " + path + " · " + lines.map(safeText).join("\n")),
            ctx.outputPad,
            0,
          );
        }
        const item = review(name, path, result.details, read);
        if (!item)
          return new Text(th.fg("muted", "● " + basename(path) + "  ·  diff unavailable"), ctx.outputPad, 0);
        return summary(th, item, ctx.outputPad, () => show([item], 0, th));
      },
    };
  });
  function browse(arg: string, ctx: ExtensionContext) {
    if (ctx.mode !== "tui" || panel.blocked() || panel.toggle("diff")) return;
    const rows = list(ctx.sessionManager.getBranch(), read);
    if (!rows.length) {
      ctx.ui.notify("No recorded file changes on this branch.", "info");
      return;
    }
    const at = arg.trim() ? Number(arg.trim()) - 1 : rows.length - 1;
    if (!Number.isInteger(at) || at < 0 || at >= rows.length) {
      ctx.ui.notify("Use /diff 1–" + rows.length, "info");
      return;
    }
    show(rows, at, ctx.ui.theme);
  }
  pi.registerCommand("diff", {
    description: "Review file changes in this branch · /diff [number]",
    handler: async (a, ctx) => browse(a, ctx),
  });
  pi.registerShortcut("alt+g", {
    description: "Preview latest file change",
    handler: (ctx) => browse("", ctx),
  });
}
