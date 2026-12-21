import { join } from "node:path";
import { openSearch } from "./search.ts";
import { InputHistory, SessionHistory, recentDirectories } from "./history.ts";
import { previews } from "./preview.ts";
import { installDiff } from "./diff.ts";
import { installImages } from "./images.ts";
import { rewind } from "./rewind.ts";
import { pulse } from "./policy.ts";
import { queueAction } from "./queue.ts";
import { workflow } from "./workflow.ts";
import { homedir } from "node:os";
import {
  CustomEditor,
  getAgentDir,
  VERSION,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { matchesKey, truncateToWidth as clip } from "@earendil-works/pi-tui";
import installTools from "./tools.ts";
import { blank, summarize, price, short } from "./usage.ts";
import { clean, pair, panel } from "./panels.ts";

function directory(path: string) {
  const h = homedir();
  return clean(path === h ? "~" : path.startsWith(h + "/") ? "~" + path.slice(h.length) : path);
}
export default function (pi: ExtensionAPI) {
  const controls = workflow(pi, () => panelHost.close());
  const checkpoints = rewind(pi, controls.busy);
  const panelHost = previews(pi, () => controls.dialogOpen() || checkpoints.opened());
  installImages(pi, panelHost);
  installDiff(pi, panelHost, checkpoints.readDiff);
  installTools(pi);
  let editor: CustomEditor | undefined, draft: string | undefined;
  let session: string | undefined;
  let history: InputHistory | undefined;
  const memory = new SessionHistory();
  const folder = join(getAgentDir(), "pi-claude-history");
  function search(ctx: ExtensionContext) {
    const sessionScope = { label: "This session", read: () => memory.entries() };
    const db = history;
    if (!db) return openSearch(panelHost, ctx, [sessionScope]);
    const directoryScope = {
      label: "This directory",
      read: () => {
        try {
          return db.entries().reverse();
        } catch {
          if (history === db) historyFailed(ctx);
          return memory.entries();
        }
      },
    };
    openSearch(panelHost, ctx, [
      directoryScope,
      sessionScope,
      {
        label: "Recent directories",
        read: () => {
          const current = directoryScope.read();
          if (history !== db) return current;
          try {
            return recentDirectories(folder, ctx.cwd, current);
          } catch {
            return current;
          }
        },
      },
    ]);
  }
  const disconnect = () => {
    const old = history;
    history = undefined;
    try {
      old?.close();
    } catch {
      /* A failed store should not prevent Pi shutdown. */
    }
  };
  const historyFailed = (ctx: ExtensionContext) => {
    disconnect();
    ctx.ui.notify("Input history unavailable · using memory only", "warning");
  };
  pi.on("session_shutdown", disconnect);
  pi.registerCommand("history", {
    description: "Input history for this directory · /history clear",
    handler: async (args, ctx) => {
      if (ctx.mode !== "tui") return;
      const current = history;
      if (!current) {
        ctx.ui.notify("Input history is in memory only.", "info");
        return;
      }
      if (!args.trim()) {
        try {
          ctx.ui.notify(
            "Input history · " + current.entries().length + "/100 saved for this directory · /history clear",
            "info",
          );
        } catch {
          historyFailed(ctx);
        }
        return;
      }
      if (args.trim() !== "clear") {
        ctx.ui.notify("Use /history or /history clear", "info");
        return;
      }
      if (
        !(await ctx.ui.confirm(
          "Clear input history for this directory?",
          "This removes saved prompts and commands from arrow-key history and search. Pi session transcripts are kept.",
        ))
      )
        return;
      if (current !== history) return;
      try {
        current.clear();
        memory.clear();
      } catch {
        historyFailed(ctx);
        return;
      }
      const factory = ctx.ui.getEditorComponent();
      if (factory) ctx.ui.setEditorComponent(factory);
      ctx.ui.notify("Input history cleared for this directory.", "info");
    },
  });
  const pages: [string, number, string][] = [
    ["cost", 0, "Session tokens, cache and cost"],
    ["usage", 0, "Pi usage · local totals only"],
    ["context", 1, "Context window and remaining tokens"],
    ["stats", 2, "Local usage · /stats 7, 30 or all"],
    ["help", 3, "Pi Claude shortcuts and commands"],
    ["shortcuts", 3, "Show keyboard shortcuts"],
  ];
  for (const [name, page, description] of pages)
    pi.registerCommand(name, {
      description,
      handler: async (args, ctx) => {
        await panel(pi, ctx, page, args.trim() === "all" ? 0 : args.trim() === "30" ? 30 : 7);
      },
    });

  const aliases: Record<string, [string, string]> = {
    clear: ["new", "Start a fresh session"],
    rename: ["name", "Rename this session"],
    config: ["settings", "Open Pi settings"],
    status: ["session", "Show Pi session status"],
    effort: ["thinking", "Choose a thinking level"],
    exit: ["quit", "Exit Pi"],
    tasks: ["agents", "Inspect Pi subagents"],
    branch: ["fork", "Branch from an earlier prompt"],
  };
  for (const [name, [target, description]] of Object.entries(aliases)) {
    pi.registerCommand(name, {
      description,
      handler: async (args, ctx) => {
        if (!editor?.onSubmit || ctx.mode !== "tui") {
          ctx.ui.notify("Use /" + target + " in Pi", "info");
          return;
        }
        const rest = args.trim();
        if (rest && !["name", "thinking"].includes(target)) {
          ctx.ui.notify("Usage  /" + name, "warning");
          return;
        }
        await editor.onSubmit("/" + target + (rest ? " " + rest : ""));
      },
    });
  }
  pi.on("session_start", (_event, ctx) => {
    if (ctx.mode !== "tui") return;
    if (session !== ctx.sessionManager.getSessionId()) draft = undefined;
    session = ctx.sessionManager.getSessionId();
    memory.load(ctx.sessionManager.getBranch());
    disconnect();
    if (ctx.sessionManager.getSessionFile()) {
      try {
        history = new InputHistory(folder, ctx.cwd, ctx.sessionManager.getSessionDir());
      } catch {
        historyFailed(ctx);
      }
    }
    ctx.ui.setWorkingIndicator({ frames: pulse(), intervalMs: 110 });
    ctx.ui.setHeader((_tui, th) => ({
      invalidate() {},
      render(width) {
        const icon = [" ▟▄▄▄▙ ", "▐ •ᴗ• ▌", " ▀█▀█▀ "];
        const info = [
          th.bold("Pi") + th.fg("dim", "  v0.3.5 · Pi " + VERSION),
          clean(ctx.model?.id ?? "No model") + th.fg("dim", "  ·  " + clean(ctx.model?.provider ?? "")),
          th.fg("dim", directory(ctx.cwd)),
        ];
        return [
          "",
          ...info.map((line, i) => clip((width >= 44 ? th.fg("accent", icon[i]) + "   " : " ") + line, width)),
          "",
        ];
      },
    }));
    ctx.ui.setEditorComponent((tui, theme, kb) => {
      panelHost.mount(tui);
      class Prompt extends CustomEditor {
        setPaddingX(n: number) {
          super.setPaddingX(Math.max(2, n));
        }
        render(w: number) {
          const rows = super.render(w);
          if (w >= 5 && rows[1]?.startsWith("  ")) rows[1] = ctx.ui.theme.fg("accent", "❯ ") + rows[1].slice(2);
          if (!ctx.isIdle() && !this.isShowingAutocomplete() && w >= 24) {
            const hint = w >= 48 ? " Enter 插嘴 · Tab 排队 · Alt+↑ 取回 · Esc 中断" : " Enter 插嘴 · Tab 排队";
            rows.push(clip(ctx.ui.theme.fg("dim", hint), w));
          }
          return rows;
        }
        private escAt = 0;
        private hydrated = false;
        private submitting = false;
        addToHistory(text: string) {
          super.addToHistory(text);
          // Pi also calls this for transcript replay and discarded drafts.
          // Only a real submit should be written to the shared store.
          if (!this.submitting) return;
          this.submitting = false;
          try {
            memory.add(text);
            history?.add(text);
          } catch {
            historyFailed(ctx);
          }
        }
        handleInput(data: string) {
          // Pi repopulates prompts after session_start. Apply our chronological
          // order on first input, once the initial transcript has rendered.
          if (!this.hydrated) {
            this.hydrated = true;
            try {
              for (const text of history?.entries() ?? []) super.addToHistory(text);
            } catch {
              historyFailed(ctx);
            }
          }
          if (
            matchesKey(data, "escape") &&
            !this.isShowingAutocomplete() &&
            ctx.isIdle() &&
            !controls.busy() &&
            !checkpoints.opened()
          ) {
            const now = Date.now();
            if (now - this.escAt < 500) {
              this.escAt = 0;
              const text = this.getExpandedText();
              if (text) {
                this.addToHistory(text);
                this.setText("");
                tui.requestRender();
                return;
              }
              void this.onSubmit?.("/rewind");
              return;
            }
            this.escAt = now;
          } else this.escAt = 0;
          if (data === "?" && !this.getText()) {
            void panel(pi, ctx, 3);
            return;
          }
          if (matchesKey(data, "ctrl+t")) {
            controls.toggle(ctx);
            return;
          }
          if (matchesKey(data, "ctrl+l")) {
            tui.requestRender(true);
            return;
          }
          if (matchesKey(data, "ctrl+r")) {
            search(ctx);
            return;
          }
          if (matchesKey(data, "ctrl+s")) {
            const text = this.getExpandedText();
            if (text && draft) {
              ctx.ui.notify("A prompt is stashed. Empty the editor to restore it first.", "warning");
              return;
            }
            if (text) {
              draft = text;
              this.setText("");
            } else if (draft) {
              this.setText(draft);
              draft = undefined;
            }
            tui.requestRender();
            return;
          }
          const key = matchesKey(data, "tab") ? "tab" : matchesKey(data, "alt+up") ? "alt+up" : undefined;
          const action = key && queueAction(key, ctx, this);
          const handler = action && this.actionHandlers.get(action);
          if (handler && action === "app.message.dequeue") return handler();
          // Share the submission guard with native follow-up so Tab records history once.
          // Pi consumes built-in slash commands before it records input history.
          const submit = this.onSubmit;
          if (!submit || !(handler || kb.matches(data, "tui.input.submit") || kb.matches(data, "app.message.followUp")))
            return super.handleInput(data);
          this.submitting = true;
          this.onSubmit = (text) => {
            this.onSubmit = submit;
            if (text.trimStart().startsWith("/")) this.addToHistory(text);
            return submit(text);
          };
          try {
            if (handler) handler();
            else super.handleInput(data);
          } finally {
            this.submitting = false;
            this.onSubmit = submit;
          }
        }
      }
      editor = new Prompt(tui, theme, kb, { paddingX: 2 });
      return editor;
    });
    ctx.ui.setFooter((tui, th, data) => {
      let leaf: string | null | undefined,
        total = blank(),
        value: number | null | undefined,
        modelId: string | undefined;
      const dispose = data.onBranchChange(() => tui.requestRender());
      return {
        dispose,
        invalidate() {
          leaf = undefined;
        },
        render(w) {
          const id = ctx.sessionManager.getLeafId();
          const key = ctx.model?.provider + "/" + ctx.model?.id;
          if (leaf !== id || key !== modelId) {
            total = summarize(ctx.sessionManager.getEntries()).total;
            value = ctx.getContextUsage()?.percent;
            leaf = id;
            modelId = key;
          }
          const usage = value == null ? "ctx —" : Math.round(value) + "% ctx";
          const right = th.fg(
            value != null && value >= 90 ? "error" : value != null && value >= 70 ? "warning" : "muted",
            usage,
          );
          const branch = data.getGitBranch();
          const model = th.fg("accent", clean(ctx.model?.id ?? "Pi"));
          const head =
            model +
            (w >= 62 ? th.fg("dim", " · " + pi.getThinkingLevel()) : "") +
            (branch ? th.fg("muted", "  ⎇ " + clean(branch)) : "");
          const cost = price(total);
          const metrics = th.fg(
            "muted",
            "↑" +
              short(total.input) +
              " ↓" +
              short(total.output) +
              (w >= 76 ? "  Σ" + short(total.total) : "") +
              (cost === "—" || w < 55 ? "" : "  " + cost),
          );
          const hint = draft ? "Ctrl+S restore prompt" : "? for shortcuts";
          const lhs = w < 58 ? model : head;
          const rhs = w < 38 ? right : metrics + "   " + right;
          const lines = [pair(" " + lhs, rhs, w)];
          const all = data.getExtensionStatuses();
          const mode = all.get("pi-claude-mode") ?? "";
          const rest = Array.from(all)
            .filter(([k]) => k !== "pi-claude-mode")
            .map(([, v]) => v)
            .join("  ");
          const statuses = clip([mode, rest].filter(Boolean).join("  "), Math.max(1, w - 3));
          if (statuses || draft || w >= 55)
            lines.push(
              w < 58 ? clip(" " + statuses, w) : pair(th.fg(draft ? "accent" : "dim", " " + hint), statuses, w),
            );
          if (w < 58 && draft) lines.push(clip(th.fg("accent", " " + hint), w));
          return lines;
        },
      };
    });
  });
  pi.on("session_shutdown", () => {
    editor = undefined;
  });
}
