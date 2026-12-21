import { transcript } from "./policy.ts";
import { compactPrompts } from "./prompt.ts";
/** File mutations use the separate diff renderer.
 * No changes to execution, model tools, arguments or prompts.
 */
import type { ExtensionAPI, Theme, ToolRenderers } from "@earendil-works/pi-coding-agent";
import {
  formatReadLineRange,
  getLanguageFromPath,
  getMarkdownTheme,
  highlightCode,
  keyText,
  UserMessageComponent,
} from "@earendil-works/pi-coding-agent";
import {
  Container, Markdown, Text, truncateToWidth, visibleWidth, wrapTextWithAnsi, type Component,
} from "@earendil-works/pi-tui";
import { safeText } from "./changes.ts";
import { listingSummary, readLineCount, scriptOutput, scriptTitle, shellOutput } from "./tool-output.ts";

type CallContext = Parameters<NonNullable<ToolRenderers["renderCall"]>>[2];
type ToolResult = Parameters<NonNullable<ToolRenderers["renderResult"]>>[0];
type RenderOptions = Parameters<NonNullable<ToolRenderers["renderResult"]>>[1];

const PREVIEW_LINES = 3;
const EXPANDED_MAX_LINES = 400;

interface Block {
  /** First line of the result block, drawn after the `⎿` hook. */
  first: string;
  /** Following lines, aligned under the first one. */
  rest?: string[];
}

interface Presentation {
  call(args: any, theme: Theme, context: CallContext): string;
  result(result: ToolResult, options: RenderOptions, theme: Theme, context: CallContext): Block;
}

// --- helpers ---------------------------------------------------------------

function text(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return undefined;
}

/** Path relative to the working directory, with forward slashes. */
function displayPath(raw: string, cwd: string): string {
  const path = raw.replace(/\\/g, "/");
  const base = cwd.replace(/\\/g, "/").replace(/\/+$/, "");
  if (base && (path === base || path.startsWith(`${base}/`))) {
    return path.slice(base.length + 1) || ".";
  }
  return path;
}

function plural(count: number, word: string, pluralWord = `${word}s`): string {
  return `${count} ${count === 1 ? word : pluralWord}`;
}

/** Lines of a text block, ignoring trailing newlines. */
function splitLines(text: string): string[] {
  const all = text.split("\n");
  while (all.length && all[all.length - 1] === "") all.pop();
  return all;
}

/** Text blocks of a tool result, joined. */
function resultText(result: ToolResult): string {
  const blocks = (result?.content ?? []) as Array<{ type: string; text?: string }>;
  return blocks
    .filter((block) => block.type === "text")
    .map((block) => block.text ?? "")
    .join("\n");
}

function hasImage(result: ToolResult): boolean {
  const blocks = (result?.content ?? []) as Array<{ type: string }>;
  return blocks.some((block) => block.type === "image");
}

/** Duration suffix, only when it is long enough to be interesting. */
function duration(theme: Theme, context: CallContext): string {
  const ms = context.durationMs;
  if (ms === undefined || ms < 1000) return "";
  const seconds = ms / 1000;
  const shown =
    seconds < 60 ? `${seconds.toFixed(1)}s` : `${Math.floor(seconds / 60)}m ${Math.round(seconds % 60)}s`;
  return theme.fg("dim", ` (${shown})`);
}

/** Keep the end of very large results and bound the work per expanded row. */
function expandedLines(theme: Theme, lines: string[]): string[] {
  if (lines.length <= EXPANDED_MAX_LINES) return lines;
  const removed = lines.length - EXPANDED_MAX_LINES + 1;
  return [
    ...lines.slice(0, EXPANDED_MAX_LINES - 3),
    theme.fg("muted", `… ${plural(removed, "line")} omitted …`),
    ...lines.slice(-2),
  ];
}

function callLine(theme: Theme, name: string, arg: string, suffix = ""): string {
  const value = arg.split(/\r?\n/).map(safeText).join(" ⏎ ");
  return theme.fg("toolTitle", theme.bold(name)) + theme.fg("muted", "(" + value + ")") + suffix;
}

// --- presentations ---------------------------------------------------------

