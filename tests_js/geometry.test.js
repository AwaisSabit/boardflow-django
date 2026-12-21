"use strict";
/*
 * Node tests for the BoardFlow geometry module.
 * Run: node tests_js/geometry.test.js
 */
const assert = require("assert");
const G = require("../boards/static/boards/geometry.js");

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
function near(actual, expected, eps) {
  eps = eps || 0.001;
  assert.ok(
    Math.abs(actual - expected) <= eps,
    actual + " is not within " + eps + " of " + expected
  );
}
function pointNear(actual, expected, eps) {
  near(actual.x, expected.x, eps);
  near(actual.y, expected.y, eps);
}

function box(x, y, w, h, angle) {
  return {
    id: 1, type: "rectangle", x: x, y: y, width: w, height: h,
    angle: angle || 0, stroke: "#000000", fill: "transparent",
    strokeWidth: 2, opacity: 1,
  };
}

test("rotatePoint rotates 90 degrees about a centre", () => {
  pointNear(G.rotatePoint({ x: 10, y: 0 }, { x: 0, y: 0 }, Math.PI / 2), { x: 0, y: 10 });
});

test("bounds of an unrotated box is the box", () => {
  const b = G.bounds(box(10, 20, 100, 50));
  near(b.x, 10); near(b.y, 20); near(b.width, 100); near(b.height, 50);
});

test("bounds of a 90-degree rotated box swaps width and height", () => {
  const b = G.bounds(box(0, 0, 100, 50, Math.PI / 2));
  near(b.width, 50, 0.01);
  near(b.height, 100, 0.01);
});

test("hitTest finds the centre of a rectangle", () => {
  assert.strictEqual(G.hitTest(box(0, 0, 100, 50), { x: 50, y: 25 }), true);
  assert.strictEqual(G.hitTest(box(0, 0, 100, 50), { x: 150, y: 25 }), false);
});

test("hitTest is rotation-aware: point inside rotated box, outside unrotated", () => {
  // Box 100x20 rotated 90 degrees about its centre (50, 10):
  // it now occupies x in [40, 60], y in [-40, 60].
  const el = box(0, 0, 100, 20, Math.PI / 2);
  assert.strictEqual(G.hitTest(el, { x: 50, y: 55 }), true);
  assert.strictEqual(G.hitTest(el, { x: 95, y: 10 }), false);
});

test("hitTest ellipse and diamond reject corners", () => {
  const ellipse = Object.assign(box(0, 0, 100, 100), { type: "ellipse" });
  assert.strictEqual(G.hitTest(ellipse, { x: 50, y: 50 }), true);
  assert.strictEqual(G.hitTest(ellipse, { x: 4, y: 4 }), false);
  const diamond = Object.assign(box(0, 0, 100, 100), { type: "diamond" });
  assert.strictEqual(G.hitTest(diamond, { x: 50, y: 50 }), true);
  assert.strictEqual(G.hitTest(diamond, { x: 8, y: 8 }), false);
  assert.strictEqual(G.hitTest(diamond, { x: 50, y: 4 }), true);
});

test("hitTest line uses distance to segment with tolerance", () => {
  const line = {
    id: 2, type: "line", x: 0, y: 0, width: 100, height: 0, angle: 0,
    points: [[0, 0], [100, 0]], strokeWidth: 2,
  };
  assert.strictEqual(G.hitTest(line, { x: 50, y: 3 }, 2), true);
  assert.strictEqual(G.hitTest(line, { x: 50, y: 30 }, 2), false);
});

test("bindingPoint sits on the right edge centre for anchor (0.5, 0)", () => {
  pointNear(G.bindingPoint(box(100, 100, 200, 100), { fx: 0.5, fy: 0 }), { x: 300, y: 150 });
});

test("anchorFromPoint round-trips through bindingPoint", () => {
  const shape = box(100, 100, 200, 100, 0.7);
  const anchor = { fx: 0.5, fy: 0.25 };
  const world = G.bindingPoint(shape, anchor);
  const back = G.anchorFromPoint(shape, world);
  near(back.fx, anchor.fx);
  near(back.fy, anchor.fy);
});

test("snapAnchor snaps near edge centres and leaves others alone", () => {
  assert.deepStrictEqual(G.snapAnchor({ fx: 0.46, fy: 0.05 }), { fx: 0.5, fy: 0 });
  const far = G.snapAnchor({ fx: 0.2, fy: 0.2 });
  near(far.fx, 0.2); near(far.fy, 0.2);
});

function arrowBetween(start, end, startBinding, endBinding) {
  const x = Math.min(start.x, end.x);
  const y = Math.min(start.y, end.y);
  return {
    id: 99, type: "arrow", x: x, y: y,
    width: Math.abs(end.x - start.x), height: Math.abs(end.y - start.y),
    angle: 0, stroke: "#000000", fill: "transparent", strokeWidth: 2, opacity: 1,
    points: [[start.x - x, start.y - y], [end.x - x, end.y - y]],
    startBinding: startBinding || null,
    endBinding: endBinding || null,
  };
}

test("arrow endpoint follows when its bound shape MOVES", () => {
  const shapeA = Object.assign(box(0, 0, 100, 60), { id: 1 });
  const shapeB = Object.assign(box(300, 0, 100, 60), { id: 2 });
  const arrow = arrowBetween(
    { x: 100, y: 30 }, { x: 300, y: 30 },
    { elementId: 1, fx: 0.5, fy: 0 },
    { elementId: 2, fx: -0.5, fy: 0 }
  );
  // Move shape B down and right.
  shapeB.x += 50;
  shapeB.y += 120;
  const changed = G.updateArrowBindings(arrow, { 1: shapeA, 2: shapeB });
  assert.strictEqual(changed, true);
  const pts = G.absolutePoints(arrow);
  pointNear(pts[0], { x: 100, y: 30 }); // start untouched
  pointNear(pts[1], { x: 350, y: 150 }); // end followed the shape
});

