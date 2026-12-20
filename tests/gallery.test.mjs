import test from "node:test";
import assert from "node:assert/strict";
import { pictures, changeIndex, panelSize, validSource } from "../src/gallery.ts";

test("Group mixed tool images without changing the model input", () => {
  const a = Object.freeze({ type: "image", mimeType: "image/png", data: "YWJj" });
  const b = Object.freeze({ ...a, mimeType: "image/jpeg" });
  const input = Object.freeze([a, { type: "text", text: "ok" }, null, b, { ...a, data: "" }]);
  assert.deepEqual(pictures(input), [a, b]);
  assert.equal(input.length, 5);
  assert.deepEqual(pictures("plain text"), []);
});
test("Panel switches from centered to bounded right preview at 84 columns", () => {
  assert.ok(panelSize(83, 32).narrow);
  assert.ok(!panelSize(84, 32).narrow);
  for (const cols of [20, 60, 84, 120, 170, 300]) {
    for (const rows of [5, 18, 28, 46, 140]) {
      const v = panelSize(cols, rows);
      assert.ok(v.width <= cols - 2 && v.width <= 64);
      assert.ok(v.height <= rows - 2 && v.height <= 32);
      if (!v.narrow) assert.ok(v.width < cols / 2);
    }
  }
});
test("Image navigation wraps in both directions", () => {
  assert.equal(changeIndex(0, -1, 3), 2);
  assert.equal(changeIndex(2, 1, 3), 0);
  assert.equal(changeIndex(0, 1, 1), 0);
});
test("Reject terminal escapes and unsupported media before preview", () => {
  const p = { type: "image", mimeType: "image/png", data: "YWJj" };
  assert.ok(validSource(p));
  for (const data of ["", "\x1b_G", "\x07", "file:///tmp/a", "YWJj\n"]) assert.ok(!validSource({ ...p, data }));
  assert.ok(!validSource({ ...p, mimeType: "text/html" }));
});
