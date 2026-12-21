import type { Task } from "./policy.ts";

export function taskProgress(todos?: Task[]) {
  if (!Array.isArray(todos)) return "";
  if (!todos.length) return "cleared";
  return todos.filter((t) => t?.status === "completed").length + "/" + todos.length;
}

export function answerLines(text: string, expanded: boolean): string[] {
  if (!expanded && text.startsWith("Question cancelled.")) return ["Cancelled"];
  if (text.startsWith("[")) {
    try {
      const answers: { question: string; answers: string[] }[] = JSON.parse(text);
      return answers.map(({ question, answers }) => {
        const prefix = expanded ? question + " → " : "";
        return prefix + answers.join(", ");
      });
    } catch {
      // An incomplete or older result can still be shown as plain text.
    }
  }
  return text.split("\n");
}

/** Separate Pi's status lines from command output, without changing the tool result. */
export function shellOutput(output: string, isError: boolean) {
  let body = output.replace(/\r\n/g, "\n").trimEnd();
  // Pi appends the status *after* the truncation notice. A successful command
  // printing the same words must not turn into a failure in the transcript.
  const status = isError
    ? /(?:^|\n\n)Command (exited with code (-?\d+)|timed out after [^\n]+|aborted|terminated without an exit code)$/.exec(body)
    : null;
  if (status) body = body.slice(0, status.index);
  const notice = /\n\n(\[(?:Showing (?:lines|last)|Could not save)[^\n]*\])$/.exec(body);
  if (notice) body = body.slice(0, notice.index);
  body = body.trimEnd();
  return {
    lines: body ? body.split("\n") : [],
    error: status?.[2] ? "Exit code " + status[2] : status?.[1] ? "Command " + status[1] : undefined,
    notice: notice?.[1],
  };
}

/** Show the first statement rather than Pi's optional script settings. */
export function scriptTitle(code: string) {
  const body = code.replace(/^\/\/ @options:[^\n]*\n?/, "").trim();
  const first = body.split(/\r?\n/, 1)[0];
  return first ? first + (first.length < body.length ? " …" : "") : "…";
}

/** Pi sends the status header as a separate text block; older results may lack it. */
export function scriptOutput(output: string, isError: boolean, expanded: boolean) {
  const body = output.replace(/\r\n/g, "\n")
    .replace(/^Script (?:completed|failed)\nWall time [\d.]+ seconds\nOutput:\n\n?/, "")
    .trimEnd();
  const lines = body ? body.split("\n") : [];
  if (expanded) return { lines };
  // A script can fail after emitting many lines. Never hide the exception below the fold.
  const marker = isError ? lines.lastIndexOf("Script error:") : -1;
  const error = marker >= 0 ? lines[marker + 1] || "Script failed" : undefined;
  if (marker >= 0) lines.splice(marker, 2);
  return {
    error,
    lines: lines.filter((s) => !/^(?:==> text \d+\/\d+ <==|<\/?console_output>)$/.test(s)),
  };
}

export function readLineCount(output: string) {
  const body = output.replace(/\r\n/g, "\n").replace(
    /\n\n\[(?:Showing lines [^\n]+|\d+ more lines in file)\. Use offset=\d+ to continue\.\]\s*$/,
    "",
  );
  return body ? body.split("\n").length - Number(body.endsWith("\n")) : 0;
}

const emptyResults = {
  grep: "No matches found",
  find: "No files found matching pattern",
  ls: "(empty directory)",
};

export function listingSummary(kind: keyof typeof emptyResults, output: string) {
  const body = output.trimEnd();
  if (!body || body === emptyResults[kind]) return kind === "ls" ? "Empty directory" : emptyResults[kind];
  const notice = /\r?\n\r?\n\[[^\n]*(?:limit reached|lines truncated)[^\n]*\]$/.exec(body);
  const lines = body.slice(0, notice?.index).split("\n");
  // Grep context lines use path-number- rather than path:number:.
  const count = kind === "grep" ? lines.filter((line) => /^.+?:\d+:(?: |$)/.test(line)).length : lines.length;
  const nouns = { grep: ["match", "matches"], find: ["file", "files"], ls: ["entry", "entries"] };
  const noun = nouns[kind][count === 1 ? 0 : 1];
  return `Found ${count} ${noun}${notice ? " (truncated)" : ""}`;
}
