"use strict";
/*
 * Node tests: the shortcuts help panel must match the handlers.
 * Run: node tests_js/shortcuts.test.js
 */
const assert = require("assert");
const S = require("../boards/static/boards/shortcuts.js");

let passed = 0;
function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log("ok - " + name);
  } catch (err) {
    console.error("FAIL - " + name);
    console.error(err.message);
    process.exitCode = 1;
  }
}

const listed = [];
S.SHORTCUT_GROUPS.forEach((group) => {
  group.items.forEach((item) => listed.push(item.action));
});

test("every shortcut in the help panel has a handler", () => {
  listed.forEach((action) => {
    assert.ok(S.HANDLERS.includes(action), action + " listed but no handler");
  });
});

test("every handler is listed in the help panel", () => {
  S.HANDLERS.forEach((action) => {
    assert.ok(listed.includes(action), action + " handled but not listed");
  });
});

test("no duplicate actions in the help panel", () => {
  assert.strictEqual(new Set(listed).size, listed.length);
});

test("Excalidraw letter keys map to the right tools", () => {
  assert.strictEqual(S.TOOL_KEYS.v, "select");
  assert.strictEqual(S.TOOL_KEYS.h, "hand");
  assert.strictEqual(S.TOOL_KEYS.r, "rectangle");
  assert.strictEqual(S.TOOL_KEYS.d, "diamond");
  assert.strictEqual(S.TOOL_KEYS.o, "ellipse");
  assert.strictEqual(S.TOOL_KEYS.a, "arrow");
  assert.strictEqual(S.TOOL_KEYS.l, "line");
  assert.strictEqual(S.TOOL_KEYS.p, "pen");
  assert.strictEqual(S.TOOL_KEYS.t, "text");
  assert.strictEqual(S.TOOL_KEYS.e, "eraser");
  assert.strictEqual(S.TOOL_KEYS.k, "laser");
});

test("Excalidraw number keys map to the right tools", () => {
  assert.strictEqual(S.TOOL_NUMBER_KEYS["1"], "select");
  assert.strictEqual(S.TOOL_NUMBER_KEYS["2"], "rectangle");
  assert.strictEqual(S.TOOL_NUMBER_KEYS["3"], "diamond");
  assert.strictEqual(S.TOOL_NUMBER_KEYS["4"], "ellipse");
  assert.strictEqual(S.TOOL_NUMBER_KEYS["5"], "arrow");
  assert.strictEqual(S.TOOL_NUMBER_KEYS["6"], "line");
  assert.strictEqual(S.TOOL_NUMBER_KEYS["7"], "pen");
  assert.strictEqual(S.TOOL_NUMBER_KEYS["8"], "text");
  assert.strictEqual(S.TOOL_NUMBER_KEYS["0"], "eraser");
});

test("every tool key target has a handler entry", () => {
  Object.values(S.TOOL_KEYS).forEach((tool) => {
    assert.ok(S.HANDLERS.includes("tool-" + tool), "no handler for tool " + tool);
  });
  Object.values(S.TOOL_NUMBER_KEYS).forEach((tool) => {
    assert.ok(S.HANDLERS.includes("tool-" + tool), "no handler for tool " + tool);
  });
});

console.log("\n" + passed + " shortcut tests passed.");
if (process.exitCode) console.error("Some shortcut tests FAILED.");
