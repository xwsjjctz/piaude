import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  mkdtempSync,
  mkdirSync,
  rmSync,
  statSync,
  writeFileSync,
  readFileSync,
  existsSync,
  chmodSync,
  symlinkSync,
  unlinkSync,
  truncateSync,
  readdirSync,
} from "node:fs";
import { Vault, combine, reverse } from "../src/snapshots.ts";
import { checkpointScope } from "../src/policy.ts";

function fixture(t, persist = true) {
  const root = mkdtempSync(join(tmpdir(), "pi-rewind-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const cwd = join(root, "project"),
    store = persist ? join(root, "store") : undefined;
  mkdirSync(cwd);
  const open = (id = "session") => new Vault(cwd, id, store);
  const v = open(),
    file = (name) => join(cwd, name),
    read = (name) => readFileSync(file(name), "utf8");
  function write(path, data, mode = 0o644) {
    const before = v.capture(path);
    writeFileSync(file(path), data);
    chmodSync(file(path), mode);
    return { path, before, after: v.capture(path) };
  }
  return { v, open, write, file, read, cwd };
}
test("Restore and undo after restart retain file contents, creation and permissions", (t) => {
  const { v, open, write, file, read, cwd } = fixture(t);
  // Windows exposes the read-only attribute, not POSIX execute or group bits.
  const windows = process.platform === "win32";
  write("a", "original", 0o755);
  const list = [write("a", "first"), write("b", "new"), write("a", "second")];
  const ref = v.save({ changes: list });
  assert.equal(statSync(join(v.dir, ref)).mode & 0o777, windows ? 0o666 : 0o600);
  const next = open();
  assert.throws(() => open("different").load(ref));
  const merged = combine(next.load(ref).changes);
  assert.deepEqual(merged.conflicts, []);
  next.apply(reverse(merged.changes));
  assert.equal(read("a"), "original");
  assert.equal(statSync(file("a")).mode & 0o777, windows ? 0o666 : 0o755);
  assert.deepEqual(readdirSync(cwd), ["a"]);
  next.apply(merged.changes);
  assert.equal(read("a"), "second");
  assert.equal(read("b"), "new");
  assert.equal(statSync(file("a")).mode & 0o777, windows ? 0o666 : 0o644);
  assert.deepEqual(combine([...list, ...reverse(merged.changes)]), { changes: [], conflicts: [] });
});
test("Nested edits and new files can be restored and replayed with native paths", (t) => {
  const { v, open, file, read } = fixture(t);
  mkdirSync(file("src"));
  const path = v.path("src/demo.ts");
  assert.equal(path, join("src", "demo.ts"));
  assert.equal(v.path(file(path)), path);
  writeFileSync(file(path), "before");
  const before = v.capture(path);
  const created = v.path("src/new.ts");
  assert.equal(v.capture(created), null);
  writeFileSync(file(path), "after");
  writeFileSync(file(created), "new");
  const ref = v.save({
    changes: [
      { path, before, after: v.capture("src/demo.ts") },
      { path: created, before: null, after: v.capture(created) },
    ],
  });
  const next = open();
  const { changes } = next.load(ref);
  next.apply(reverse(changes));
  assert.equal(read(path), "before");
  assert.equal(existsSync(file(created)), false);
  next.apply(changes);
  assert.equal(read(path), "after");
  assert.equal(read(created), "new");
});
test("Only external scratch paths skip notifications, never project files under tmp", (t) => {
  const { cwd, file, v } = fixture(t);
  const scratch = join(tmpdir(), "la-size-example", "smoke.cjs");
  assert.equal(checkpointScope(cwd, scratch.replaceAll("\\", "/")), "external-temp");
  assert.throws(() => v.path(scratch));
  assert.equal(checkpointScope(cwd, file("smoke.cjs")), "check");
  assert.equal(checkpointScope(cwd, "smoke.cjs"), "check");
  assert.equal(checkpointScope(cwd, "../smoke.cjs"), "check");
  assert.equal(checkpointScope(cwd, file(".env")), "check");
  assert.throws(() => v.path(file(".env")));
  assert.equal(checkpointScope(cwd, join(tmpdir() + "-other", "smoke.cjs")), "external");
  assert.equal(v.path(file("smoke.cjs")), "smoke.cjs");
});
test("Checkpoint storage inside a project cannot snapshot itself", (t) => {
  const { cwd } = fixture(t);
  const v = new Vault(cwd, "session", join(cwd, "store"));
  assert.throws(() => v.path("store/session/data"));
  assert.equal(v.path("store-other/file"), join("store-other", "file"));
});
test("External edits, mode changes or symlinks stop the entire batch", (t) => {
  const { v, write, file, read } = fixture(t, false);
  const edits = reverse([write("file", "expected"), write("second", "safe")]);
  writeFileSync(file("file"), "manual");
  assert.throws(() => v.apply(edits));
  assert.equal(read("second"), "safe");
  writeFileSync(file("file"), "expected");
  chmodSync(file("file"), process.platform === "win32" ? 0o444 : 0o755);
  assert.throws(() => v.apply(edits), /Changed or unavailable/);
  chmodSync(file("file"), 0o644);
  unlinkSync(file("file"));
  symlinkSync("second", file("file"));
  assert.throws(() => v.apply(edits));
  assert.equal(read("second"), "safe");
});
test("A gap between two tracked edits reports the file even if the latest matches disk", (t) => {
  const { write, file } = fixture(t);
  const first = write("demo", "initial");
  writeFileSync(file("demo"), "manual");
  const second = write("demo", "final");
  assert.deepEqual(combine([first, second]).conflicts, ["demo"]);
});
test("Corrupt stored data disables restore without touching the working file", (t) => {
  const { v, write, read } = fixture(t);
  write("name", "before");
  const edit = write("name", "after");
  writeFileSync(join(v.dir, edit.before.digest), "damage");
  assert.throws(() => v.apply(reverse([edit])));
  assert.equal(read("name"), "after");
  assert.throws(() => v.load("../invalid"));
});
test("A later write failure rolls back earlier files", (t) => {
  const { v, write, read, cwd } = fixture(t);
  write("x", "old");
  write("y", "old");
  const batch = reverse([write("x", "new"), write("y", "new")]);
  const real = v.replace.bind(v);
  v.replace = (c) => {
    if (c.path === "x") throw Error("simulated failure");
    real(c);
  };
  assert.throws(() => v.apply(batch), /simulated failure/);
  assert.equal(read("x"), "new");
  assert.equal(read("y"), "new");
  assert.deepEqual(readdirSync(cwd).sort(), ["x", "y"]);
});
test("Transient checkpoints stay in memory and reject large or protected files", (t) => {
  const { v, open, write, file } = fixture(t, false);
  const ref = v.save({ changes: [write("file", "")] });
  assert.equal(v.dir, undefined);
  assert.throws(() => open().load(ref));
  assert.throws(() => v.capture(".env"));
  truncateSync(file("file"), 8 * 1024 * 1024 + 1);
  assert.throws(() => v.capture("file"));
  assert.ok(existsSync(file("file")));
});
