import type { Previews } from "./preview.ts";
import { stripVTControlCharacters } from "node:util";
import type { ExtensionAPI, ExtensionContext, Theme, ToolRenderers } from "@earendil-works/pi-coding-agent";
import {
  Container,
  Image,
  Text,
  getCapabilities,
  getImageDimensions,
  getCellDimensions,
  matchesKey,
  truncateToWidth as clip,
  visibleWidth,
  type TUI,
  type Component,
} from "@earendil-works/pi-tui";
import { changeIndex, panelSize, pictures, validSource, type Picture } from "./gallery.ts";

type Result = NonNullable<ToolRenderers["renderResult"]>;
// Repainting a streaming transcript should not repeatedly decode screenshot bytes.
const dimensions = new WeakMap<Picture, ReturnType<typeof getImageDimensions>>();
function dims(p: Picture) {
  if (!dimensions.has(p)) dimensions.set(p, getImageDimensions(p.data, p.mimeType));
  return dimensions.get(p);
}
function sizeLabel(p: Picture) {
  const d = dims(p);
  return d ? d.widthPx + "×" + d.heightPx : "";
}

function chip(group: Picture[], th: Theme, pad: number, open: () => void): Component {
  const count = group.length;
  const title = count === 1 ? "Image" : count + " images";
  const label = th.fg("accent", "▸ [" + title + "]");
  const detail = count === 1 ? sizeLabel(group[0]) : "";
  const indent = " ".repeat(Math.min(12, pad)) + th.fg("dim", "  ⎿  ");
  let start = 0,
    end = 0;
  return {
    invalidate() {},
    render(w) {
      const prefix = w >= 26 ? indent : "";
      const line = clip(
        prefix + label + th.fg("muted", (detail ? "  " + detail : "") + "  ·  click to preview"),
        w,
      );
      start = visibleWidth(prefix);
      end = visibleWidth(line);
      return [line];
    },
    handleMouse(e) {
      if (e.type === "click" && e.button === "left" && e.x >= start && e.x < end) {
        open();
        return { handled: true };
      }
    },
  };
}

function viewer(tui: TUI, th: Theme, group: Picture[], initial: number, close: () => void): Component {
  let at = initial;
  let cache: { key: string; image: Image; offset: number } | undefined;
  const move = (delta: number) => {
    at = changeIndex(at, delta, group.length);
    tui.requestRender();
  };
  const hint = group.length > 1 ? "← → browse   ·   Esc close" : "Esc close";
  return {
    invalidate() {
      cache = undefined;
    },
    handleInput(d) {
      if (matchesKey(d, "escape") || matchesKey(d, "ctrl+c") || d === "q" || matchesKey(d, "enter")) close();
      else if (matchesKey(d, "left") || matchesKey(d, "up") || d === "k") move(-1);
      else if (matchesKey(d, "right") || matchesKey(d, "down") || d === "j" || d === " ") move(1);
    },
    handleMouse(e) {
      if (e.type === "click" && e.button === "left") {
        if (e.y === 0 || group.length === 1) close();
        else move(e.x < e.width / 2 ? -1 : 1);
        return { handled: true };
      }
    },
    render(w) {
      const p = group[at],
        h = panelSize(tui.terminal.columns, tui.terminal.rows).height;
      if (w < 16 || h < 5) return [clip("Esc close", w)];
      const rule = th.fg("dim", "├" + "─".repeat(w - 1));
      const edge = th.fg("dim", "│");
      const title = clip(" Image " + (at + 1) + "/" + group.length + "  " + sizeLabel(p), w - 4);
      const top =
        edge + th.fg("accent", th.bold(title) + " ".repeat(Math.max(0, w - visibleWidth(title) - 4)) + " × ");
      const bottom = edge + th.fg("muted", clip(" " + hint, w - 1));
      const fallback = (s: string) => [top, rule, edge + th.fg("muted", clip(" " + s, w - 1)), rule, bottom];
      const protocol = getCapabilities().images;
      if (!protocol) return fallback("No image support in this terminal");
      const cells = getCellDimensions();
      const key = [at, w, h, protocol, cells.widthPx, cells.heightPx].join("/");
      try {
        if (cache?.key !== key) {
          if (!validSource(p)) return fallback("Unsupported image");
          const maxWidthCells = w - 4,
            maxHeightCells = h - 4,
            d = dims(p);
          const image = new Image(
            p.data,
            p.mimeType,
            { fallbackColor: (s) => s },
            { maxWidthCells, maxHeightCells },
            d ?? undefined,
          );
          const cols =
            d && d.heightPx
              ? Math.min(
                  maxWidthCells,
                  Math.ceil((maxHeightCells * cells.heightPx * d.widthPx) / d.heightPx / cells.widthPx),
                )
              : maxWidthCells;
          cache = { key, image, offset: Math.max(1, Math.floor((w - cols) / 2)) };
        }
        const lines = cache.image.render(w);
        if (!lines.some((s) => s.includes("\x1b_G") || s.includes("\x1b]1337;")))
          return fallback("Image format unavailable");
        const offset = cache.offset;
        return [top, rule, ...lines.map((s) => edge + (s ? " ".repeat(offset - 1) + s : "")), rule, bottom];
      } catch {
        return fallback("Image preview unavailable");
      }
    },
  };
}

