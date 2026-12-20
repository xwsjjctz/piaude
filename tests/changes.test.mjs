import test from "node:test";
import assert from "node:assert/strict";
import { stats, writeDiff, lineCount, parseRow, diffSize } from "../src/changes.ts";
import { Vault } from "../src/snapshots.ts";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

test("Display diff counts only signed numbered lines, including blank lines", () => {
  const diff = ["    1 + untouched", "-   2 ---", "-   3 ", "+   2 ++", "    ...", "  100 end"].join("\n");
  assert.deepEqual(stats(diff), { added: 1, removed: 2 });
  assert.deepEqual(parseRow("-   2 ---"), { number: "2", sign: "-", text: "---" });
  assert.equal(parseRow("    ...").text, "⋯");
});
test("Created and emptied files respect trailing newlines", () => {
  for (const [s, n] of [
    ["", 0],
    ["one", 1],
    ["one\n", 1],
    ["one\n\n", 2],
    ["\n\n", 2],
    ["一\r\n二", 2],
  ]) {
    assert.equal(lineCount(s), n);
    assert.deepEqual(stats(writeDiff("", s)), { added: n, removed: 0 });
    assert.deepEqual(stats(writeDiff(s, "")), { added: 0, removed: n });
  }
});
test("An overwrite compares snapshots, never the latest working copy", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-diff-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const v = new Vault(cwd, "test");
  const put = (text) => {
    writeFileSync(join(cwd, "sample.txt"), text);
    return v.capture("sample.txt");
  };
  const before = put("same\nold\n");
  const after = put("same\nnew\n");
  const ref = v.save({ changes: [{ path: "sample.txt", before, after }] });
  put("later\n");
  const c = v.load(ref).changes[0];
  const diff = writeDiff(v.text(c.before), v.text(c.after), (a, b) => {
    assert.equal(a, "same\nold\n");
    assert.equal(b, "same\nnew\n");
    return { diff: " 1 same\n-2 old\n+2 new" };
  });
  assert.deepEqual(stats(diff), { added: 1, removed: 1 });
  assert.equal(writeDiff("same", "same"), "");
  assert.throws(() => v.text(put("binary\0data")));
});
test("File controls and bidi overrides cannot affect terminal layout", () => {
  const r = parseRow("+10 \x1b[31mhello\x1b[0m\t\u202e中文");
  assert.equal(r.text, "hello    �中文");
  assert.equal(r.number, "10");
});
test("Diff sizing protects the editor and uses a centered fallback", () => {
  assert.equal(diffSize(99, 33).narrow, true);
  assert.equal(diffSize(100, 33).narrow, false);
  for (const w of [16, 52, 86, 124, 270]) {
    const size = diffSize(w, 40);
    assert.ok(size.width <= w - 2 && size.height <= 32);
  }
});
test("Avoid pathological whole-file rewrites on the UI thread", () => {
  assert.throws(() => writeDiff("a\n".repeat(3200), "b\n".repeat(3200), () => assert.fail()), /large/);
});
