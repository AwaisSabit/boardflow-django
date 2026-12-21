# BoardFlow

A collaborative whiteboard where everyone draws together in real
time - an infinite, Excalidraw-style board with shapes, bound
arrows, brushes, a laser pointer, presenter mode, Python code
graphs, a spreadsheet with formulas, textbook frames and doodle
stamps. Built with Django, Channels and plain canvas JavaScript.

Built as part of a 30-day portfolio challenge, Nov–Dec 2026.

## Features

**Canvas and camera**
- Infinite whiteboard: pan (hand tool, space+drag, middle mouse,
  scroll, touch), zoom to cursor (Ctrl+wheel, pinch, buttons,
  percentage, reset, fit-to-content, zoom-to-selection
  Shift+2), adaptive grid (toggleable), board background colour.
  A minimap shows all board content and your current viewport;
  click or drag on it to jump around a large board.
- Dark mode, responsive layout, touch drawing.

**Elements and tools** (Excalidraw shortcuts: V H R D O A L P T E K)
- Rectangle, diamond, ellipse, line, arrow, freedraw, text.
- Brushes: pen, pencil, marker, speed-sensitive brush, spray,
  rainbow. Stroke and fill palettes plus custom colours, brush
  size, opacity. Optional sketchy (hand-drawn jitter) style.
- Selection: click, shift-click multi-select, marquee, drag to
  move, resize handles, rotate handle, duplicate, delete,
  bring forward / send backward, arrow-key nudge.
- Element locking (Lock button or Ctrl+Shift+L): locked elements
  show a red lock badge and cannot be moved, edited, restyled or
  deleted - enforced on the server. Only the person who locked an
  element, or the board owner, can unlock it. Clearing the board
  leaves locked elements in place.
- **Arrows bind to shapes:** draw an arrow endpoint onto a shape
  and it attaches - moving, resizing or **rotating** the shape
  keeps the arrow attached. Drag endpoints to rebind or unbind;
  a green highlight shows the binding target.
- Full undo/redo history (create, move, rotate, resize, delete,
  style, clear) and a shortcuts help panel (press `?`) that is
  tested against the actual handlers.

**Collaboration**
- Start from a template: Blank, Lesson (textbook pages),
  Brainstorm (topic and branches), Kanban (To do / Doing / Done)
  or Flowchart (bound arrows). Template content is made of real,
  editable board elements.
- Accounts, boards with join codes and shareable links, roles:
  owner, editor, viewer. Owner invites/removes members, changes
  roles, renames, deletes. Viewers watch only - enforced on the
  server, not just in the UI.
- Live element sync with per-element versions, presence with a
  distinct cursor colour and name label per person, remote
  cursors correct under pan/zoom.
- **Laser pointer (K):** presenter's dot with a fading trail,
  broadcast live, never saved.
- **Presenter mode:** owner/editor presents; followers track the
  presenter's camera live; manual pan/zoom breaks follow;
  PageDown/PageUp steps through textbook frames.

**Python code graphs (G)**
- Place a code element, write Python (matplotlib, numpy, math...),
  press Run, and the chart appears on the board for everyone.
  Starter templates (line, bar, scatter, pie, sine, histogram),
  captured print output, clean error messages, re-run updates the
  same element in place.

**Spreadsheet (S)**
- Editable grid on the board: click a cell, type, Tab/Enter to
  move, add/remove rows and columns, header row, number
  alignment, paste CSV/TSV, export CSV.
- Formulas: references, ranges, `+ - * /` with parentheses, and
  SUM, AVERAGE, MIN, MAX, COUNT. Dependents recalculate live;
  errors show clean markers (`#DIV/0!`, `#VALUE!`, `#CYCLE!`).
- Insert a bar/line/pie chart from the table; editing cells
  updates the chart live for everyone.

**Textbook mode**
- Titled frames (pages) on the infinite board with a frames
  panel; presenter steps through them page by page.
- Lesson blocks: heading, paragraph, worked example, and
  practice question with a hidden answer that reveals on click -
  the reveal broadcasts to everyone.

**Doodle**
- Stamps: star, heart, smiley, check, cross, thumbs-up,
  lightbulb, question mark - movable, rotatable, coloured.
- Spray and rainbow pens alongside the normal brushes.

**Export**
- PNG (full content bounds, high resolution), SVG, and scene
  JSON export/import (bindings remapped on import).

## Run it

Windows:

```bat
cd boardflow-django
python -m venv .venv
.venv\Scripts\activate
pip install -r requirements.txt
python manage.py migrate
python manage.py seed_demo
daphne -b 127.0.0.1 -p 8000 config.asgi:application
```

macOS / Linux:

```bash
cd boardflow-django
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
python manage.py migrate
python manage.py seed_demo
daphne -b 127.0.0.1 -p 8000 config.asgi:application
```

Then open http://127.0.0.1:8000/ and log in with a demo account:
`ali`, `ahmed`, `fatima` or `ayesha`, password `demo12345`.
The seed creates three boards: a lesson diagram with a bound
arrow, a planning sketch with a spreadsheet and its chart, and a
textbook lesson with two frames, a worked example, a practice
question and a Python code graph.

### Two-browser test

1. Log in as `ali` in one browser (or a normal window) and open
   the Textbook Lesson board.
2. Log in as `fatima` in a second browser (or a private window)
   and open the same board.
3. Draw, move and rotate shapes in one window - they move live in
   the other. Try the laser (K), then Present in one window and
   Follow presenter in the other; step frames with PageDown.
4. Log in as `ayesha` (viewer on that board): tools are disabled
   and the server refuses drawing, laser and presenting.

## Tests

Django/Channels suite (94 tests): accounts, board pages, templates and
roles, consumer operations with versions, permissions on every
operation, presence counting, laser broadcast without
persistence, presenter start/camera/stop, table sync, block
reveal, code runner safety, seed idempotence.

JavaScript modules are tested under node (43 tests): geometry
(rotation, hit-testing, arrow binding through move/rotate/resize),
the formula engine (references, ranges, functions, recalculation,
errors), and shortcut completeness (help panel vs handlers).

```bash
python manage.py test boards
node tests_js/geometry.test.js
node tests_js/formula.test.js
node tests_js/shortcuts.test.js
```

## Limitations (honest)

- **Sync is last-write-wins per element.** No operational
  transform: two people editing the same element at the same
  moment resolve to whoever wrote last.
- **Single-process by default.** The in-memory channel layer,
  presence and presenter state live in one Daphne process. A
  Redis channel layer is included for bigger deployments
  (`BOARDFLOW_REDIS_URL`, docker-compose), but presence/presenter
  state would need a shared store before running several web
  processes.
- **Code execution is restricted, not a hardened sandbox.**
  Allowlisted imports, no file/network/process access, subprocess
  with timeout and resource limits - good for a trusted class or
  team, not safe to expose to untrusted strangers.
- Table editing overlay assumes the table is not rotated;
  rotate it back to edit cells comfortably. SVG export renders
  stamps and charts as labelled boxes (PNG renders them fully).
- The sketchy style is a light jitter effect, not a full
  hand-drawn rendering engine.
- No end-to-end encryption; board content is stored as JSON in
  the database. Change `BOARDFLOW_SECRET_KEY` and set
  `BOARDFLOW_DEBUG=0` before any real deployment.

## Tech

Django 5.2, Channels, Daphne, SQLite by default, matplotlib +
numpy for code graphs, plain HTML/CSS/JS canvas client with no
build step. See `docs/ARCHITECTURE.md` for how the scene, sync,
bindings, presenter mode and code runner fit together.