// Match Pi's generic result fallback when a tool only supplies a call renderer.
function plainResult(...[result, options, th]: Parameters<Result>): Component {
  const text = result.content
    .filter((c) => c.type === "text")
    .map((c) => stripVTControlCharacters(c.text).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, ""))
    .join("\n");
  if (!text) return new Container();
  const lines = text.split("\n"),
    shown = options.expanded ? lines : lines.slice(0, 10);
  const output = shown.map((line) => th.fg("toolOutput", line));
  if (shown.length < lines.length)
    output.push(th.fg("muted", "… " + (lines.length - shown.length) + " more lines · Ctrl+O"));
  return new Text(output.join("\n"), 0, 0);
}

export function installImages(pi: ExtensionAPI, panel: Previews) {
  function open(group: Picture[], at: number, th: Theme) {
    if (group.length) panel.open("images", panelSize, (host, close) => viewer(host, th, group, at, close));
  }
  // Pi appends native images outside renderResult. With terminal.showImages off,
  // decorate only the display copy; preserve the original payload for the agent.
  pi.registerToolRenderer((name, next) => {
    const base = next();
    if (["edit", "write", "grep", "ls", "find", "bash", "TodoWrite", "AskUserQuestion"].includes(name))
      return base;
    const render = base?.renderResult ?? plainResult;
    return {
      ...base,
      renderResult(result, options, theme, ctx) {
        const group = pictures(result.content);
        if (!group.length || ctx.showImages) return render(result, options, theme, ctx);
        const combined = new Container();
        const text = result.content.filter((c) => c.type !== "image");
        if (text.length && (name !== "read" || ctx.isError)) {
          combined.addChild(
            render({ ...result, content: text }, options, theme, { ...ctx, lastComponent: undefined }),
          );
        }
        combined.addChild(
          chip(group, theme, base?.renderShell === "self" ? ctx.outputPad : 0, () => open(group, 0, theme)),
        );
        return combined;
      },
    };
  });
  function browse(args: string, ctx: ExtensionContext) {
    if (ctx.mode !== "tui" || panel.blocked()) return;
    if (panel.toggle("images")) return;
    const all: Picture[] = [];
    for (const e of ctx.sessionManager.getBranch()) {
      if (e.type === "message" && "content" in e.message) all.push(...pictures(e.message.content));
    }
    if (!all.length) {
      ctx.ui.notify("No images in this branch.", "info");
      return;
    }
    const at = args.trim() ? Number(args.trim()) - 1 : all.length - 1;
    if (!Number.isInteger(at) || at < 0 || at >= all.length) {
      ctx.ui.notify("Use /images 1–" + all.length, "info");
      return;
    }
    open(all, at, ctx.ui.theme);
  }
  pi.registerCommand("images", {
    description: "Preview images in this branch · /images [number]",
    handler: async (a, ctx) => browse(a, ctx),
  });
  pi.registerShortcut("alt+i", { description: "Preview latest image", handler: (ctx) => browse("", ctx) });
}