const readPresentation: Presentation = {
  call(args, theme, context) {
    const rawPath = text(args?.file_path ?? args?.path) ?? "…";
    const range = formatReadLineRange(args?.offset, args?.limit);
    return callLine(theme, "Read", displayPath(rawPath, context.cwd) + range);
  },

  result(result, options, theme, context) {
    if (options.isPartial) return { first: theme.fg("muted", "Reading…") };

    const output = resultText(result);
    if (context.isError) {
      const [reason, ...rest] = splitLines(output);
      return {
        first: theme.fg("error", safeText(reason || "Read failed")),
        rest: options.expanded ? expandedLines(theme, rest.map(safeText)) : [],
      };
    }
    if (hasImage(result)) {
      return { first: theme.fg("toolOutput", "Read image") };
    }

    const args = context.args as { file_path?: string; path?: string } | undefined;
    const rawPath = text(args?.file_path ?? args?.path);
    const truncation = (
      result.details as
        { truncation?: { truncated: boolean; outputLines: number; totalLines: number } } | undefined
    )?.truncation;
    let summary = `Read ${plural(truncation?.outputLines ?? readLineCount(output), "line")}`;
    if (truncation?.truncated) {
      summary += theme.fg("warning", ` [showing ${truncation.outputLines} of ${truncation.totalLines}]`);
    }

    if (!options.expanded) {
      return { first: theme.fg("toolOutput", summary) };
    }

    const language = rawPath ? getLanguageFromPath(rawPath) : undefined;
    const highlighted = language ? highlightCode(output.replace(/\t/g, "  "), language) : [];
    while (highlighted.length && highlighted[highlighted.length - 1] === "") highlighted.pop();
    const shown = language ? highlighted : splitLines(output).map((line) => theme.fg("toolOutput", line));
    return {
      first: theme.fg("toolOutput", summary),
      rest: expandedLines(theme, shown),
    };
  },
};

function outputBlock(
  { lines, notice, error }: ReturnType<typeof shellOutput>,
  options: RenderOptions,
  theme: Theme,
  context: CallContext,
): Block {
  const output = (line: string) => theme.fg("toolOutput", safeText(line));
  if (options.isPartial) {
    return { first: theme.fg("muted", "Running…"), rest: lines.slice(-PREVIEW_LINES).map(output) };
  }

  const shown: string[] = [];
  if (context.isError) shown.push(theme.fg("error", safeText(error ?? lines.shift() ?? "Failed")));
  if (options.expanded) {
    shown.push(...expandedLines(theme, lines.map(output)));
  } else {
    shown.push(...lines.slice(0, PREVIEW_LINES).map(output));
    const hidden = lines.length - PREVIEW_LINES;
    if (hidden > 0) {
      const hint = context.keyText("app.tools.expand") ? context.keyHint("app.tools.expand", "to expand") : "";
      shown.push(theme.fg("muted", `… +${plural(hidden, "line")}`) + (hint ? ` (${hint})` : ""));
    }
  }
  if (!shown.length) shown.push(output("(no output)"));
  if (options.expanded) shown[shown.length - 1] += duration(theme, context);
  if (notice) shown.push(theme.fg("warning", safeText(notice)));
  return { first: shown[0]!, rest: shown.slice(1) };
}

function createShellPresentation(label: string): Presentation {
  return {
    call(args, theme, context) {
      const timeout = context.expanded && typeof args?.timeout === "number"
        ? theme.fg("dim", ` (timeout ${args.timeout}s)`) : "";
      return callLine(theme, label, text(args?.command) ?? "…", timeout);
    },

    result(result, options, theme, context) {
      return outputBlock(shellOutput(resultText(result), context.isError), options, theme, context);
    },
  };
}

type NestedCall = {
  name: string;
  args: string;
  status: "running" | "ok" | "error" | "cancelled";
  error?: string;
  durationMs?: number;
  cost?: number;
};

