import { transcript } from "./policy.ts";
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
} from "@earendil-works/pi-coding-agent";
import { Container, Markdown, Text } from "@earendil-works/pi-tui";

type CallContext = Parameters<NonNullable<ToolRenderers["renderCall"]>>[2];
type ToolResult = Parameters<NonNullable<ToolRenderers["renderResult"]>>[0];
type RenderOptions = Parameters<NonNullable<ToolRenderers["renderResult"]>>[1];

/** Lines kept with the newest output while a command is still running. */
const PREVIEW_LINES = 6;
/** Hard cap on output lines when expanded, so a huge result cannot stall a frame. */
const EXPANDED_MAX_LINES = 400;
/** Longest command / pattern shown in a call header. */
const ARG_MAX_CHARS = 96;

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

function shorten(value: string, max = ARG_MAX_CHARS): string {
  const single = value.replace(/\s*\n\s*/g, " ⏎ ").trim();
  return single.length > max ? `${single.slice(0, max - 1)}…` : single;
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

/**
 * Shell tools append `\n\n[Showing lines 1-40 of 400. Full output: /tmp/x]` and
 * `\n\nCommand exited with code 1` to their text. Both are rendered as their own
 * line, so strip them from the body.
 */
function stripShellFooter(output: string): { body: string; footer?: string; exitCode?: number } {
  let body = output;
  let footer: string | undefined;
  const truncation = /\n\n\[(?:Showing|Could not save)[^\]]*\]\s*$/.exec(body);
  if (truncation) {
    footer = truncation[0].trim();
    body = body.slice(0, truncation.index);
  }
  let exitCode: number | undefined;
  const exited = /\n\nCommand exited with code (\d+)\s*$/.exec(body);
  if (exited) {
    exitCode = Number(exited[1]);
    body = body.slice(0, exited.index);
  }
  return { body: body.trim(), footer, exitCode };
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

/** Lines kept at each end of a collapsed body. */
const COLLAPSED_HEAD = 3;
const COLLAPSED_TAIL = 3;
/** Read content is the point of expanding it, so it keeps more lines per end. */
const READ_HEAD = 8;
const READ_TAIL = 4;

/**
 * Keep both ends of a block and replace the middle, so a long result still shows
 * how it starts and — what usually matters — how it ends.
 */
function elideMiddle(
  theme: Theme,
  context: CallContext,
  lines: string[],
  head: number,
  tail: number,
  hint = true,
): string[] {
  if (lines.length <= head + tail + 1) return lines;
  const removed = lines.length - head - tail;
  const label = theme.fg("muted", `… ${plural(removed, "line")} elided …`);
  const marker = hint ? `${label} ${context.keyHint("app.tools.expand", "to expand")}` : label;
  return [...lines.slice(0, head), marker, ...lines.slice(lines.length - tail)];
}

/** Collapsed bodies keep both ends; expanded bodies show everything up to the cap. */
function bodyLines(
  theme: Theme,
  context: CallContext,
  lines: string[],
  expanded: boolean,
  head = COLLAPSED_HEAD,
  tail = COLLAPSED_TAIL,
): string[] {
  if (!expanded) return elideMiddle(theme, context, lines, head, tail);
  if (lines.length <= EXPANDED_MAX_LINES) return lines;
  return elideMiddle(theme, context, lines, EXPANDED_MAX_LINES - 2, 2, false);
}

// --- call headers ----------------------------------------------------------

/** Indent of the result block under the call header. */
const BODY_INDENT = "     ";

function callLine(theme: Theme, name: string, arg: string, suffix = ""): string {
  return `${theme.fg("toolTitle", theme.bold(name))}${theme.fg("muted", "(" + arg + ")")}${suffix}`;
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
      return { first: theme.fg("error", output.split("\n")[0] || "Read failed") };
    }
    if (hasImage(result)) {
      return { first: theme.fg("toolOutput", "Read image") };
    }

    const args = context.args as { file_path?: string; path?: string } | undefined;
    const rawPath = text(args?.file_path ?? args?.path);
    const rendered = splitLines(output);

    const truncation = (
      result.details as
        { truncation?: { truncated: boolean; outputLines: number; totalLines: number } } | undefined
    )?.truncation;
    let summary = `Read ${plural(rendered.length, "line")}`;
    if (truncation?.truncated) {
      summary += theme.fg("warning", ` [showing ${truncation.outputLines} of ${truncation.totalLines}]`);
    }

    if (!options.expanded) {
      return { first: theme.fg("toolOutput", summary) };
    }

    const language = rawPath ? getLanguageFromPath(rawPath) : undefined;
    const highlighted = language ? highlightCode(output.replace(/\t/g, "  "), language) : [];
    while (highlighted.length && highlighted[highlighted.length - 1] === "") highlighted.pop();
    const shown = language ? highlighted : rendered.map((line) => theme.fg("toolOutput", line));
    return {
      first: theme.fg("toolOutput", summary),
      rest: bodyLines(theme, context, shown, true, READ_HEAD, READ_TAIL),
    };
  },
};

