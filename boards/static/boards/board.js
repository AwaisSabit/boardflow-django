"use strict";
/*
 * BoardFlow board client.
 *
 * Drawing model: finished elements come from the server (saved in
 * the database) and are replayed in order. While someone draws,
 * their in-progress stroke streams as chunks so it appears live;
 * on pointer-up the finished element is saved by the server and
 * broadcast back with its real id, replacing the local preview.
 *
 * Coordinates are logical (1600 x 1000) on every screen; the canvas
 * scales them to fit. Export renders the same elements at 2x for
 * PNG, or as vector shapes for SVG.
 */
(function () {
  var config = JSON.parse(document.getElementById("board-config").textContent);
  var canvas = document.getElementById("board-canvas");
  var wrap = document.getElementById("canvas-wrap");
  var cursorLayer = document.getElementById("cursor-layer");
  var statusEl = document.getElementById("connection-status");
  var presenceEl = document.getElementById("presence-list");

  var elements = config.elements.slice(); // saved elements, in order
  var previews = {}; // client_id -> {kind, data} in-progress from others
  var ownPreview = null; // my in-progress element data
  var tool = "pen";
  var colour = "#1f2937";
  var brushWidth = 4;
  var drawing = null; // current pointer gesture
  var socket = null;
  var reconnectDelay = 1000;
  var everConnected = false;
  var clientCounter = 0;

  function nextClientId() {
    clientCounter += 1;
    return config.username + "-" + Date.now() + "-" + clientCounter;
  }

  // ---------- rendering ----------
  function boardBackground() {
    return document.documentElement.dataset.theme === "dark" ? "#1f2937" : "#ffffff";
  }

  function drawElement(ctx, element) {
    var data = element.data;
    ctx.save();
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    if (element.kind === "stroke") {
      if (data.eraser) {
        ctx.globalCompositeOperation = "destination-out";
        ctx.strokeStyle = "rgba(0,0,0,1)";
      } else {
        ctx.strokeStyle = data.colour;
      }
      ctx.lineWidth = data.width;
      ctx.beginPath();
      data.points.forEach(function (point, index) {
        if (index === 0) ctx.moveTo(point[0], point[1]);
        else ctx.lineTo(point[0], point[1]);
      });
      if (data.points.length === 1) {
        ctx.lineTo(data.points[0][0] + 0.1, data.points[0][1] + 0.1);
      }
      ctx.stroke();
    } else if (element.kind === "shape") {
      ctx.strokeStyle = data.colour;
      ctx.lineWidth = data.width;
      ctx.beginPath();
      if (data.shape === "line") {
        ctx.moveTo(data.x1, data.y1);
        ctx.lineTo(data.x2, data.y2);
      } else if (data.shape === "rectangle") {
        ctx.rect(
          Math.min(data.x1, data.x2),
          Math.min(data.y1, data.y2),
          Math.abs(data.x2 - data.x1),
          Math.abs(data.y2 - data.y1)
        );
      } else if (data.shape === "circle") {
        var rx = Math.abs(data.x2 - data.x1) / 2;
        var ry = Math.abs(data.y2 - data.y1) / 2;
        ctx.ellipse(
          (data.x1 + data.x2) / 2,
          (data.y1 + data.y2) / 2,
          Math.max(rx, 0.1),
          Math.max(ry, 0.1),
          0,
          0,
          Math.PI * 2
        );
      }
      ctx.stroke();
    } else if (element.kind === "text") {
      ctx.fillStyle = data.colour;
      ctx.font = "600 " + data.size + "px system-ui, sans-serif";
      ctx.textBaseline = "top";
      ctx.fillText(data.text, data.x, data.y);
    }
    ctx.restore();
  }

  function renderInto(ctx, scale, background) {
    ctx.save();
    ctx.fillStyle = background;
    ctx.fillRect(0, 0, config.width * scale, config.height * scale);
    ctx.scale(scale, scale);
    // Draw onto an offscreen layer first so eraser strokes can use
    // destination-out without punching through the background.
    var layer = document.createElement("canvas");
    layer.width = config.width * scale;
    layer.height = config.height * scale;
    var layerCtx = layer.getContext("2d");
    layerCtx.scale(scale, scale);
    elements.forEach(function (element) { drawElement(layerCtx, element); });
    Object.keys(previews).forEach(function (key) { drawElement(layerCtx, previews[key]); });
    if (ownPreview) drawElement(layerCtx, ownPreview);
    ctx.restore();
    ctx.drawImage(layer, 0, 0);
  }

  function render() {
    var dpr = Math.min(window.devicePixelRatio || 1, 2);
    var displayWidth = wrap.clientWidth;
    var scale = (displayWidth / config.width) * dpr;
    canvas.width = Math.round(config.width * scale);
    canvas.height = Math.round(config.height * scale);
    renderInto(canvas.getContext("2d"), scale, boardBackground());
  }

  // ---------- socket ----------
  function setStatus(text, cls) {
    statusEl.textContent = text;
    statusEl.className = "status " + cls;
  }

  function send(payload) {
    if (socket && socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify(payload));
    }
  }

  function connect() {
    var scheme = window.location.protocol === "https:" ? "wss" : "ws";
    socket = new WebSocket(scheme + "://" + window.location.host + "/ws/board/" + config.boardId + "/");

    socket.onopen = function () {
      if (everConnected) {
        // We dropped and came back: reload so the drawing and
        // membership are exactly what the server has.
        window.location.reload();
        return;
      }
      everConnected = true;
      reconnectDelay = 1000;
      setStatus("Live", "status-live");
    };

    socket.onmessage = function (event) {
      var message = JSON.parse(event.data);
      if (message.type === "ready" || message.type === "presence") {
        renderPresence(message.presence || []);
      } else if (message.type === "stroke_chunk") {
        var preview = previews[message.client_id];
        if (!preview) {
          preview = {
            kind: "stroke",
            data: { points: [], colour: message.colour, width: message.width, eraser: message.eraser },
          };
          previews[message.client_id] = preview;
        }
        preview.data.points = preview.data.points.concat(message.points);
        render();
      } else if (message.type === "preview_shape") {
        previews[message.client_id] = { kind: "shape", data: message.data };
        render();
      } else if (message.type === "element_added") {
        delete previews[message.client_id];
        if (ownPreview && ownPreview.client_id === message.client_id) ownPreview = null;
        var exists = elements.some(function (el) { return el.id === message.element.id; });
        if (!exists) elements.push(message.element);
        elements.sort(function (a, b) { return a.id - b.id; });
        render();
      } else if (message.type === "element_removed") {
        elements = elements.filter(function (el) { return el.id !== message.element_id; });
        render();
      } else if (message.type === "board_cleared") {
        elements = [];
        previews = {};
        ownPreview = null;
        render();
      } else if (message.type === "cursor") {
        showCursor(message);
      } else if (message.type === "error") {
        setStatus(message.message, "status-down");
        setTimeout(function () { setStatus("Live", "status-live"); }, 3000);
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
      li.textContent = person.username === config.username ? person.username + " (you)" : person.username;
      presenceEl.appendChild(li);
    });
  }

  // ---------- remote cursors ----------
  var cursorEls = {};
  var cursorTimers = {};
  function showCursor(message) {
    var el = cursorEls[message.username];
    if (!el) {
      el = document.createElement("div");
      el.className = "remote-cursor";
      var dot = document.createElement("span");
      dot.className = "dot";
      dot.style.background = message.colour;
      var name = document.createElement("span");
      name.className = "name";
      name.style.background = message.colour;
      name.textContent = message.username;
      el.appendChild(dot);
      el.appendChild(name);
      cursorLayer.appendChild(el);
      cursorEls[message.username] = el;
    }
    el.style.display = "block";
    el.style.left = (message.x / config.width) * 100 + "%";
    el.style.top = (message.y / config.height) * 100 + "%";
    clearTimeout(cursorTimers[message.username]);
    cursorTimers[message.username] = setTimeout(function () {
      el.style.display = "none";
    }, 4000);
  }

  // ---------- drawing input ----------
  function toLogical(event) {
    var rect = canvas.getBoundingClientRect();
    return [
      ((event.clientX - rect.left) / rect.width) * config.width,
      ((event.clientY - rect.top) / rect.height) * config.height,
    ];
  }

  var lastChunkAt = 0;
  var pendingPoints = [];

  function flushChunk() {
    if (!drawing || !pendingPoints.length) return;
    send({
      type: "stroke_chunk",
      client_id: drawing.client_id,
      points: pendingPoints,
      colour: colour,
      width: tool === "eraser" ? brushWidth * 3 : brushWidth,
      eraser: tool === "eraser",
    });
    pendingPoints = [];
    lastChunkAt = Date.now();
  }

  canvas.addEventListener("pointerdown", function (event) {
    if (!config.canDraw) return;
    event.preventDefault();
    canvas.setPointerCapture(event.pointerId);
    var point = toLogical(event);

    if (tool === "text") {
      var text = window.prompt("Text label:");
      if (text && text.trim()) {
        send({
          type: "element_add",
          kind: "text",
          client_id: nextClientId(),
          data: { x: point[0], y: point[1], text: text.trim(), colour: colour, size: 28 },
        });
      }
      return;
    }

    drawing = { client_id: nextClientId(), start: point, points: [point] };
    if (tool === "pen" || tool === "eraser") {
      ownPreview = {
        kind: "stroke",
        client_id: drawing.client_id,
        data: {
          points: drawing.points,
          colour: colour,
          width: tool === "eraser" ? brushWidth * 3 : brushWidth,
          eraser: tool === "eraser",
        },
      };
      pendingPoints = [point];
      flushChunk();
    } else {
      ownPreview = {
        kind: "shape",
        client_id: drawing.client_id,
        data: { shape: tool, x1: point[0], y1: point[1], x2: point[0], y2: point[1], colour: colour, width: brushWidth },
      };
    }
    render();
  });

  var lastCursorAt = 0;
  canvas.addEventListener("pointermove", function (event) {
    var point = toLogical(event);

    if (Date.now() - lastCursorAt > 60) {
      lastCursorAt = Date.now();
      send({ type: "cursor", x: point[0], y: point[1] });
    }

    if (!drawing || !config.canDraw) return;
    if (tool === "pen" || tool === "eraser") {
      drawing.points.push(point);
      pendingPoints.push(point);
      if (Date.now() - lastChunkAt > 40 || pendingPoints.length >= 12) flushChunk();
    } else if (ownPreview && ownPreview.kind === "shape") {
      ownPreview.data.x2 = point[0];
      ownPreview.data.y2 = point[1];
      if (Date.now() - lastChunkAt > 50) {
        lastChunkAt = Date.now();
        send({ type: "preview_shape", client_id: drawing.client_id, data: ownPreview.data });
      }
    }
    render();
  });

  function finishDrawing() {
    if (!drawing) return;
    if (tool === "pen" || tool === "eraser") {
      flushChunk();
      send({
        type: "element_add",
        kind: "stroke",
        client_id: drawing.client_id,
        data: ownPreview.data,
      });
    } else if (ownPreview && ownPreview.kind === "shape") {
      var data = ownPreview.data;
      var moved = Math.abs(data.x2 - data.x1) > 2 || Math.abs(data.y2 - data.y1) > 2;
      if (moved) {
        send({ type: "element_add", kind: "shape", client_id: drawing.client_id, data: data });
      } else {
        ownPreview = null;
        render();
      }
    }
    drawing = null;
  }

  canvas.addEventListener("pointerup", finishDrawing);
  canvas.addEventListener("pointercancel", finishDrawing);

  // ---------- toolbar ----------
  document.querySelectorAll(".tool").forEach(function (button) {
    button.addEventListener("click", function () {
      tool = button.dataset.tool;
      document.querySelectorAll(".tool").forEach(function (b) { b.classList.remove("is-active"); });
      button.classList.add("is-active");
    });
  });

  var colourPicker = document.getElementById("colour-picker");
  document.querySelectorAll(".swatch").forEach(function (button) {
    button.addEventListener("click", function () {
      colour = button.dataset.colour;
      colourPicker.value = colour;
      document.querySelectorAll(".swatch").forEach(function (b) { b.classList.remove("is-active"); });
      button.classList.add("is-active");
    });
  });
  colourPicker.addEventListener("input", function () {
    colour = colourPicker.value;
    document.querySelectorAll(".swatch").forEach(function (b) { b.classList.remove("is-active"); });
  });

  var widthInput = document.getElementById("brush-width");
  widthInput.addEventListener("input", function () {
    brushWidth = parseInt(widthInput.value, 10);
    document.getElementById("brush-width-value").textContent = brushWidth;
  });

  document.getElementById("undo-btn").addEventListener("click", function () {
    send({ type: "undo" });
  });
  document.getElementById("redo-btn").addEventListener("click", function () {
    send({ type: "redo" });
  });
  var clearBtn = document.getElementById("clear-btn");
  if (clearBtn) {
    clearBtn.addEventListener("click", function () {
      if (window.confirm("Clear the whole board for everyone? This cannot be undone.")) {
        send({ type: "clear" });
      }
    });
  }

  document.getElementById("copy-link").addEventListener("click", function () {
    var url = window.location.href;
    if (navigator.clipboard) {
      navigator.clipboard.writeText(url);
      this.textContent = "Link copied";
      var button = this;
      setTimeout(function () { button.textContent = "Copy board link"; }, 2000);
    } else {
      window.prompt("Copy this board link:", url);
    }
  });

  // ---------- export ----------
  function download(blob, filename) {
    var link = document.createElement("a");
    link.href = URL.createObjectURL(blob);
    link.download = filename;
    link.click();
    setTimeout(function () { URL.revokeObjectURL(link.href); }, 2000);
  }

  document.getElementById("export-png").addEventListener("click", function () {
    var scale = 2;
    var out = document.createElement("canvas");
    out.width = config.width * scale;
    out.height = config.height * scale;
    renderInto(out.getContext("2d"), scale, "#ffffff");
    out.toBlob(function (blob) {
      if (blob) download(blob, "boardflow-board-" + config.boardId + ".png");
    }, "image/png");
  });

  function escapeXml(text) {
    return text
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  document.getElementById("export-svg").addEventListener("click", function () {
    var parts = [
      '<svg xmlns="http://www.w3.org/2000/svg" width="' + config.width +
        '" height="' + config.height + '" viewBox="0 0 ' + config.width + " " + config.height + '">',
      '<rect width="100%" height="100%" fill="#ffffff"/>',
    ];
    elements.forEach(function (element) {
      var data = element.data;
      if (element.kind === "stroke") {
        // SVG has no destination-out eraser; eraser strokes are
        // drawn white, which matches the white export background.
        var stroke = data.eraser ? "#ffffff" : data.colour;
        var points = data.points.map(function (p) { return p[0] + "," + p[1]; }).join(" ");
        parts.push(
          '<polyline points="' + points + '" fill="none" stroke="' + stroke +
            '" stroke-width="' + data.width + '" stroke-linecap="round" stroke-linejoin="round"/>'
        );
      } else if (element.kind === "shape") {
        var common = ' fill="none" stroke="' + data.colour + '" stroke-width="' + data.width + '"/>';
        if (data.shape === "line") {
          parts.push('<line x1="' + data.x1 + '" y1="' + data.y1 + '" x2="' + data.x2 + '" y2="' + data.y2 + '"' + common);
        } else if (data.shape === "rectangle") {
          parts.push(
            '<rect x="' + Math.min(data.x1, data.x2) + '" y="' + Math.min(data.y1, data.y2) +
              '" width="' + Math.abs(data.x2 - data.x1) + '" height="' + Math.abs(data.y2 - data.y1) + '"' + common
          );
        } else {
          parts.push(
            '<ellipse cx="' + (data.x1 + data.x2) / 2 + '" cy="' + (data.y1 + data.y2) / 2 +
              '" rx="' + Math.abs(data.x2 - data.x1) / 2 + '" ry="' + Math.abs(data.y2 - data.y1) / 2 + '"' + common
          );
        }
      } else if (element.kind === "text") {
        parts.push(
          '<text x="' + data.x + '" y="' + (data.y + data.size) + '" font-family="system-ui, sans-serif" ' +
            'font-size="' + data.size + '" font-weight="600" fill="' + data.colour + '">' +
            escapeXml(data.text) + "</text>"
        );
      }
    });
    parts.push("</svg>");
    download(
      new Blob([parts.join("\n")], { type: "image/svg+xml" }),
      "boardflow-board-" + config.boardId + ".svg"
    );
  });

  window.addEventListener("resize", render);
  document.addEventListener("boardflow:theme", render);

  render();
  connect();
})();