test("arrow endpoint stays attached when its bound shape ROTATES", () => {
  const shape = Object.assign(box(200, 200, 200, 100), { id: 5 });
  // Arrow bound to the shape's right edge centre (300+... centre 300,250; right edge 400,250).
  const arrow = arrowBetween(
    { x: 100, y: 250 }, { x: 400, y: 250 },
    null,
    { elementId: 5, fx: 0.5, fy: 0 }
  );
  // Rotate the shape 90 degrees about its centre (300, 250):
  // the right edge centre must move to (300, 350).
  shape.angle = Math.PI / 2;
  const changed = G.updateArrowBindings(arrow, { 5: shape });
  assert.strictEqual(changed, true);
  const pts = G.absolutePoints(arrow);
  pointNear(pts[1], { x: 300, y: 350 }, 0.01);
  // And the endpoint is still exactly on the shape's edge:
  // distance from centre equals half the width.
  const c = G.centre(shape);
  near(Math.hypot(pts[1].x - c.x, pts[1].y - c.y), 100, 0.01);
});

test("arrow endpoint follows resize through the anchor fraction", () => {
  const shape = Object.assign(box(0, 0, 100, 60), { id: 7 });
  const arrow = arrowBetween(
    { x: 200, y: 30 }, { x: 100, y: 30 },
    null,
    { elementId: 7, fx: 0.5, fy: 0 }
  );
  shape.width = 200; // right edge moves 100 -> 200, centre 50 -> 100
  G.updateArrowBindings(arrow, { 7: shape });
  pointNear(G.absolutePoints(arrow)[1], { x: 200, y: 30 });
});

test("deleting a bound shape unbinds the arrow, endpoint stays", () => {
  const arrow = arrowBetween(
    { x: 0, y: 0 }, { x: 100, y: 0 },
    null,
    { elementId: 42, fx: -0.5, fy: 0 }
  );
  const changed = G.updateArrowBindings(arrow, {});
  assert.strictEqual(changed, true);
  assert.strictEqual(arrow.endBinding, null);
  pointNear(G.absolutePoints(arrow)[1], { x: 100, y: 0 });
});

test("normalizePoints recomputes the box from points", () => {
  const el = {
    id: 3, type: "freedraw", x: 10, y: 10, width: 0, height: 0, angle: 0,
    points: [[0, 0], [50, 30], [20, 80]],
  };
  G.normalizePoints(el);
  near(el.x, 10); near(el.y, 10); near(el.width, 50); near(el.height, 80);
  assert.deepStrictEqual(el.points[1], [50, 30]);
});

test("sceneBounds covers all elements including rotation", () => {
  const b = G.sceneBounds([box(0, 0, 100, 50), box(200, 100, 50, 50)]);
  near(b.x, 0); near(b.y, 0); near(b.width, 250); near(b.height, 150);
  assert.strictEqual(G.sceneBounds([]), null);
});

test("arrowHead points back from the tip", () => {
  const head = G.arrowHead({ x: 100, y: 0 }, { x: 0, y: 0 }, 20);
  assert.strictEqual(head.length, 2);
  head.forEach((p) => assert.ok(p.x < 100));
  near(Math.hypot(head[0].x - 100, head[0].y), 20, 0.01);
});

test("hitTest selects image and rich elements by their box", () => {
  ["image", "table", "codegraph", "chart", "block", "stamp", "frame"].forEach((type) => {
    const el = { type, x: 10, y: 20, width: 100, height: 80, angle: 0 };
    assert.ok(G.hitTest(el, { x: 60, y: 60 }, 0), type);
    assert.ok(!G.hitTest(el, { x: 200, y: 60 }, 0), type);
  });
});

test("minimap transform fits content and viewport and round-trips", () => {
  const content = { x: -500, y: -200, width: 1000, height: 600 };
  const viewport = { x: 800, y: 300, width: 800, height: 500 };
  const transform = G.minimapTransform(content, viewport, 288, 180, 10);
  // Union bounds include the viewport sticking out to the right.
  assert.strictEqual(transform.bounds.x, -500);
  assert.strictEqual(transform.bounds.width, 2100);
  const corners = [
    { x: -500, y: -200 }, { x: 1600, y: 800 },
    { x: 0, y: 0 }, { x: 800, y: 300 },
  ];
  corners.forEach((point) => {
    const mapped = G.worldToMinimap(transform, point);
    assert.ok(mapped.x >= 0 && mapped.x <= 288, "x inside minimap");
    assert.ok(mapped.y >= 0 && mapped.y <= 180, "y inside minimap");
    const back = G.minimapToWorld(transform, mapped);
    near(back.x, point.x, 0.001);
    near(back.y, point.y, 0.001);
  });
});

test("minimap transform handles an empty board", () => {
  const viewport = { x: -200, y: -150, width: 1000, height: 700 };
  const transform = G.minimapTransform(null, viewport, 288, 180, 10);
  const centre = G.worldToMinimap(transform, { x: 300, y: 200 });
  near(centre.x, 144, 1);
  near(centre.y, 90, 1);
});

console.log("\n" + passed + " geometry tests passed.");
if (process.exitCode) {
  console.error("Some geometry tests FAILED.");
}
