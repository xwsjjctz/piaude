import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm, mkdir, symlink } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { summarize, history, day, price } from "../src/usage.ts";

const usage = {
  input: 20,
  output: 30,
  reasoning: 8,
  cacheRead: 100,
  cacheWrite: 20,
  totalTokens: 170,
  cost: { total: 0.01 },
};
const message = { role: "assistant", provider: "example", model: "small", usage };
const entry = { type: "message", id: "123", timestamp: "2024-01-01T12:00:00Z", message };
test("Include cache once, reasoning already belongs to output", () => {
  const { total, groups } = summarize([entry]);
  assert.equal(total.total, 170);
  assert.equal(total.reasoning, 8);
  assert.equal(price(total), "≈$0.0100");
  assert.deepEqual(total, groups.get("example/small"));
});
test("Include tool reports and summaries once, count calls without reported tokens separately", () => {
  const { total, groups } = summarize([
    entry,
    { type: "message", message: { role: "user" } },
    { type: "message", message: { role: "toolResult", usage } },
    { type: "message", message: { role: "toolResult" } },
    { type: "compaction", usage },
    { type: "branch_summary", usage },
    { type: "usage", usage },
  ]);
  assert.equal(total.tools, 2);
  assert.equal(total.prompts, 1);
  assert.equal(total.count, 5);
  assert.equal(total.compactions, 1);
  assert.equal(total.total, 850);
  assert.equal(groups.get("Tools / agents").total, 170);
  assert.equal(groups.get("Summaries").total, 340);
});
test("Unpriced records are distinct from provider reported zero cost", () => {
  const row = { type: "usage", usage: { input: 12, cost: { total: 0 } } };
  assert.equal(price(summarize([row]).total), "—");
  assert.equal(price(summarize([entry, row]).total), "≈$0.0100*");
  row.usage.cost.totalFromProvider = true;
  assert.equal(price(summarize([row]).total), "$0.0000");
});
test("Historical usage deduplicates inherited entries and ignores symlinks and broken lines", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-claude-test-"));
  try {
    const dir = join(root, "project");
    await mkdir(dir);
    const one = JSON.stringify(entry);
    await writeFile(join(dir, "a.jsonl"), one + "\n{broken\n");
    await writeFile(join(dir, "b.jsonl"), one + "\n" + JSON.stringify({ ...entry, id: "456" }));
    await symlink(join(dir, "a.jsonl"), join(dir, "linked.jsonl"));
    const log = await history(root);
    assert.equal(log.skipped, 1);
    assert.equal(log.files, 2);
    assert.equal(log.days.get(day(new Date(entry.timestamp))).total, 340);
    assert.equal((await history(root, AbortSignal.abort())).files, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
