import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Container, truncateToWidth as clip, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { toolRows } from "./tools.ts";
import { answerLines, taskProgress } from "./tool-output.ts";
import { Type } from "typebox";
import { StringEnum } from "@earendil-works/pi-ai";
import { ask, choose, Queue, type Question } from "./dialogs.ts";
import {
  decision,
  defaultMode,
  isEdit,
  labels,
  Meter,
  modes,
  nextMode,
  readTaskPlacement,
  saveTaskPlacement,
  type TaskPlacement,
  taskCommand,
  validateTasks,
  type Task,
  type Mode,
} from "./policy.ts";
import { clean } from "./panels.ts";
import { taskSide } from "./task-side.ts";

// Only task data belongs to a session branch.
const tasksKey = "pi-claude-tasks-v2";
const demo: Question[] = [
  {
    header: "Style",
    question: "How should the change be implemented?",
    options: [
      { label: "Minimal change", description: "Keep the current design" },
      { label: "Refactor", description: "Reorganize related code" },
    ],
  },
  {
    header: "Checks",
    question: "Which checks should run?",
    multiSelect: true,
    options: [{ label: "Unit tests" }, { label: "Type check" }, { label: "Manual review" }],
  },
];
const block = (reason: string) => ({ block: true, reason });
const result = (text: string) => ({ content: [{ type: "text" as const, text }], details: {} });
const markers = { pending: "◻", in_progress: "◼", completed: "✓" };
const taskText = (t: Task) => clean(t.status === "in_progress" && t.activeForm ? t.activeForm : t.content);
const line = (t: Task) => markers[t.status] + " " + taskText(t);
function hasAgents() {
  const registry = (globalThis as any)[Symbol.for("pi-subagents:manager")];
  return !!registry?.hasRunning?.();
}
function preview(name: string, args: Record<string, unknown>) {
  if (name === "bash" || name === "powershell")
    return String(args.command ?? "") + (args.timeout ? "\nTimeout " + args.timeout + "s" : "");
  if (name === "write")
    return (
      "Write or replace " +
      JSON.stringify(args.path) +
      "\n" +
      String(args.content ?? "")
        .split("\n")
        .map((l) => "+ " + l)
        .join("\n")
    );
  if (name === "edit" && Array.isArray(args.edits))
    return (
      JSON.stringify(args.path) +
      "\n" +
      args.edits
        .map(
          (e) =>
            "- " +
            String(e.oldText).replaceAll("\n", "\n- ") +
            "\n+ " +
            String(e.newText).replaceAll("\n", "\n+ "),
        )
        .join("\n")
    );
  const delegated = /agent|workflow/i.test(name)
    ? "Delegation can run commands and change files independently.\n"
    : "";
  return delegated + JSON.stringify(args, null, 2);
}