function createShellPresentation(label: string): Presentation {
  return {
    call(args, theme) {
      const command = text(args?.command) ?? "…";
      const timeoutSuffix = args?.timeout ? theme.fg("dim", ` (timeout ${args.timeout}s)`) : "";
      return callLine(theme, label, shorten(command), timeoutSuffix);
    },

    result(result, options, theme, context) {
      const output = resultText(result);
      const { body, footer, exitCode } = stripShellFooter(output);
      const lines = body ? body.split("\n") : [];

      // Claude Code puts the command's own output right after the hook, with no
      // extra "done" line; a failure replaces the first line with the exit code.
      const failed = exitCode !== undefined || context.isError;
      if (options.isPartial) {
        const tail = lines.slice(-PREVIEW_LINES).map((line) => theme.fg("dim", line));
        return { first: theme.fg("muted", "Running…"), rest: tail };
      }

      let first: string;

      if (failed) {
        if (exitCode !== undefined) {
          first = theme.fg("error", `exit ${exitCode}`);
        } else if (lines.length) {
          first = theme.fg("error", lines[0]!);
          lines.shift();
        } else {
          first = theme.fg("error", "failed");
        }
      } else if (lines.length) {
        first = theme.fg("toolOutput", lines[0]!);
        lines.shift();
      } else {
        first = theme.fg("toolOutput", "(no output)");
      }

      const shownBody: string[] = lines.length
        ? bodyLines(
            theme,
            context,
            lines.map((line) => theme.fg("toolOutput", line)),
            options.expanded,
          )
        : [];

      // The elapsed time trails the output rather than competing with it, and it
      // stays off a truncation footer so that warning keeps its own line.
      const elapsed = duration(theme, context);
      if (elapsed) {
        if (shownBody.length) shownBody[shownBody.length - 1] += elapsed;
        else first += elapsed;
      }

      const rest = [...shownBody];
      if (footer) rest.push(theme.fg("warning", footer));
      return { first, rest };
    },
  };
}

const grepPresentation: Presentation = {
  call(args, theme, context) {
    const pattern = text(args?.pattern) ?? "…";
    const scope = text(args?.path) ?? ".";
    const glob = text(args?.glob);
    const suffix = glob ? theme.fg("dim", ` (${glob})`) : "";
    return callLine(theme, "Grep", `${shorten(pattern, 48)}, ${displayPath(scope, context.cwd)}`, suffix);
  },

  result(result, options, theme, context) {
    if (options.isPartial) return { first: theme.fg("muted", "Searching…") };

    const output = resultText(result);
    if (context.isError) {
      return { first: theme.fg("error", output.split("\n")[0] || "Search failed") };
    }
    const lines = output ? output.split("\n").filter((line) => line.length > 0) : [];
    if (!lines.length) return { first: theme.fg("toolOutput", "No matches") };

    const details = result.details as
      { truncation?: { truncated: boolean; totalLines: number }; matchLimitReached?: number } | undefined;
    let summary = `${plural(lines.length, "line")} matched`;
    if (details?.matchLimitReached) {
      summary += theme.fg("warning", ` [limit ${details.matchLimitReached} reached]`);
    }
    return {
      first: theme.fg("toolOutput", summary),
      rest: bodyLines(
        theme,
        context,
        lines.map((line) => theme.fg("toolOutput", line)),
        options.expanded,
      ),
    };
  },
};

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