const codemodePresentation: Presentation = {
  call(args, theme, context) {
    const code = typeof args === "string" ? args : text(args?.code) ?? "";
    if (!context.expanded) return callLine(theme, "Codemode", scriptTitle(code));
    const script = code.replace(/\r\n/g, "\n").trimEnd().split("\n").map(safeText);
    return [theme.fg("toolTitle", theme.bold("Codemode")), ...highlightCode(script.join("\n"), "javascript")].join("\n");
  },

  result(result, options, theme, context) {
    const details = result.details as { calls?: NestedCall[]; fullOutputPath?: string } | undefined;
    const calls = Array.isArray(details?.calls) ? details.calls : [];
    const { lines, error } = scriptOutput(resultText(result), context.isError, options.expanded);
    const path = details?.fullOutputPath;
    const notice = !options.expanded && path ? "Full output: " + path : undefined;
    const block = outputBlock({ lines, error, notice }, options, theme, context);
    if (!calls.length) return block;

    if (!options.expanded) {
      if (options.isPartial) {
        const running = calls.filter((c) => c.status === "running");
        const current = running.at(-1);
        const count = (calls.length - running.length) + "/" + calls.length;
        return { first: theme.fg("muted", "Running… " + count + (current ? " · " + safeText(current.name) : "")) };
      }
      const failed = calls.filter((c) => c.status === "error" || c.status === "cancelled");
      if (failed.length && !context.isError) {
        block.rest?.push(theme.fg("warning", plural(failed.length, "call") + " failed or cancelled"));
      }
      return block;
    }

    const icons = { running: "…", ok: "✓", error: "✗", cancelled: "⊘" };
    const nested = calls.map((c) => {
      const color = c.status === "error" ? "error" : c.status === "ok" ? "success" : "muted";
      const time = c.durationMs === undefined ? "" : " " + Math.round(c.durationMs) + "ms";
      const cost = c.cost ? " $" + c.cost.toPrecision(3) : "";
      const detail = [c.name, c.args, c.error].filter(Boolean).join(" ");
      return theme.fg(color, icons[c.status] + " ") + safeText(detail) + theme.fg("dim", time + cost);
    });
    const [first, ...rest] = expandedLines(theme, nested);
    return { first: first!, rest: [...rest, block.first, ...(block.rest ?? [])] };
  },
};

function listingPresentation(kind: "grep" | "find" | "ls"): Presentation {
  return {
    call(args, theme, context) {
      const scope = displayPath(text(args?.path) ?? ".", context.cwd);
      if (kind === "ls") return callLine(theme, "List", scope);
      const glob = kind === "grep" && text(args?.glob);
      const arg = [text(args?.pattern) ?? "…", scope, glob].filter(Boolean).join(", ");
      return callLine(theme, kind === "grep" ? "Grep" : "Find", arg);
    },

    result(result, options, theme, context) {
      if (options.isPartial) return { first: theme.fg("muted", kind === "ls" ? "Listing…" : "Searching…") };
      const output = resultText(result);
      const summary = context.isError ? output.split("\n")[0] || "Failed" : listingSummary(kind, output);
      const first = theme.fg(context.isError ? "error" : "toolOutput", safeText(summary));
      if (!options.expanded || summary === output.trimEnd()) return { first };
      const lines = splitLines(output);
      if (context.isError) lines.shift();
      return { first, rest: expandedLines(theme, lines.map((line) => theme.fg("toolOutput", safeText(line)))) };
    },
  };
}

/** Thinking blocks of every assistant message on the active branch, oldest first. */
function thinkingBlocks(sessionManager: { getBranch(): Array<{ type: string; message?: unknown }> }): string[] {
  const texts: string[] = [];
  for (const entry of sessionManager.getBranch()) {
    if (entry.type !== "message") continue;
    const message = entry.message as { role?: string; content?: unknown } | undefined;
    if (message?.role !== "assistant" || !Array.isArray(message.content)) continue;
    const joined = message.content
      .filter((block: any) => block?.type === "thinking" && typeof block.thinking === "string")
      .map((block: any) => String(block.thinking).trim())
      .filter(Boolean)
      .join("\n\n");
    if (joined) texts.push(joined);
  }
  return texts;
}

const PRESENTATIONS: Record<string, Presentation> = {
  read: readPresentation,
  bash: createShellPresentation("Bash"),
  powershell: createShellPresentation("PowerShell"),
  codemode: codemodePresentation,
  grep: listingPresentation("grep"),
  find: listingPresentation("find"),
  ls: listingPresentation("ls"),
};

// --- row composition -------------------------------------------------------

/** Measure at render time so resizing, CJK and styled text use actual terminal columns. */
export function toolRows(prefix: string, lines: string[], { outputPad, expanded }: CallContext, ellipsis = "…"): Component {
  const indent = " ".repeat(visibleWidth(prefix));
  let cachedWidth: number | undefined;
  let cached: string[] = [];
  return {
    invalidate() { cachedWidth = undefined; },
    render(width) {
      if (cachedWidth === width) return cached;
      const pad = " ".repeat(Math.min(outputPad, Math.max(0, Math.floor((width - 1) / 2))));
      const available = width - 2 * pad.length - indent.length;
      const rows: string[] = [];
      for (const line of lines) {
        const parts = expanded && available >= 2
          ? wrapTextWithAnsi(line, available)
          : [truncateToWidth(line, Math.max(0, available), ellipsis)];
        for (const part of parts) {
          const row = pad + (rows.length ? indent : prefix) + part;
          rows.push(available < 2 ? truncateToWidth(row, width) : row);
        }
      }
      cachedWidth = width;
      cached = rows;
      return rows;
    },
  };
}

