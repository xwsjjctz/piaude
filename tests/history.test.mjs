import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readdirSync, statSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { eligible, InputHistory, previousInputs } from "../src/history.ts";

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "pi-input-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, "project"),
    other = join(root, "other"),
    dir = join(root, "db"),
    sessions = join(root, "sessions");
  for (const p of [cwd, other, sessions]) mkdirSync(p);
  const open = (path = cwd) => new InputHistory(dir, path, sessions);
  return { root, cwd, other, dir, sessions, open };
}
test("Restart retains submitted prompts, multiline text, commands and arguments in order", (t) => {
  const { open, dir } = fixture(t);
  const items = ["早上好", "/checkpoint 版本 一", "!echo hello", "one\ntwo", "/session"];
  const first = open();
  for (const text of items) first.add(text);
  first.close();
  const next = open();
  assert.deepEqual(next.entries(), items);
  next.add(items[1]);
  assert.deepEqual(next.entries(), [items[0], ...items.slice(2), items[1]]);
  next.close();
  if (process.platform !== "win32") {
    assert.equal(statSync(dir).mode & 0o777, 0o700);
    assert.equal(statSync(join(dir, readdirSync(dir)[0])).mode & 0o777, 0o600);
  }
});
test("Interleaved windows cannot overwrite each other; directories are isolated", (t) => {
  const { open, other } = fixture(t);
  const a = open(),
    b = open(),
    c = open(other);
  for (let i = 0; i < 110; i++) (i % 2 ? a : b).add("text " + i);
  assert.deepEqual(
    b.entries(),
    Array.from({ length: 100 }, (_, i) => "text " + (10 + i)),
  );
  assert.deepEqual(a.entries(), b.entries());
  assert.deepEqual(c.entries(), []);
  c.add("/model");
  b.clear();
  assert.deepEqual(a.entries(), []);
  assert.deepEqual(c.entries(), ["/model"]);
  for (const db of [a, b, c]) db.close();
});
test("One-time import gates on session cwd and role, handles malformed records and respects clear", (t) => {
  const { open, cwd, other, sessions, root } = fixture(t);
  const item = (i, role, content) =>
    JSON.stringify({
      type: "message",
      timestamp: new Date(1000 * i).toISOString(),
      message: { role, content },
    });
  const header = (dir) => JSON.stringify({ type: "session", cwd: dir });
  writeFileSync(
    join(sessions, "a.jsonl"),
    [
      header(cwd),
      item(2, "user", "你好"),
      item(3, "assistant", "not mine"),
      item(4, "user", [
        { type: "text", text: "test" },
        { type: "image", data: "ignore" },
      ]),
      "broken",
      item(5, "user", "/name example"),
      item(6, "user", "TOKEN=secret"),
    ].join("\n"),
  );
  writeFileSync(
    join(sessions, "b.jsonl"),
    [
      header(cwd),
      item(1, "user", "first"),
      JSON.stringify({
        type: "message",
        timestamp: new Date(7000).toISOString(),
        message: { role: "bashExecution", command: "pwd", output: "private" },
      }),
    ].join("\n"),
  );
  writeFileSync(join(sessions, "other.jsonl"), [header(other), item(8, "user", "not in project")].join("\n"));
  writeFileSync(join(root, "elsewhere"), [header(cwd), item(9, "user", "outside")].join("\n"));
  symlinkSync(join(root, "elsewhere"), join(sessions, "symlink.jsonl"));
  assert.deepEqual(previousInputs(sessions, cwd), ["first", "你好", "test", "/name example", "!pwd"]);
  const db = open();
  assert.deepEqual(db.entries(), ["first", "你好", "test", "/name example", "!pwd"]);
  db.clear();
  db.close();
  const clean = open();
  assert.deepEqual(clean.entries(), []);
  clean.close();
});
test("Skip common secret patterns, oversized entries, control sequences and exit commands", () => {
  for (const s of [
    "!export SERVICE_API_KEY=abc",
    "!curl -H 'Authorization: Bearer abc'",
    "password = abc",
    "!echo \u202eunsafe",
    "--token abc",
    "/login x",
    "/exit",
    "/quit",
    "/history clear",
    "/reload",
    "x".repeat(131073),
    "abc\x1b[2J",
    "\u0000",
    "\n",
  ])
    assert.equal(eligible(s), false);
  for (const s of [
    "/cost",
    "/model openai",
    "!git status",
    "!!pwd",
    "check token usage",
    "\tline one\nline two",
  ])
    assert.equal(eligible(s), true);
});
test("A linked database cannot redirect history writes outside the directory", (t) => {
  const { open, dir, root } = fixture(t);
  open().close();
  const path = join(dir, readdirSync(dir)[0]);
  const target = join(root, "outside.sqlite");
  rmSync(path);
  writeFileSync(target, "", { mode: 0o600 });
  symlinkSync(target, path);
  assert.throws(() => open());
  assert.equal(statSync(target).size, 0);
});
test("Unsafe storage path fails closed", (t) => {
  const { open, dir, other } = fixture(t);
  symlinkSync(other, dir);
  assert.throws(() => open());
  assert.deepEqual(readdirSync(other), []);
});
