import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Input, matchesKey as key, truncateToWidth as clip, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { searchHistory, snippet } from "./fuzzy.ts";
import { pair, clean } from "./panels.ts";
import type { Previews } from "./preview.ts";

export function openSearch(
  host: Previews,
  ctx: ExtensionContext,
  scopes: { label: string; read: () => string[] }[],
) {
  host.open(
    "history",
    (cols) => ({ narrow: true, width: Math.max(1, Math.min(100, cols - 2)) }),
    (tui, close) => {
      const th = ctx.ui.theme;
      const input = new Input({
        prompt: "❯ ",
        placeholder: "Search prompts and commands…",
        placeholderStyle: (s) => th.fg("dim", s),
      });
      let scope = 0,
        at = 0,
        page = 1;
      let items = scopes[scope].read();
      let hits = searchHistory(items, "");
      const refresh = () => {
        hits = searchHistory(items, input.getValue());
        at = 0;
      };
      const highlight = (s: string) => th.bold(th.fg("accent", s));
      return {
        get focused() {
          return input.focused;
        },
        set focused(f: boolean) {
          input.focused = f;
        },
        invalidate() {
          input.invalidate();
        },
        handleInput(d: string) {
          if (key(d, "escape") || key(d, "ctrl+c")) return close();
          if (key(d, "enter") || key(d, "tab")) {
            const selected = hits[at];
            if (!selected) return;
            close();
            ctx.ui.setEditorText(selected.text);
            return;
          }
          if (key(d, "ctrl+s")) {
            scope = (scope + 1) % scopes.length;
            items = scopes[scope].read();
            refresh();
          } else if (key(d, "ctrl+r")) at = (at + 1) % Math.max(1, hits.length);
          else if (key(d, "up") || key(d, "ctrl+p")) at--;
          else if (key(d, "down") || key(d, "ctrl+n")) at++;
          else if (key(d, "pageUp")) at -= page;
          else if (key(d, "pageDown")) at += page;
          else {
            const old = input.getValue();
            input.handleInput(d);
            const value = input.getValue();
            const safe = clean(value)
              .replace(/[\u202a-\u202e\u2066-\u2069]/g, "")
              .slice(0, 512);
            if (safe !== value) input.setValue(safe);
            if (safe !== old) refresh();
          }
          at = Math.max(0, Math.min(hits.length - 1, at));
          tui.requestRender();
        },
        render(w: number) {
          const h = Math.max(1, tui.terminal.rows - 2);
          const room = Math.max(1, w - 2);
          const preview = h >= 11 ? Math.min(4, Math.floor(h / 5)) : 0;
          const rule = th.fg("dim", "─".repeat(w));
          const count = (hits.length ? at + 1 : 0) + "/" + hits.length;
          const label = scopes[scope].label;
          const title = pair(highlight("Search history"), th.fg("muted", label + " · " + count), w);
          const hint =
            (w >= 68 ? "↑↓ select  ^R next  " : "") +
            (scopes.length > 1 ? "^S scope  " : "") +
            (w >= 46 ? "Enter/Tab edit  Esc cancel" : "↵ edit  Esc back");
          const rows = [title, ...input.render(w), rule];
          page = Math.max(1, Math.min(12, h - rows.length - (preview ? preview + 1 : 0) - 1));
          const start = Math.max(0, Math.min(at - Math.floor(page / 2), hits.length - page));
          const listEnd = rows.length + page;
          if (!hits.length)
            rows.push(th.fg("dim", items.length ? "  No matching entries" : "  No history in this scope"));
          for (const [i, hit] of hits.slice(start, start + page).entries()) {
            const line = clip(snippet(hit, room, highlight), room, "…", true);
            rows.push(start + i === at ? th.bg("selectedBg", highlight("❯ ") + line) : "  " + line);
          }
          // Keep the input and footer still while the number of matches changes.
          while (rows.length < listEnd) rows.push("");
          if (preview) rows.push(rule);
          if (preview && hits[at]) {
            const text = snippet(hits[at], room, highlight, true);
            const lines = text.split("\n").flatMap((s) => wrapTextWithAnsi(s || " ", room));
            rows.push(
              ...lines
                .slice(0, preview)
                .map(
                  (s, i) =>
                    "  " +
                    (i === preview - 1 && lines.length > preview ? clip(s, Math.max(1, room - 1)) + "…" : s),
                ),
            );
          }
          while (rows.length < listEnd + (preview ? preview + 1 : 0)) rows.push("");
          rows.push(th.fg("dim", hint));
          return rows.slice(0, h).map((s) => clip(s, w, "…", true));
        },
      };
    },
  );
}