export default function (pi: ExtensionAPI) {
  // Thinking stays hidden by default through the `hideThinkingBlock` setting; the
  // global toggle brings a block back in full. `/thinking-full` appends the full
  // text of one block as a transcript card, which is handy for earlier turns.
  // (Not `/thinking`: that is a built-in command — it sets the thinking level — and
  // built-ins win over extension commands, so the handler would never run.)
  pi.registerEntryRenderer("thinking-full", (entry, options, theme) => {
    const data = entry.data as { text?: string; position?: number; total?: number } | undefined;
    const text = data?.text ?? "";
    const lineCount = text ? text.split("\n").length : 0;
    const header =
      theme.fg("customMessageLabel", theme.bold("thinking")) +
      theme.fg(
        "dim",
        ` (${plural(lineCount, "line")}${data?.total && data.total > 1 ? `, ${data.position} of ${data.total}` : ""})`,
      );

    const container = new Container();
    container.addChild(new Text(header, 0, 0));

    if (!options.expanded) {
      const preview = text.split("\n").slice(0, 10).join("\n");
      container.addChild(new Text(theme.italic(theme.fg("thinkingText", preview)), 0, 0));
      container.addChild(
        new Text(theme.fg("muted", `${options.keyHint("app.tools.expand", "to expand")}`), 0, 0),
      );
      return container;
    }

    container.addChild(
      new Markdown(text, 0, 0, getMarkdownTheme(), { color: (value) => theme.fg("thinkingText", value) }),
    );
    return container;
  });

  pi.registerCommand("thinking-full", {
    description:
      "Show the full thinking text of the last assistant message (or an earlier one: /thinking-full 2)",
    handler: async (args, ctx) => {
      const texts = thinkingBlocks(ctx.sessionManager);
      if (!texts.length) {
        ctx.ui.notify("No thinking text in this session", "warning");
        return;
      }
      const requested = Number.parseInt(args.trim(), 10);
      const position = Number.isFinite(requested) && requested > 0 ? requested : 1;
      const text = texts[texts.length - position];
      if (!text) {
        ctx.ui.notify(`Only ${texts.length} thinking block(s) in this session`, "warning");
        return;
      }
      pi.appendEntry("thinking-full", { text, position, total: texts.length });
    },
  });

  // When thinking is hidden (the default, and what alt+o toggles), label the
  // collapsed line with the key that brings the full block back.
  let restorePrompts: (() => void) | undefined;
  pi.on("session_shutdown", () => {
    restorePrompts?.();
    restorePrompts = undefined;
  });
  pi.on("session_start", async (_event, ctx) => {
    if (!ctx.hasUI) return;
    if (ctx.mode === "tui" && !restorePrompts && UserMessageComponent?.prototype?.render) {
      restorePrompts = compactPrompts(UserMessageComponent.prototype, () => ctx.ui.theme.fg("muted", "❯"));
    }
    const toggleKey = keyText("app.thinking.toggle");
    // Guard against an unresolved keybinding id formatting to something odd.
    const usable = /^[\x21-\x7e]{1,12}$/.test(toggleKey) ? toggleKey : "";
    ctx.ui.setHiddenThinkingLabel(usable ? `Thinking · ${usable} to show` : "Thinking");
  });

  pi.registerMarkdownTransformer(
    (markdown, { messageType }) =>
      messageType === "user" && restorePrompts ? markdown : transcript(markdown, messageType),
    { messageTypes: ["user", "assistant"] },
  );
  pi.registerToolRenderer((toolName, next) => {
    const presentation = Object.hasOwn(PRESENTATIONS, toolName) ? PRESENTATIONS[toolName] : undefined;
    if (!presentation) return next();

    return {
      renderShell: "self",
      renderCall(args, theme, context) {
        const color = context.isError ? "error" : context.isPartial ? "dim" : "success";
        const lines = presentation.call(args, theme, context).split("\n");
        return toolRows(theme.fg(color, "● "), lines, context, "…)");
      },
      renderResult(result, options, theme, context) {
        const block = presentation.result(result, options, theme, context);
        return toolRows(theme.fg("dim", "  ⎿  "), [block.first, ...(block.rest ?? [])], context);
      },
    };
  });
}
