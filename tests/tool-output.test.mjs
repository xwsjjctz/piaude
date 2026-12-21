import test from "node:test";
import assert from "node:assert/strict";
import {
  answerLines, listingSummary, readLineCount, scriptOutput, scriptTitle, shellOutput, taskProgress,
} from "../src/tool-output.ts";

test("Codemode title skips options and previews only the first script line", () => {
  assert.equal(scriptTitle('// @options: {"timeout_ms": 3000}\r\n  const a = 1;\r\ntext(a)'), "const a = 1; …");
  assert.equal(scriptTitle('text("中文")'), 'text("中文")');
  assert.equal(scriptTitle(""), "…");
});

test("Codemode hides Pi metadata in previews but retains block boundaries on expansion", () => {
  const header = "Script completed\nWall time 0.3 seconds\nOutput:\n";
  const body = "==> text 1/2 <==\n中文\n==> text 2/2 <==\n  indented\n<console_output>\nlog\n</console_output>";
  assert.deepEqual(scriptOutput(header + "\n" + body, false, false).lines, ["中文", "  indented", "log"]);
  assert.deepEqual(scriptOutput(header + body, false, true).lines, body.split("\n"));
  assert.deepEqual(scriptOutput(header, false, false).lines, []);
  assert.deepEqual(scriptOutput("Invalid options", true, false).lines, ["Invalid options"]);
});

test("Codemode promotes a late exception without treating successful output as an error", () => {
  const output = "1\n2\n3\n4\nScript error:\nError: failed\n  at script";
  const failed = scriptOutput("Script failed\r\nWall time 1.2 seconds\r\nOutput:\r\n" + output, true, false);
  assert.equal(failed.error, "Error: failed");
  assert.deepEqual(failed.lines, ["1", "2", "3", "4", "  at script"]);
  assert.deepEqual(scriptOutput(output, true, true).lines, output.split("\n"));
  assert.deepEqual(scriptOutput(output, false, false).lines, output.split("\n"));
});

test("Workflow rows keep answers and task progress compact without losing expanded details", () => {
  const result = JSON.stringify([{ question: "完整问题？", answers: ["允许", "仅查路径"] }]);
  assert.deepEqual(answerLines(result, false), ["允许, 仅查路径"]);
  assert.deepEqual(answerLines(result, true), ["完整问题？ → 允许, 仅查路径"]);
  assert.deepEqual(answerLines("Question cancelled. No answer.", false), ["Cancelled"]);
  assert.deepEqual(answerLines("[partial", true), ["[partial"]);
  assert.equal(taskProgress([{ status: "completed" }, { status: "in_progress" }]), "1/2");
  assert.equal(taskProgress([]), "cleared");
  assert.equal(taskProgress(undefined), "");
});

test("Shell keeps indentation and separates Pi's truncation notice from the exit status", () => {
  const notice = "[Showing lines 20-30 of 30. Full output: C:\\tmp\\log]";
  const result = shellOutput(`  first\r\nsecond\r\n\r\n${notice}\r\n\r\nCommand exited with code 2`, true);
  assert.deepEqual(result, { lines: ["  first", "second"], error: "Exit code 2", notice });
  assert.deepEqual(shellOutput("", false).lines, []);
});

test("Shell promotes timeout and abort reasons, not status-like text from a successful command", () => {
  const timeout = "Command timed out after 60 seconds";
  assert.equal(shellOutput(`log\n\n${timeout}`, true).error, timeout);
  assert.equal(shellOutput("Command aborted", true).error, "Command aborted");
  const output = "log\n\nCommand exited with code 1";
  assert.equal(shellOutput(output, false).error, undefined);
  assert.deepEqual(shellOutput(output, false).lines, output.split("\n"));
});

test("Read counts file lines, including blank lines, but not Pi's continuation hint", () => {
  assert.equal(readLineCount(""), 0);
  assert.equal(readLineCount("a\n\n"), 2);
  assert.equal(readLineCount("a\r\nb\r\n\r\n[3 more lines in file. Use offset=3 to continue.]"), 2);
  assert.equal(readLineCount("a\n\n[Showing lines 1-1 of 3. Use offset=2 to continue.]"), 1);
});

test("Search summaries exclude context, empty-result messages and limit notices", () => {
  assert.equal(listingSummary("grep", "No matches found"), "No matches found");
  assert.equal(listingSummary("ls", "(empty directory)"), "Empty directory");
  assert.equal(listingSummary("find", "No files found matching pattern"), "No files found matching pattern");
  assert.equal(listingSummary("grep", "a.ts-2- before\na.ts:3: 中文\na.ts-4- after"), "Found 1 match");
  assert.equal(listingSummary("grep", "C:\\a.ts:1: foo\nb.ts:3: bar"), "Found 2 matches");
  assert.equal(listingSummary("find", "a.ts\nb.ts\n\n[2 results limit reached]"), "Found 2 files (truncated)");
  assert.equal(listingSummary("ls", "a/\nb/\n"), "Found 2 entries");
});
