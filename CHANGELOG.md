# Changelog

## 1.0.0 - 21 December 2026

First release of BoardFlow, a collaborative whiteboard.

- Infinite canvas with camera pan/zoom, grid, dark mode and touch
  support; Excalidraw-style tools and shortcuts (V H R D O A L P
  T E K plus number keys) with a tested help panel.
- Element scene: rectangle, diamond, ellipse, line, arrow,
  freedraw, text, stamps, frames, lesson blocks, spreadsheet
  tables with formulas and live charts, Python code graphs.
- Selection with move, resize, rotate, multi-select, marquee,
  duplicate, z-order and full undo/redo history.
- Arrows bind to shapes and stay attached through move, resize
  and rotation.
- Brushes: pen, pencil, marker, speed brush, spray, rainbow;
  element eraser; optional sketchy style.
- Real-time collaboration: element operations with versions,
  presence with per-person cursor colours, remote cursors, laser
  pointer, presenter mode with follow and frame stepping.
- Roles (owner/editor/viewer) enforced on page, socket and code
  execution; join codes and member management.
- Python code graphs: restricted matplotlib runner with starter
  templates, stdout and clean errors.
- Export PNG, SVG and scene JSON with import.
- Demo seed with three boards; Docker/Redis option; 69 Django
  tests and 40 node tests.