export function workflow(pi: ExtensionAPI, beforeDialog: () => void) {
  let mode: Mode = defaultMode,
    tasks: Task[] = [],
    placement: TaskPlacement = "bottom",
    visible = true,
    registered = false,
    live = false;
  let timer: ReturnType<typeof setInterval> | undefined;
  const queue = new Queue(),
    meter = new Meter(),
    running = new Set<string>();

  function stop() {
    if (timer) clearInterval(timer);
    timer = undefined;
  }
  function show(ctx: ExtensionContext) {
    if (!visible || !tasks.length) {
      ctx.ui.setWidget(tasksKey, undefined);
      return;
    }
    const done = tasks.filter((t) => t.status === "completed").length;
    const start = tasks.findIndex((t) => t.status === "in_progress");
    const focus = start < 0 ? Math.min(done, tasks.length - 1) : start;
    const first = Math.min(Math.max(0, tasks.length - 5), Math.max(0, focus - 1));
    const total = tasks.length;
    const windowTasks = tasks.slice(first, first + 5);
    const title = `Tasks  ${done}/${total}`;
    ctx.ui.setWidget(tasksKey, (tui, th) => {
      const rows = (width: number, height: number) => {
        const groups = windowTasks.map((t) => {
          const color = t.status === "completed" ? "dim" : t.status === "in_progress" ? "accent" : "text";
          return wrapTextWithAnsi(taskText(t), Math.max(2, width - 2)).map((text, i) =>
            th.fg(color, (i === 0 ? markers[t.status] + " " : "  ") + text),
          );
        });
        // Reserve room for the active task, then fit whole neighboring tasks around it.
        let lo = focus - first;
        let hi = lo + 1;
        let remaining = height - groups[lo].length;
        while (lo > 0 && groups[lo - 1].length <= remaining) remaining -= groups[--lo].length;
        while (hi < groups.length && groups[hi].length <= remaining) remaining -= groups[hi++].length;
        return {
          lines: groups.slice(lo, hi).flat().slice(0, height),
          more: hi - lo < total || remaining < 0,
        };
      };
      if (placement === "side") {
        return taskSide(tui, (w, h) => {
          const rail = th.fg("dim", "│ ");
          const { lines, more } = rows(w - 2, Math.max(6, h - 5));
          const body = [
            "",
            th.fg("muted", th.bold(title)),
            "",
            ...lines,
            "",
            th.fg("dim", more ? "/todos · Ctrl+T" : "Ctrl+T hide"),
          ];
          return Array.from({ length: Math.max(h, body.length) }, (_, i) => rail + (body[i] ?? ""));
        });
      }
      return {
        invalidate() {},
        render(w) {
          const { lines, more } = rows(w - 2, Math.max(5, Math.floor(tui.terminal.rows / 2)));
          const hint = more ? "  ·  /todos  ·  Ctrl+T hide" : "  ·  Ctrl+T hide";
          return [
            clip(th.fg("muted", "  " + title + hint), w),
            ...lines.map((row) => clip("  " + row, w, "")),
          ];
        },
      };
    });
  }
  function save(items: Task[], ctx: ExtensionContext) {
    validateTasks(items);
    pi.appendEntry(tasksKey, items);
    tasks = items;
    show(ctx);
  }
  function setMode(target: Mode, ctx: ExtensionContext) {
    mode = target;
    ctx.ui.setStatus(
      "piaude-mode",
      ctx.ui.theme.fg(mode === "auto" ? "success" : "accent", "⏵⏵ " + labels[mode] + " · shift+tab"),
    );
  }
  function restore(ctx: ExtensionContext) {
    tasks = [];
    placement = readTaskPlacement(getAgentDir());
    visible = true;
    for (const e of ctx.sessionManager.getBranch()) {
      if (e.type !== "custom") continue;
      if (e.customType === tasksKey) {
        try {
          const data = e.data as Task[];
          validateTasks(data);
          tasks = data;
        } catch {
          tasks = [];
        }
      }
    }
    setMode(mode, ctx);
    show(ctx);
  }
  function toggle(ctx: ExtensionContext) {
    if (!tasks.length) {
      ctx.ui.notify("No tasks yet. Use /todo add <text>", "info");
      return;
    }
    visible = !visible;
    show(ctx);
  }
  // Register before session_start so restoring old transcripts also uses the compact rows.
  pi.registerToolRenderer((name, next) => {
    if (!["TodoWrite", "AskUserQuestion"].includes(name)) return next();
    return {
      renderShell: "self",
      renderCall(args, th, c) {
        const { todos, questions } = (args ?? {}) as { todos?: Task[]; questions?: Question[] };
        const tasks = name === "TodoWrite";
        const title = tasks ? "Tasks" : "Ask";
        const detail = tasks ? taskProgress(todos) : questions?.map((q) => q?.header).filter(Boolean).join(", ");
        const header = th.bold(title) + (detail ? th.fg("muted", "(" + clean(detail) + ")") : "");
        const color = c.isError ? "error" : c.isPartial ? "dim" : "success";
        return toolRows(th.fg(color, "● "), [header], c, "…)");
      },
      renderResult(value, options, th, ctx) {
        const block = value.content.find((part) => part.type === "text");
        const text = block?.type === "text" ? block.text : "";
        let lines = text.split("\n");
        if (!ctx.isError && name === "TodoWrite") {
          const todos = (ctx.args as { todos?: Task[] })?.todos;
          if (Array.isArray(todos)) {
            if (!options.expanded || !todos.length) return new Container();
            lines = todos.map(line);
          }
        } else if (!ctx.isError) {
          lines = answerLines(text, options.expanded);
        }
        const rows = lines.map((s) => th.fg(ctx.isError ? "error" : "muted", clean(s)));
        return toolRows(th.fg("dim", "  ⎿  "), rows, ctx);
      },
    };
  });
  function register() {
    if (registered) return;
    registered = true;
    pi.registerTool({
      name: "TodoWrite",
      label: "Tasks",
      description:
        "Replace the current checklist. Submit all tasks in order, with at most one in_progress. Use [] to clear.",
      promptSnippet: "Track multi-step work and update its status.",
      parameters: Type.Object({
        todos: Type.Array(
          Type.Object({
            content: Type.String({ minLength: 1, maxLength: 300 }),
            activeForm: Type.Optional(Type.String({ maxLength: 300 })),
            status: StringEnum(["pending", "in_progress", "completed"] as const),
          }),
          { maxItems: 50 },
        ),
      }),
      executionMode: "sequential",
      async execute(_id, p, _signal, _update, ctx) {
        save(p.todos as Task[], ctx);
        return result(
          "Tasks updated. " +
            p.todos.filter((t) => t.status === "completed").length +
            "/" +
            p.todos.length +
            " complete.",
        );
      },
    });
    pi.registerTool({
      name: "AskUserQuestion",
      label: "Ask",
      description:
        "Ask 1 to 4 specific questions that require a user decision. Provide 2 to 5 distinct choices per question. Free text is always available.",
      promptSnippet: "Ask the user for choices with single or multiple selection.",
      parameters: Type.Object({
        questions: Type.Array(
          Type.Object({
            header: Type.Optional(Type.String({ maxLength: 24 })),
            question: Type.String({ minLength: 1, maxLength: 600 }),
            multiSelect: Type.Optional(Type.Boolean()),
            options: Type.Array(
              Type.Object({
                label: Type.String({ minLength: 1, maxLength: 100 }),
                description: Type.Optional(Type.String({ maxLength: 250 })),
              }),
              { minItems: 2, maxItems: 5 },
            ),
          }),
          { minItems: 1, maxItems: 4 },
        ),
      }),
      executionMode: "sequential",
      async execute(_id, p, signal, _update, ctx) {
        beforeDialog();
        const answers = await queue.run(() => ask(ctx, p.questions, signal));
        return result(
          answers
            ? JSON.stringify(answers)
            : "Question cancelled. No answer or approval was given. Wait for user input.",
        );
      },
    });
  }
  pi.on("session_start", (_event, ctx) => {
    if (ctx.mode !== "tui") return;
    live = true;
    mode = defaultMode;
    register();
    restore(ctx);
  });
  pi.on("session_tree", (_event, ctx) => {
    if (live) restore(ctx);
  });
  pi.on("session_shutdown", () => {
    stop();
    running.clear();

    live = false;
  });
  pi.registerShortcut("shift+tab", {
    description: "Switch Accept mode ↔ Auto mode",
    handler: (ctx) => {
      if (live && !queue.pending) setMode(nextMode(mode), ctx);
    },
  });

  for (const target of modes)
    pi.registerCommand(target + "mode", {
      description: "Enable " + labels[target],
      handler: async (_a, ctx) => {
        if (live && !queue.pending) setMode(target, ctx);
      },
    });
  pi.registerCommand("permissions", {
    description: "Choose Accept mode or Auto mode",
    handler: async (args, ctx) => {
      if (!live || queue.pending) return;
      const target = modes.find(
        (m) =>
          m ===
          args
            .trim()
            .toLowerCase()
            .replace(/\s*mode$/, ""),
      );
      if (target) {
        setMode(target, ctx);
        return;
      }
      await queue.run(async () => {
        const picked = await choose(
          ctx,
          "Permissions · " + labels[mode],
          "Accept mode asks before each tool call, including reads.\nAuto mode lets Pi decide and act without approval, including shell commands and external tools.",
          modes.map((m) => ({ label: labels[m], value: m })),
        );
        if (picked) setMode(picked.value as Mode, ctx);
      });
    },
  });
  pi.registerCommand("todo", {
    description: "Manage tasks · side | bottom | add <text> | start N | done N | pending N | clear",
    handler: async (args, ctx) => {
      if (!live) return;
      const target = args.trim().toLowerCase();
      if (target === "side" || target === "bottom") {
        placement = target;
        visible = true;
        show(ctx);
        try {
          saveTaskPlacement(getAgentDir(), target);
        } catch (err) {
          ctx.ui.notify(`Tasks: ${target} (not saved: ${(err as Error).message})`, "warning");
          return;
        }
        ctx.ui.notify(target === "side" ? "Tasks: right column (hidden below 88×18)" : "Tasks: bottom", "info");
        return;
      }
      if (!target) {
        toggle(ctx);
        return;
      }
      try {
        const updated = taskCommand(tasks, args);
        visible = true;
        save(updated, ctx);
      } catch (err) {
        ctx.ui.notify((err as Error).message, "warning");
      }
    },
  });
  pi.registerCommand("todos", {
    description: "View or update tasks",
    handler: async (_args, ctx) => {
      if (!live) return;
      if (!tasks.length) {
        toggle(ctx);
        return;
      }
      await queue.run(async () => {
        const before = tasks;
        const rows = tasks.map((t, i) => i + 1 + ". " + line(t));
        const row = await ctx.ui.select("Tasks · select to advance status", rows);
        if (!row || tasks !== before) return;
        const i = rows.indexOf(row);
        if (i < 0) return;
        const status = tasks[i].status;
        save(
          taskCommand(
            tasks,
            (status === "completed" ? "pending" : status === "pending" ? "start" : "done") + " " + (i + 1),
          ),
          ctx,
        );
      });
    },
  });
  pi.registerCommand("ask", {
    description: "Try a local question form without sending a prompt",
    handler: async (_args, ctx) => {
      if (!live) return;
      const answers = await queue.run(() => ask(ctx, demo));
      if (answers) ctx.ui.notify(answers.map((a) => a.answers.map(clean).join(", ")).join(" · "), "info");
    },
  });
  pi.on("before_agent_start", (e) => {
    if (!live) return;
    const rules =
      "Current mode: " +
      labels[mode] +
      (mode === "auto"
        ? ". Assess risk and scope yourself. Carry out requested work directly without routine approval prompts."
        : ". The UI requests approval before each tool call. Do not duplicate that prompt.") +
      " Respect refusals. Do not retry rejected actions by another route.";
    return {
      systemPrompt:
        e.systemPrompt +
        "\n\n" +
        rules +
        " Use TodoWrite to track multi-step work, updating each step as you go. Use AskUserQuestion when the user's decision is necessary." +
        (tasks.length ? "\nCurrent task data: " + JSON.stringify(tasks) : ""),
    };
  });
  pi.on("tool_call", async (e, ctx) => {
    const name = e.toolName,
      args = e.input as Record<string, unknown>;
    if (!live) return;
    const signal = ctx.signal;
    return queue
      .run(async () => {
        if (signal?.aborted || !live) return block("Cancelled");
        const action = decision(mode, name);
        if (action === "allow") return;
        beforeDialog();
        const shell = name === "bash" || name === "powershell";
        const picked = await choose(
          ctx,
          isEdit(name) ? "Allow this file change?" : shell ? "Run this command?" : "Allow " + name + "?",
          preview(name, args),
          [
            { label: "Yes, allow once", value: "once" },
            { label: "No, tell Pi what to do instead", value: "feedback", input: true },
            { label: "No, cancel", value: "deny" },
          ],
          signal,
        );
        if (!picked || signal?.aborted || !live) return block("Cancelled. Do not retry without approval.");
        if (picked.value === "feedback") return block("Rejected. User feedback: " + picked.text);
        if (picked.value !== "once") return block("User rejected this action. Do not retry.");
      })
      .catch(() => block("Permission dialog unavailable. Action cancelled."));
  });
  pi.on("tool_execution_start", (e) => {
    if (live) running.add(e.toolCallId);
  });
  pi.on("tool_execution_end", (e) => {
    running.delete(e.toolCallId);
  });
  const tick = (ctx: ExtensionContext) => {
    const verb = queue.pending ? "Waiting for you" : running.size ? "Running tools" : "Working";
    ctx.ui.setWorkingMessage(verb + "… (" + meter.summary() + " · esc to interrupt)");
  };
  pi.on("session_before_compact", (event, ctx) => {
    if (live)
      ctx.ui.setStatus(
        "piaude-compact",
        ctx.ui.theme.fg("accent", event.reason === "manual" ? "Compacting…" : "Auto-compacting…"),
      );
  });
  pi.on("session_compact", (event, ctx) => {
    if (!live) return;
    ctx.ui.setStatus("piaude-compact", undefined);
    ctx.ui.notify(
      (event.reason === "manual" ? "Compacted" : "Auto-compacted") +
        " · " +
        event.compactionEntry.tokensBefore.toLocaleString("en-US") +
        " tokens before · /context",
      "info",
    );
  });
  pi.on("session_compact_failed", (event, ctx) => {
    if (!live) return;
    ctx.ui.setStatus("piaude-compact", undefined);
    if (!event.aborted)
      ctx.ui.notify("Context compaction failed. Review /context and retry /compact.", "warning");
  });
  pi.on("agent_start", (_e, ctx) => {
    if (live) ctx.ui.setStatus("piaude-last", undefined);
    if (!live) return;
    stop();
    meter.begin();
    tick(ctx);
    timer = setInterval(() => tick(ctx), 500);
    timer.unref?.();
  });
  pi.on("message_start", (e) => {
    if (timer && e.message.role === "assistant") meter.reset();
  });
  pi.on("message_update", (e) => {
    if (!timer || e.message.role !== "assistant") return;
    const v = e.assistantMessageEvent;
    meter.delta("delta" in v && typeof v.delta === "string" ? v.delta : "", e.message.usage?.output ?? 0);
  });
  pi.on("message_end", (e, ctx) => {
    if (!timer || e.message.role !== "assistant") return;
    meter.finish(e.message.usage?.output ?? 0);
    tick(ctx);
  });
  pi.on("agent_end", (_e, ctx) => {
    if (!live) return;
    stop();
    ctx.ui.setWorkingMessage(undefined);
    ctx.ui.setStatus("piaude-last", ctx.ui.theme.fg("dim", meter.summary()));
  });
  return {
    toggle,
    dialogOpen: () => queue.pending > 0,
    busy: () => !!timer || queue.pending > 0 || running.size > 0 || hasAgents(),
  };
}
