import test from "node:test";
import assert from "node:assert/strict";
import { stripVTControlCharacters } from "node:util";
import { mkdir, mkdtemp, rm, symlink, writeFile, link } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultMode, nextMode, decision, taskCommand, validateTasks, pulse, Meter, ordinary, storageDir, readTaskPlacement, saveTaskPlacement } from "../src/policy.ts";
test("Accept asks for every operation, Auto directly allows all tools", () => {
  assert.equal(defaultMode, "auto");
  assert.equal(nextMode(defaultMode), "accept");
  assert.equal(nextMode("accept"), "auto");
  assert.equal(nextMode("auto"), "accept");
  for (const name of [
    "read",
    "ls",
    "grep",
    "write",
    "edit",
    "bash",
    "bash",
    "Agent",
    "powershell",
    "codemode",
    "mcp__codegraph__codegraph_node",
    "mcp__playwright__browser_click",
    "other",
  ]) {
    assert.equal(decision("auto", name), "allow");
    assert.equal(decision("accept", name), "ask");
  }
  for (const name of ["TodoWrite", "AskUserQuestion"]) assert.equal(decision("accept", name), "allow");
});
test("Piaude reuses legacy stores independently and prefers existing new directories", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "piaude-storage-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const kind of ["history", "checkpoints"]) {
    const current = join(root, "piaude-" + kind);
    const legacy = join(root, "pi-claude-" + kind);
    assert.equal(storageDir(root, kind), current);
    await mkdir(legacy);
    assert.equal(storageDir(root, kind), legacy);
    await mkdir(current);
    assert.equal(storageDir(root, kind), current);
  }
});

test("Todo placement defaults to bottom and persists per user", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "piaude-placement-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const user = join(root, "agent");
  assert.equal(readTaskPlacement(user), "bottom");
  saveTaskPlacement(user, "side");
  assert.equal(readTaskPlacement(user), "side");
  assert.equal(readTaskPlacement(join(root, "other-agent")), "bottom");
  saveTaskPlacement(user, "bottom");
  assert.equal(readTaskPlacement(user), "bottom");
  await writeFile(join(user, "piaude-todo-placement"), "invalid");
  assert.equal(readTaskPlacement(user), "bottom");
});

test("Snapshots only cover ordinary project files", async () => {
  const root = await mkdtemp(join(tmpdir(), "piaude-paths-"));
  try {
    const act = (path) => ordinary(root, path);
    await writeFile(join(root, "plain.ts"), "test");
    assert.ok(act("plain.ts"));
    assert.ok(act("src/new.ts"));
    const windows = process.platform === "win32";
    assert.equal(act("src\\new.ts"), windows);
    assert.equal(act("src\\nested/new.ts"), windows);
    if (windows) {
      for (const path of ["src\\new.ts:stream", "src\\.git.\\config", "src\\NUL.txt", "C:plain.ts"])
        assert.equal(act(path), false, path);
    }
    await symlink("missing", join(root, "dangling"));
    await symlink("..", join(root, "outside"));
    await link(join(root, "plain.ts"), join(root, "alias"));
    for (const x of [
      "../outside",
      "src/../plain.ts",
      "src\\../plain.ts",
      "src/..\\plain.ts",
      "src\\.env",
      "src\\.git/config",
      "outside\\new",
      "@path",
      "~/.profile",
      "alias",
      "outside/new",
      "dangling",
      ".env.local",
      ".git/config",
      ".pi/foo",
      "nested/.claude/settings.json",
      "a.key",
      "AGENTS.md",
      "/tmp/other",
    ])
      assert.equal(act(x), false, x);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
test("Only one checklist item can be active. Old snapshots are immutable", () => {
  const a = taskCommand([], "add 中文任务");
  const b = taskCommand(taskCommand(a, "add Two"), "start 1");
  const c = taskCommand(b, "start 2");
  assert.equal(b[0].status, "in_progress");
  assert.equal(c[0].status, "pending");
  assert.equal(taskCommand(c, "done 2")[1].status, "completed");
  assert.throws(() => taskCommand(a, "done 5"));
  assert.throws(() => validateTasks([b[0], c[1]]));
  assert.deepEqual(taskCommand(b, "clear"), []);
});
test("Output estimate is replaced by reported usage; subsequent assistant steps accumulate", () => {
  const m = new Meter();
  m.begin(1000);
  m.delta("test", 0);
  assert.match(m.summary(2000), /≈1 tokens/);
  m.finish(5);
  m.delta("你好", 3);
  assert.equal(m.summary(64000), "1m 3s · ↓ 8 tokens");
  m.finish(4);
  assert.equal(m.summary(64000), "1m 3s · ↓ 9 tokens");
  m.begin(64000);
  assert.equal(m.summary(64999), "0s · ↓ 0 tokens");
});
test("Spinner keeps a single glyph, including the last frame", () => {
  const frames = pulse();
  assert.ok(new Set(frames).size > 2);
  for (const f of [...frames, frames[0]]) assert.equal(stripVTControlCharacters(f + " Working"), "✻ Working");
});
import { transcript } from "../src/policy.ts";
test("Message decoration leaves fenced code and list structure intact", () => {
  assert.equal(transcript("请继续", "user"), "❯ 请继续");
  assert.equal(transcript("Done", "assistant"), "● Done");
  assert.equal(transcript("## Title", "assistant"), "## ● Title");
  for (const block of [
    "```ts\nconst x = 1;\n```",
    "1. first\n2. second",
    "|code|\n|---|\n|中文|",
    "> quoted",
  ]) {
    assert.equal(transcript(block, "assistant"), "●\n\n" + block);
  }
  assert.equal(transcript("abc", "assistant-thinking"), "abc");
});
