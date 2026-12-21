import test from "node:test";
import assert from "node:assert/strict";
import { stripVTControlCharacters as plain } from "node:util";
import { compactPrompts, promptRows } from "../src/prompt.ts";

const start = "\x1b]133;A\x07";
const end = "\x1b]133;B\x07\x1b]133;C\x07";
const bg = (s) => `\x1b[48;2;42;39;36m${s}\x1b[49m`;
const frame = (...body) => [start + bg("        "), ...body.map(bg), end + bg("        ")];

test("Sent prompts use one row, retaining the background and both terminal zone markers", () => {
  const source = Object.freeze(frame(" 你好   "));
  const pointer = "\x1b[90m❯\x1b[39m";
  assert.deepEqual(promptRows(source, pointer), [start + bg(` ${pointer} 你好   `) + end]);
  assert.equal(source.length, 3);
});

test("Continuation rows, intentional blank lines and code indentation survive compaction", () => {
  const lines = frame(" ```ts  ", "   foo  ", "        ", " ```    ");
  assert.deepEqual(promptRows(lines, "❯").map(plain), [" ❯ ```ts  ", "     foo  ", "          ", "   ```    "]);
  for (const unknown of [[], ["native"], [start + "text", "body", end + "text"]]) {
    assert.equal(promptRows(unknown, "❯"), unknown);
  }
});

test("Prompt layout reserves the gutter before wrapping, caches frames and detaches cleanly", () => {
  const source = frame(" test   ");
  const original = (width) => width === 8 ? source : [String(width)];
  const host = { render: original };
  for (let i = 0; i < 2; i++) {
    const dispose = compactPrompts(host, () => "❯");
    assert.equal(host.render(10), host.render(10));
    assert.deepEqual(host.render(10).map(plain), [" ❯ test   "]);
    assert.deepEqual(host.render(4), ["4"]);
    dispose();
    assert.equal(host.render, original);
  }
  const dispose = compactPrompts(host, () => "❯");
  const other = () => ["other"];
  host.render = other;
  dispose();
  assert.equal(host.render, other);
});
