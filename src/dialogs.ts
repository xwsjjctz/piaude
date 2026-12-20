import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { Input, matchesKey as key, truncateToWidth as clip, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { clean } from "./panels.ts";

export type Question = {
  header?: string;
  question: string;
  multiSelect?: boolean;
  options: { label: string; description?: string }[];
};
export type Answer = { question: string; answers: string[] };
const sanitize = (s: string) => clean(s).replace(/[\u202a-\u202e\u2066-\u2069]/g, "�");
const safeLines = (s: string, w: number) =>
  s.split("\n").flatMap((l) => wrapTextWithAnsi(sanitize(l) || " ", w));
const esc = (s: string) => key(s, "escape") || key(s, "ctrl+c");
const rule = (th: Theme, w: number) => th.fg("accent", "─".repeat(w));

/** Pi can issue parallel tool calls. Only one modal may own keyboard focus. */
export class Queue {
  private tail: Promise<void> = Promise.resolve();
  pending = 0;
  run<T>(fn: () => Promise<T>): Promise<T> {
    this.pending++;
    const work = this.tail.then(fn);
    this.tail = work
      .then(
        () => {},
        () => {},
      )
      .finally(() => {
        this.pending--;
      });
    return work;
  }
}

export function modal<T>(
  ctx: ExtensionContext,
  signal: AbortSignal | undefined,
  make: (
    th: Theme,
    done: (v: T | undefined) => void,
    refresh: () => void,
    height: () => number,
  ) => { handleInput: (d: string) => void; render: (w: number) => string[]; focused?: boolean },
) {
  if (signal?.aborted || ctx.mode !== "tui") return Promise.resolve(undefined);
  return ctx.ui.custom<T | undefined>(
    (tui, th, _kb, done) => {
      let closed = false;
      function finish(value: T | undefined) {
        if (!closed) {
          closed = true;
          signal?.removeEventListener("abort", abort);
          done(value);
        }
      }
      const abort = () => finish(undefined);
      const component = make(
        th,
        finish,
        () => tui.requestRender(),
        () => Math.max(4, tui.terminal.rows - 3),
      );
      signal?.addEventListener("abort", abort, { once: true });
      if (signal?.aborted) queueMicrotask(abort);
      return {
        get focused() {
          return !!component.focused;
        },
        set focused(v: boolean) {
          component.focused = v;
        },
        invalidate() {},
        dispose() {
          closed = true;
          signal?.removeEventListener("abort", abort);
        },
        handleInput(d: string) {
          if (!closed) component.handleInput(d);
        },
        render(width: number) {
          const w = Math.max(1, width - 2);
          return component.render(w).map((line) => clip(" " + line, width, "…", true));
        },
      };
    },
    { overlay: false },
  );
}

type Choice = { label: string; value: string; input?: boolean };
export function choose(
  ctx: ExtensionContext,
  title: string,
  body: string,
  options: Choice[],
  signal = ctx.signal,
) {
  return modal<{ value: string; text: string }>(ctx, signal, (th, done, refresh, height) => {
    let cursor = 0,
      offset = 0,
      typing = false,
      focus = false,
      limit = 0,
      page = 1;
    const input = new Input({ prompt: "❯ ", placeholder: "Tell Pi what to do instead…" });
    const accept = () => {
      const option = options[cursor];
      if (option.input && !typing) {
        typing = true;
        input.focused = focus;
        return;
      }
      done({ value: option.value, text: typing ? input.getValue().trim() : "" });
    };
    input.onSubmit = accept;
    return {
      get focused() {
        return focus;
      },
      set focused(v: boolean) {
        focus = v;
        input.focused = v && typing;
      },
      handleInput(d) {
        if (esc(d)) {
          done(undefined);
          return;
        }
        if (typing) input.handleInput(d);
        else if (key(d, "pageUp") || key(d, "left")) offset = Math.max(0, offset - page);
        else if (key(d, "pageDown") || key(d, "right")) offset = Math.min(limit, offset + page);
        else if (key(d, "up") || d === "k") cursor = (cursor + options.length - 1) % options.length;
        else if (key(d, "down") || key(d, "tab") || d === "j") cursor = (cursor + 1) % options.length;
        else if (key(d, "enter")) accept();
        else if (/^[1-9]$/.test(d) && Number(d) <= options.length) {
          cursor = Number(d) - 1;
          accept();
        }
        refresh();
      },
      render(w) {
        const lines = safeLines(body, w);
        page = Math.max(1, Math.min(16, height() - options.length - 6));
        limit = Math.max(0, lines.length - page);
        offset = Math.min(offset, limit);
        const more = limit
          ? "   ← → details " + (offset + 1) + "–" + Math.min(offset + page, lines.length) + "/" + lines.length
          : "";
        return [
          rule(th, w),
          th.fg("accent", th.bold(sanitize(title))),
          ...lines
            .slice(offset, offset + page)
            .map((s) => th.fg(s.startsWith("+ ") ? "success" : s.startsWith("- ") ? "error" : "text", s)),
          "",
          ...options.map((o, i) =>
            th.fg(cursor === i ? "accent" : "muted", (cursor === i ? "❯ " : "  ") + (i + 1) + ". " + o.label),
          ),
          ...(typing ? input.render(w) : []),
          th.fg("dim", "Enter select · Esc cancel" + more),
        ];
      },
    };
  });
}

export function ask(ctx: ExtensionContext, questions: Question[], signal = ctx.signal) {
  return modal<Answer[]>(ctx, signal, (th, done, refresh, height) => {
    const picks = questions.map(() => new Set<number>()),
      custom = questions.map(() => "");
    const input = new Input({ prompt: "❯ ", placeholder: "Type your answer" });
    let tab = 0,
      cursor = 0,
      editing = false,
      focused = false,
      notice = "",
      scroll = 0,
      maximum = 0;
    const answers = (i: number) => [
      ...Array.from(picks[i], (n) => questions[i].options[n].label),
      ...(custom[i] ? [custom[i]] : []),
    ];
    function go(to: number) {
      tab = (to + questions.length + 1) % (questions.length + 1);
      cursor = 0;
      notice = "";
      scroll = 0;
    }
    function next() {
      if (!answers(tab).length) {
        notice = "Choose an answer first";
        return;
      }
      go(tab + 1);
    }
    function select(n: number, enter = false) {
      const q = questions[tab];
      if (!q) {
        const missing = questions.findIndex((_, i) => !answers(i).length);
        if (missing !== -1) {
          go(missing);
          notice = "Choose an answer first";
          return;
        }
        done(questions.map((q, i) => ({ question: q.question, answers: answers(i) })));
        return;
      }
      cursor = n;
      if (q.multiSelect && enter && n < q.options.length && picks[tab].has(n)) {
        next();
        return;
      }
      if (n === q.options.length) {
        editing = true;
        input.setValue(custom[tab]);
        input.focused = focused;
        return;
      }
      if (n > q.options.length) {
        next();
        return;
      }
      const set = picks[tab];
      if (!q.multiSelect) {
        set.clear();
        custom[tab] = "";
        set.add(n);
        if (enter) next();
      } else if (set.has(n)) set.delete(n);
      else set.add(n);
    }
    input.onSubmit = (v) => {
      if (!questions[tab].multiSelect && v.trim()) picks[tab].clear();
      custom[tab] = v.trim();
      editing = false;
      input.focused = false;
      if (!questions[tab].multiSelect && v.trim()) next();
    };
    return {
      get focused() {
        return focused;
      },
      set focused(v: boolean) {
        focused = v;
        input.focused = v && editing;
      },
      handleInput(d) {
        const q = questions[tab],
          count = q ? q.options.length + 1 + (q.multiSelect ? 1 : 0) : 1;
        notice = "";
        if (editing && key(d, "escape")) {
          editing = false;
          input.focused = false;
        } else if (esc(d)) {
          done(undefined);
          return;
        } else if (editing) input.handleInput(d);
        else if (key(d, "tab") || key(d, "right")) go(tab + 1);
        else if (key(d, "shift+tab") || key(d, "left")) go(tab - 1);
        else if (key(d, "pageUp")) scroll = Math.max(0, scroll - 4);
        else if (key(d, "pageDown")) scroll = Math.min(maximum, scroll + 4);
        else if (key(d, "up") && q) {
          cursor = (cursor + count - 1) % count;
          if (cursor === 0) scroll = 0;
        } else if (key(d, "down") && q) cursor = (cursor + 1) % count;
        else if (key(d, "enter")) select(cursor, true);
        else if (d === " " && q) select(cursor);
        else if (/^[1-9]$/.test(d) && Number(d) <= count && q) select(Number(d) - 1, true);
        refresh();
      },
      render(w) {
        const q = questions[tab],
          lines: string[] = [];
        const tabs = questions
          .map((q, i) => (answers(i).length ? "✓ " : "") + sanitize(q.header || "Q" + (i + 1)))
          .concat("Submit");
        const bar = tabs
          .map((label, i) => th.fg(i === tab ? "accent" : "dim", i === tab ? "[" + label + "]" : label))
          .join("  ");
        let pos = 0;
        if (q) {
          lines.push(...safeLines(q.question, w).map((t) => th.bold(t)), "");
          const opts = [
            ...q.options,
            { label: custom[tab] || "Other…" },
            ...(q.multiSelect ? [{ label: "Continue →" }] : []),
          ];
          opts.forEach((o, i) => {
            if (i === cursor) pos = lines.length;
            const picked = picks[tab].has(i) || (i === q.options.length && !!custom[tab]);
            const mark =
              i > q.options.length ? "" : q.multiSelect ? (picked ? "[✓] " : "[ ] ") : picked ? "✓ " : "";
            lines.push(
              ...safeLines((i === cursor ? "❯ " : "  ") + (i + 1) + ". " + mark + o.label, w).map((s) =>
                th.fg(i === cursor ? "accent" : picked ? "success" : "text", s),
              ),
            );
            if ("description" in o && o.description)
              lines.push(...safeLines("     " + o.description, w).map((t) => th.fg("muted", t)));
          });
        } else {
          questions.forEach((q, i) => {
            lines.push(
              ...safeLines(q.question, w),
              ...safeLines("  → " + (answers(i).join(", ") || "Unanswered"), w).map((t) => th.fg("accent", t)),
            );
          });
          lines.push("", th.fg("success", "❯ Submit answers"));
        }
        const size = Math.max(2, Math.min(16, height() - 5));
        maximum = Math.max(0, lines.length - size);
        if (q && pos < scroll && cursor !== 0) scroll = pos;
        if (q && pos >= scroll + size && cursor !== 0) scroll = pos - size + 1;
        scroll = Math.min(maximum, scroll);
        return [
          rule(th, w),
          bar,
          ...lines.slice(scroll, scroll + size),
          ...(editing ? input.render(w) : []),
          th.fg(
            notice ? "warning" : "dim",
            notice ||
              (editing
                ? "Enter save · Esc back"
                : (q?.multiSelect ? "Space toggle · " : "") +
                  "Enter " +
                  (q ? "select" : "submit") +
                  " · Tab next · Esc cancel" +
                  (maximum ? " · PgUp/Dn" : "")),
          ),
        ];
      },
    };
  });
}
