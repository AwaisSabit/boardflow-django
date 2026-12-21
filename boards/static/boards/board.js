"use strict";
/*
 * BoardFlow board client: an Excalidraw-style collaborative
 * whiteboard. Infinite canvas with camera pan/zoom, element scene
 * (shapes, arrows bound to shapes, freedraw brushes, text, Python
 * code graphs, spreadsheet tables + charts, textbook frames and
 * blocks, doodle stamps), selection with move/resize/rotate,
 * laser pointer, presenter follow mode, full keyboard shortcuts.
 *
 * Sync: element create/update/delete operations over the board
 * socket, last-write-wins per element with a version counter.
 * Dragging streams throttled updates so others see movement live.
 */
(function () {
  var G = window.BoardGeometry;
  var F = window.BoardFormula;
  var S = window.BoardShortcuts;
  var config = JSON.parse(document.getElementById("board-config").textContent);
  var canvas = document.getElementById("board-canvas");
  var wrap = document.getElementById("canvas-wrap");
  var cursorLayer = document.getElementById("cursor-layer");
  var editorLayer = document.getElementById("editor-layer");
  var statusEl = document.getElementById("connection-status");
  var presenceEl = document.getElementById("presence-list");

  // ---------- state ----------
  var elements = new Map(); // id -> element (with id, version, z)
  config.elements.forEach(function (el) { elements.set(el.id, el); });
  var background = config.background || "#ffffff";
  var camera = { x: -200, y: -150, zoom: 1 };
  var tool = "select";
  var brush = "pen";
  var strokeColour = "#1f2937";
  var fillColour = "transparent";
  var brushWidth = 4;
  var opacity = 1;
  var fontSize = 28;
  var showGrid = true;
  var sketchy = false;
  var selection = new Set();
  var socket = null;
  var everConnected = false;
  var reconnectDelay = 1000;
  var myColour = "#2563eb";
  var presenter = null; // {username, colour}
  var presenting = false;
  var following = false;
  var frameIndex = -1;
  var previews = {}; // client_id -> temp freedraw element (remote)
  var lasers = {}; // username -> {points:[{x,y,t}], colour, presenting}
  var ownLaser = [];
  var imageCache = {}; // element id -> {src, img, ready}
  var history = [];
  var historyIndex = -1;
  var tempIdCounter = -1;
  var clientCounter = 0;
  var spaceDown = false;
  var importIdMap = null; // old id -> new id during JSON import
  var pendingRemaps = []; // batches whose bindings/table ids need remapping
  var pasteCount = 0;
  var comments = new Map(); // thread id -> thread with replies
  (config.comments || []).forEach(function (thread) { comments.set(thread.id, thread); });
  var selectedCommentId = null;
  var pendingCommentPoint = null;

  function nextClientId() {
    clientCounter += 1;
    return config.username + "-" + Date.now() + "-" + clientCounter;
  }
  function sortedElements() {
    return Array.from(elements.values()).sort(function (a, b) {
      return (a.z - b.z) || (a.id - b.id);
    });
  }
  function elementsById() {
    var map = {};
    elements.forEach(function (el) { map[el.id] = el; });
    return map;
  }
  function clone(obj) { return JSON.parse(JSON.stringify(obj)); }
  function elementData(el) {
    var data = clone(el);
    delete data.id;
    delete data.version;
    delete data.z;
    delete data.author;
    return data;
  }

  function isLocked(el) { return Boolean(el && el.locked); }
  function canUnlock(el) {
    return isLocked(el) && (config.isOwner || el.lockedBy === config.username);
  }
  function selectedElements() {
    return Array.from(selection)
      .map(function (id) { return elements.get(id); })
      .filter(Boolean);
  }

  // ---------- camera ----------
  function worldToScreen(p) {
    return { x: (p.x - camera.x) * camera.zoom, y: (p.y - camera.y) * camera.zoom };
  }
  function screenToWorld(p) {
    return { x: p.x / camera.zoom + camera.x, y: p.y / camera.zoom + camera.y };
  }
  function setZoom(zoom, centreScreen) {
    zoom = Math.max(0.05, Math.min(8, zoom));
    if (centreScreen) {
      var before = screenToWorld(centreScreen);
      camera.zoom = zoom;
      var after = screenToWorld(centreScreen);
      camera.x += before.x - after.x;
      camera.y += before.y - after.y;
    } else {
      camera.zoom = zoom;
    }
    updateZoomLabel();
    onCameraChanged();
    render();
  }
  function updateZoomLabel() {
    document.getElementById("zoom-level").textContent =
      Math.round(camera.zoom * 100) + "%";
  }
  function fitBounds(bounds, padding) {
    if (!bounds) return;
    padding = padding || 60;
    var w = wrap.clientWidth;
    var h = wrap.clientHeight;
    var zoom = Math.min(
      (w - padding * 2) / Math.max(bounds.width, 1),
      (h - padding * 2) / Math.max(bounds.height, 1)
    );
    camera.zoom = Math.max(0.05, Math.min(2, zoom));
    camera.x = bounds.x + bounds.width / 2 - w / camera.zoom / 2;
    camera.y = bounds.y + bounds.height / 2 - h / camera.zoom / 2;
    updateZoomLabel();
    onCameraChanged();
    render();
  }
  function fitContent() {
    var bounds = G.sceneBounds(sortedElements());
    if (bounds) fitBounds(bounds);
    else { camera = { x: -200, y: -150, zoom: 1 }; updateZoomLabel(); render(); }
  }
  function zoomToSelection() {
    var bounds = selectionBounds();
    if (!bounds) {
      setStatus("Select something first, then zoom to it.", "status-down");
      return;
    }
    breakFollow();
    fitBounds(bounds, 80);
  }

  var cameraSendAt = 0;
  function onCameraChanged() {
    if (presenting && Date.now() - cameraSendAt > 50) {
      cameraSendAt = Date.now();
      send({ type: "camera", camera: camera });
    }
  }
  function animateCameraTo(target) {
    var start = { x: camera.x, y: camera.y, zoom: camera.zoom };
    var started = performance.now();
    function step(now) {
      var t = Math.min(1, (now - started) / 450);
      var ease = 1 - Math.pow(1 - t, 3);
      camera.x = start.x + (target.x - start.x) * ease;
      camera.y = start.y + (target.y - start.y) * ease;
      camera.zoom = start.zoom + (target.zoom - start.zoom) * ease;
      updateZoomLabel();
      onCameraChanged();
      render();
      if (t < 1) requestAnimationFrame(step);
    }
    requestAnimationFrame(step);
  }

  // ---------- rendering ----------
  function seededRandom(seed) {
    var value = seed % 2147483647;
    if (value <= 0) value += 2147483646;
    return function () {
      value = (value * 16807) % 2147483647;
      return (value - 1) / 2147483646;
    };
  }

  function sketchyLine(ctx, x1, y1, x2, y2, rand) {
    var segments = Math.max(2, Math.floor(Math.hypot(x2 - x1, y2 - y1) / 40));
    ctx.beginPath();
    for (var i = 0; i <= segments; i++) {
      var t = i / segments;
      var jitter = i === 0 || i === segments ? 0 : 2.2;
      var x = x1 + (x2 - x1) * t + (rand() - 0.5) * jitter;
      var y = y1 + (y2 - y1) * t + (rand() - 0.5) * jitter;
      if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    }
    ctx.stroke();
  }

  function drawShapePath(ctx, el) {
    ctx.beginPath();
    if (el.type === "rectangle" || el.type === "frame" || el.type === "block" ||
        el.type === "codegraph" || el.type === "table" || el.type === "chart") {
      ctx.rect(el.x, el.y, el.width, el.height);
    } else if (el.type === "ellipse") {
      ctx.ellipse(
        el.x + el.width / 2, el.y + el.height / 2,
        Math.max(el.width / 2, 0.1), Math.max(el.height / 2, 0.1),
        0, 0, Math.PI * 2
      );
    } else if (el.type === "diamond") {
      ctx.moveTo(el.x + el.width / 2, el.y);
      ctx.lineTo(el.x + el.width, el.y + el.height / 2);
      ctx.lineTo(el.x + el.width / 2, el.y + el.height);
      ctx.lineTo(el.x, el.y + el.height / 2);
      ctx.closePath();
    }
  }

  function fillAndStroke(ctx, el) {
    if (el.fill && el.fill !== "transparent") {
      ctx.fillStyle = el.fill;
      ctx.fill();
    }
    ctx.strokeStyle = el.stroke;
    ctx.lineWidth = el.strokeWidth;
    ctx.stroke();
  }

  function drawStamp(ctx, el) {
    var cx = el.x + el.width / 2;
    var cy = el.y + el.height / 2;
    var r = Math.min(el.width, el.height) / 2;
    ctx.strokeStyle = el.stroke;
    ctx.fillStyle = el.fill !== "transparent" ? el.fill : el.stroke;
    ctx.lineWidth = Math.max(2, el.strokeWidth);
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    var i, angle;
    if (el.stamp === "star") {
      ctx.beginPath();
      for (i = 0; i < 10; i++) {
        angle = -Math.PI / 2 + (i * Math.PI) / 5;
        var rad = i % 2 === 0 ? r : r * 0.45;
        var px = cx + rad * Math.cos(angle);
        var py = cy + rad * Math.sin(angle);
        if (i === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
      }
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
    } else if (el.stamp === "heart") {
      ctx.beginPath();
      ctx.moveTo(cx, cy + r * 0.85);
      ctx.bezierCurveTo(cx - r * 1.4, cy, cx - r * 0.7, cy - r * 1.1, cx, cy - r * 0.35);
      ctx.bezierCurveTo(cx + r * 0.7, cy - r * 1.1, cx + r * 1.4, cy, cx, cy + r * 0.85);
      ctx.fill();
      ctx.stroke();
    } else if (el.stamp === "smiley") {
      ctx.beginPath();
      ctx.arc(cx, cy, r, 0, Math.PI * 2);
      ctx.fillStyle = el.fill !== "transparent" ? el.fill : "#fde68a";
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = el.stroke;
      [-0.35, 0.35].forEach(function (offset) {
        ctx.beginPath();
        ctx.arc(cx + offset * r, cy - r * 0.25, r * 0.09, 0, Math.PI * 2);
        ctx.fill();
      });
      ctx.beginPath();
      ctx.arc(cx, cy + r * 0.05, r * 0.55, 0.15 * Math.PI, 0.85 * Math.PI);
      ctx.stroke();
    } else if (el.stamp === "check") {
      ctx.beginPath();
      ctx.moveTo(cx - r * 0.8, cy);
      ctx.lineTo(cx - r * 0.25, cy + r * 0.65);
      ctx.lineTo(cx + r * 0.85, cy - r * 0.7);
      ctx.lineWidth = Math.max(4, r * 0.18);
      ctx.stroke();
    } else if (el.stamp === "cross") {
      ctx.lineWidth = Math.max(4, r * 0.18);
      ctx.beginPath();
      ctx.moveTo(cx - r * 0.7, cy - r * 0.7);
      ctx.lineTo(cx + r * 0.7, cy + r * 0.7);
      ctx.moveTo(cx + r * 0.7, cy - r * 0.7);
      ctx.lineTo(cx - r * 0.7, cy + r * 0.7);
      ctx.stroke();
    } else if (el.stamp === "thumbsup") {
      ctx.beginPath();
      ctx.moveTo(cx - r * 0.7, cy + r * 0.9);
      ctx.lineTo(cx - r * 0.7, cy - r * 0.1);
      ctx.lineTo(cx - r * 0.25, cy - r * 0.1);
      ctx.lineTo(cx - r * 0.05, cy - r * 0.95);
      ctx.quadraticCurveTo(cx + r * 0.45, cy - r * 0.95, cx + r * 0.3, cy - r * 0.35);
      ctx.lineTo(cx + r * 0.75, cy - r * 0.35);
      ctx.lineTo(cx + r * 0.6, cy + r * 0.9);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
    } else if (el.stamp === "lightbulb") {
      ctx.beginPath();
      ctx.arc(cx, cy - r * 0.2, r * 0.62, 0, Math.PI * 2);
      ctx.fillStyle = el.fill !== "transparent" ? el.fill : "#fef08a";
      ctx.fill();
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(cx - r * 0.28, cy + r * 0.55);
      ctx.lineTo(cx + r * 0.28, cy + r * 0.55);
      ctx.moveTo(cx - r * 0.28, cy + r * 0.78);
      ctx.lineTo(cx + r * 0.28, cy + r * 0.78);
      ctx.stroke();
      for (i = 0; i < 6; i++) {
        angle = (i * Math.PI) / 3 + 0.4;
        ctx.beginPath();
        ctx.moveTo(cx + Math.cos(angle) * r * 0.8, cy - r * 0.2 + Math.sin(angle) * r * 0.8);
        ctx.lineTo(cx + Math.cos(angle) * r * 1.0, cy - r * 0.2 + Math.sin(angle) * r * 1.0);
        ctx.stroke();
      }
    } else if (el.stamp === "question") {
      ctx.fillStyle = el.stroke;
      ctx.font = "700 " + r * 1.7 + "px system-ui, sans-serif";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText("?", cx, cy + r * 0.05);
      ctx.textAlign = "left";
    }
  }

  function tableGeometry(el) {
    var colWidths = el.colWidths && el.colWidths.length === el.cols
      ? el.colWidths
      : Array(el.cols).fill(el.width / el.cols);
    var total = colWidths.reduce(function (a, b) { return a + b; }, 0) || 1;
    var scaleX = el.width / total;
    var rowHeight = el.height / el.rows;
    var xs = [el.x];
    colWidths.forEach(function (w) { xs.push(xs[xs.length - 1] + w * scaleX); });
    return { xs: xs, rowHeight: rowHeight };
  }

  function drawTable(ctx, el) {
    var computed = F.computeSheet(el.cells || {});
    var geo = tableGeometry(el);
    ctx.save();
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(el.x, el.y, el.width, el.height);
    if (el.headerRow) {
      ctx.fillStyle = "#e0e7ff";
      ctx.fillRect(el.x, el.y, el.width, geo.rowHeight);
    }
    ctx.strokeStyle = "#9ca3af";
    ctx.lineWidth = 1 / camera.zoom + 0.5;
    for (var r = 0; r <= el.rows; r++) {
      ctx.beginPath();
      ctx.moveTo(el.x, el.y + r * geo.rowHeight);
      ctx.lineTo(el.x + el.width, el.y + r * geo.rowHeight);
      ctx.stroke();
    }
    geo.xs.forEach(function (x) {
      ctx.beginPath();
      ctx.moveTo(x, el.y);
      ctx.lineTo(x, el.y + el.height);
      ctx.stroke();
    });
    var fontSize = Math.min(20, Math.max(11, geo.rowHeight * 0.45));
    ctx.font = fontSize + "px system-ui, sans-serif";
    ctx.textBaseline = "middle";
    for (var row = 0; row < el.rows; row++) {
      for (var col = 0; col < el.cols; col++) {
        var ref = F.makeRef(col, row);
        var cell = computed[ref];
        if (!cell || !cell.display) continue;
        var isNumber = typeof cell.value === "number";
        ctx.fillStyle = cell.error ? "#dc2626" : "#1f2937";
        if (el.headerRow && row === 0) ctx.font = "700 " + fontSize + "px system-ui, sans-serif";
        else ctx.font = fontSize + "px system-ui, sans-serif";
        ctx.textAlign = isNumber ? "right" : "left";
        var tx = isNumber ? geo.xs[col + 1] - 8 : geo.xs[col] + 8;
        ctx.save();
        ctx.beginPath();
        ctx.rect(geo.xs[col] + 1, el.y + row * geo.rowHeight + 1,
          geo.xs[col + 1] - geo.xs[col] - 2, geo.rowHeight - 2);
        ctx.clip();
        ctx.fillText(cell.display, tx, el.y + row * geo.rowHeight + geo.rowHeight / 2);
        ctx.restore();
      }
    }
    ctx.textAlign = "left";
    ctx.strokeStyle = el.stroke;
    ctx.lineWidth = el.strokeWidth;
    ctx.strokeRect(el.x, el.y, el.width, el.height);
    ctx.restore();
  }

  function drawChart(ctx, el) {
    var table = elements.get(el.tableId);
    ctx.save();
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(el.x, el.y, el.width, el.height);
    ctx.strokeStyle = el.stroke;
    ctx.lineWidth = el.strokeWidth;
    ctx.strokeRect(el.x, el.y, el.width, el.height);
    if (!table || table.type !== "table") {
      ctx.fillStyle = "#6b7280";
      ctx.font = "20px system-ui, sans-serif";
      ctx.fillText("Chart: table missing", el.x + 16, el.y + 36);
      ctx.restore();
      return;
    }
    var startRow = table.headerRow ? 1 : 0;
    var values = F.columnValues(table.cells || {}, 1, startRow, table.rows - 1);
    var labels = F.columnLabels(table.cells || {}, 0, startRow, table.rows - 1);
    var colours = ["#2563eb", "#16a34a", "#f59e0b", "#dc2626", "#9333ea", "#0891b2", "#db2777", "#65a30d"];
    var pad = 44;
    var plotW = el.width - pad * 2;
    var plotH = el.height - pad * 2 - 24;
    var max = Math.max.apply(null, values.concat([1]));
    ctx.fillStyle = "#1f2937";
    ctx.font = "700 20px system-ui, sans-serif";
    ctx.fillText(el.title || "Chart", el.x + pad, el.y + 30);
    ctx.font = "14px system-ui, sans-serif";

    if (el.chartType === "pie") {
      var total = values.reduce(function (a, b) { return a + Math.max(b, 0); }, 0) || 1;
      var cx = el.x + el.width / 2;
      var cy = el.y + el.height / 2 + 14;
      var radius = Math.min(plotW, plotH) / 2;
      var angle = -Math.PI / 2;
      values.forEach(function (value, i) {
        var slice = (Math.max(value, 0) / total) * Math.PI * 2;
        ctx.beginPath();
        ctx.moveTo(cx, cy);
        ctx.arc(cx, cy, radius, angle, angle + slice);
        ctx.closePath();
        ctx.fillStyle = colours[i % colours.length];
        ctx.fill();
        ctx.strokeStyle = "#ffffff";
        ctx.stroke();
        angle += slice;
      });
      labels.forEach(function (label, i) {
        ctx.fillStyle = colours[i % colours.length];
        ctx.fillRect(el.x + 14, el.y + 52 + i * 20, 12, 12);
        ctx.fillStyle = "#1f2937";
        ctx.fillText(label + " (" + values[i] + ")", el.x + 32, el.y + 63 + i * 20);
      });
    } else {
      var baseY = el.y + pad + plotH;
      ctx.strokeStyle = "#9ca3af";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(el.x + pad, el.y + pad);
      ctx.lineTo(el.x + pad, baseY);
      ctx.lineTo(el.x + pad + plotW, baseY);
      ctx.stroke();
      var step = plotW / Math.max(values.length, 1);
      if (el.chartType === "bar") {
        values.forEach(function (value, i) {
          var h = (Math.max(value, 0) / max) * plotH;
          ctx.fillStyle = colours[i % colours.length];
          ctx.fillRect(el.x + pad + i * step + step * 0.18, baseY - h, step * 0.64, h);
          ctx.fillStyle = "#374151";
          ctx.textAlign = "center";
          ctx.fillText(String(value), el.x + pad + i * step + step / 2, baseY - h - 6);
          ctx.fillText(labels[i] || "", el.x + pad + i * step + step / 2, baseY + 18);
        });
      } else {
        ctx.strokeStyle = "#2563eb";
        ctx.lineWidth = 3;
        ctx.beginPath();
        values.forEach(function (value, i) {
          var px = el.x + pad + i * step + step / 2;
          var py = baseY - (Math.max(value, 0) / max) * plotH;
          if (i === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
        });
        ctx.stroke();
        values.forEach(function (value, i) {
          var px = el.x + pad + i * step + step / 2;
          var py = baseY - (Math.max(value, 0) / max) * plotH;
          ctx.fillStyle = "#2563eb";
          ctx.beginPath();
          ctx.arc(px, py, 4, 0, Math.PI * 2);
          ctx.fill();
          ctx.fillStyle = "#374151";
          ctx.textAlign = "center";
          ctx.fillText(labels[i] || "", px, baseY + 18);
        });
      }
      ctx.textAlign = "left";
    }
    ctx.restore();
  }

  function drawBlock(ctx, el) {
    var styles = {
      heading: { bg: "transparent", border: "transparent", weight: "700" },
      paragraph: { bg: "transparent", border: "transparent", weight: "400" },
      example: { bg: "#eff6ff", border: "#2563eb", weight: "400" },
      question: { bg: "#fffbeb", border: "#d97706", weight: "400" },
    };
    var style = styles[el.blockKind] || styles.paragraph;
    ctx.save();
    if (style.bg !== "transparent") {
      ctx.fillStyle = style.bg;
      ctx.fillRect(el.x, el.y, el.width, el.height);
      ctx.strokeStyle = style.border;
      ctx.lineWidth = 2;
      ctx.strokeRect(el.x, el.y, el.width, el.height);
    }
    var size = el.fontSize || 28;
    ctx.fillStyle = el.stroke;
    ctx.textBaseline = "top";
    var lines = wrapText(ctx, el.text || "", el.width - 28, style.weight, size);
    ctx.font = style.weight + " " + size + "px system-ui, sans-serif";
    lines.forEach(function (line, i) {
      ctx.fillText(line, el.x + 14, el.y + 12 + i * size * 1.3);
    });
    if (el.blockKind === "question") {
      var answerY = el.y + 12 + lines.length * size * 1.3 + 10;
      ctx.font = "600 " + Math.max(16, size * 0.8) + "px system-ui, sans-serif";
      if (el.revealed) {
        ctx.fillStyle = "#16a34a";
        wrapText(ctx, "Answer: " + (el.answer || ""), el.width - 28, "600", size * 0.8)
          .forEach(function (line, i) {
            ctx.fillText(line, el.x + 14, answerY + i * size * 1.05);
          });
      } else {
        ctx.fillStyle = "#d97706";
        ctx.fillText("Click to reveal answer", el.x + 14, answerY);
      }
    }
    ctx.restore();
  }

  function wrapText(ctx, text, maxWidth, weight, size) {
    ctx.font = weight + " " + size + "px system-ui, sans-serif";
    var lines = [];
    String(text).split("\n").forEach(function (paragraph) {
      var words = paragraph.split(/\s+/).filter(Boolean);
      if (!words.length) { lines.push(""); return; }
      var line = words[0];
      for (var i = 1; i < words.length; i++) {
        var trial = line + " " + words[i];
        if (ctx.measureText(trial).width > maxWidth && line) {
          lines.push(line);
          line = words[i];
        } else {
          line = trial;
        }
      }
      lines.push(line);
    });
    return lines;
  }

  function drawCodeGraph(ctx, el) {
    ctx.save();
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(el.x, el.y, el.width, el.height);
    ctx.strokeStyle = el.stroke;
    ctx.lineWidth = el.strokeWidth;
    ctx.strokeRect(el.x, el.y, el.width, el.height);
    if (el.image) {
      var cached = imageCache[el.id];
      if (!cached || cached.src !== el.image) {
        var img = new Image();
        cached = { src: el.image, img: img, ready: false };
        imageCache[el.id] = cached;
        img.onload = function () { cached.ready = true; render(); };
        img.src = el.image;
      }
      if (cached.ready) {
        ctx.drawImage(cached.img, el.x + 4, el.y + 4, el.width - 8, el.height - 8);
      }
    } else {
      ctx.fillStyle = "#6b7280";
      ctx.font = "20px system-ui, sans-serif";
      ctx.fillText("Python code graph", el.x + 16, el.y + 36);
      ctx.font = "16px system-ui, sans-serif";
      ctx.fillText("Double-click to write code and run it.", el.x + 16, el.y + 64);
    }
    ctx.restore();
  }

  function drawImageElement(ctx, el) {
    ctx.save();
    ctx.fillStyle = "#f3f4f6";
    ctx.fillRect(el.x, el.y, el.width, el.height);
    var cached = imageCache[el.id];
    if (!cached || cached.src !== el.image) {
      var img = new Image();
      cached = { src: el.image, img: img, ready: false };
      imageCache[el.id] = cached;
      img.onload = function () { cached.ready = true; render(); };
      img.src = el.image;
    }
    if (cached.ready) {
      ctx.drawImage(cached.img, el.x, el.y, el.width, el.height);
    } else {
      ctx.fillStyle = "#6b7280";
      ctx.font = "18px system-ui, sans-serif";
      ctx.fillText(el.alt || "Image", el.x + 14, el.y + 30);
    }
    ctx.strokeStyle = el.stroke;
    ctx.lineWidth = el.strokeWidth;
    ctx.strokeRect(el.x, el.y, el.width, el.height);
    ctx.restore();
  }

  function drawElement(ctx, el) {
    ctx.save();
    ctx.globalAlpha = el.opacity == null ? 1 : el.opacity;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    var c = G.centre(el);
    ctx.translate(c.x, c.y);
    ctx.rotate(el.angle || 0);
    ctx.translate(-c.x, -c.y);

    if (el.type === "rectangle" || el.type === "ellipse" || el.type === "diamond") {
      if (sketchy && el.type !== "ellipse") {
        var rand = seededRandom(Math.abs(el.id) * 7919 + 13);
        if (el.fill !== "transparent") {
          drawShapePath(ctx, el);
          ctx.fillStyle = el.fill;
          ctx.fill();
        }
        ctx.strokeStyle = el.stroke;
        ctx.lineWidth = el.strokeWidth;
        var pts = el.type === "rectangle"
          ? [[el.x, el.y], [el.x + el.width, el.y], [el.x + el.width, el.y + el.height], [el.x, el.y + el.height]]
          : [[el.x + el.width / 2, el.y], [el.x + el.width, el.y + el.height / 2],
             [el.x + el.width / 2, el.y + el.height], [el.x, el.y + el.height / 2]];
        for (var pass = 0; pass < 2; pass++) {
          for (var i = 0; i < pts.length; i++) {
            var a = pts[i];
            var b = pts[(i + 1) % pts.length];
            sketchyLine(ctx, a[0], a[1], b[0], b[1], rand);
          }
        }
      } else {
        drawShapePath(ctx, el);
        fillAndStroke(ctx, el);
      }
    } else if (el.type === "line" || el.type === "arrow") {
      var abs = G.absolutePoints(el);
      ctx.strokeStyle = el.stroke;
      ctx.lineWidth = el.strokeWidth;
      ctx.beginPath();
      abs.forEach(function (p, i) {
        if (i === 0) ctx.moveTo(p.x, p.y); else ctx.lineTo(p.x, p.y);
      });
      ctx.stroke();
      if (el.type === "arrow" && abs.length >= 2) {
        var head = G.arrowHead(abs[abs.length - 1], abs[abs.length - 2],
          Math.max(14, el.strokeWidth * 6));
        ctx.beginPath();
        ctx.moveTo(head[0].x, head[0].y);
        ctx.lineTo(abs[abs.length - 1].x, abs[abs.length - 1].y);
        ctx.lineTo(head[1].x, head[1].y);
        ctx.stroke();
      }
    } else if (el.type === "freedraw") {
      drawFreedraw(ctx, el);
    } else if (el.type === "text") {
      ctx.fillStyle = el.stroke;
      ctx.font = "600 " + (el.fontSize || 28) + "px system-ui, sans-serif";
      ctx.textBaseline = "top";
      String(el.text || "").split("\n").forEach(function (line, i) {
        ctx.fillText(line, el.x, el.y + i * (el.fontSize || 28) * 1.25);
      });
    } else if (el.type === "stamp") {
      drawStamp(ctx, el);
    } else if (el.type === "frame") {
      ctx.strokeStyle = "#94a3b8";
      ctx.lineWidth = 2 / camera.zoom + 0.5;
      ctx.setLineDash([10, 7]);
      ctx.strokeRect(el.x, el.y, el.width, el.height);
      ctx.setLineDash([]);
      ctx.fillStyle = "#64748b";
      ctx.font = "600 20px system-ui, sans-serif";
      ctx.textBaseline = "bottom";
      ctx.fillText(el.title || "Page", el.x + 4, el.y - 8);
    } else if (el.type === "table") {
      drawTable(ctx, el);
    } else if (el.type === "chart") {
      drawChart(ctx, el);
    } else if (el.type === "block") {
      drawBlock(ctx, el);
    } else if (el.type === "codegraph") {
      drawCodeGraph(ctx, el);
    } else if (el.type === "image") {
      drawImageElement(ctx, el);
    }
    if (isLocked(el)) {
      var badge = Math.max(16, 18 / camera.zoom);
      var bx = el.x + el.width - badge - 3;
      var by = el.y + 3;
      ctx.save();
      ctx.fillStyle = "#dc2626";
      ctx.strokeStyle = "#ffffff";
      ctx.lineWidth = Math.max(1.5, 2 / camera.zoom);
      ctx.beginPath();
      ctx.arc(bx + badge / 2, by + badge / 2, badge / 2, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      ctx.strokeStyle = "#ffffff";
      ctx.lineWidth = Math.max(1.5, badge / 9);
      ctx.strokeRect(bx + badge * 0.28, by + badge * 0.45, badge * 0.44, badge * 0.36);
      ctx.beginPath();
      ctx.arc(bx + badge / 2, by + badge * 0.45, badge * 0.2, Math.PI, 0);
      ctx.stroke();
      ctx.restore();
    }
    ctx.restore();
  }

  function drawFreedraw(ctx, el) {
    var abs = G.absolutePoints(el);
    if (abs.length < 2) return;
    if (el.spray) {
      var rand = seededRandom(Math.abs(el.id) * 104729 + abs.length);
      ctx.fillStyle = el.stroke;
      abs.forEach(function (p, i) {
        var radius = (el.widths && el.widths[i]) || el.strokeWidth * 3;
        for (var d = 0; d < 14; d++) {
          var angle = rand() * Math.PI * 2;
          var dist = Math.sqrt(rand()) * radius;
          ctx.globalAlpha = (el.opacity || 1) * 0.5;
          ctx.beginPath();
          ctx.arc(p.x + Math.cos(angle) * dist, p.y + Math.sin(angle) * dist, 1.4, 0, Math.PI * 2);
          ctx.fill();
        }
      });
      ctx.globalAlpha = el.opacity == null ? 1 : el.opacity;
      return;
    }
    for (var i = 0; i < abs.length - 1; i++) {
      ctx.strokeStyle = (el.colours && el.colours[i]) || el.stroke;
      ctx.lineWidth = (el.widths && el.widths[i]) || el.strokeWidth;
      ctx.beginPath();
      ctx.moveTo(abs[i].x, abs[i].y);
      ctx.lineTo(abs[i + 1].x, abs[i + 1].y);
      ctx.stroke();
    }
  }

  var marquee = null;
  var bindingHighlight = null; // element id to highlight

  function render() {
    var dpr = Math.min(window.devicePixelRatio || 1, 2);
    var w = wrap.clientWidth;
    var h = wrap.clientHeight;
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    }
    var ctx = canvas.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = background;
    ctx.fillRect(0, 0, w, h);

    if (showGrid) {
      var step = 50;
      while (step * camera.zoom < 18) step *= 2;
      while (step * camera.zoom > 90) step /= 2;
      ctx.strokeStyle = document.documentElement.dataset.theme === "dark"
        ? "rgba(255,255,255,0.08)" : "rgba(15,23,42,0.08)";
      ctx.lineWidth = 1;
      var startX = Math.floor(camera.x / step) * step;
      var startY = Math.floor(camera.y / step) * step;
      ctx.beginPath();
      for (var gx = startX; gx < camera.x + w / camera.zoom; gx += step) {
        var sx = (gx - camera.x) * camera.zoom;
        ctx.moveTo(sx, 0);
        ctx.lineTo(sx, h);
      }
      for (var gy = startY; gy < camera.y + h / camera.zoom; gy += step) {
        var sy = (gy - camera.y) * camera.zoom;
        ctx.moveTo(0, sy);
        ctx.lineTo(w, sy);
      }
      ctx.stroke();
    }

    ctx.save();
    ctx.scale(camera.zoom, camera.zoom);
    ctx.translate(-camera.x, -camera.y);
    var ordered = sortedElements();
    ordered.filter(function (el) { return el.type === "frame"; })
      .forEach(function (el) { drawElement(ctx, el); });
    ordered.filter(function (el) { return el.type !== "frame"; })
      .forEach(function (el) { drawElement(ctx, el); });
    Object.keys(previews).forEach(function (key) { drawElement(ctx, previews[key]); });
    if (bindingHighlight != null && elements.get(bindingHighlight)) {
      var target = elements.get(bindingHighlight);
      var b = G.bounds(target);
      ctx.strokeStyle = "#16a34a";
      ctx.lineWidth = 3 / camera.zoom;
      ctx.setLineDash([8 / camera.zoom, 6 / camera.zoom]);
      ctx.strokeRect(b.x - 6, b.y - 6, b.width + 12, b.height + 12);
      ctx.setLineDash([]);
    }
    drawLasers(ctx);
    drawCommentPins(ctx);
    ctx.restore();

    drawSelection(ctx);
    if (marquee) {
      ctx.strokeStyle = "#2563eb";
      ctx.fillStyle = "rgba(37,99,235,0.10)";
      var mx = Math.min(marquee.x1, marquee.x2);
      var my = Math.min(marquee.y1, marquee.y2);
      var mw = Math.abs(marquee.x2 - marquee.x1);
      var mh = Math.abs(marquee.y2 - marquee.y1);
      ctx.fillRect(mx, my, mw, mh);
      ctx.strokeRect(mx, my, mw, mh);
    }
    positionCursors();
    updateLockButton();
    drawMinimap();
  }

  var minimapTransform = null;
  function drawMinimap() {
    var minimap = document.getElementById("minimap");
    if (!minimap) return;
    var ctx = minimap.getContext("2d");
    var viewport = {
      x: camera.x, y: camera.y,
      width: wrap.clientWidth / camera.zoom,
      height: wrap.clientHeight / camera.zoom,
    };
    var content = G.sceneBounds(sortedElements());
    minimapTransform = G.minimapTransform(
      content, viewport, minimap.width, minimap.height, 10
    );
    ctx.clearRect(0, 0, minimap.width, minimap.height);
    ctx.fillStyle = background;
    ctx.fillRect(0, 0, minimap.width, minimap.height);
    sortedElements().forEach(function (el) {
      var b = G.bounds(el);
      var topLeft = G.worldToMinimap(minimapTransform, b);
      var w = Math.max(2, b.width * minimapTransform.scale);
      var h = Math.max(2, b.height * minimapTransform.scale);
      ctx.fillStyle = el.type === "frame"
        ? "rgba(100,116,139,0.18)"
        : (el.fill && el.fill !== "transparent" ? el.fill : el.stroke);
      ctx.strokeStyle = el.stroke;
      ctx.globalAlpha = el.opacity == null ? 1 : Math.max(0.35, el.opacity);
      ctx.fillRect(topLeft.x, topLeft.y, w, h);
      ctx.strokeRect(topLeft.x, topLeft.y, w, h);
      ctx.globalAlpha = 1;
    });
    var viewTopLeft = G.worldToMinimap(minimapTransform, viewport);
    ctx.strokeStyle = "#2563eb";
    ctx.lineWidth = 2;
    ctx.strokeRect(
      viewTopLeft.x, viewTopLeft.y,
      viewport.width * minimapTransform.scale,
      viewport.height * minimapTransform.scale
    );
  }

  function jumpFromMinimap(event) {
    var minimap = document.getElementById("minimap");
    if (!minimap || !minimapTransform) return;
    var rect = minimap.getBoundingClientRect();
    var point = {
      x: (event.clientX - rect.left) * minimap.width / rect.width,
      y: (event.clientY - rect.top) * minimap.height / rect.height,
    };
    var world = G.minimapToWorld(minimapTransform, point);
    breakFollow();
    camera.x = world.x - wrap.clientWidth / camera.zoom / 2;
    camera.y = world.y - wrap.clientHeight / camera.zoom / 2;
    onCameraChanged();
    render();
  }

  function drawLasers(ctx) {
    var now = Date.now();
    function trail(points, colour, presentingFlag) {
      var fresh = points.filter(function (p) { return now - p.t < 900; });
      if (!fresh.length) return;
      ctx.save();
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      for (var i = 1; i < fresh.length; i++) {
        var age = (now - fresh[i].t) / 900;
        ctx.strokeStyle = colour;
        ctx.globalAlpha = Math.max(0, 0.75 * (1 - age));
        ctx.lineWidth = (presentingFlag ? 5 : 4) / camera.zoom + 1.5;
        ctx.beginPath();
        ctx.moveTo(fresh[i - 1].x, fresh[i - 1].y);
        ctx.lineTo(fresh[i].x, fresh[i].y);
        ctx.stroke();
      }
      var head = fresh[fresh.length - 1];
      ctx.globalAlpha = 1;
      ctx.fillStyle = colour;
      ctx.shadowColor = colour;
      ctx.shadowBlur = 14;
      ctx.beginPath();
      ctx.arc(head.x, head.y, (presentingFlag ? 8 : 6) / camera.zoom + 2, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }
    Object.keys(lasers).forEach(function (username) {
      trail(lasers[username].points, lasers[username].colour, lasers[username].presenting);
    });
    if (ownLaser.length) trail(ownLaser, myColour, presenting);
  }

  function selectionBounds() {
    var chosen = Array.from(selection)
      .map(function (id) { return elements.get(id); })
      .filter(Boolean);
    return G.sceneBounds(chosen);
  }

  function handlePositions() {
    // Screen-space handles for the current selection.
    var chosen = Array.from(selection)
      .map(function (id) { return elements.get(id); })
      .filter(Boolean);
    if (!chosen.length) return null;
    if (chosen.length === 1) {
      var el = chosen[0];
      var pts = G.corners(el).map(worldToScreen);
      var topMid = { x: (pts[0].x + pts[1].x) / 2, y: (pts[0].y + pts[1].y) / 2 };
      var centreScreen = worldToScreen(G.centre(el));
      var dx = topMid.x - centreScreen.x;
      var dy = topMid.y - centreScreen.y;
      var len = Math.hypot(dx, dy) || 1;
      var rotate = {
        x: topMid.x + (dx / len) * 34,
        y: topMid.y + (dy / len) * 34,
      };
      return { corners: pts, rotate: rotate, centre: centreScreen, single: el };
    }
    var b = selectionBounds();
    var corners = [
      { x: b.x, y: b.y }, { x: b.x + b.width, y: b.y },
      { x: b.x + b.width, y: b.y + b.height }, { x: b.x, y: b.y + b.height },
    ].map(worldToScreen);
    var top = { x: (corners[0].x + corners[1].x) / 2, y: corners[0].y };
    return {
      corners: corners,
      rotate: { x: top.x, y: top.y - 34 },
      centre: worldToScreen({ x: b.x + b.width / 2, y: b.y + b.height / 2 }),
      bounds: b,
    };
  }

  function drawSelection(ctx) {
    if (!selection.size) return;
    var handles = handlePositions();
    if (!handles) return;
    ctx.save();
    ctx.strokeStyle = selectedElements().some(isLocked) ? "#dc2626" : "#2563eb";
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    handles.corners.forEach(function (p, i) {
      if (i === 0) ctx.moveTo(p.x, p.y); else ctx.lineTo(p.x, p.y);
    });
    ctx.closePath();
    ctx.stroke();
    // Rotate handle stem + knob.
    var topMid = {
      x: (handles.corners[0].x + handles.corners[1].x) / 2,
      y: (handles.corners[0].y + handles.corners[1].y) / 2,
    };
    ctx.beginPath();
    ctx.moveTo(topMid.x, topMid.y);
    ctx.lineTo(handles.rotate.x, handles.rotate.y);
    ctx.stroke();
    ctx.fillStyle = "#ffffff";
    ctx.beginPath();
    ctx.arc(handles.rotate.x, handles.rotate.y, 7, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    handles.corners.forEach(function (p) {
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(p.x - 5, p.y - 5, 10, 10);
      ctx.strokeRect(p.x - 5, p.y - 5, 10, 10);
    });
    // Arrow endpoint handles for a single selected arrow.
    if (handles.single && handles.single.type === "arrow") {
      G.absolutePoints(handles.single).forEach(function (p, i, arr) {
        if (i !== 0 && i !== arr.length - 1) return;
        var s = worldToScreen(p);
        ctx.fillStyle = "#16a34a";
        ctx.beginPath();
        ctx.arc(s.x, s.y, 7, 0, Math.PI * 2);
        ctx.fill();
        ctx.strokeStyle = "#ffffff";
        ctx.stroke();
      });
    }
    ctx.restore();
  }

  // ---------- operations + history ----------
  function send(payload) {
    if (socket && socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify(payload));
    }
  }

  function recordHistory(patches) {
    // patches: [{id, before, after}] data clones or null.
    history = history.slice(0, historyIndex + 1);
    history.push(patches);
    if (history.length > 100) history.shift();
    historyIndex = history.length - 1;
  }

  function applyPatch(patch, direction) {
    var target = direction === "undo" ? patch.before : patch.after;
    var current = elements.get(patch.id);
    if (isLocked(current)) {
      var currentData = elementData(current);
      var targetData = target ? clone(target) : null;
      if (targetData) delete targetData.lockedBy;
      currentData.locked = false;
      delete currentData.lockedBy;
      var unlockOnly = target && !target.locked &&
        JSON.stringify(currentData) === JSON.stringify(targetData);
      if (!unlockOnly || !canUnlock(current)) {
        setStatus("A locked element was left unchanged.", "status-down");
        return;
      }
    }
    if (target === null) {
      send({ type: "element_delete", id: patch.id });
      elements.delete(patch.id);
      selection.delete(patch.id);
    } else if (direction === "undo" && patch.before !== null && patch.after === null) {
      send({ type: "element_restore", id: patch.id });
    } else if (direction === "redo" && patch.before === null && patch.after !== null) {
      send({ type: "element_restore", id: patch.id });
    } else {
      var existing = elements.get(patch.id);
      if (existing) {
        Object.assign(existing, clone(target));
        send({ type: "element_update", id: patch.id, element: elementData(existing), z: existing.z });
      }
    }
  }

  function undo() {
    if (historyIndex < 0) return;
    var patches = history[historyIndex];
    historyIndex -= 1;
    patches.slice().reverse().forEach(function (patch) { applyPatch(patch, "undo"); });
    refreshBoundArrows();
    render();
  }
  function redo() {
    if (historyIndex >= history.length - 1) return;
    historyIndex += 1;
    history[historyIndex].forEach(function (patch) { applyPatch(patch, "redo"); });
    refreshBoundArrows();
    render();
  }

  function createElement(data, record) {
    var tempId = tempIdCounter--;
    var el = Object.assign(clone(data), { id: tempId, version: 0, z: nextZ() });
    elements.set(tempId, el);
    var clientId = nextClientId();
    pendingCreates[clientId] = tempId;
    send({ type: "element_create", element: elementData(el), client_id: clientId });
    if (record !== false) {
      // History entry is completed when the server id arrives.
      pendingHistory[clientId] = true;
    }
    render();
    return el;
  }
  var pendingCreates = {};
  var pendingHistory = {};

  function nextZ() {
    var max = 0;
    elements.forEach(function (el) { max = Math.max(max, el.z || 0); });
    return max + 1;
  }

  var updateTimers = {};
  function sendUpdate(el, immediate, allowLocked) {
    if (el.id < 0) return; // not saved yet
    if (isLocked(el) && !allowLocked) return;
    var fire = function () {
      send({ type: "element_update", id: el.id, element: elementData(el), z: el.z });
    };
    if (immediate) {
      clearTimeout(updateTimers[el.id]);
      fire();
    } else if (!updateTimers[el.id]) {
      updateTimers[el.id] = setTimeout(function () {
        delete updateTimers[el.id];
        fire();
      }, 60);
    }
  }

  function deleteElements(ids, record) {
    var patches = [];
    ids.forEach(function (id) {
      var el = elements.get(id);
      if (!el || id < 0 || isLocked(el)) return;
      patches.push({ id: id, before: elementData(el), after: null });
      elements.delete(id);
      selection.delete(id);
      send({ type: "element_delete", id: id });
    });
    if (record !== false && patches.length) recordHistory(patches);
    // Arrows bound to deleted shapes become unbound.
    refreshBoundArrows(true);
    render();
  }

  /*
   * After shapes move/rotate/resize/delete, recompute every bound
   * arrow endpoint. Changed arrows are updated locally and sent.
   */
  function refreshBoundArrows(sendChanges) {
    var byId = elementsById();
    elements.forEach(function (el) {
      if (el.type !== "arrow" || isLocked(el)) return;
      if (G.updateArrowBindings(el, byId) && sendChanges) {
        sendUpdate(el, false);
      }
    });
  }

  // ---------- socket ----------
  function setStatus(text, cls) {
    statusEl.textContent = text;
    statusEl.className = "status " + cls;
  }

  function connect() {
    var scheme = window.location.protocol === "https:" ? "wss" : "ws";
    socket = new WebSocket(
      scheme + "://" + window.location.host + "/ws/board/" + config.boardId + "/"
    );
    socket.onopen = function () {
      if (everConnected) {
        window.location.reload();
        return;
      }
      everConnected = true;
      reconnectDelay = 1000;
      setStatus("Live", "status-live");
    };
    socket.onmessage = function (event) {
      var message = JSON.parse(event.data);
      if (message.type === "ready") {
        myColour = message.colour || myColour;
        renderPresence(message.presence || []);
        setPresenter(message.presenter);
      } else if (message.type === "comment_created") {
        var incoming = message.comment;
        if (incoming.parent_id) {
          var thread = comments.get(incoming.thread_id);
          if (thread && !thread.replies.some(function (r) { return r.id === incoming.id; })) {
            thread.replies.push(incoming);
          }
        } else {
          comments.set(incoming.id, incoming);
          selectedCommentId = incoming.id;
          pendingCommentPoint = null;
          document.getElementById("new-comment-form").hidden = true;
          document.getElementById("new-comment-body").value = "";
        }
        renderComments();
        render();
      } else if (message.type === "comment_updated") {
        comments.set(message.comment.id, message.comment);
        renderComments();
        render();
      } else if (message.type === "comment_deleted") {
        if (message.id === message.thread_id) {
          comments.delete(message.thread_id);
          if (selectedCommentId === message.thread_id) selectedCommentId = null;
        } else {
          var ownerThread = comments.get(message.thread_id);
          if (ownerThread) {
            ownerThread.replies = ownerThread.replies.filter(function (r) {
              return r.id !== message.id;
            });
          }
        }
        renderComments();
        render();
      } else if (message.type === "presence") {
        renderPresence(message.presence || []);
      } else if (message.type === "presenter") {
        setPresenter(message.presenter);
      } else if (message.type === "camera") {
        if (following && presenter && message.username === presenter.username) {
          camera = message.camera;
          updateZoomLabel();
          render();
        }
      } else if (message.type === "element_created") {
        var el = message.element;
        var tempId = pendingCreates[message.client_id];
        if (tempId !== undefined) {
          delete pendingCreates[message.client_id];
          var wasSelected = selection.has(tempId);
          elements.delete(tempId);
          selection.delete(tempId);
          elements.set(el.id, el);
          if (wasSelected) selection.add(el.id);
          if (pendingHistory[message.client_id]) {
            delete pendingHistory[message.client_id];
            recordHistory([{ id: el.id, before: null, after: elementData(el) }]);
          }
          if (importIdMap && importIdMap.pending[message.client_id]) {
            importIdMap.map[importIdMap.pending[message.client_id]] = el.id;
            delete importIdMap.pending[message.client_id];
            maybeFinishImport();
          }
          pendingRemaps.slice().forEach(function (batch) {
            if (batch.pending[message.client_id] !== undefined) {
              batch.map[batch.pending[message.client_id]] = el.id;
              delete batch.pending[message.client_id];
              batch.referenceIds = batch.referenceIds.map(function (id) {
                return id === tempId ? el.id : id;
              });
              maybeFinishRemap(batch);
            }
          });
        } else {
          elements.set(el.id, el);
        }
        refreshBoundArrows(false);
        renderFrames();
        render();
      } else if (message.type === "element_updated") {
        var updated = message.element;
        var existing = elements.get(updated.id);
        if (!existing || updated.version >= existing.version) {
          elements.set(updated.id, updated);
        }
        refreshBoundArrows(false);
        renderFrames();
        render();
      } else if (message.type === "element_deleted") {
        elements.delete(message.element_id);
        selection.delete(message.element_id);
        refreshBoundArrows(false);
        renderFrames();
        render();
      } else if (message.type === "board_cleared") {
        var deletedIds = message.deleted_ids || [];
        var before = sortedElements()
          .filter(function (el) { return deletedIds.indexOf(el.id) !== -1; })
          .map(function (el) {
            return { id: el.id, before: elementData(el), after: null };
          });
        deletedIds.forEach(function (id) {
          elements.delete(id);
          selection.delete(id);
        });
        if (sortedElements().some(isLocked)) {
          setStatus("Board cleared. Locked elements stayed.", "status-live");
        }
        if (config.isOwner) recordHistory(before);
        renderFrames();
        render();
      } else if (message.type === "background") {
        background = message.background;
        document.getElementById("bg-picker").value = background;
        render();
      } else if (message.type === "stroke_chunk") {
        var preview = previews[message.client_id];
        if (!preview) {
          preview = {
            id: -999999, type: "freedraw", x: 0, y: 0, width: 0, height: 0,
            angle: 0, stroke: message.colour, fill: "transparent",
            strokeWidth: message.width, opacity: message.opacity,
            points: [], widths: message.widths ? [] : null,
          };
          previews[message.client_id] = preview;
        }
        preview.points = preview.points.concat(message.points);
        if (message.widths && preview.widths) {
          preview.widths = preview.widths.concat(message.widths);
        }
        render();
      } else if (message.type === "cursor") {
        showCursor(message);
      } else if (message.type === "laser") {
        if (message.off) {
          delete lasers[message.username];
        } else {
          var laser = lasers[message.username] || {
            points: [], colour: message.colour, presenting: message.presenting,
          };
          laser.colour = message.colour;
          laser.presenting = message.presenting;
          laser.points.push({ x: message.x, y: message.y, t: Date.now() });
          lasers[message.username] = laser;
        }
        render();
      } else if (message.type === "error") {
        setStatus(message.message, "status-down");
        setTimeout(function () { setStatus("Live", "status-live"); }, 3500);
      }
    };
    socket.onclose = function () {
      setStatus("Disconnected - reconnecting...", "status-down");
      setTimeout(connect, reconnectDelay);
      reconnectDelay = Math.min(reconnectDelay * 2, 15000);
    };
  }

  function renderPresence(presence) {
    presenceEl.innerHTML = "";
    presence.forEach(function (person) {
      var li = document.createElement("li");
      var dot = document.createElement("span");
      dot.className = "presence-dot";
      dot.style.background = person.colour;
      li.appendChild(dot);
      li.appendChild(document.createTextNode(
        person.username === config.username ? person.username + " (you)" : person.username
      ));
      if (person.presenting) {
        var badge = document.createElement("span");
        badge.className = "presenter-badge";
        badge.textContent = "Presenting";
        li.appendChild(badge);
      }
      presenceEl.appendChild(li);
    });
  }

  // ---------- comments ----------
  function commentPinAt(world) {
    var radius = 18 / camera.zoom;
    var found = null;
    comments.forEach(function (thread) {
      if (Math.hypot(world.x - thread.x, world.y - thread.y) <= radius) {
        found = thread;
      }
    });
    return found;
  }

  function drawCommentPins(ctx, pinRadius) {
    var radius = pinRadius || 15 / camera.zoom;
    comments.forEach(function (thread) {
      var count = 1 + (thread.replies || []).length;
      ctx.save();
      ctx.beginPath();
      ctx.arc(thread.x, thread.y, radius, 0, Math.PI * 2);
      ctx.fillStyle = thread.resolved ? "#6b7280" : "#2563eb";
      if (thread.id === selectedCommentId) ctx.fillStyle = "#d97706";
      ctx.fill();
      ctx.lineWidth = radius / 7;
      ctx.strokeStyle = "#ffffff";
      ctx.stroke();
      ctx.fillStyle = "#ffffff";
      ctx.font = "bold " + radius + "px system-ui, sans-serif";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(thread.resolved ? "\u2713" : String(count), thread.x, thread.y);
      ctx.restore();
    });
    if (pendingCommentPoint) {
      ctx.save();
      ctx.beginPath();
      ctx.arc(pendingCommentPoint.x, pendingCommentPoint.y, radius, 0, Math.PI * 2);
      ctx.fillStyle = "rgba(37,99,235,0.45)";
      ctx.fill();
      ctx.restore();
    }
  }

  function canResolveThread(thread) {
    return config.isOwner || config.canDraw || thread.author === config.username;
  }

  function selectComment(threadId, scroll) {
    selectedCommentId = threadId;
    renderComments();
    if (scroll) {
      var node = document.querySelector(
        '.comment-thread[data-thread-id="' + threadId + '"]'
      );
      if (node) node.scrollIntoView({ block: "nearest" });
    }
    render();
  }

  function commentNode(comment, isReply) {
    var wrapNode = document.createElement("div");
    if (isReply) wrapNode.className = "comment-reply";
    var head = document.createElement("div");
    head.className = "comment-head";
    var author = document.createElement("span");
    author.className = "comment-author";
    author.textContent = comment.author;
    head.appendChild(author);
    var body = document.createElement("p");
    body.className = "comment-body";
    body.textContent = comment.body;
    wrapNode.appendChild(head);
    wrapNode.appendChild(body);
    if (comment.author === config.username || config.isOwner) {
      var del = document.createElement("button");
      del.type = "button";
      del.className = "btn btn-small";
      del.textContent = "Delete";
      del.addEventListener("click", function (event) {
        event.stopPropagation();
        send({ type: "comment_delete", id: comment.id });
      });
      wrapNode.appendChild(del);
    }
    return wrapNode;
  }

  function renderComments() {
    var list = document.getElementById("comment-list");
    if (!list) return;
    list.innerHTML = "";
    var threads = Array.from(comments.values()).sort(function (a, b) {
      if (a.resolved !== b.resolved) return a.resolved ? 1 : -1;
      return a.created_at < b.created_at ? -1 : 1;
    });
    if (!threads.length) {
      var empty = document.createElement("p");
      empty.className = "muted hint";
      empty.textContent = "No comments yet.";
      list.appendChild(empty);
      return;
    }
    threads.forEach(function (thread) {
      var node = document.createElement("div");
      node.className = "comment-thread" +
        (thread.resolved ? " resolved" : "") +
        (thread.id === selectedCommentId ? " selected" : "");
      node.dataset.threadId = thread.id;
      node.addEventListener("click", function () {
        selectedCommentId = thread.id;
        renderComments();
        render();
      });
      node.appendChild(commentNode(thread, false));
      (thread.replies || []).forEach(function (reply) {
        node.appendChild(commentNode(reply, true));
      });
      var actions = document.createElement("div");
      actions.className = "comment-actions";
      if (canResolveThread(thread)) {
        var resolve = document.createElement("button");
        resolve.type = "button";
        resolve.className = "btn btn-small";
        resolve.textContent = thread.resolved ? "Reopen" : "Resolve";
        resolve.addEventListener("click", function (event) {
          event.stopPropagation();
          send({
            type: "comment_resolve",
            thread_id: thread.id,
            resolved: !thread.resolved,
          });
        });
        actions.appendChild(resolve);
      }
      var jump = document.createElement("button");
      jump.type = "button";
      jump.className = "btn btn-small";
      jump.textContent = "Show pin";
      jump.addEventListener("click", function (event) {
        event.stopPropagation();
        breakFollow();
        camera.x = thread.x - wrap.clientWidth / camera.zoom / 2;
        camera.y = thread.y - wrap.clientHeight / camera.zoom / 2;
        onCameraChanged();
        render();
      });
      actions.appendChild(jump);
      node.appendChild(actions);
      var form = document.createElement("form");
      form.className = "reply-form";
      var input = document.createElement("input");
      input.type = "text";
      input.maxLength = 1000;
      input.placeholder = "Reply";
      var submit = document.createElement("button");
      submit.type = "submit";
      submit.className = "btn btn-small";
      submit.textContent = "Reply";
      form.appendChild(input);
      form.appendChild(submit);
      form.addEventListener("click", function (event) { event.stopPropagation(); });
      form.addEventListener("submit", function (event) {
        event.preventDefault();
        var body = input.value.trim();
        if (!body) return;
        send({ type: "comment_reply", thread_id: thread.id, body: body });
        input.value = "";
      });
      node.appendChild(form);
      list.appendChild(node);
    });
  }

  document.getElementById("new-comment-form").addEventListener("submit", function (event) {
    event.preventDefault();
    var body = document.getElementById("new-comment-body").value.trim();
    if (!body || !pendingCommentPoint) return;
    send({
      type: "comment_create",
      x: pendingCommentPoint.x,
      y: pendingCommentPoint.y,
      body: body,
    });
  });
  document.getElementById("new-comment-cancel").addEventListener("click", function () {
    pendingCommentPoint = null;
    document.getElementById("new-comment-form").hidden = true;
    document.getElementById("new-comment-body").value = "";
    render();
  });

  // ---------- presenter ----------
  function setPresenter(next) {
    presenter = next;
    presenting = Boolean(presenter && presenter.username === config.username);
    var bar = document.getElementById("presenter-bar");
    var label = document.getElementById("presenter-label");
    var followBtn = document.getElementById("follow-btn");
    var followingLabel = document.getElementById("following-label");
    var presentBtn = document.getElementById("present-btn");
    if (presentBtn) presentBtn.textContent = presenting ? "Stop presenting" : "Present";
    if (!presenter) {
      bar.hidden = true;
      following = false;
      return;
    }
    bar.hidden = false;
    label.textContent = presenting
      ? "You are presenting. PageDown / PageUp steps through frames."
      : presenter.username + " is presenting.";
    followBtn.hidden = presenting || following;
    followingLabel.hidden = !following;
    document.getElementById("frame-prev").hidden = !presenting;
    document.getElementById("frame-next").hidden = !presenting;
  }

  function breakFollow() {
    if (!following) return;
    following = false;
    setPresenter(presenter);
  }

  function framesInOrder() {
    return sortedElements().filter(function (el) { return el.type === "frame"; });
  }

  function renderFrames() {
    var list = document.getElementById("frames-list");
    list.innerHTML = "";
    framesInOrder().forEach(function (frame, index) {
      var li = document.createElement("li");
      if (index === frameIndex) li.className = "is-current";
      var button = document.createElement("button");
      button.type = "button";
      button.textContent = frame.title || "Page " + (index + 1);
      button.addEventListener("click", function () { goToFrame(index); });
      li.appendChild(button);
      list.appendChild(li);
    });
    if (!framesInOrder().length) {
      var empty = document.createElement("li");
      empty.className = "muted";
      empty.textContent = "No frames yet.";
      list.appendChild(empty);
    }
  }

  function goToFrame(index) {
    var frames = framesInOrder();
    if (!frames.length) return;
    frameIndex = Math.max(0, Math.min(frames.length - 1, index));
    var frame = frames[frameIndex];
    var bounds = G.bounds(frame);
    var w = wrap.clientWidth;
    var h = wrap.clientHeight;
    var zoom = Math.max(0.05, Math.min(2,
      Math.min((w - 80) / Math.max(bounds.width, 1), (h - 80) / Math.max(bounds.height, 1))));
    animateCameraTo({
      x: bounds.x + bounds.width / 2 - w / zoom / 2,
      y: bounds.y + bounds.height / 2 - h / zoom / 2,
      zoom: zoom,
    });
    renderFrames();
  }

  // ---------- remote cursors ----------
  var cursorEls = {};
  var cursorData = {};
  var cursorTimers = {};
  function showCursor(message) {
    cursorData[message.username] = message;
    var el = cursorEls[message.username];
    if (!el) {
      el = document.createElement("div");
      el.className = "remote-cursor";
      var dot = document.createElement("span");
      dot.className = "dot";
      var name = document.createElement("span");
      name.className = "name";
      el.appendChild(dot);
      el.appendChild(name);
      cursorLayer.appendChild(el);
      cursorEls[message.username] = el;
    }
    el.querySelector(".dot").style.background = message.colour;
    var nameEl = el.querySelector(".name");
    nameEl.style.background = message.colour;
    nameEl.textContent = message.username + (message.presenting ? " (presenting)" : "");
    el.style.display = "block";
    positionCursors();
    clearTimeout(cursorTimers[message.username]);
    cursorTimers[message.username] = setTimeout(function () {
      el.style.display = "none";
      delete cursorData[message.username];
    }, 5000);
  }
  function positionCursors() {
    Object.keys(cursorData).forEach(function (username) {
      var el = cursorEls[username];
      if (!el) return;
      var screen = worldToScreen(cursorData[username]);
      el.style.left = screen.x + "px";
      el.style.top = screen.y + "px";
    });
  }

  // ---------- input ----------
  var gesture = null;
  var activePointers = new Map();
  var pinch = null;

  function eventScreen(event) {
    var rect = canvas.getBoundingClientRect();
    return { x: event.clientX - rect.left, y: event.clientY - rect.top };
  }
  function eventWorld(event) {
    return screenToWorld(eventScreen(event));
  }

  function topElementAt(world, tolerance) {
    var ordered = sortedElements().reverse();
    for (var i = 0; i < ordered.length; i++) {
      var el = ordered[i];
      if (el.type === "frame") continue;
      if (G.hitTest(el, world, tolerance)) return el;
    }
    // Frames are selectable by their border/title area last.
    for (var j = 0; j < ordered.length; j++) {
      if (ordered[j].type === "frame" && G.hitTest(ordered[j], world, tolerance)) {
        return ordered[j];
      }
    }
    return null;
  }

  function shapeAt(world, excludeId) {
    var ordered = sortedElements().reverse();
    for (var i = 0; i < ordered.length; i++) {
      var el = ordered[i];
      if (el.id === excludeId || el.id < 0) continue;
      if (["rectangle", "ellipse", "diamond", "text", "codegraph", "table",
           "chart", "block", "stamp", "image"].indexOf(el.type) === -1) continue;
      if (G.hitTest(el, world, 6 / camera.zoom)) return el;
    }
    return null;
  }

  function defaultElement(type, x, y, width, height) {
    return {
      type: type, x: x, y: y, width: width, height: height, angle: 0,
      stroke: strokeColour, fill: fillColour,
      strokeWidth: Math.max(1, brushWidth / 2), opacity: opacity,
    };
  }

  function snapshotSelection() {
    var patches = [];
    selection.forEach(function (id) {
      var el = elements.get(id);
      if (el && id > 0) patches.push({ id: id, before: elementData(el), after: null });
    });
    return patches;
  }
  function finishHistory(patches) {
    patches.forEach(function (patch) {
      var el = elements.get(patch.id);
      patch.after = el ? elementData(el) : null;
    });
    var changed = patches.filter(function (patch) {
      return JSON.stringify(patch.before) !== JSON.stringify(patch.after);
    });
    if (changed.length) recordHistory(changed);
  }

  canvas.addEventListener("pointerdown", function (event) {
    canvas.setPointerCapture(event.pointerId);
    activePointers.set(event.pointerId, eventScreen(event));
    if (activePointers.size === 2) {
      var pts = Array.from(activePointers.values());
      pinch = {
        distance: Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y),
        centre: { x: (pts[0].x + pts[1].x) / 2, y: (pts[0].y + pts[1].y) / 2 },
        camera: { x: camera.x, y: camera.y, zoom: camera.zoom },
      };
      gesture = null;
      return;
    }
    var screen = eventScreen(event);
    var world = screenToWorld(screen);
    var panning = tool === "hand" || spaceDown || event.button === 1;
    if (panning) {
      gesture = { kind: "pan", startScreen: screen, startCamera: { x: camera.x, y: camera.y } };
      breakFollow();
      return;
    }
    if (!config.canDraw && tool !== "select" && tool !== "comment") return;

    if (tool === "comment") {
      var pin = commentPinAt(world);
      if (pin) {
        selectComment(pin.id, true);
      } else {
        pendingCommentPoint = world;
        document.getElementById("new-comment-form").hidden = false;
        document.getElementById("new-comment-body").focus();
        document.getElementById("comments-panel").scrollIntoView({ block: "nearest" });
      }
      gesture = { kind: "locked-select" };
      render();
      return;
    }
    if (tool === "laser") {
      gesture = { kind: "laser" };
      ownLaser = [{ x: world.x, y: world.y, t: Date.now() }];
      send({ type: "laser", x: world.x, y: world.y });
      render();
      return;
    }

    if (tool === "select") {
      startSelectionGesture(event, screen, world);
      return;
    }

    if (tool === "eraser") {
      gesture = { kind: "erase", erased: [] };
      eraseAt(world);
      return;
    }

    if (tool === "text") {
      placeText(world);
      return;
    }
    if (tool === "stamp") {
      var stampEl = createElement(Object.assign(
        defaultElement("stamp", world.x - 50, world.y - 50, 100, 100),
        { stamp: document.getElementById("stamp-select").value }
      ));
      selection = new Set([stampEl.id]);
      setTool("select");
      render();
      return;
    }
    if (tool === "codegraph") {
      var codeEl = createElement(Object.assign(
        defaultElement("codegraph", world.x - 260, world.y - 180, 520, 360),
        { code: CODE_TEMPLATES.line, image: "", fill: "transparent" }
      ));
      selection = new Set([codeEl.id]);
      setTool("select");
      openCodePanel(codeEl);
      render();
      return;
    }
    if (tool === "table") {
      var tableEl = createElement(Object.assign(
        defaultElement("table", world.x - 280, world.y - 150, 560, 300),
        {
          rows: 5, cols: 3, headerRow: true,
          cells: { A1: "Item", B1: "Value", A2: "Apples", B2: "12", A3: "Oranges", B3: "19", A4: "Total", B4: "=SUM(B2:B3)" },
        }
      ));
      selection = new Set([tableEl.id]);
      setTool("select");
      showTablePanel(tableEl);
      render();
      return;
    }
    if (tool === "frame") {
      gesture = { kind: "create-shape", shapeType: "frame", start: world };
      return;
    }
    if (["rectangle", "ellipse", "diamond"].indexOf(tool) !== -1) {
      gesture = { kind: "create-shape", shapeType: tool, start: world };
      return;
    }
    if (tool === "line" || tool === "arrow") {
      gesture = { kind: "create-line", shapeType: tool, start: world };
      return;
    }
    if (tool === "pen") {
      startFreedraw(world);
      return;
    }
  });

  function startFreedraw(world) {
    var widths = null;
    var colours = null;
    var width = brushWidth;
    var elOpacity = opacity;
    if (brush === "pencil") width = Math.max(1, brushWidth / 2);
    if (brush === "marker") { width = brushWidth * 4; elOpacity = Math.min(opacity, 0.4); }
    if (brush === "brush" || brush === "spray") widths = [width];
    if (brush === "rainbow") colours = [rainbowColour(0)];
    var data = Object.assign(defaultElement("freedraw", world.x, world.y, 0, 0), {
      points: [[0, 0]],
      strokeWidth: width,
      opacity: elOpacity,
    });
    if (widths) data.widths = widths;
    if (colours) data.colours = colours;
    if (brush === "spray") data.spray = true;
    var el = createElement(data, false);
    gesture = {
      kind: "freedraw",
      elementId: el.id,
      clientId: nextClientId(),
      points: [[world.x, world.y]],
      widths: widths,
      colours: colours,
      lastPoint: world,
      lastTime: performance.now(),
      sentCount: 0,
      chunkAt: 0,
      hue: 0,
    };
    selection.clear();
  }

  function rainbowColour(hue) {
    var h = ((hue % 360) + 360) % 360;
    var c = 0.85;
    var x = c * (1 - Math.abs(((h / 60) % 2) - 1));
    var rgb = h < 60 ? [c, x, 0] : h < 120 ? [x, c, 0] : h < 180 ? [0, c, x]
      : h < 240 ? [0, x, c] : h < 300 ? [x, 0, c] : [c, 0, x];
    return "#" + rgb.map(function (v) {
      return Math.round(v * 255).toString(16).padStart(2, "0");
    }).join("");
  }

  function eraseAt(world) {
    var el = topElementAt(world, 8 / camera.zoom);
    if (el && el.id > 0 && !isLocked(el) && gesture.erased.indexOf(el.id) === -1) {
      gesture.erased.push(el.id);
      el._erasing = true;
      render();
    }
  }

  function startSelectionGesture(event, screen, world) {
    var handles = handlePositions();
    if (handles && config.canDraw && !selectedElements().some(isLocked)) {
      if (Math.hypot(screen.x - handles.rotate.x, screen.y - handles.rotate.y) <= 12) {
        gesture = {
          kind: "rotate",
          centre: handles.centre,
          startAngle: Math.atan2(screen.y - handles.centre.y, screen.x - handles.centre.x),
          originals: snapshotSelectionData(),
          patches: snapshotSelection(),
        };
        return;
      }
      for (var i = 0; i < handles.corners.length; i++) {
        if (Math.hypot(screen.x - handles.corners[i].x, screen.y - handles.corners[i].y) <= 10) {
          gesture = {
            kind: "resize",
            corner: i,
            startWorld: world,
            originals: snapshotSelectionData(),
            patches: snapshotSelection(),
            bounds: selectionBounds(),
          };
          return;
        }
      }
      if (handles.single && handles.single.type === "arrow") {
        var pts = G.absolutePoints(handles.single);
        var ends = [0, pts.length - 1];
        for (var e = 0; e < ends.length; e++) {
          var s = worldToScreen(pts[ends[e]]);
          if (Math.hypot(screen.x - s.x, screen.y - s.y) <= 12) {
            gesture = {
              kind: "arrow-endpoint",
              elementId: handles.single.id,
              end: e === 0 ? "start" : "end",
              patches: snapshotSelection(),
            };
            return;
          }
        }
      }
    }

    var clickedPin = commentPinAt(world);
    if (clickedPin) {
      selectComment(clickedPin.id, true);
      gesture = { kind: "locked-select" };
      render();
      return;
    }
    var hit = topElementAt(world, 6 / camera.zoom);
    if (hit) {
      if (event.shiftKey) {
        if (selection.has(hit.id)) selection.delete(hit.id);
        else selection.add(hit.id);
        render();
        return;
      }
      if (!selection.has(hit.id)) selection = new Set([hit.id]);
      if (selectedElements().some(isLocked)) {
        gesture = { kind: "locked-select" };
        onSelectionChanged();
        render();
        return;
      }
      // Practice question: a plain click reveals/hides the answer.
      if (hit.type === "block" && hit.blockKind === "question" && config.canDraw) {
        gesture = { kind: "maybe-reveal", elementId: hit.id, startScreen: screen };
      } else {
        gesture = {
          kind: "move",
          startWorld: world,
          originals: snapshotSelectionData(),
          patches: snapshotSelection(),
          moved: false,
        };
      }
      onSelectionChanged();
      render();
      return;
    }
    if (!event.shiftKey) selection.clear();
    gesture = { kind: "marquee", startScreen: screen };
    marquee = { x1: screen.x, y1: screen.y, x2: screen.x, y2: screen.y };
    onSelectionChanged();
    render();
  }

  function snapshotSelectionData() {
    var map = {};
    selection.forEach(function (id) {
      var el = elements.get(id);
      if (el) map[id] = clone(el);
    });
    return map;
  }

  canvas.addEventListener("pointermove", function (event) {
    var screen = eventScreen(event);
    if (activePointers.has(event.pointerId)) {
      activePointers.set(event.pointerId, screen);
    }
    if (pinch && activePointers.size === 2) {
      var pts = Array.from(activePointers.values());
      var distance = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
      var centre = { x: (pts[0].x + pts[1].x) / 2, y: (pts[0].y + pts[1].y) / 2 };
      breakFollow();
      camera.zoom = Math.max(0.05, Math.min(8, pinch.camera.zoom * (distance / pinch.distance)));
      var worldAtCentre = {
        x: pinch.centre.x / pinch.camera.zoom + pinch.camera.x,
        y: pinch.centre.y / pinch.camera.zoom + pinch.camera.y,
      };
      camera.x = worldAtCentre.x - centre.x / camera.zoom;
      camera.y = worldAtCentre.y - centre.y / camera.zoom;
      updateZoomLabel();
      onCameraChanged();
      render();
      return;
    }

    var world = screenToWorld(screen);
    sendCursor(world);
    if (!gesture) return;

    if (gesture.kind === "pan") {
      camera.x = gesture.startCamera.x - (screen.x - gesture.startScreen.x) / camera.zoom;
      camera.y = gesture.startCamera.y - (screen.y - gesture.startScreen.y) / camera.zoom;
      onCameraChanged();
      render();
    } else if (gesture.kind === "laser") {
      ownLaser.push({ x: world.x, y: world.y, t: Date.now() });
      if (Date.now() - (gesture.sentAt || 0) > 30) {
        gesture.sentAt = Date.now();
        send({ type: "laser", x: world.x, y: world.y });
      }
      render();
    } else if (gesture.kind === "erase") {
      eraseAt(world);
    } else if (gesture.kind === "freedraw") {
      extendFreedraw(world);
    } else if (gesture.kind === "create-shape" || gesture.kind === "create-line") {
      updateCreatePreview(world);
    } else if (gesture.kind === "move" || gesture.kind === "maybe-reveal") {
      if (gesture.kind === "maybe-reveal") {
        if (Math.hypot(screen.x - gesture.startScreen.x, screen.y - gesture.startScreen.y) < 4) return;
        gesture = {
          kind: "move",
          startWorld: screenToWorld(gesture.startScreen),
          originals: snapshotSelectionData(),
          patches: snapshotSelection(),
          moved: false,
        };
      }
      moveSelection(world);
    } else if (gesture.kind === "resize") {
      resizeSelection(world);
    } else if (gesture.kind === "rotate") {
      rotateSelection(screen);
    } else if (gesture.kind === "arrow-endpoint") {
      dragArrowEndpoint(world);
    } else if (gesture.kind === "marquee") {
      marquee.x2 = screen.x;
      marquee.y2 = screen.y;
      render();
    }
  });

  var cursorSentAt = 0;
  function sendCursor(world) {
    if (Date.now() - cursorSentAt < 50) return;
    cursorSentAt = Date.now();
    send({ type: "cursor", x: world.x, y: world.y });
  }

  function extendFreedraw(world) {
    var el = elements.get(gesture.elementId);
    if (!el) return;
    var now = performance.now();
    var dist = Math.hypot(world.x - gesture.lastPoint.x, world.y - gesture.lastPoint.y);
    if (dist < 1.5 / camera.zoom && brush !== "spray") return;
    gesture.points.push([world.x, world.y]);
    if (gesture.widths) {
      var speed = dist / Math.max(1, now - gesture.lastTime);
      var width = brush === "spray"
        ? brushWidth * 4
        : Math.max(1, Math.min(brushWidth * 2.2, brushWidth * 2.2 - speed * 6));
      gesture.widths.push(Math.round(width * 10) / 10);
    }
    if (gesture.colours) {
      gesture.hue += 4;
      gesture.colours.push(rainbowColour(gesture.hue));
    }
    gesture.lastPoint = world;
    gesture.lastTime = now;
    el.points = gesture.points.map(function (p) { return [p[0] - el.x, p[1] - el.y]; });
    if (gesture.widths) el.widths = gesture.widths.slice();
    if (gesture.colours) el.colours = gesture.colours.slice();
    G.normalizePoints(el);
    // Stream new points so others see the stroke as it happens.
    if (Date.now() - gesture.chunkAt > 40) {
      gesture.chunkAt = Date.now();
      var fresh = gesture.points.slice(gesture.sentCount);
      var freshWidths = gesture.widths ? gesture.widths.slice(gesture.sentCount) : null;
      gesture.sentCount = gesture.points.length;
      send({
        type: "stroke_chunk",
        client_id: gesture.clientId,
        points: fresh,
        widths: freshWidths,
        colour: el.stroke,
        width: el.strokeWidth,
        opacity: el.opacity,
      });
    }
    render();
  }

  var createPreview = null;
  function updateCreatePreview(world) {
    var start = gesture.start;
    var x = Math.min(start.x, world.x);
    var y = Math.min(start.y, world.y);
    var w = Math.abs(world.x - start.x);
    var h = Math.abs(world.y - start.y);
    if (gesture.kind === "create-line") {
      var data = Object.assign(defaultElement(gesture.shapeType, x, y, w, h), {
        points: [[start.x - x, start.y - y], [world.x - x, world.y - y]],
        fill: "transparent",
      });
      if (gesture.shapeType === "arrow") {
        data.startBinding = bindingForPoint(start, null);
        data.endBinding = bindingForPoint(world, null);
        var target = shapeAt(world, null);
        bindingHighlight = target ? target.id : null;
      }
      createPreview = Object.assign(data, { id: -888888, version: 0, z: 1e9 });
    } else {
      var shapeData = defaultElement(gesture.shapeType, x, y, w, h);
      if (gesture.shapeType === "frame") {
        shapeData.title = "Page " + (framesInOrder().length + 1);
        shapeData.fill = "transparent";
      }
      createPreview = Object.assign(shapeData, { id: -888888, version: 0, z: 1e9 });
    }
    previews.__create = createPreview;
    render();
  }

  function bindingForPoint(world, excludeId) {
    var shape = shapeAt(world, excludeId);
    if (!shape) return null;
    var anchor = G.snapAnchor(G.anchorFromPoint(shape, world));
    return { elementId: shape.id, fx: anchor.fx, fy: anchor.fy };
  }

  function moveSelection(world) {
    var dx = world.x - gesture.startWorld.x;
    var dy = world.y - gesture.startWorld.y;
    if (Math.abs(dx) + Math.abs(dy) > 0.01) gesture.moved = true;
    Object.keys(gesture.originals).forEach(function (id) {
      var original = gesture.originals[id];
      var el = elements.get(Number(id));
      if (!el) return;
      el.x = original.x + dx;
      el.y = original.y + dy;
      if (el.type === "arrow" && selection.has(el.id)) {
        // Moving an arrow by hand unbinds it; endpoints stay free.
        el.startBinding = null;
        el.endBinding = null;
      }
      sendUpdate(el, false);
    });
    refreshBoundArrows(true);
    render();
  }

  function resizeSelection(world) {
    var originals = gesture.originals;
    var ids = Object.keys(originals);
    if (ids.length === 1) {
      var id = Number(ids[0]);
      var el = elements.get(id);
      var original = originals[id];
      if (!el) return;
      // Work in the element's unrotated frame so rotated resize is right.
      var local = G.toLocal(original, world);
      var corners = [
        { x: original.x, y: original.y },
        { x: original.x + original.width, y: original.y },
        { x: original.x + original.width, y: original.y + original.height },
        { x: original.x, y: original.y + original.height },
      ];
      var fixed = corners[(gesture.corner + 2) % 4];
      var newX = Math.min(fixed.x, local.x);
      var newY = Math.min(fixed.y, local.y);
      var newW = Math.max(8, Math.abs(local.x - fixed.x));
      var newH = Math.max(8, Math.abs(local.y - fixed.y));
      var scaleX = original.width ? newW / original.width : 1;
      var scaleY = original.height ? newH / original.height : 1;
      el.x = newX;
      el.y = newY;
      el.width = newW;
      el.height = newH;
      if (original.points) {
        el.points = original.points.map(function (p) {
          return [p[0] * scaleX, p[1] * scaleY];
        });
      }
      if (original.fontSize) {
        el.fontSize = Math.max(10, Math.min(120, original.fontSize * scaleY));
      }
      sendUpdate(el, false);
    } else {
      var bounds = gesture.bounds;
      var start = gesture.startWorld;
      var scale = Math.max(0.05,
        Math.hypot(world.x - bounds.x, world.y - bounds.y) /
        Math.max(1, Math.hypot(start.x - bounds.x, start.y - bounds.y)));
      ids.forEach(function (idKey) {
        var original = originals[idKey];
        var el = elements.get(Number(idKey));
        if (!el) return;
        el.x = bounds.x + (original.x - bounds.x) * scale;
        el.y = bounds.y + (original.y - bounds.y) * scale;
        el.width = original.width * scale;
        el.height = original.height * scale;
        if (original.points) {
          el.points = original.points.map(function (p) {
            return [p[0] * scale, p[1] * scale];
          });
        }
        if (original.fontSize) el.fontSize = original.fontSize * scale;
        sendUpdate(el, false);
      });
    }
    refreshBoundArrows(true);
    render();
  }

  function rotateSelection(screen) {
    var angle = Math.atan2(screen.y - gesture.centre.y, screen.x - gesture.centre.x);
    var delta = angle - gesture.startAngle;
    var groupCentre = screenToWorld(gesture.centre);
    Object.keys(gesture.originals).forEach(function (id) {
      var original = gesture.originals[id];
      var el = elements.get(Number(id));
      if (!el) return;
      var originalCentre = G.centre(original);
      var rotated = G.rotatePoint(originalCentre, groupCentre, delta);
      el.x = rotated.x - el.width / 2;
      el.y = rotated.y - el.height / 2;
      el.angle = (original.angle || 0) + delta;
      sendUpdate(el, false);
    });
    refreshBoundArrows(true);
    render();
  }

  function dragArrowEndpoint(world) {
    var arrow = elements.get(gesture.elementId);
    if (!arrow) return;
    var pts = G.absolutePoints(arrow);
    var index = gesture.end === "start" ? 0 : pts.length - 1;
    var target = shapeAt(world, arrow.id);
    bindingHighlight = target ? target.id : null;
    if (target) {
      var anchor = G.snapAnchor(G.anchorFromPoint(target, world));
      var binding = { elementId: target.id, fx: anchor.fx, fy: anchor.fy };
      if (gesture.end === "start") arrow.startBinding = binding;
      else arrow.endBinding = binding;
      pts[index] = G.bindingPoint(target, binding);
    } else {
      if (gesture.end === "start") arrow.startBinding = null;
      else arrow.endBinding = null;
      pts[index] = world;
    }
    var minX = Math.min.apply(null, pts.map(function (p) { return p.x; }));
    var minY = Math.min.apply(null, pts.map(function (p) { return p.y; }));
    var maxX = Math.max.apply(null, pts.map(function (p) { return p.x; }));
    var maxY = Math.max.apply(null, pts.map(function (p) { return p.y; }));
    arrow.x = minX;
    arrow.y = minY;
    arrow.width = maxX - minX;
    arrow.height = maxY - minY;
    arrow.points = pts.map(function (p) { return [p.x - minX, p.y - minY]; });
    sendUpdate(arrow, false);
    render();
  }

  function endGesture(event) {
    activePointers.delete(event.pointerId);
    if (pinch && activePointers.size < 2) pinch = null;
    if (!gesture) return;
    var finished = gesture;
    gesture = null;

    if (finished.kind === "laser") {
      send({ type: "laser", off: true });
      setTimeout(function () { ownLaser = []; render(); }, 900);
    } else if (finished.kind === "erase") {
      finished.erased.forEach(function (id) {
        var el = elements.get(id);
        if (el) delete el._erasing;
      });
      if (finished.erased.length) deleteElements(finished.erased);
      render();
    } else if (finished.kind === "freedraw") {
      var el = elements.get(finished.elementId);
      if (el) {
        // The element was created optimistically at stroke start;
        // send its final shape as an update and record history.
        sendUpdate(el, true);
        if (el.id > 0) {
          recordHistory([{ id: el.id, before: null, after: elementData(el) }]);
        } else {
          pendingHistoryFreedraw = el;
        }
        selection = new Set([el.id]);
      }
      render();
    } else if (finished.kind === "create-shape" || finished.kind === "create-line") {
      delete previews.__create;
      bindingHighlight = null;
      if (createPreview && (createPreview.width > 4 || createPreview.height > 4)) {
        var data = elementData(createPreview);
        if (data.type === "arrow") {
          // Snap bound endpoints exactly onto their anchors.
          var temp = Object.assign(clone(data), { id: -1 });
          G.updateArrowBindings(temp, elementsById());
          data = elementData(temp);
        }
        var created = createElement(data);
        selection = new Set([created.id]);
        if (created.type === "frame") renderFrames();
      }
      createPreview = null;
      setTool("select");
      render();
    } else if (finished.kind === "move" || finished.kind === "resize" ||
               finished.kind === "rotate" || finished.kind === "arrow-endpoint") {
      bindingHighlight = null;
      selection.forEach(function (id) {
        var el = elements.get(id);
        if (el) sendUpdate(el, true);
      });
      refreshBoundArrows(true);
      if (finished.patches) finishHistory(finished.patches);
      render();
    } else if (finished.kind === "maybe-reveal") {
      var block = elements.get(finished.elementId);
      if (block && config.canDraw) {
        var before = elementData(block);
        block.revealed = !block.revealed;
        sendUpdate(block, true);
        recordHistory([{ id: block.id, before: before, after: elementData(block) }]);
      }
      render();
    } else if (finished.kind === "marquee") {
      var a = screenToWorld({ x: marquee.x1, y: marquee.y1 });
      var b = screenToWorld({ x: marquee.x2, y: marquee.y2 });
      var box = {
        x: Math.min(a.x, b.x), y: Math.min(a.y, b.y),
        width: Math.abs(b.x - a.x), height: Math.abs(b.y - a.y),
      };
      sortedElements().forEach(function (el) {
        var eb = G.bounds(el);
        if (eb.x >= box.x && eb.y >= box.y &&
            eb.x + eb.width <= box.x + box.width &&
            eb.y + eb.height <= box.y + box.height) {
          selection.add(el.id);
        }
      });
      marquee = null;
      onSelectionChanged();
      render();
    }
  }
  var pendingHistoryFreedraw = null;
  canvas.addEventListener("pointerup", endGesture);
  canvas.addEventListener("pointercancel", endGesture);

  canvas.addEventListener("wheel", function (event) {
    event.preventDefault();
    breakFollow();
    if (event.ctrlKey || event.metaKey) {
      var factor = Math.exp(-event.deltaY * 0.0015);
      setZoom(camera.zoom * factor, eventScreen(event));
    } else {
      camera.x += event.deltaX / camera.zoom;
      camera.y += event.deltaY / camera.zoom;
      onCameraChanged();
      render();
    }
  }, { passive: false });

  canvas.addEventListener("dblclick", function (event) {
    var world = eventWorld(event);
    var hit = topElementAt(world, 6 / camera.zoom);
    if (!hit || !config.canDraw) return;
    selection = new Set([hit.id]);
    if (isLocked(hit)) {
      setStatus("That element is locked. Unlock it before editing.", "status-down");
      render();
      return;
    }
    if (hit.type === "text") editTextElement(hit);
    else if (hit.type === "table") openTableEditor(hit);
    else if (hit.type === "codegraph") openCodePanel(hit);
    else if (hit.type === "block") editBlock(hit);
    else if (hit.type === "frame") renameFrame(hit);
    render();
  });

  // ---------- editors ----------
  function closeEditors() {
    editorLayer.innerHTML = "";
  }

  function measureText(text, size) {
    var ctx = canvas.getContext("2d");
    ctx.font = "600 " + size + "px system-ui, sans-serif";
    var lines = String(text).split("\n");
    var width = Math.max.apply(null, lines.map(function (line) {
      return ctx.measureText(line).width;
    }).concat([40]));
    return { width: width + 8, height: lines.length * size * 1.25 };
  }

  function placeText(world) {
    var editor = document.createElement("textarea");
    editor.className = "text-editor-overlay";
    var screen = worldToScreen(world);
    editor.style.left = screen.x + "px";
    editor.style.top = screen.y + "px";
    editor.style.fontSize = fontSize * camera.zoom + "px";
    editor.rows = 1;
    editor.placeholder = "Type text...";
    editorLayer.appendChild(editor);
    editor.focus();
    var done = false;
    function commit() {
      if (done) return;
      done = true;
      var text = editor.value.trim();
      closeEditors();
      if (!text) return;
      var size = measureText(text, fontSize);
      var el = createElement(Object.assign(
        defaultElement("text", world.x, world.y, size.width, size.height),
        { text: text, fontSize: fontSize, fill: "transparent" }
      ));
      selection = new Set([el.id]);
      setTool("select");
      render();
    }
    editor.addEventListener("blur", commit);
    editor.addEventListener("keydown", function (event) {
      if (event.key === "Enter" && !event.shiftKey) {
        event.preventDefault();
        commit();
      }
      if (event.key === "Escape") {
        done = true;
        closeEditors();
      }
      event.stopPropagation();
    });
  }

  function editTextElement(el) {
    var editor = document.createElement("textarea");
    editor.className = "text-editor-overlay";
    var screen = worldToScreen({ x: el.x, y: el.y });
    editor.style.left = screen.x + "px";
    editor.style.top = screen.y + "px";
    editor.style.width = Math.max(160, el.width * camera.zoom) + "px";
    editor.style.fontSize = (el.fontSize || 28) * camera.zoom + "px";
    editor.value = el.text || "";
    editorLayer.appendChild(editor);
    editor.focus();
    editor.select();
    var done = false;
    function commit() {
      if (done) return;
      done = true;
      var text = editor.value.trim();
      closeEditors();
      if (!text) {
        deleteElements([el.id]);
        return;
      }
      var before = elementData(el);
      var size = measureText(text, el.fontSize || 28);
      el.text = text;
      el.width = size.width;
      el.height = size.height;
      sendUpdate(el, true);
      recordHistory([{ id: el.id, before: before, after: elementData(el) }]);
      render();
    }
    editor.addEventListener("blur", commit);
    editor.addEventListener("keydown", function (event) {
      if (event.key === "Enter" && !event.shiftKey) {
        event.preventDefault();
        commit();
      }
      if (event.key === "Escape") {
        done = true;
        closeEditors();
      }
      event.stopPropagation();
    });
  }

  function renameFrame(el) {
    var title = window.prompt("Frame title:", el.title || "Page");
    if (title === null) return;
    var before = elementData(el);
    el.title = title.trim() || "Page";
    sendUpdate(el, true);
    recordHistory([{ id: el.id, before: before, after: elementData(el) }]);
    renderFrames();
    render();
  }

  function editBlock(el) {
    var editor = document.createElement("textarea");
    editor.className = "block-editor-overlay";
    var screen = worldToScreen({ x: el.x, y: el.y });
    editor.style.left = screen.x + "px";
    editor.style.top = screen.y + "px";
    editor.style.width = Math.max(240, el.width * camera.zoom) + "px";
    editor.style.height = Math.max(90, el.height * camera.zoom) + "px";
    editor.value = el.blockKind === "question"
      ? (el.text || "") + "\n---\n" + (el.answer || "")
      : (el.text || "");
    editor.placeholder = el.blockKind === "question"
      ? "Question, then --- on its own line, then the answer"
      : "Block text";
    editorLayer.appendChild(editor);
    editor.focus();
    var done = false;
    function commit() {
      if (done) return;
      done = true;
      var value = editor.value;
      closeEditors();
      var before = elementData(el);
      if (el.blockKind === "question") {
        var parts = value.split(/\n---\n/);
        el.text = (parts[0] || "").trim();
        el.answer = (parts[1] || "").trim();
      } else {
        el.text = value.trim();
      }
      sendUpdate(el, true);
      recordHistory([{ id: el.id, before: before, after: elementData(el) }]);
      render();
    }
    editor.addEventListener("blur", commit);
    editor.addEventListener("keydown", function (event) {
      if (event.key === "Escape") {
        done = true;
        closeEditors();
      }
      event.stopPropagation();
    });
  }

  // ---------- table editor ----------
  var editingTableId = null;
  function showTablePanel(el) {
    document.getElementById("table-panel").hidden = !el;
    editingTableId = el ? el.id : null;
  }
  function onSelectionChanged() {
    var chosen = Array.from(selection)
      .map(function (id) { return elements.get(id); })
      .filter(Boolean);
    var table = chosen.length === 1 && chosen[0].type === "table" ? chosen[0] : null;
    showTablePanel(table);
    if (!chosen.some(function (el) { return el.type === "codegraph"; })) {
      // Keep the code panel open while editing; it closes explicitly.
    }
  }

  function openTableEditor(el) {
    closeEditors();
    showTablePanel(el);
    var screen = worldToScreen({ x: el.x, y: el.y });
    var overlay = document.createElement("div");
    overlay.className = "table-editor-overlay";
    overlay.style.left = screen.x + "px";
    overlay.style.top = screen.y + "px";
    overlay.style.width = Math.max(320, el.width * camera.zoom) + "px";
    overlay.style.maxHeight = Math.max(200, el.height * camera.zoom + 40) + "px";

    var table = document.createElement("table");
    var headRow = document.createElement("tr");
    headRow.appendChild(document.createElement("th"));
    for (var c = 0; c < el.cols; c++) {
      var th = document.createElement("th");
      th.textContent = F.indexToCol(c);
      headRow.appendChild(th);
    }
    table.appendChild(headRow);

    var inputs = {};
    for (var r = 0; r < el.rows; r++) {
      var tr = document.createElement("tr");
      var rowHead = document.createElement("th");
      rowHead.textContent = r + 1;
      tr.appendChild(rowHead);
      for (var col = 0; col < el.cols; col++) {
        var td = document.createElement("td");
        var input = document.createElement("input");
        var ref = F.makeRef(col, r);
        input.value = (el.cells || {})[ref] || "";
        input.dataset.ref = ref;
        input.dataset.row = r;
        input.dataset.col = col;
        inputs[ref] = input;
        td.appendChild(input);
        tr.appendChild(td);
      }
      table.appendChild(tr);
    }
    overlay.appendChild(table);
    editorLayer.appendChild(overlay);

    function commitCell(input) {
      var current = elements.get(el.id);
      if (!current) return;
      var before = elementData(current);
      current.cells = Object.assign({}, current.cells);
      if (input.value === "") delete current.cells[input.dataset.ref];
      else current.cells[input.dataset.ref] = input.value;
      sendUpdate(current, true);
      recordHistory([{ id: current.id, before: before, after: elementData(current) }]);
      render();
    }

    Object.keys(inputs).forEach(function (ref) {
      var input = inputs[ref];
      input.addEventListener("change", function () { commitCell(input); });
      input.addEventListener("keydown", function (event) {
        event.stopPropagation();
        var row = Number(input.dataset.row);
        var col = Number(input.dataset.col);
        var target = null;
        if (event.key === "Enter") target = inputs[F.makeRef(col, row + 1)];
        else if (event.key === "Tab") {
          event.preventDefault();
          target = inputs[F.makeRef(col + (event.shiftKey ? -1 : 1), row)] ||
            inputs[F.makeRef(event.shiftKey ? el.cols - 1 : 0, row + (event.shiftKey ? -1 : 1))];
        } else if (event.key === "Escape") {
          closeEditors();
          render();
          return;
        }
        if (target) {
          commitCell(input);
          target.focus();
          target.select();
        }
      });
      input.addEventListener("paste", function (event) {
        var text = (event.clipboardData || window.clipboardData).getData("text");
        if (!text || (text.indexOf("\t") === -1 && text.indexOf("\n") === -1)) return;
        event.preventDefault();
        var current = elements.get(el.id);
        if (!current) return;
        var before = elementData(current);
        var startRow = Number(input.dataset.row);
        var startCol = Number(input.dataset.col);
        var lines = text.replace(/\r/g, "").split("\n").filter(function (line, i, arr) {
          return line !== "" || i < arr.length - 1;
        });
        current.cells = Object.assign({}, current.cells);
        lines.forEach(function (line, dr) {
          var delimiter = line.indexOf("\t") !== -1 ? "\t" : ",";
          line.split(delimiter).forEach(function (value, dc) {
            var r = startRow + dr;
            var c = startCol + dc;
            if (r < current.rows && c < current.cols) {
              var cellRef = F.makeRef(c, r);
              if (value === "") delete current.cells[cellRef];
              else current.cells[cellRef] = value;
              if (inputs[cellRef]) inputs[cellRef].value = value;
            }
          });
        });
        sendUpdate(current, true);
        recordHistory([{ id: current.id, before: before, after: elementData(current) }]);
        render();
      });
    });
    var first = inputs.A1;
    if (first) first.focus();
  }

  function selectedTable() {
    var chosen = Array.from(selection)
      .map(function (id) { return elements.get(id); })
      .filter(Boolean);
    if (chosen.length === 1 && chosen[0].type === "table") return chosen[0];
    if (editingTableId && elements.get(editingTableId)) return elements.get(editingTableId);
    return null;
  }

  function changeTableSize(dRows, dCols) {
    var el = selectedTable();
    if (!el || !config.canDraw || isLocked(el)) return;
    var before = elementData(el);
    el.rows = Math.max(1, Math.min(60, el.rows + dRows));
    el.cols = Math.max(1, Math.min(26, el.cols + dCols));
    el.height = Math.max(60, el.height + dRows * 44);
    el.width = Math.max(160, el.width + dCols * 150);
    sendUpdate(el, true);
    recordHistory([{ id: el.id, before: before, after: elementData(el) }]);
    render();
  }

  function insertChart(chartType) {
    var table = selectedTable();
    if (!table || !config.canDraw) return;
    var chart = createElement(Object.assign(
      defaultElement("chart", table.x + table.width + 60, table.y, 520, 380),
      { tableId: table.id, chartType: chartType, title: "Chart", fill: "transparent" }
    ));
    selection = new Set([chart.id]);
    render();
  }

  function exportTableCsv() {
    var el = selectedTable();
    if (!el) return;
    var computed = F.computeSheet(el.cells || {});
    var lines = [];
    for (var r = 0; r < el.rows; r++) {
      var row = [];
      for (var c = 0; c < el.cols; c++) {
        var cell = computed[F.makeRef(c, r)];
        var value = cell ? cell.display : "";
        if (/[",\n]/.test(value)) value = '"' + value.replace(/"/g, '""') + '"';
        row.push(value);
      }
      lines.push(row.join(","));
    }
    download(new Blob([lines.join("\n")], { type: "text/csv" }), "boardflow-table.csv");
  }

  // ---------- code graph panel ----------
  var CODE_TEMPLATES = {
    line: "import matplotlib.pyplot as plt\n\nmonths = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun']\nsales = [120, 145, 132, 168, 190, 175]\nplt.plot(months, sales, marker='o')\nplt.title('Monthly sales')\nplt.ylabel('Units sold')\nplt.grid(True)\n",
    bar: "import matplotlib.pyplot as plt\n\nsubjects = ['Maths', 'English', 'Science', 'Urdu']\nmarks = [82, 74, 91, 88]\nplt.bar(subjects, marks, color=['#2563eb', '#16a34a', '#f59e0b', '#9333ea'])\nplt.title('Average marks by subject')\nplt.ylabel('Marks')\n",
    scatter: "import matplotlib.pyplot as plt\nimport numpy as np\n\nrng = np.random.default_rng(7)\nstudy_hours = rng.uniform(1, 10, 40)\nmarks = study_hours * 8 + rng.normal(0, 6, 40)\nplt.scatter(study_hours, marks)\nplt.xlabel('Study hours')\nplt.ylabel('Marks')\nplt.title('Study hours vs marks')\nplt.grid(True)\n",
    pie: "import matplotlib.pyplot as plt\n\nlabels = ['Rent', 'Food', 'Transport', 'Savings', 'Other']\namounts = [30000, 22000, 8000, 15000, 6000]\nplt.pie(amounts, labels=labels, autopct='%1.0f%%')\nplt.title('Monthly budget')\n",
    sine: "import matplotlib.pyplot as plt\nimport numpy as np\n\nx = np.linspace(0, 4 * np.pi, 300)\nplt.plot(x, np.sin(x), label='sin(x)')\nplt.plot(x, np.cos(x), label='cos(x)')\nplt.title('Sine and cosine')\nplt.legend()\nplt.grid(True)\n",
    histogram: "import matplotlib.pyplot as plt\nimport numpy as np\n\nrng = np.random.default_rng(3)\nmarks = rng.normal(70, 12, 200)\nplt.hist(marks, bins=15, color='#2563eb')\nplt.title('Distribution of marks')\nplt.xlabel('Marks')\nplt.ylabel('Students')\n",
  };
  var editingCodeId = null;

  function openCodePanel(el) {
    editingCodeId = el.id;
    var panel = document.getElementById("code-panel");
    panel.hidden = false;
    var editor = document.getElementById("code-editor");
    editor.value = el.code || CODE_TEMPLATES.line;
    updateCodeLines();
    document.getElementById("code-stdout").hidden = true;
    document.getElementById("code-error").hidden = true;
    editor.focus();
  }

  function updateCodeLines() {
    var editor = document.getElementById("code-editor");
    var count = editor.value.split("\n").length;
    var lines = [];
    for (var i = 1; i <= count; i++) lines.push(i);
    document.getElementById("code-lines").textContent = lines.join("\n");
  }

  function csrfToken() {
    var match = document.cookie.match(/csrftoken=([^;]+)/);
    return match ? match[1] : "";
  }

  function runCode() {
    var el = elements.get(editingCodeId);
    var editor = document.getElementById("code-editor");
    var stdoutEl = document.getElementById("code-stdout");
    var errorEl = document.getElementById("code-error");
    if (!el || isLocked(el)) return;
    var runBtn = document.getElementById("run-code");
    runBtn.disabled = true;
    runBtn.textContent = "Running...";
    fetch("/boards/" + config.boardId + "/run-code/", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-CSRFToken": csrfToken(),
      },
      body: JSON.stringify({
        code: editor.value,
        width: Math.round(el.width * 1.6),
        height: Math.round(el.height * 1.6),
      }),
    })
      .then(function (response) { return response.json(); })
      .then(function (result) {
        stdoutEl.hidden = !result.stdout;
        stdoutEl.textContent = result.stdout || "";
        errorEl.hidden = !result.error;
        errorEl.textContent = result.error || "";
        var current = elements.get(editingCodeId);
        if (current && (result.image || current.code !== editor.value)) {
          var before = elementData(current);
          current.code = editor.value;
          if (result.image) current.image = result.image;
          sendUpdate(current, true);
          recordHistory([{ id: current.id, before: before, after: elementData(current) }]);
          render();
        }
      })
      .catch(function () {
        errorEl.hidden = false;
        errorEl.textContent = "Could not reach the server to run the code.";
      })
      .finally(function () {
        runBtn.disabled = false;
        runBtn.textContent = "Run";
      });
  }

  // ---------- image elements ----------
  var MAX_IMAGE_BYTES = 2500000;
  function insertImageFile(file, centre) {
    if (!file || !config.canDraw) return;
    if (["image/png", "image/jpeg", "image/gif", "image/webp"].indexOf(file.type) === -1) {
      setStatus("Use a PNG, JPEG, GIF or WebP image.", "status-down");
      return;
    }
    if (file.size > MAX_IMAGE_BYTES) {
      setStatus("That image is too large. Use one under about 2.5 MB.", "status-down");
      return;
    }
    var reader = new FileReader();
    reader.onload = function () {
      var img = new Image();
      img.onload = function () {
        var scale = Math.min(1, 640 / img.naturalWidth, 480 / img.naturalHeight);
        var width = Math.max(40, Math.round(img.naturalWidth * scale));
        var height = Math.max(40, Math.round(img.naturalHeight * scale));
        var at = centre || screenToWorld({
          x: wrap.clientWidth / 2, y: wrap.clientHeight / 2,
        });
        var el = createElement(Object.assign(
          defaultElement("image", at.x - width / 2, at.y - height / 2, width, height),
          { image: reader.result, alt: file.name || "Pasted image", fill: "transparent" }
        ));
        selection = new Set([el.id]);
        setTool("select");
        render();
      };
      img.onerror = function () {
        setStatus("That image could not be read.", "status-down");
      };
      img.src = reader.result;
    };
    reader.readAsDataURL(file);
  }

  function openImagePicker() {
    if (!config.canDraw) return;
    document.getElementById("image-file").click();
  }

  // ---------- export / import ----------
  function download(blob, filename) {
    var link = document.createElement("a");
    link.href = URL.createObjectURL(blob);
    link.download = filename;
    link.click();
    setTimeout(function () { URL.revokeObjectURL(link.href); }, 2000);
  }

  function exportPng() {
    var bounds = G.sceneBounds(sortedElements());
    if (!bounds) return;
    var pad = 40;
    var scale = Math.min(2, 2400 / Math.max(bounds.width + pad * 2, 1));
    var out = document.createElement("canvas");
    out.width = Math.round((bounds.width + pad * 2) * scale);
    out.height = Math.round((bounds.height + pad * 2) * scale);
    var ctx = out.getContext("2d");
    ctx.fillStyle = background;
    ctx.fillRect(0, 0, out.width, out.height);
    ctx.scale(scale, scale);
    ctx.translate(-bounds.x + pad, -bounds.y + pad);
    sortedElements().forEach(function (el) { drawElement(ctx, el); });
    drawCommentPins(ctx, 15);
    out.toBlob(function (blob) {
      if (blob) download(blob, "boardflow-board-" + config.boardId + ".png");
    }, "image/png");
  }

  function escapeXml(text) {
    return String(text)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;")
      .replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  }

  function exportSvg() {
    var bounds = G.sceneBounds(sortedElements());
    if (!bounds) return;
    var pad = 40;
    var parts = [
      '<svg xmlns="http://www.w3.org/2000/svg" width="' + Math.round(bounds.width + pad * 2) +
        '" height="' + Math.round(bounds.height + pad * 2) +
        '" viewBox="' + (bounds.x - pad) + " " + (bounds.y - pad) + " " +
        (bounds.width + pad * 2) + " " + (bounds.height + pad * 2) + '">',
      '<rect x="' + (bounds.x - pad) + '" y="' + (bounds.y - pad) +
        '" width="' + (bounds.width + pad * 2) + '" height="' + (bounds.height + pad * 2) +
        '" fill="' + background + '"/>',
    ];
    sortedElements().forEach(function (el) {
      var transform = el.angle
        ? ' transform="rotate(' + (el.angle * 180 / Math.PI) + " " +
          (el.x + el.width / 2) + " " + (el.y + el.height / 2) + ')"'
        : "";
      var common = ' fill="' + (el.fill === "transparent" ? "none" : el.fill) +
        '" stroke="' + el.stroke + '" stroke-width="' + el.strokeWidth +
        '" opacity="' + (el.opacity == null ? 1 : el.opacity) + '"' + transform + "/>";
      if (el.type === "rectangle" || el.type === "frame" || el.type === "block") {
        parts.push('<rect x="' + el.x + '" y="' + el.y + '" width="' + el.width +
          '" height="' + el.height + '"' + common);
        if (el.type === "block" || el.type === "frame") {
          parts.push('<text x="' + (el.x + 12) + '" y="' + (el.y + 34) +
            '" font-family="system-ui, sans-serif" font-size="24" fill="' + el.stroke + '"' +
            transform + ">" + escapeXml(el.title || el.text || "") + "</text>");
        }
      } else if (el.type === "ellipse") {
        parts.push('<ellipse cx="' + (el.x + el.width / 2) + '" cy="' + (el.y + el.height / 2) +
          '" rx="' + el.width / 2 + '" ry="' + el.height / 2 + '"' + common);
      } else if (el.type === "diamond") {
        var pts = [
          [el.x + el.width / 2, el.y], [el.x + el.width, el.y + el.height / 2],
          [el.x + el.width / 2, el.y + el.height], [el.x, el.y + el.height / 2],
        ].map(function (p) { return p[0] + "," + p[1]; }).join(" ");
        parts.push('<polygon points="' + pts + '"' + common);
      } else if (el.type === "line" || el.type === "arrow" || el.type === "freedraw") {
        var abs = G.absolutePoints(el);
        var points = abs.map(function (p) { return p.x + "," + p.y; }).join(" ");
        parts.push('<polyline points="' + points + '" fill="none" stroke="' + el.stroke +
          '" stroke-width="' + el.strokeWidth + '" stroke-linecap="round" stroke-linejoin="round"' +
          ' opacity="' + (el.opacity == null ? 1 : el.opacity) + '"' + transform + "/>");
        if (el.type === "arrow" && abs.length >= 2) {
          var head = G.arrowHead(abs[abs.length - 1], abs[abs.length - 2],
            Math.max(14, el.strokeWidth * 6));
          parts.push('<polyline points="' + head[0].x + "," + head[0].y + " " +
            abs[abs.length - 1].x + "," + abs[abs.length - 1].y + " " +
            head[1].x + "," + head[1].y + '" fill="none" stroke="' + el.stroke +
            '" stroke-width="' + el.strokeWidth + '"' + transform + "/>");
        }
      } else if (el.type === "text") {
        String(el.text || "").split("\n").forEach(function (line, i) {
          parts.push('<text x="' + el.x + '" y="' + (el.y + (el.fontSize || 28) * (1 + i * 1.25)) +
            '" font-family="system-ui, sans-serif" font-weight="600" font-size="' +
            (el.fontSize || 28) + '" fill="' + el.stroke + '"' + transform + ">" +
            escapeXml(line) + "</text>");
        });
      } else if ((el.type === "codegraph" || el.type === "image") && el.image) {
        parts.push('<image x="' + el.x + '" y="' + el.y + '" width="' + el.width +
          '" height="' + el.height + '" href="' + el.image + '"' + transform + "/>");
      } else if (el.type === "table") {
        parts.push('<rect x="' + el.x + '" y="' + el.y + '" width="' + el.width +
          '" height="' + el.height + '" fill="#ffffff" stroke="' + el.stroke + '"' + transform + "/>");
        var computed = F.computeSheet(el.cells || {});
        var geo = tableGeometry(el);
        for (var r = 0; r < el.rows; r++) {
          for (var c = 0; c < el.cols; c++) {
            var cell = computed[F.makeRef(c, r)];
            if (!cell || !cell.display) continue;
            parts.push('<text x="' + (geo.xs[c] + 8) + '" y="' +
              (el.y + r * geo.rowHeight + geo.rowHeight / 2 + 6) +
              '" font-family="system-ui, sans-serif" font-size="16" fill="#1f2937">' +
              escapeXml(cell.display) + "</text>");
          }
        }
      }
      // Stamps and charts export as their bounding box with a label
      // in SVG; PNG export renders them fully.
      if (el.type === "stamp" || el.type === "chart") {
        parts.push('<rect x="' + el.x + '" y="' + el.y + '" width="' + el.width +
          '" height="' + el.height + '"' + common);
        parts.push('<text x="' + (el.x + el.width / 2) + '" y="' + (el.y + el.height / 2) +
          '" text-anchor="middle" font-family="system-ui, sans-serif" font-size="22" fill="' +
          el.stroke + '">' + escapeXml(el.stamp || el.title || "chart") + "</text>");
      }
    });
    comments.forEach(function (thread) {
      var count = 1 + (thread.replies || []).length;
      parts.push(
        '<circle cx="' + thread.x + '" cy="' + thread.y +
        '" r="15" fill="' + (thread.resolved ? "#6b7280" : "#2563eb") + '"/>' +
        '<text x="' + thread.x + '" y="' + (thread.y + 5) +
        '" font-size="15" fill="#ffffff" text-anchor="middle">' +
        (thread.resolved ? "\u2713" : count) + "</text>"
      );
    });
    parts.push("</svg>");
    download(new Blob([parts.join("\n")], { type: "image/svg+xml" }),
      "boardflow-board-" + config.boardId + ".svg");
  }

  function exportJson() {
    var scene = {
      app: "boardflow",
      version: 1,
      background: background,
      elements: sortedElements().map(function (el) {
        var data = elementData(el);
        data.id = el.id;
        data.z = el.z;
        return data;
      }),
    };
    download(new Blob([JSON.stringify(scene, null, 2)], { type: "application/json" }),
      "boardflow-board-" + config.boardId + ".json");
  }

  function importJson(file) {
    var reader = new FileReader();
    reader.onload = function () {
      try {
        var scene = JSON.parse(reader.result);
        if (!scene || !Array.isArray(scene.elements)) throw new Error("bad file");
        importIdMap = { map: {}, pending: {}, arrows: [] };
        scene.elements.forEach(function (data) {
          var oldId = data.id;
          delete data.id;
          delete data.z;
          var el = createElement(data, false);
          var clientId = Object.keys(pendingCreates).find(function (key) {
            return pendingCreates[key] === el.id;
          });
          if (clientId && oldId != null) importIdMap.pending[clientId] = oldId;
          if (data.type === "arrow" && (data.startBinding || data.endBinding)) {
            importIdMap.arrows.push(el.id);
          }
        });
        if (scene.background) {
          background = scene.background;
          send({ type: "background", background: background });
        }
        setStatus("Importing " + scene.elements.length + " elements...", "status-live");
      } catch (err) {
        setStatus("That file is not a BoardFlow scene JSON.", "status-down");
      }
    };
    reader.readAsText(file);
  }

  function maybeFinishImport() {
    if (!importIdMap || Object.keys(importIdMap.pending).length) return;
    // Remap arrow bindings from imported ids to the new server ids.
    importIdMap.arrows.forEach(function (tempId) {
      elements.forEach(function (el) {
        if (el.type !== "arrow") return;
        ["startBinding", "endBinding"].forEach(function (key) {
          if (el[key] && importIdMap.map[el[key].elementId]) {
            el[key] = Object.assign({}, el[key], {
              elementId: importIdMap.map[el[key].elementId],
            });
          }
        });
        sendUpdate(el, true);
      });
    });
    refreshBoundArrows(true);
    importIdMap = null;
    setStatus("Live", "status-live");
    render();
  }

  // ---------- toolbar ----------
  function setTool(next) {
    tool = next;
    document.querySelectorAll(".tool").forEach(function (button) {
      button.classList.toggle("is-active", button.dataset.tool === tool);
    });
    var cursors = {
      select: "default", hand: "grab", rectangle: "crosshair",
      diamond: "crosshair", ellipse: "crosshair", arrow: "crosshair",
      line: "crosshair", pen: "crosshair", text: "text",
      eraser: "cell", laser: "none", codegraph: "crosshair",
      table: "crosshair", frame: "crosshair", stamp: "copy", comment: "crosshair",
    };
    canvas.style.cursor = cursors[tool] || "default";
  }

  document.querySelectorAll(".tool").forEach(function (button) {
    button.addEventListener("click", function () { setTool(button.dataset.tool); });
  });

  var STROKE_COLOURS = ["#1f2937", "#dc2626", "#2563eb", "#16a34a", "#f59e0b", "#9333ea", "#0891b2", "#db2777"];
  var FILL_COLOURS = ["transparent", "#fee2e2", "#dbeafe", "#dcfce7", "#fef3c7", "#f3e8ff", "#cffafe", "#fce7f3"];
  function buildSwatches(containerId, colours, onPick) {
    var container = document.getElementById(containerId);
    colours.forEach(function (colour) {
      var button = document.createElement("button");
      button.type = "button";
      button.className = "swatch";
      button.title = colour;
      button.style.background = colour === "transparent"
        ? "repeating-conic-gradient(#e5e7eb 0% 25%, #ffffff 0% 50%) 0 0/12px 12px"
        : colour;
      if (!config.canDraw) button.disabled = true;
      button.addEventListener("click", function () {
        container.querySelectorAll(".swatch").forEach(function (b) {
          b.classList.remove("is-active");
        });
        button.classList.add("is-active");
        onPick(colour);
      });
      container.appendChild(button);
    });
  }
  function applyStyleToSelection(changes) {
    if (!selection.size || !config.canDraw) return;
    var patches = snapshotSelection();
    selection.forEach(function (id) {
      var el = elements.get(id);
      if (!el || isLocked(el)) return;
      Object.assign(el, changes);
      sendUpdate(el, true);
    });
    finishHistory(patches);
    render();
  }
  buildSwatches("stroke-swatches", STROKE_COLOURS, function (colour) {
    strokeColour = colour;
    document.getElementById("stroke-picker").value = colour;
    applyStyleToSelection({ stroke: colour });
  });
  buildSwatches("fill-swatches", FILL_COLOURS, function (colour) {
    fillColour = colour;
    if (colour !== "transparent") document.getElementById("fill-picker").value = colour;
    applyStyleToSelection({ fill: colour });
  });
  document.getElementById("stroke-picker").addEventListener("input", function () {
    strokeColour = this.value;
    applyStyleToSelection({ stroke: strokeColour });
  });
  document.getElementById("fill-picker").addEventListener("input", function () {
    fillColour = this.value;
    applyStyleToSelection({ fill: fillColour });
  });
  document.getElementById("brush-select").addEventListener("change", function () {
    brush = this.value;
    if (tool !== "pen") setTool("pen");
  });
  document.getElementById("brush-width").addEventListener("input", function () {
    brushWidth = parseInt(this.value, 10);
    document.getElementById("brush-width-value").textContent = brushWidth;
  });
  document.getElementById("opacity-range").addEventListener("input", function () {
    opacity = parseInt(this.value, 10) / 100;
    applyStyleToSelection({ opacity: opacity });
  });
  document.getElementById("font-size").addEventListener("change", function () {
    fontSize = parseInt(this.value, 10);
  });
  document.getElementById("grid-toggle").addEventListener("change", function () {
    showGrid = this.checked;
    render();
  });
  document.getElementById("sketchy-toggle").addEventListener("change", function () {
    sketchy = this.checked;
    render();
  });
  document.getElementById("bg-picker").addEventListener("input", function () {
    background = this.value;
    render();
  });
  document.getElementById("bg-picker").addEventListener("change", function () {
    if (config.canDraw) send({ type: "background", background: background });
  });

  document.getElementById("undo-btn").addEventListener("click", undo);
  document.getElementById("redo-btn").addEventListener("click", redo);
  document.getElementById("duplicate-btn").addEventListener("click", duplicateSelection);
  document.getElementById("lock-btn").addEventListener("click", toggleLockSelection);
  document.getElementById("copy-btn").addEventListener("click", function () { copySelection(false); });
  document.getElementById("paste-btn").addEventListener("click", function () {
    var payload = storedClipboard();
    if (payload) pasteClipboard(payload);
    else setStatus("Nothing copied yet. Select elements and press Ctrl+C.", "status-down");
  });
  document.getElementById("bring-forward").addEventListener("click", function () {
    changeZOrder(1);
  });
  document.getElementById("send-backward").addEventListener("click", function () {
    changeZOrder(-1);
  });
  var clearBtn = document.getElementById("clear-btn");
  if (clearBtn) {
    clearBtn.addEventListener("click", function () {
      if (window.confirm("Clear the whole board for everyone? Undo can bring it back.")) {
        send({ type: "clear" });
      }
    });
  }
  document.getElementById("zoom-in").addEventListener("click", function () {
    setZoom(camera.zoom * 1.2, { x: wrap.clientWidth / 2, y: wrap.clientHeight / 2 });
  });
  document.getElementById("zoom-out").addEventListener("click", function () {
    setZoom(camera.zoom / 1.2, { x: wrap.clientWidth / 2, y: wrap.clientHeight / 2 });
  });
  document.getElementById("zoom-level").addEventListener("click", function () {
    setZoom(1, { x: wrap.clientWidth / 2, y: wrap.clientHeight / 2 });
  });
  document.getElementById("zoom-fit").addEventListener("click", fitContent);
  document.getElementById("zoom-selection").addEventListener("click", zoomToSelection);
  (function () {
    var minimap = document.getElementById("minimap");
    var dragging = false;
    minimap.addEventListener("pointerdown", function (event) {
      dragging = true;
      minimap.setPointerCapture(event.pointerId);
      jumpFromMinimap(event);
    });
    minimap.addEventListener("pointermove", function (event) {
      if (dragging) jumpFromMinimap(event);
    });
    minimap.addEventListener("pointerup", function () { dragging = false; });
    minimap.addEventListener("pointercancel", function () { dragging = false; });
  })();
  document.getElementById("export-png").addEventListener("click", exportPng);
  document.getElementById("export-svg").addEventListener("click", exportSvg);
  document.getElementById("export-json").addEventListener("click", exportJson);
  document.getElementById("import-json").addEventListener("change", function () {
    if (this.files[0]) importJson(this.files[0]);
    this.value = "";
  });
  document.getElementById("insert-image-btn").addEventListener("click", openImagePicker);
  document.getElementById("image-file").addEventListener("change", function () {
    if (this.files[0]) insertImageFile(this.files[0]);
    this.value = "";
  });
  document.addEventListener("paste", function (event) {
    if (!config.canDraw || isTyping(event)) return;
    var items = (event.clipboardData || {}).items || [];
    for (var i = 0; i < items.length; i++) {
      if (items[i].kind === "file" && items[i].type.indexOf("image/") === 0) {
        event.preventDefault();
        insertImageFile(items[i].getAsFile());
        return;
      }
    }
    var text = event.clipboardData ? event.clipboardData.getData("text") : "";
    var payload = parseClipboardPayload(text) || (!text ? storedClipboard() : null);
    if (payload) {
      event.preventDefault();
      pasteClipboard(payload);
    }
  });
  document.getElementById("copy-link").addEventListener("click", function () {
    var button = this;
    if (navigator.clipboard) {
      navigator.clipboard.writeText(window.location.href);
      button.textContent = "Link copied";
      setTimeout(function () { button.textContent = "Copy board link"; }, 2000);
    } else {
      window.prompt("Copy this board link:", window.location.href);
    }
  });

  var presentBtn = document.getElementById("present-btn");
  if (presentBtn) {
    presentBtn.addEventListener("click", function () {
      if (presenting) send({ type: "presenter_stop" });
      else {
        send({ type: "presenter_start" });
        setTimeout(function () {
          send({ type: "camera", camera: camera });
        }, 120);
      }
    });
  }
  document.getElementById("follow-btn").addEventListener("click", function () {
    following = true;
    setPresenter(presenter);
  });
  document.getElementById("frame-next").addEventListener("click", function () {
    goToFrame(frameIndex + 1);
  });
  document.getElementById("frame-prev").addEventListener("click", function () {
    goToFrame(frameIndex - 1);
  });

  document.getElementById("insert-block").addEventListener("click", function () {
    if (!config.canDraw) return;
    var kind = document.getElementById("block-select").value;
    var centre = screenToWorld({ x: wrap.clientWidth / 2, y: wrap.clientHeight / 2 });
    var defaults = {
      heading: { text: "Lesson heading", fontSize: 44, width: 640, height: 80 },
      paragraph: { text: "Write the explanation here. Double-click to edit.", fontSize: 28, width: 640, height: 140 },
      example: { text: "Worked example: 3x + 5 = 20, so 3x = 15, so x = 5.", fontSize: 28, width: 640, height: 160 },
      question: { text: "Practice: solve 2x + 6 = 18.", answer: "x = 6", fontSize: 28, width: 640, height: 190 },
    }[kind];
    var el = createElement(Object.assign(
      defaultElement("block", centre.x - defaults.width / 2, centre.y - defaults.height / 2,
        defaults.width, defaults.height),
      {
        blockKind: kind, text: defaults.text,
        answer: defaults.answer || "", revealed: false,
        fontSize: defaults.fontSize, fill: "transparent",
      }
    ));
    selection = new Set([el.id]);
    setTool("select");
    render();
  });

  document.getElementById("table-add-row").addEventListener("click", function () { changeTableSize(1, 0); });
  document.getElementById("table-remove-row").addEventListener("click", function () { changeTableSize(-1, 0); });
  document.getElementById("table-add-col").addEventListener("click", function () { changeTableSize(0, 1); });
  document.getElementById("table-remove-col").addEventListener("click", function () { changeTableSize(0, -1); });
  document.getElementById("table-export-csv").addEventListener("click", exportTableCsv);
  document.querySelectorAll("[data-chart]").forEach(function (button) {
    button.addEventListener("click", function () { insertChart(button.dataset.chart); });
  });

  document.querySelectorAll("[data-template]").forEach(function (button) {
    button.addEventListener("click", function () {
      var editor = document.getElementById("code-editor");
      editor.value = CODE_TEMPLATES[button.dataset.template];
      updateCodeLines();
      editor.focus();
    });
  });
  document.getElementById("code-editor").addEventListener("input", updateCodeLines);
  document.getElementById("code-editor").addEventListener("scroll", function () {
    document.getElementById("code-lines").scrollTop = this.scrollTop;
  });
  document.getElementById("run-code").addEventListener("click", runCode);
  document.getElementById("close-code").addEventListener("click", function () {
    document.getElementById("code-panel").hidden = true;
    editingCodeId = null;
  });

  function updateLockButton() {
    var button = document.getElementById("lock-btn");
    if (!button) return;
    var chosen = selectedElements();
    var allLocked = chosen.length && chosen.every(isLocked);
    button.textContent = allLocked ? "Unlock" : "Lock";
    button.disabled = !config.canDraw || !chosen.length ||
      (allLocked && !chosen.every(canUnlock));
    button.title = allLocked
      ? "Unlock selection (Ctrl+Shift+L). Only the locker or board owner can unlock."
      : "Lock selection (Ctrl+Shift+L)";
  }

  function toggleLockSelection() {
    if (!config.canDraw || !selection.size) return;
    var chosen = selectedElements().filter(function (el) { return el.id > 0; });
    if (!chosen.length) return;
    var allLocked = chosen.every(isLocked);
    if (allLocked && !chosen.every(canUnlock)) {
      setStatus("Only the person who locked it or the board owner can unlock it.", "status-down");
      return;
    }
    var patches = snapshotSelection();
    chosen.forEach(function (el) {
      if (allLocked) {
        el.locked = false;
        delete el.lockedBy;
      } else if (!isLocked(el)) {
        el.locked = true;
        el.lockedBy = config.username;
      } else {
        return;
      }
      sendUpdate(el, true, true);
    });
    finishHistory(patches);
    updateLockButton();
    render();
  }

  /*
   * Create a batch of copied elements and remap references between
   * them (arrow bindings, chart table ids) once the server ids
   * arrive. Used by duplicate, paste and import-style copies.
   */
  function createElementsBatch(items, offset) {
    var batch = { map: {}, pending: {}, referenceIds: [] };
    pendingRemaps.push(batch);
    var created = [];
    items.forEach(function (item) {
      var data = clone(item.data);
      data.x += offset;
      data.y += offset;
      data.locked = false;
      delete data.lockedBy;
      var copy = createElement(data);
      created.push(copy);
      var clientId = Object.keys(pendingCreates).find(function (key) {
        return pendingCreates[key] === copy.id;
      });
      if (clientId && item.oldId != null) batch.pending[clientId] = item.oldId;
      if ((copy.type === "arrow" && (copy.startBinding || copy.endBinding)) ||
          (copy.type === "chart" && copy.tableId)) {
        batch.referenceIds.push(copy.id);
      }
    });
    selection = new Set(created.map(function (el) { return el.id; }));
    maybeFinishRemap(batch);
    render();
    return created;
  }

  function maybeFinishRemap(batch) {
    if (Object.keys(batch.pending).length) return;
    batch.referenceIds.forEach(function (id) {
      var el = elements.get(id);
      if (!el) return;
      var changed = false;
      ["startBinding", "endBinding"].forEach(function (key) {
        if (el[key] && batch.map[el[key].elementId]) {
          el[key] = Object.assign({}, el[key], {
            elementId: batch.map[el[key].elementId],
          });
          changed = true;
        }
      });
      if (el.tableId && batch.map[el.tableId]) {
        el.tableId = batch.map[el.tableId];
        changed = true;
      }
      if (changed) sendUpdate(el, true);
    });
    pendingRemaps = pendingRemaps.filter(function (item) { return item !== batch; });
    refreshBoundArrows(true);
    render();
  }

  function duplicateSelection() {
    if (!config.canDraw || !selection.size) return;
    var items = selectedElements().map(function (el) {
      return { oldId: el.id, data: elementData(el) };
    });
    createElementsBatch(items, 30);
  }

  function clipboardPayload() {
    return {
      app: "boardflow-elements",
      version: 1,
      elements: selectedElements().map(function (el) {
        return { oldId: el.id, data: elementData(el) };
      }),
    };
  }

  function parseClipboardPayload(text) {
    if (!text) return null;
    try {
      var payload = JSON.parse(text);
      if (payload && payload.app === "boardflow-elements" &&
          Array.isArray(payload.elements) && payload.elements.length) {
        return payload;
      }
    } catch (err) { /* ordinary clipboard text */ }
    return null;
  }

  function storedClipboard() {
    try {
      return parseClipboardPayload(window.localStorage.getItem("boardflow.clipboard"));
    } catch (err) {
      return null;
    }
  }

  function copySelection(cut) {
    if (!config.canDraw || !selection.size) return;
    var payload = clipboardPayload();
    if (!payload.elements.length) return;
    pasteCount = 0;
    try {
      window.localStorage.setItem("boardflow.clipboard", JSON.stringify(payload));
    } catch (err) { /* storage unavailable; system clipboard may still work */ }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(JSON.stringify(payload)).catch(function () {});
    }
    setStatus(
      "Copied " + payload.elements.length + " element" +
        (payload.elements.length === 1 ? "" : "s") + ". Paste works on other boards too.",
      "status-live"
    );
    if (cut) {
      var lockedCount = selectedElements().filter(isLocked).length;
      deleteElements(Array.from(selection));
      if (lockedCount) {
        setStatus("Copied. Locked elements stayed on the board.", "status-down");
      }
    }
  }

  function pasteClipboard(payload) {
    if (!config.canDraw || !payload || !payload.elements.length) return;
    pasteCount += 1;
    createElementsBatch(payload.elements, 30 * pasteCount);
  }

  function changeZOrder(direction) {
    if (!config.canDraw || selection.size !== 1) return;
    var id = Array.from(selection)[0];
    var el = elements.get(id);
    if (!el || isLocked(el)) return;
    var ordered = sortedElements();
    var index = ordered.findIndex(function (item) { return item.id === id; });
    var neighbour = ordered[index + direction];
    if (!neighbour) return;
    var patches = snapshotSelection();
    var beyond = ordered[index + direction * 2];
    el.z = beyond
      ? (neighbour.z + beyond.z) / 2
      : neighbour.z + direction;
    sendUpdate(el, true);
    finishHistory(patches);
    render();
  }

  // ---------- help panel ----------
  function buildHelp() {
    var content = document.getElementById("help-content");
    content.innerHTML = "";
    S.SHORTCUT_GROUPS.forEach(function (group) {
      var heading = document.createElement("h3");
      heading.textContent = group.title;
      content.appendChild(heading);
      var table = document.createElement("table");
      group.items.forEach(function (item) {
        var row = document.createElement("tr");
        var keys = document.createElement("td");
        keys.className = "keys";
        keys.textContent = item.keys;
        var label = document.createElement("td");
        label.textContent = item.label;
        row.appendChild(keys);
        row.appendChild(label);
        table.appendChild(row);
      });
      content.appendChild(table);
    });
  }
  function toggleHelp(force) {
    var panel = document.getElementById("help-panel");
    panel.hidden = force !== undefined ? !force : !panel.hidden;
  }
  document.getElementById("help-btn").addEventListener("click", function () { toggleHelp(); });
  document.getElementById("help-close").addEventListener("click", function () { toggleHelp(false); });
  document.getElementById("help-panel").addEventListener("click", function (event) {
    if (event.target === this) toggleHelp(false);
  });

  // ---------- keyboard shortcuts ----------
  function isTyping(event) {
    var target = event.target;
    return target && (
      target.tagName === "INPUT" || target.tagName === "TEXTAREA" ||
      target.tagName === "SELECT" || target.isContentEditable
    );
  }

  document.addEventListener("keydown", function (event) {
    if (event.key === " " && !isTyping(event)) {
      spaceDown = true;
      canvas.style.cursor = "grab";
      event.preventDefault();
      return;
    }
    if (isTyping(event)) return;
    var key = event.key.toLowerCase();
    var mod = event.ctrlKey || event.metaKey;

    if (mod && key === "z" && !event.shiftKey) { event.preventDefault(); undo(); return; }
    if ((mod && key === "z" && event.shiftKey) || (mod && key === "y")) {
      event.preventDefault(); redo(); return;
    }
    if (mod && key === "d") { event.preventDefault(); duplicateSelection(); return; }
    if (mod && key === "c") { event.preventDefault(); copySelection(false); return; }
    if (mod && key === "x") { event.preventDefault(); copySelection(true); return; }
    if (mod && event.shiftKey && key === "l") {
      event.preventDefault(); toggleLockSelection(); return;
    }
    if (mod && key === "a") {
      event.preventDefault();
      selection = new Set(sortedElements().map(function (el) { return el.id; }));
      onSelectionChanged();
      render();
      return;
    }
    if (mod && (key === "=" || key === "+")) {
      event.preventDefault();
      setZoom(camera.zoom * 1.2, { x: wrap.clientWidth / 2, y: wrap.clientHeight / 2 });
      return;
    }
    if (mod && key === "-") {
      event.preventDefault();
      setZoom(camera.zoom / 1.2, { x: wrap.clientWidth / 2, y: wrap.clientHeight / 2 });
      return;
    }
    if (mod && key === "0") {
      event.preventDefault();
      setZoom(1, { x: wrap.clientWidth / 2, y: wrap.clientHeight / 2 });
      return;
    }
    if (mod) return;

    if (event.key === "Delete" || event.key === "Backspace") {
      if (config.canDraw && selection.size) {
        event.preventDefault();
        deleteElements(Array.from(selection));
      }
      return;
    }
    if (event.key === "Escape") {
      toggleHelp(false);
      closeEditors();
      selection.clear();
      setTool("select");
      onSelectionChanged();
      render();
      return;
    }
    if (event.key === "?" || (event.shiftKey && key === "/")) {
      toggleHelp();
      return;
    }
    if (event.shiftKey && key === "p") {
      if (presentBtn) presentBtn.click();
      return;
    }
    if (event.shiftKey && event.key === "!") { fitContent(); return; }
    if (event.shiftKey && (event.key === "@" || event.key === "2")) {
      zoomToSelection(); return;
    }
    if (event.key === "PageDown") {
      event.preventDefault();
      if (presenting) goToFrame(frameIndex + 1);
      return;
    }
    if (event.key === "PageUp") {
      event.preventDefault();
      if (presenting) goToFrame(frameIndex - 1);
      return;
    }
    if (event.key.indexOf("Arrow") === 0) {
      if (!config.canDraw || !selection.size) return;
      event.preventDefault();
      var step = event.shiftKey ? 10 : 1;
      var dx = event.key === "ArrowLeft" ? -step : event.key === "ArrowRight" ? step : 0;
      var dy = event.key === "ArrowUp" ? -step : event.key === "ArrowDown" ? step : 0;
      var patches = snapshotSelection();
      selection.forEach(function (id) {
        var el = elements.get(id);
        if (!el || isLocked(el)) return;
        el.x += dx;
        el.y += dy;
        sendUpdate(el, true);
      });
      refreshBoundArrows(true);
      finishHistory(patches);
      render();
      return;
    }
    if (key === "i") { openImagePicker(); return; }
    if (S.TOOL_KEYS[key]) {
      var target = S.TOOL_KEYS[key];
      if (config.canDraw || target === "select" || target === "hand" || target === "comment") setTool(target);
      return;
    }
    if (S.TOOL_NUMBER_KEYS[event.key]) {
      var numberTarget = S.TOOL_NUMBER_KEYS[event.key];
      if (config.canDraw || numberTarget === "select") setTool(numberTarget);
    }
  });
  document.addEventListener("keyup", function (event) {
    if (event.key === " ") {
      spaceDown = false;
      setTool(tool);
    }
  });

  // Laser trail fade + cursor expiry repaint loop (lightweight).
  setInterval(function () {
    var now = Date.now();
    var active = ownLaser.length ||
      Object.keys(lasers).some(function (name) {
        return lasers[name].points.some(function (p) { return now - p.t < 900; });
      });
    if (active) render();
  }, 60);

  window.addEventListener("resize", render);
  document.addEventListener("boardflow:theme", render);

  buildHelp();
  updateZoomLabel();
  renderFrames();
  renderComments();
  render();
  connect();
})();
