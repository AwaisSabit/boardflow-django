"use strict";
/*
 * BoardFlow keyboard shortcuts: the single source of truth.
 *
 * The help panel renders from SHORTCUT_GROUPS, and the board's key
 * handler dispatches through HANDLERS by action name. A node test
 * (tests_js/shortcuts.test.js) proves every listed shortcut has a
 * handler entry and every handler is listed - no dead shortcuts in
 * the help panel, no hidden ones missing from it.
 *
 * Letter keys follow Excalidraw: V selection, H hand, R rectangle,
 * D diamond, O ellipse, A arrow, L line, P pen, T text, E eraser,
 * K laser. Number keys mirror Excalidraw too. Shortcuts never fire
 * while typing in a text element, input or textarea.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory();
  } else {
    root.BoardShortcuts = factory();
  }
})(typeof self !== "undefined" ? self : this, function () {
  var SHORTCUT_GROUPS = [
    {
      title: "Tools",
      items: [
        { keys: "V or 1", action: "tool-select", label: "Selection" },
        { keys: "H", action: "tool-hand", label: "Hand (pan the board)" },
        { keys: "R or 2", action: "tool-rectangle", label: "Rectangle" },
        { keys: "D or 3", action: "tool-diamond", label: "Diamond" },
        { keys: "O or 4", action: "tool-ellipse", label: "Ellipse / circle" },
        { keys: "A or 5", action: "tool-arrow", label: "Arrow (binds to shapes)" },
        { keys: "L or 6", action: "tool-line", label: "Line" },
        { keys: "P or 7", action: "tool-pen", label: "Pen (freedraw)" },
        { keys: "T or 8", action: "tool-text", label: "Text" },
        { keys: "E or 0", action: "tool-eraser", label: "Eraser (removes elements)" },
        { keys: "K", action: "tool-laser", label: "Laser pointer" },
        { keys: "C", action: "tool-comment", label: "Comment pin" },
        { keys: "G", action: "tool-codegraph", label: "Python code graph" },
        { keys: "S", action: "tool-table", label: "Spreadsheet table" },
        { keys: "F", action: "tool-frame", label: "Textbook frame (page)" },
        { keys: "M", action: "tool-stamp", label: "Doodle stamp" },
        { keys: "I", action: "insert-image", label: "Insert image (or paste one)" },
      ],
    },
    {
      title: "Editing",
      items: [
        { keys: "Delete / Backspace", action: "delete", label: "Delete selection" },
        { keys: "Ctrl+Z", action: "undo", label: "Undo" },
        { keys: "Ctrl+Shift+Z or Ctrl+Y", action: "redo", label: "Redo" },
        { keys: "Ctrl+D", action: "duplicate", label: "Duplicate selection" },
        { keys: "Ctrl+Shift+L", action: "lock-toggle", label: "Lock / unlock selection" },
        { keys: "Ctrl+C", action: "copy", label: "Copy selection" },
        { keys: "Ctrl+X", action: "cut", label: "Cut selection" },
        { keys: "Ctrl+V", action: "paste", label: "Paste elements or an image" },
        { keys: "Ctrl+A", action: "select-all", label: "Select all" },
        { keys: "Arrow keys", action: "nudge", label: "Nudge selection" },
        { keys: "Shift+Arrow keys", action: "nudge-big", label: "Nudge selection (bigger step)" },
        { keys: "Esc", action: "escape", label: "Cancel / deselect / close panel" },
        { keys: "Double-click", action: "edit-text", label: "Edit text, table, code or block" },
      ],
    },
    {
      title: "View",
      items: [
        { keys: "Space + drag", action: "space-pan", label: "Pan the board" },
        { keys: "Mouse wheel", action: "wheel-pan", label: "Scroll to pan" },
        { keys: "Ctrl + mouse wheel", action: "wheel-zoom", label: "Zoom to cursor" },
        { keys: "Ctrl++ / Ctrl+-", action: "zoom-in-out", label: "Zoom in / out" },
        { keys: "Ctrl+0", action: "zoom-reset", label: "Zoom to 100%" },
        { keys: "Shift+1", action: "zoom-fit", label: "Fit board content to screen" },
        { keys: "Shift+2", action: "zoom-selection", label: "Zoom to selection" },
      ],
    },
    {
      title: "Presenting",
      items: [
        { keys: "Shift+P", action: "present-toggle", label: "Start / stop presenting" },
        { keys: "PageDown / PageUp", action: "frame-step", label: "Next / previous frame while presenting" },
        { keys: "?", action: "help", label: "Open this shortcuts panel" },
      ],
    },
  ];

  /* Every action the key/pointer handlers implement. */
  var HANDLERS = [
    "tool-select", "tool-hand", "tool-rectangle", "tool-diamond",
    "tool-ellipse", "tool-arrow", "tool-line", "tool-pen",
    "tool-text", "tool-eraser", "tool-laser", "tool-comment", "tool-codegraph",
    "tool-table", "tool-frame", "tool-stamp", "insert-image",
    "delete", "undo", "redo", "duplicate", "lock-toggle", "copy", "cut", "paste", "select-all",
    "nudge", "nudge-big", "escape", "edit-text",
    "space-pan", "wheel-pan", "wheel-zoom", "zoom-in-out",
    "zoom-reset", "zoom-fit", "zoom-selection",
    "present-toggle", "frame-step", "help",
  ];

  /* Letter key -> tool name (Excalidraw style). */
  var TOOL_KEYS = {
    v: "select", h: "hand", r: "rectangle", d: "diamond",
    o: "ellipse", a: "arrow", l: "line", p: "pen",
    t: "text", e: "eraser", k: "laser",
    g: "codegraph", s: "table", f: "frame", m: "stamp",
  };

  /* Number key -> tool name (Excalidraw style). */
  var TOOL_NUMBER_KEYS = {
    "1": "select", "2": "rectangle", "3": "diamond", "4": "ellipse",
    "5": "arrow", "6": "line", "7": "pen", "8": "text", "0": "eraser",
  };

  return {
    SHORTCUT_GROUPS: SHORTCUT_GROUPS,
    HANDLERS: HANDLERS,
    TOOL_KEYS: TOOL_KEYS,
    TOOL_NUMBER_KEYS: TOOL_NUMBER_KEYS,
  };
});