const findPresentation: Presentation = {
  call(args, theme, context) {
    const pattern = text(args?.pattern) ?? "…";
    const scope = displayPath(text(args?.path) ?? ".", context.cwd);
    return callLine(theme, "Find", `${shorten(pattern, 48)}, ${scope}`);
  },

  result(result, options, theme, context) {
    if (options.isPartial) return { first: theme.fg("muted", "Searching…") };

    const output = resultText(result);
    if (context.isError) {
      return { first: theme.fg("error", output.split("\n")[0] || "Find failed") };
    }
    const lines = output ? output.split("\n").filter((line) => line.length > 0) : [];
    if (!lines.length) return { first: theme.fg("toolOutput", "No files") };

    return {
      first: theme.fg("toolOutput", `Found ${plural(lines.length, "file")}`),
      rest: bodyLines(
        theme,
        context,
        lines.map((line) => theme.fg("toolOutput", displayPath(line, context.cwd))),
        options.expanded,
      ),
    };
  },
};

const lsPresentation: Presentation = {
  call(args, theme, context) {
    return callLine(theme, "List", displayPath(text(args?.path) ?? ".", context.cwd));
  },

  result(result, options, theme, context) {
    if (options.isPartial) return { first: theme.fg("muted", "Listing…") };

    const output = resultText(result);
    if (context.isError) {
      return { first: theme.fg("error", output.split("\n")[0] || "List failed") };
    }
    const lines = output ? output.split("\n").filter((line) => line.length > 0) : [];
    if (!lines.length) return { first: theme.fg("toolOutput", "Empty directory") };

    return {
      first: theme.fg("toolOutput", plural(lines.length, "entry", "entries")),
      rest: bodyLines(
        theme,
        context,
        lines.map((line) => theme.fg("toolOutput", line)),
        options.expanded,
      ),
    };
  },
};

const PRESENTATIONS: Record<string, Presentation> = {
  read: readPresentation,
  bash: createShellPresentation("Bash"),
  powershell: createShellPresentation("PowerShell"),
  grep: grepPresentation,
  find: findPresentation,
  ls: lsPresentation,
};

// --- row composition -------------------------------------------------------

function callComponent(presentation: Presentation, args: unknown, theme: Theme, context: CallContext): Text {
  const component =
    context.lastComponent instanceof Text ? context.lastComponent : new Text("", context.outputPad, 0);
  const color = context.isError ? "error" : context.isPartial ? "dim" : "success";
  component.setText(theme.fg(color, "● ") + presentation.call(args, theme, context));
  return component;
}

function resultComponent(
  presentation: Presentation,
  result: ToolResult,
  options: RenderOptions,
  theme: Theme,
  context: CallContext,
): Text {
  const block = presentation.result(result, options, theme, context);
  const lines = [theme.fg("dim", "  ⎿  ") + block.first];
  for (const line of block.rest ?? []) lines.push(`${BODY_INDENT}${line}`);

  const component =
    context.lastComponent instanceof Text ? context.lastComponent : new Text("", context.outputPad, 0);
  component.setText(lines.join("\n"));
  return component;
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
  pi.on("session_start", async (_event, ctx) => {
    if (!ctx.hasUI) return;
    const toggleKey = keyText("app.thinking.toggle");
    // Guard against an unresolved keybinding id formatting to something odd.
    const usable = /^[\x21-\x7e]{1,12}$/.test(toggleKey) ? toggleKey : "";
    ctx.ui.setHiddenThinkingLabel(usable ? `Thinking · ${usable} to show` : "Thinking");
  });

  pi.registerMarkdownTransformer((markdown, { messageType }) => transcript(markdown, messageType), {
    messageTypes: ["user", "assistant"],
  });
  pi.registerToolRenderer((toolName, next) => {
    const presentation = Object.hasOwn(PRESENTATIONS, toolName) ? PRESENTATIONS[toolName] : undefined;
    if (!presentation) return next();

    return {
      renderShell: "self",
      renderCall: (args, theme, context) => callComponent(presentation, args, theme, context),
      renderResult: (result, options, theme, context) =>
        resultComponent(presentation, result, options, theme, context),
    };
  });
}
