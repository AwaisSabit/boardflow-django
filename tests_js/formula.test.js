"use strict";
/*
 * Node tests for the BoardFlow formula engine.
 * Run: node tests_js/formula.test.js
 */
const assert = require("assert");
const F = require("../boards/static/boards/formula.js");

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
function value(cells, ref) {
  return F.computeSheet(cells)[ref].value;
}
function display(cells, ref) {
  return F.computeSheet(cells)[ref].display;
}

test("plain numbers and text pass through", () => {
  assert.strictEqual(value({ A1: "42" }, "A1"), 42);
  assert.strictEqual(value({ A1: "hello" }, "A1"), "hello");
  assert.strictEqual(display({ A1: "3.14159" }, "A1"), "3.1416");
});

test("arithmetic with precedence and parentheses", () => {
  assert.strictEqual(value({ A1: "=2+3*4" }, "A1"), 14);
  assert.strictEqual(value({ A1: "=(2+3)*4" }, "A1"), 20);
  assert.strictEqual(value({ A1: "=10/4" }, "A1"), 2.5);
  assert.strictEqual(value({ A1: "=-5+8" }, "A1"), 3);
});

test("cell references, case-insensitive", () => {
  const cells = { A1: "10", B2: "5", C1: "=a1+b2*2" };
  assert.strictEqual(value(cells, "C1"), 20);
});

test("empty referenced cell counts as zero", () => {
  assert.strictEqual(value({ A1: "=B9+7" }, "A1"), 7);
});

test("SUM over a range", () => {
  const cells = { A1: "1", A2: "2", A3: "3", A4: "=SUM(A1:A3)" };
  assert.strictEqual(value(cells, "A4"), 6);
});

test("AVERAGE, MIN, MAX, COUNT over a range", () => {
  const cells = {
    A1: "10", A2: "20", A3: "30",
    B1: "=AVERAGE(A1:A3)", B2: "=MIN(A1:A3)",
    B3: "=MAX(A1:A3)", B4: "=COUNT(A1:A3)",
  };
  assert.strictEqual(value(cells, "B1"), 20);
  assert.strictEqual(value(cells, "B2"), 10);
  assert.strictEqual(value(cells, "B3"), 30);
  assert.strictEqual(value(cells, "B4"), 3);
});

test("functions accept mixed arguments", () => {
  const cells = { A1: "4", A2: "=SUM(A1, 6, 10)" };
  assert.strictEqual(value(cells, "A2"), 20);
});

test("ranges skip text and empty cells", () => {
  const cells = { A1: "5", A2: "notes", A4: "15", B1: "=SUM(A1:A4)", B2: "=COUNT(A1:A4)" };
  assert.strictEqual(value(cells, "B1"), 20);
  assert.strictEqual(value(cells, "B2"), 2);
});

test("recalculation: changing a precedent updates dependents", () => {
  const before = { A1: "10", A2: "20", A3: "=SUM(A1:A2)", A4: "=A3*2" };
  assert.strictEqual(value(before, "A4"), 60);
  const after = Object.assign({}, before, { A1: "100" });
  assert.strictEqual(value(after, "A3"), 120);
  assert.strictEqual(value(after, "A4"), 240);
});

test("chained formulas resolve in dependency order", () => {
  const cells = { C1: "=B1+1", B1: "=A1+1", A1: "1" };
  assert.strictEqual(value(cells, "C1"), 3);
});

test("division by zero is a clean error marker", () => {
  assert.strictEqual(display({ A1: "=1/0" }, "A1"), "#DIV/0!");
});

test("text in arithmetic is #VALUE!", () => {
  assert.strictEqual(display({ A1: "hello", B1: "=A1+1" }, "B1"), "#VALUE!");
});

test("unknown function is #NAME?", () => {
  assert.strictEqual(display({ A1: "=WIBBLE(A2)" }, "A1"), "#NAME?");
});

test("circular reference is #CYCLE!, not a hang", () => {
  const cells = { A1: "=B1+1", B1: "=A1+1" };
  const sheet = F.computeSheet(cells);
  assert.ok(sheet.A1.error || sheet.B1.error);
});

test("bad syntax is an error marker, never a throw", () => {
  assert.ok(F.computeSheet({ A1: "=SUM(" }).A1.error);
  assert.ok(F.computeSheet({ A1: "=1+" }).A1.error);
});

test("columnValues and columnLabels feed charts", () => {
  const cells = {
    A1: "Month", B1: "Sales",
    A2: "Jan", B2: "120",
    A3: "Feb", B3: "=B2*2",
  };
  assert.deepStrictEqual(F.columnValues(cells, 1, 1, 2), [120, 240]);
  assert.deepStrictEqual(F.columnLabels(cells, 0, 1, 2), ["Jan", "Feb"]);
});

test("reference helpers round-trip", () => {
  assert.strictEqual(F.indexToCol(0), "A");
  assert.strictEqual(F.indexToCol(25), "Z");
  assert.strictEqual(F.indexToCol(26), "AA");
  assert.strictEqual(F.colToIndex("AA"), 26);
  assert.deepStrictEqual(F.expandRange("B2", "A1"), ["A1", "B1", "A2", "B2"]);
});

console.log("\n" + passed + " formula tests passed.");
if (process.exitCode) console.error("Some formula tests FAILED.");
