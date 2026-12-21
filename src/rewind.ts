import { stats, writeDiff, lineCount } from "./changes.ts";
import { checkpointScope, storageDir } from "./policy.ts";
import { basename } from "node:path";
import {
  getAgentDir,
  generateDiffString,
  type ExtensionAPI,
  type ExtensionContext,
  type ExtensionCommandContext,
  type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { matchesKey as key, truncateToWidth as clip } from "@earendil-works/pi-tui";
import { choose, modal } from "./dialogs.ts";
import { clean, pair } from "./panels.ts";
import { Vault, combine, reverse, equal, type Revision, type Change, type Batch } from "./snapshots.ts";

// Keep the serialized session keys and piClaudeWrite details compatible with older sessions.
const mark = "pi-claude-checkpoint-v3",
  change = "pi-claude-change-v3",
  jump = "pi-claude-rewind-v3",
  anchor = "pi-claude-return-v3";
type Point = { id: string; title: string; time: string; index: number; manual: boolean; count: number };
type Jump = { old: string; redo?: string; ref?: string; label: string };
const fileCount = (n: number) => n + (n === 1 ? " file" : " files");
const plain = (s: string) => clean(s).replace(/[\u202a-\u202e\u2066-\u2069]/g, "�");
const error = (e: unknown) => plain(e instanceof Error ? e.message : String(e));
function points(branch: SessionEntry[]) {
  const rows: Point[] = [];
  let count = 0;
  for (let index = branch.length - 1; index >= 0; index--) {
    const e = branch[index];
    let title = "",
      manual = false;
    if (e.type === "custom" && e.customType === mark) {
      manual = true;
      title = String((e.data as any)?.title || "Checkpoint");
    } else if (e.type === "message" && e.message.role === "user") {
      const c = e.message.content;
      title =
        typeof c === "string"
          ? c
          : c
              .filter((b) => b.type === "text")
              .map((b) => b.text)
              .join(" ");
    } else {
      if (e.type === "custom" && (e.customType === change || e.customType === jump) && (e.data as any)?.ref)
        count++;
      continue;
    }
    const time = new Date(e.timestamp).toLocaleTimeString([], {
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    });
    rows.push({ id: e.id, title: plain(title).trim() || "[attachment]", time, index, manual, count });
  }
  return rows;
}
function range(branch: SessionEntry[], point: Point, vault: Vault) {
  const all: Change[] = [];
  let skipped = 0,
    missing = 0;
  for (const e of branch.slice(point.index + 1)) {
    if (e.type !== "custom" || (e.customType !== change && e.customType !== jump)) continue;
    const data = e.data as any;
    if (data?.skip) skipped++;
    if (!data?.ref) continue;
    try {
      const b = vault.load(data.ref);
      all.push(...b.changes);
      skipped += b.skipped || 0;
    } catch {
      missing++;
    }
  }
  const merged = combine(all);
  const revert = reverse(merged.changes);
  const conflicts = [...new Set([...merged.conflicts, ...vault.check(revert)])];
  return { all, skipped, missing, conflicts, revert };
}
function picker(ctx: ExtensionContext, rows: Point[], initial: number, undo: boolean) {
  return modal<number>(ctx, undefined, (th, done, refresh, height) => {
    let at = initial;
    const low = undo ? -1 : 0;
    return {
      handleInput(d) {
        if (key(d, "escape") || key(d, "ctrl+c") || d === "q") {
          done(undefined);
          return;
        }
        if (key(d, "enter")) {
          done(at);
          return;
        }
        if (key(d, "up") || d === "k") at--;
        if (key(d, "down") || d === "j") at++;
        if (key(d, "pageDown")) at += 6;
        if (key(d, "pageUp")) at -= 6;
        if (key(d, "home")) at = low;
        if (key(d, "end")) at = rows.length - 1;
        at = Math.min(rows.length - 1, Math.max(low, at));
        refresh();
      },
      render(w) {
        const size = Math.max(1, Math.min(10, height() - 7)),
          start = Math.max(0, Math.min(rows.length - size, at - Math.floor(size / 2)));
        const line = (s: string, i: number) =>
          th.fg(i === at ? "accent" : "text", (i === at ? "❯ " : "  ") + s);
        return [
          th.fg("accent", "─".repeat(w)),
          pair(th.bold("Rewind"), th.fg("dim", "Newest first"), w),
          th.fg("muted", "Choose a prompt to return to the moment before it."),
          "",
          ...(undo ? [line("↶ Undo last rewind", -1)] : []),
          ...rows
            .slice(start, start + size)
            .map((r, i) =>
              line(
                pair(
                  r.time + "  " + (r.manual ? "◆ " : "") + r.title,
                  r.count ? "● " + r.count : "",
                  Math.max(1, w - 2),
                ),
                start + i,
              ),
            ),
          "",
          th.fg("dim", "↑ ↓ move · Enter select · Esc close · ● tracked changes"),
        ];
      },
    };
  });
}
function describe(changes: Change[]) {
  return changes
    .map((c) =>
      !c.after
        ? "- Remove created file  " + c.path
        : !c.before
          ? "+ Recreate  " + c.path
          : "  Restore  " + c.path + "  (" + c.before.size + " → " + c.after.size + " B)",
    )
    .join("\n");
}
async function confirm(ctx: ExtensionContext, title: string, body: string) {
  return (
    (
      await choose(ctx, title, body, [
        { label: "Restore", value: "yes" },
        { label: "Never mind", value: "no" },
      ])
    )?.value === "yes"
  );
}
export function rewind(pi: ExtensionAPI, busy: () => boolean) {
  let store: Vault | undefined,
    opened = false;
  pi.on("session_start", (_e, ctx) => {
    store = undefined;
    if (ctx.mode === "tui") active(ctx);
  });
  const pending = new Map<string, { path: string; before: Revision } | { path: string; reason: string | null }>();
  function active(ctx: ExtensionContext) {
    if (!store)
      store = new Vault(
        ctx.cwd,
        ctx.sessionManager.getSessionId(),
        ctx.sessionManager.getSessionFile() ? storageDir(getAgentDir(), "checkpoints") : undefined,
      );
    return store;
  }
  function readDiff(ref: string) {
    if (!store) throw Error("No session");
    const entry = store.load(ref).changes[0];
    return writeDiff(store.text(entry.before), store.text(entry.after), generateDiffString);
  }
  function reason(e: unknown) {
    // Filesystem error messages can expose absolute paths to private storage.
    const code = (e as NodeJS.ErrnoException | null)?.code;
    return code ? "File or storage error: " + plain(code) : error(e);
  }
  function skip(ctx: ExtensionContext, path: string, why: string | null) {
    pi.appendEntry(change, { skip: true });
    if (why === null) return; // Expected scratch file; still counted in /rewind.
    const file = clip(plain(basename(path)), 60);
    ctx.ui.notify(["File not checkpointed", file, clip(why, 100)].filter(Boolean).join(" · "), "warning");
  }
  // Registered after the permission handler so rejected calls never take snapshots.
  pi.on("tool_call", (e, ctx) => {
    if (ctx.mode !== "tui" || !["edit", "write"].includes(e.toolName)) return;
    if (opened) return { block: true, reason: "Rewind is open." };
    const raw = (e.input as { path?: unknown })?.path;
    try {
      const scope = checkpointScope(ctx.cwd, raw);
      if (scope !== "check" && typeof raw === "string") {
        pending.set(e.toolCallId, {
          path: raw,
          reason: scope === "external-temp" ? null : "Outside working directory",
        });
        return;
      }
      const v = active(ctx),
        path = v.path(raw);
      if ([...pending.values()].some((p) => "before" in p && p.path === path))
        return { block: true, reason: "Wait for the previous edit to this file." };
      pending.set(e.toolCallId, { path, before: v.capture(path) });
    } catch (err) {
      pending.set(e.toolCallId, { path: typeof raw === "string" ? raw : "", reason: reason(err) });
    }
  });
  pi.on("tool_result", (e, ctx) => {
    const saved = pending.get(e.toolCallId);
    if (!saved) return;
    pending.delete(e.toolCallId);
    if ("reason" in saved) {
      if (!e.isError) skip(ctx, saved.path, saved.reason);
      return;
    }
    try {
      const v = active(ctx),
        after = v.capture(saved.path);
      const write = e.toolName === "write" && !e.isError;
      if (equal(saved.before, after)) {
        if (write) return { details: { ...(e.details as object), piClaudeWrite: { added: 0, removed: 0 } } };
        return;
      }
      const ref = v.save({ changes: [{ ...saved, after }] });
      pi.appendEntry(change, { ref });
      // Keep the old file private to the checkpoint vault. Persist only
      // the counts and an opaque reference with the specific tool result.
      if (write) {
        try {
          const counts = !saved.before ? { added: lineCount(v.text(after)), removed: 0 } : stats(readDiff(ref));
          return { details: { ...(e.details as object), piClaudeWrite: { ref, ...counts } } };
        } catch {
          /* Unavailable text diff must not break checkpointing. */
        }
      }
    } catch (err) {
      skip(ctx, saved.path, reason(err));
    }
  });
  pi.on("agent_end", (_e, ctx) => {
    if (pending.size) {
      pending.clear();
      skip(ctx, "", "Missing tool result");
    }
  });
  pi.on("session_shutdown", () => {
    pending.clear();
    store = undefined;
  });
  const ready = (ctx: ExtensionContext) =>
    ctx.mode === "tui" && ctx.isIdle() && !ctx.hasPendingMessages() && !busy() && !pending.size;
  pi.registerCommand("checkpoint", {
    description: "Name the current point · /checkpoint [label]",
    handler: async (args, ctx) => {
      if (!ready(ctx) || opened) {
        ctx.ui.notify("Finish pending work before checkpointing.", "warning");
        return;
      }
      const title = plain(args.trim()).slice(0, 140) || "Checkpoint " + new Date().toLocaleTimeString();
      pi.appendEntry(mark, { title });
      ctx.ui.notify("◆ " + title + " · /rewind", "info");
    },
  });

  async function run(ctx: ExtensionCommandContext, args: string) {
    const mgr = ctx.sessionManager,
      v = active(ctx),
      leaf = mgr.getLeafId(),
      branch = mgr.getBranch(),
      tail = branch.at(-1);
    const last = tail?.type === "custom" && tail.customType === jump ? (tail.data as Jump) : undefined;
    const canUndo =
      !!last &&
      mgr.getEntry(last.old)?.type === "custom" &&
      (mgr.getEntry(last.old) as any).customType === anchor;
    const rows = points(branch);
    let at = rows.length ? 0 : -1;
    if (args && args !== "undo") {
      ctx.ui.notify("Usage: /rewind or /rewind undo", "info");
      return;
    }
    if (args === "undo" && !canUndo) {
      ctx.ui.notify("No immediate rewind to undo. Earlier branches are in /tree.", "info");
      return;
    }
    if (!rows.length && !canUndo) {
      ctx.ui.notify("No checkpoints yet. Send a prompt or use /checkpoint.", "info");
      return;
    }
    const guard = () => {
      if (!ready(ctx) || mgr.getLeafId() !== leaf) throw Error("Session changed. Reopen /rewind.");
    };
    for (;;) {
      const picked = args === "undo" ? -1 : await picker(ctx, rows, at, canUndo);
      if (picked === undefined) return;
      if (picked === -1 && canUndo && last) {
        const changes = last.redo ? v.load(last.redo).changes : [];
        if (!(await confirm(ctx, "Undo last rewind?", last.label + "\n" + describe(changes)))) return;
        guard();
        v.apply(changes);
        try {
          const res = await ctx.navigateTree(last.old, { summarize: false });
          if (res.cancelled) throw Error("Navigation cancelled.");
        } catch (err) {
          v.apply(reverse(changes));
          throw err;
        }
        pi.appendEntry(anchor, {});
        ctx.ui.notify("Restored the pre-rewind state.", "info");
        return;
      }
      at = picked;
      const point = rows[at],
        set = range(branch, point, v);
      const available = set.revert.length && !set.conflicts.length && !set.missing;
      const choices = [
        ...(available ? [{ label: "Restore code and conversation", value: "both" }] : []),
        { label: "Restore conversation", value: "chat" },
        ...(available ? [{ label: "Restore code", value: "code" }] : []),
        { label: "Summarize from here · uses model", value: "summary" },
        { label: "Never mind", value: "back" },
      ];
      const body = [
        clip(point.title, 160),
        set.missing ? "Snapshots unavailable. Code restore disabled." : "",
        set.conflicts.length
          ? "Changed outside Pi or unavailable. No files will be overwritten.\n" + set.conflicts.join("\n")
          : "",
        set.skipped ? set.skipped + " untracked file operations will be kept." : "",
        !set.revert.length && !set.missing ? "No tracked file changes." : available ? describe(set.revert) : "",
      ]
        .filter(Boolean)
        .join("\n");
      const action = (await choose(ctx, "Rewind · " + point.time, body, choices))?.value;
      if (!action || action === "back") continue;
      const navigate = action !== "code",
        files = action === "both" || action === "code";
      const edits = files ? set.revert : [];
      if (
        files &&
        !(await confirm(
          ctx,
          "Restore " + fileCount(edits.length) + (navigate ? " and conversation" : "") + "?",
          describe(edits) +
            "\nOnly tracked edit/write changes are restored. Shell and external changes are excluded.",
        ))
      )
        continue;
      guard();
      const redo = files ? v.save({ changes: reverse(edits) }) : undefined;
      // Conversation-only: carry the disk history across to the new branch.
      // Code-only: account for this reversal in the same branch.
      const carry: Batch = navigate
        ? { changes: files ? [] : set.all, skipped: set.skipped + set.missing }
        : { changes: edits };
      const ref = carry.changes.length || carry.skipped ? v.save(carry) : undefined;
      v.apply(edits);
      let old = leaf;
      try {
        pi.appendEntry(anchor, {});
        old = mgr.getLeafId()!;
        if (navigate) {
          const res = await ctx.navigateTree(point.id, { summarize: action === "summary" });
          if (res.cancelled) throw Error("Navigation cancelled.");
        }
        pi.appendEntry(jump, { old, redo, ref, label: point.title.slice(0, 160) });
      } catch (err) {
        v.apply(reverse(edits));
        if (old && mgr.getLeafId() !== old) await ctx.navigateTree(old, { summarize: false });
        throw err;
      }
      if (navigate && !point.manual) ctx.ui.setEditorText(promptText(branch[point.index]));
      ctx.ui.notify(
        (action === "summary" ? "Summarized" : navigate ? "Conversation restored" : "Conversation kept") +
          " · " +
          fileCount(edits.length) +
          " restored · /rewind undo",
        "info",
      );
      return;
    }
  }
  for (const name of ["rewind", "undo"]) {
    pi.registerCommand(name, {
      description: "Restore code or conversation · /rewind undo reverses the last rewind",
      handler: async (args, ctx) => {
        if (opened || !ready(ctx)) {
          ctx.ui.notify("Wait for pending tools and agents before rewinding.", "warning");
          return;
        }
        opened = true;
        try {
          await run(ctx, args.trim());
        } catch (e) {
          ctx.ui.notify(error(e), "error");
        } finally {
          opened = false;
        }
      },
    });
  }
  return { opened: () => opened, readDiff };
}
function promptText(entry: SessionEntry) {
  if (entry.type !== "message" || entry.message.role !== "user") return "";
  const text = entry.message.content;
  return typeof text === "string"
    ? text
    : text
        .filter((c) => c.type === "text")
        .map((c) => c.text)
        .join("\n");
}
