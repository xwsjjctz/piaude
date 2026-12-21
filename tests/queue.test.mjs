import test from "node:test";
import assert from "node:assert/strict";
import { queueAction } from "../src/queue.ts";

function route(key, { idle = false, pending = false, completing = false, text = "继续" } = {}) {
  return queueAction(key,
    { isIdle: () => idle, hasPendingMessages: () => pending },
    { getText: () => text, isShowingAutocomplete: () => completing },
  );
}

test("Tab queues ordinary text only while working", () => {
  assert.equal(route("tab", { text: "  完成后\n补测试" }), "app.message.followUp");
  assert.equal(route("tab", { idle: true }), undefined);
  for (const text of ["", "  \n", " /help", "!pwd", " !!echo hi"]) {
    assert.equal(route("tab", { text }), undefined);
  }
});

test("Autocomplete takes priority over queue aliases", () => {
  for (const key of ["tab", "alt+up"]) {
    assert.equal(route(key, { completing: true, pending: true }), undefined);
  }
});

test("Alt+Up uses native restore during a run or with pending input", () => {
  assert.equal(route("alt+up"), "app.message.dequeue");
  assert.equal(route("alt+up", { idle: true, pending: true }), "app.message.dequeue");
  assert.equal(route("alt+up", { idle: true }), undefined);
});
