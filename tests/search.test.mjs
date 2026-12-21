import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, linkSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { searchHistory, snippet } from "../src/fuzzy.ts";
import { InputHistory, SessionHistory, recentDirectories } from "../src/history.ts";

const result = (items, q) => searchHistory(items, q).map((h) => h.text);
test("Empty query respects recency, then exact, prefix, boundary, substring and sparse matches", () => {
  const items = ["x-a-b-c", "xabc", "use abc", "abc 2", "abc 1", "ABC"];
  assert.deepEqual(result(items, "   "), items);
  assert.deepEqual(result(items, "abc"), ["ABC", "abc 2", "abc 1", "use abc", "xabc", "x-a-b-c"]);
  assert.deepEqual(result(items, "cbx"), []);
});
test("Subsequences, independent terms and literal punctuation work across commands and lines", () => {
  const entries = ["/checkpoint 修改前", "!printf [OK]", "重写组件\n构建成功", "!!git status"];
  for (const [query, index] of [
    ["修前 cKpt", 0],
    ["!pf [ok]", 1],
    ["重构", 2],
    ["!!gs", 3],
  ]) {
    assert.deepEqual(result(entries, query), [entries[index]]);
  }
  assert.deepEqual(result(entries, "["), [entries[1]]);
  assert.deepEqual(result(entries, "修前 构"), []);
});
test("Snippet keeps the match visible and the original intact, including Unicode offsets", () => {
  const mark = (s) => "[" + s + "]";
  const raw = "İ😀你好\n再见";
  const hit = searchHistory([raw], "😀好")[0];
  assert.equal(snippet(hit, 40, mark), "İ[😀]你[好] 再见");
  assert.equal(snippet(hit, 40, mark, true), "İ[😀]你[好]\n再见");
  const long = "首行\n".repeat(3000) + "末尾";
  const found = searchHistory([long], "末")[0];
  assert.match(snippet(found, 20, mark), /^….*\[末\]尾$/);
  assert.equal(found.text, long);
  assert.doesNotMatch(snippet(searchHistory(["a\x1b[31mb\u202ec"], "")[0], 20, mark), /[\x1b\u202e]/);
});
test("Session scope keeps only submitted eligible inputs, newest occurrence first", () => {
  const memory = new SessionHistory();
  memory.load([
    {
      type: "message",
      message: {
        role: "user",
        content: [
          { type: "text", text: "hello" },
          { type: "image", data: "ignore" },
        ],
      },
    },
    { type: "message", message: { role: "assistant", content: "private reply" } },
    { type: "message", message: { role: "bashExecution", command: "pwd", excludeFromContext: true } },
  ]);
  memory.add("/model");
  memory.add("/login");
  memory.add("hello");
  assert.deepEqual(memory.entries(), ["hello", "/model", "!!pwd"]);
  for (let i = 0; i < 105; i++) memory.add("/name " + i);
  assert.equal(memory.entries().length, 100);
  memory.clear();
  assert.deepEqual(memory.entries(), []);
});
test("Recent directories merge read-only, skip unsafe stores, respect clear and refresh on restart", (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-search-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const folder = join(root, "db"),
    other = join(root, "sub");
  mkdirSync(other);
  const second = new InputHistory(folder, other);
  second.add("/checkpoint before");
  second.add("shared");
  second.close();
  const path = join(folder, readdirSync(folder)[0]);
  const db = new InputHistory(folder, root);
  db.add("shared");
  db.close();
  const fresh = new InputHistory(folder, root);
  const all = () => recentDirectories(folder, root, fresh.entries().reverse());
  assert.deepEqual(fresh.entries(), ["shared"]);
  assert.deepEqual(all(), ["shared", "/checkpoint before"]);
  fresh.clear();
  assert.deepEqual(fresh.entries(), []);
  assert.deepEqual(all(), ["shared", "/checkpoint before"]);
  // chmod cannot make a file group-readable on Windows. Use an unsafe hard link instead.
  if (process.platform === "win32") linkSync(path, join(root, "linked.sqlite"));
  else chmodSync(path, 0o644);
  symlinkSync(path, join(folder, "a".repeat(64) + ".sqlite"));
  writeFileSync(join(folder, "b".repeat(64) + ".sqlite"), "invalid", { mode: 0o600 });
  assert.deepEqual(all(), []);
  fresh.close();
});
