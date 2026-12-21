"use strict";
/*
 * BoardFlow geometry: pure math for the element scene.
 *
 * Elements live in world coordinates. Every element has x, y (the
 * top-left of its unrotated box), width, height and angle (radians,
 * rotation about the centre). Line/arrow/freedraw elements also
 * carry points relative to x/y.
 *
 * Arrow bindings: a binding {elementId, fx, fy} anchors an arrow
 * endpoint to a shape. (fx, fy) is the anchor as a fraction of the
 * shape's width/height measured from its centre, in the shape's
 * own unrotated frame. Recomputing the endpoint from the anchor is
 * what keeps an arrow attached when its shape moves, resizes or
 * rotates - including rotation, because the anchor rotates with
 * the shape.
 *
 * This file has no DOM or network code so it can be unit-tested
 * under node (see tests_js/geometry.test.js) and loaded in the
 * browser as window.BoardGeometry.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory();
  } else {
    root.BoardGeometry = factory();
  }
})(typeof self !== "undefined" ? self : this, function () {
  function centre(el) {
    return { x: el.x + el.width / 2, y: el.y + el.height / 2 };
  }

  function rotatePoint(point, around, angle) {
    var cos = Math.cos(angle);
    var sin = Math.sin(angle);
    var dx = point.x - around.x;
    var dy = point.y - around.y;
    return {
      x: around.x + dx * cos - dy * sin,
      y: around.y + dx * sin + dy * cos,
    };
  }

  /* World point -> element's unrotated frame (absolute coords). */
  function toLocal(el, point) {
    return rotatePoint(point, centre(el), -(el.angle || 0));
  }

  /* Element-frame point -> world. */
  function toWorld(el, point) {
    return rotatePoint(point, centre(el), el.angle || 0);
  }

  function corners(el) {
    var raw = [
      { x: el.x, y: el.y },
      { x: el.x + el.width, y: el.y },
      { x: el.x + el.width, y: el.y + el.height },
      { x: el.x, y: el.y + el.height },
    ];
    var c = centre(el);
    return raw.map(function (p) { return rotatePoint(p, c, el.angle || 0); });
  }

  /* Axis-aligned bounding box of the rotated element. */
  function bounds(el) {
    var pts = corners(el);
    var xs = pts.map(function (p) { return p.x; });
    var ys = pts.map(function (p) { return p.y; });
    var minX = Math.min.apply(null, xs);
    var minY = Math.min.apply(null, ys);
    var maxX = Math.max.apply(null, xs);
    var maxY = Math.max.apply(null, ys);
    return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
  }

  function sceneBounds(elements) {
    if (!elements.length) return null;
    var result = null;
    elements.forEach(function (el) {
      var b = bounds(el);
      if (!result) {
        result = { x: b.x, y: b.y, width: b.width, height: b.height };
      } else {
        var x = Math.min(result.x, b.x);
        var y = Math.min(result.y, b.y);
        var right = Math.max(result.x + result.width, b.x + b.width);
        var bottom = Math.max(result.y + result.height, b.y + b.height);
        result = { x: x, y: y, width: right - x, height: bottom - y };
      }
    });
    return result;
  }

  function distanceToSegment(point, a, b) {
    var dx = b.x - a.x;
    var dy = b.y - a.y;
    var lengthSq = dx * dx + dy * dy;
    var t = lengthSq === 0 ? 0 : ((point.x - a.x) * dx + (point.y - a.y) * dy) / lengthSq;
    t = Math.max(0, Math.min(1, t));
    var px = a.x + t * dx;
    var py = a.y + t * dy;
    return Math.hypot(point.x - px, point.y - py);
  }

  /*
   * Rotation-aware hit test. tolerance is in world units and is
   * added to stroke-based shapes so thin lines are easy to grab.
   */
  function hitTest(el, point, tolerance) {
    tolerance = tolerance || 0;
    var local = toLocal(el, point);
    var rx = local.x - el.x;
    var ry = local.y - el.y;
    var w = Math.max(el.width, 0.001);
    var h = Math.max(el.height, 0.001);

    if (el.type === "rectangle" || el.type === "text" || el.type === "image" ||
        el.type === "codegraph" || el.type === "table" || el.type === "chart" ||
        el.type === "block" || el.type === "stamp" || el.type === "frame") {
      return (
        rx >= -tolerance && rx <= w + tolerance &&
        ry >= -tolerance && ry <= h + tolerance
      );
    }
    if (el.type === "ellipse") {
      var nx = (rx - w / 2) / (w / 2 + tolerance);
      var ny = (ry - h / 2) / (h / 2 + tolerance);
      return nx * nx + ny * ny <= 1;
    }
    if (el.type === "diamond") {
      var dx = Math.abs(rx - w / 2) / (w / 2 + tolerance);
      var dy = Math.abs(ry - h / 2) / (h / 2 + tolerance);
      return dx + dy <= 1;
    }
    if (el.type === "line" || el.type === "arrow" || el.type === "freedraw") {
      var pts = (el.points || []).map(function (p) { return { x: p[0], y: p[1] }; });
      var reach = Math.max(tolerance, (el.strokeWidth || 2) / 2 + 4);
      for (var i = 0; i < pts.length - 1; i++) {
        if (distanceToSegment({ x: rx, y: ry }, pts[i], pts[i + 1]) <= reach) {
          return true;
        }
      }
      return pts.length === 1 && Math.hypot(rx - pts[0].x, ry - pts[0].y) <= reach;
    }
    return false;
  }

  /*
   * The world point where a binding anchor sits on its shape right
   * now. This is the function that makes arrows follow shapes:
   * move, resize or rotate the shape and this point moves with it,
   * because the anchor is defined in the shape's own frame.
   */
  function bindingPoint(shape, binding) {
    var c = centre(shape);
    var local = {
      x: c.x + binding.fx * shape.width,
      y: c.y + binding.fy * shape.height,
    };
    return rotatePoint(local, c, shape.angle || 0);
  }

  /* Inverse: express a world point as a binding anchor on a shape. */
  function anchorFromPoint(shape, point) {
    var c = centre(shape);
    var local = rotatePoint(point, c, -(shape.angle || 0));
    return {
      fx: shape.width ? (local.x - c.x) / shape.width : 0,
      fy: shape.height ? (local.y - c.y) / shape.height : 0,
    };
  }

  /*
   * Snap an anchor to the nearest edge-centre when it is close, so
   * arrows bind cleanly to the middle of a side like Excalidraw.
   */
  function snapAnchor(anchor) {
    var snapped = { fx: anchor.fx, fy: anchor.fy };
    var edges = [
      { fx: 0.5, fy: 0 }, { fx: -0.5, fy: 0 },
      { fx: 0, fy: 0.5 }, { fx: 0, fy: -0.5 },
    ];
    var best = null;
    var bestDist = 0.18;
    edges.forEach(function (edge) {
      var d = Math.hypot(anchor.fx - edge.fx, anchor.fy - edge.fy);
      if (d < bestDist) {
        bestDist = d;
        best = edge;
      }
    });
    if (best) snapped = { fx: best.fx, fy: best.fy };
    return snapped;
  }

  function absolutePoints(el) {
    return (el.points || []).map(function (p) {
      return { x: el.x + p[0], y: el.y + p[1] };
    });
  }

  /* Recompute x/y/width/height from points, keeping points relative. */
  function normalizePoints(el) {
    var pts = absolutePoints(el);
    if (!pts.length) return el;
    var minX = Math.min.apply(null, pts.map(function (p) { return p.x; }));
    var minY = Math.min.apply(null, pts.map(function (p) { return p.y; }));
    var maxX = Math.max.apply(null, pts.map(function (p) { return p.x; }));
    var maxY = Math.max.apply(null, pts.map(function (p) { return p.y; }));
    el.x = minX;
    el.y = minY;
    el.width = maxX - minX;
    el.height = maxY - minY;
    el.points = pts.map(function (p) { return [p.x - minX, p.y - minY]; });
    return el;
  }

  /*
   * Move an arrow's bound endpoints to their shapes' current anchor
   * points. Returns true if the arrow changed. Unbound endpoints
   * and middle points stay where they are. If a bound shape no
   * longer exists, the binding is dropped and the endpoint stays.
   */
  function updateArrowBindings(arrow, elementsById) {
    if (arrow.type !== "arrow" || !arrow.points || arrow.points.length < 2) {
      return false;
    }
    var pts = absolutePoints(arrow);
    var changed = false;

    [["startBinding", 0], ["endBinding", pts.length - 1]].forEach(function (pair) {
      var key = pair[0];
      var index = pair[1];
      var binding = arrow[key];
      if (!binding) return;
      var shape = elementsById[binding.elementId];
      if (!shape) {
        arrow[key] = null;
        changed = true;
        return;
      }
      var target = bindingPoint(shape, binding);
      if (Math.hypot(target.x - pts[index].x, target.y - pts[index].y) > 0.01) {
        pts[index] = target;
        changed = true;
      }
    });

    if (changed) {
      var minX = Math.min.apply(null, pts.map(function (p) { return p.x; }));
      var minY = Math.min.apply(null, pts.map(function (p) { return p.y; }));
      var maxX = Math.max.apply(null, pts.map(function (p) { return p.x; }));
      var maxY = Math.max.apply(null, pts.map(function (p) { return p.y; }));
      arrow.x = minX;
      arrow.y = minY;
      arrow.width = maxX - minX;
      arrow.height = maxY - minY;
      arrow.points = pts.map(function (p) { return [p.x - minX, p.y - minY]; });
    }
    return changed;
  }

  /* Two points for an arrowhead at `end`, coming from `from`. */
  function arrowHead(end, from, size) {
    var angle = Math.atan2(end.y - from.y, end.x - from.x);
    var spread = Math.PI / 7;
    return [
      {
        x: end.x - size * Math.cos(angle - spread),
        y: end.y - size * Math.sin(angle - spread),
      },
      {
        x: end.x - size * Math.cos(angle + spread),
        y: end.y - size * Math.sin(angle + spread),
      },
    ];
  }

  /*
   * Minimap mapping: fit the union of board content and the current
   * viewport into a small rectangle, preserving aspect ratio.
   */
  function minimapTransform(contentBounds, viewport, width, height, padding) {
    padding = padding == null ? 10 : padding;
    var bounds = contentBounds || viewport;
    var x = Math.min(bounds.x, viewport.x);
    var y = Math.min(bounds.y, viewport.y);
    var right = Math.max(bounds.x + bounds.width, viewport.x + viewport.width);
    var bottom = Math.max(bounds.y + bounds.height, viewport.y + viewport.height);
    var worldWidth = Math.max(right - x, 1);
    var worldHeight = Math.max(bottom - y, 1);
    var scale = Math.min(
      (width - padding * 2) / worldWidth,
      (height - padding * 2) / worldHeight
    );
    return {
      bounds: { x: x, y: y, width: worldWidth, height: worldHeight },
      scale: scale,
      offsetX: (width - worldWidth * scale) / 2,
      offsetY: (height - worldHeight * scale) / 2,
      width: width,
      height: height,
    };
  }

  function worldToMinimap(transform, point) {
    return {
      x: transform.offsetX + (point.x - transform.bounds.x) * transform.scale,
      y: transform.offsetY + (point.y - transform.bounds.y) * transform.scale,
    };
  }

  function minimapToWorld(transform, point) {
    return {
      x: transform.bounds.x + (point.x - transform.offsetX) / transform.scale,
      y: transform.bounds.y + (point.y - transform.offsetY) / transform.scale,
    };
  }

  return {
    centre: centre,
    rotatePoint: rotatePoint,
    toLocal: toLocal,
    toWorld: toWorld,
    corners: corners,
    bounds: bounds,
    sceneBounds: sceneBounds,
    distanceToSegment: distanceToSegment,
    hitTest: hitTest,
    bindingPoint: bindingPoint,
    anchorFromPoint: anchorFromPoint,
    snapAnchor: snapAnchor,
    absolutePoints: absolutePoints,
    normalizePoints: normalizePoints,
    updateArrowBindings: updateArrowBindings,
    arrowHead: arrowHead,
    minimapTransform: minimapTransform,
    worldToMinimap: worldToMinimap,
    minimapToWorld: minimapToWorld,
  };
});
