# BoardFlow architecture

BoardFlow is a Django + Channels app. Daphne serves HTTP pages and
the board WebSocket from one process. The browser client is plain
HTML/CSS/JS with an HTML5 canvas - no build step.

## Layers

```
Browser (canvas, tools, panels)
  boards/static/boards/board.js       scene, camera, input, sync
  boards/static/boards/geometry.js    pure math (node-tested)
  boards/static/boards/formula.js     spreadsheet engine (node-tested)
  boards/static/boards/shortcuts.js   shortcut registry (node-tested)
        |  WebSocket element operations + HTTP pages
Django + Channels (Daphne)
  boards/consumers.py   live ops, presence, laser, presenter
  boards/views.py       accounts, boards, members, run-code
  boards/board_templates.py  starter scenes for new boards
  boards/validation.py  server-side element payload checks
  boards/code_runner.py restricted Python chart execution
  boards/models.py      Board, Membership, BoardElement
SQLite (default) - elements stored as JSON payloads
```

## The element scene

Every element is one row: type, world position/size, rotation
angle, colours, stroke width, opacity, z-order, version, and a
JSON payload for type-specific data (points, text, table cells,
code + chart image, bindings...). Opening a board replays elements
in z-order, so late joiners see the full scene.

Sync is operation-based: create / update / delete / restore /
clear / background, broadcast to the board group. Each element has
a version counter incremented by the server on every accepted
update; clients ignore older versions. Conflict rule is
**last-write-wins per element** - there is no operational
transform. Dragging streams throttled updates (about every 60 ms)
so movement looks live without flooding the socket.

## Arrow bindings

A binding anchor `{elementId, fx, fy}` expresses the bound point
as a fraction of the shape's width/height from its centre, in the
shape's own unrotated frame. The endpoint is recomputed from the
anchor whenever the shape moves, resizes or rotates - which is
why rotation keeps the arrow attached. This math lives in
`geometry.js` and is covered by node tests, including the two
behaviours that matter most: arrow follows move, arrow stays
attached through rotation.

## Camera and rendering

Elements live in world coordinates on an infinite board. The
camera is `{x, y, zoom}`; rendering applies the camera transform
to a single canvas. Hit-testing transforms the pointer into each
element's unrotated frame, so selection is rotation-aware at any
zoom. Frames render behind everything else. The grid step adapts
to zoom. Export renders the same scene offscreen (PNG) or as
vector markup (SVG).

## Presence, laser, presenter

Presence is connection-counted per user (two tabs = one person)
with a stable cursor colour per username. Cursors and the laser
pointer travel in world coordinates, so they land correctly at
any pan/zoom. The laser is broadcast only - never persisted.

Presenter mode: an owner/editor starts presenting; their camera
is broadcast (throttled) and followers track it. Manual pan/zoom
breaks follow. Frame stepping (PageDown/PageUp) animates the
presenter camera to each frame in z-order; followers see the same
movement through the camera broadcast.

Presence and presenter state live in the Daphne process memory,
matching the default in-memory channel layer. The optional Redis
channel layer (docker-compose) shares element operations between
processes, but presence/presenter state would still need a shared
store before running several web processes - a stated limitation.

## Spreadsheet and charts

Table elements store raw cell strings. `formula.js` computes the
sheet fresh after every edit: references, ranges, SUM / AVERAGE /
MIN / MAX / COUNT, precedence, cycle detection, clean error
markers. Chart elements point at a table id and render from its
current computed values, so editing cells updates charts live on
every screen. Cell edits sync as ordinary element updates.

## Python code graphs

Code runs server-side only for owners/editors. `code_runner.py`
checks the code with an AST allowlist (matplotlib, numpy, math,
statistics, random, datetime, collections, itertools; no file,
network or process access; no dunder tricks), then executes it in
a separate subprocess with a hard timeout, CPU/memory/file-size
resource limits, a throwaway working directory and a minimal
environment. The matplotlib figure is returned as a PNG data URL
and stored in the element with its code, so re-running updates
the same element for everyone.

Honest limit: this reduces risk but is not a hardened sandbox
for untrusted strangers. It is built for trusted class/team use.


## Board templates

New boards can start Blank or from Lesson, Brainstorm, Kanban and
Flowchart templates. `board_templates.py` builds ordinary element
payloads, resolves template-internal references (arrow bindings)
to the new database ids, validates each payload with the live-edit
rules, and stores the elements in z-order. Nothing in a template is
special after creation: every shape, block, card and arrow can be
moved, edited or deleted like hand-drawn content.


## Element locking

Lock state lives in the element payload (`locked`, `lockedBy`).
The consumer is the authority: an update to a locked element is
refused unless it is an unlock by the locker or board owner with
no other changes; locking likewise must be a lock-only change, and
the server stamps `lockedBy` from the authenticated user rather
than trusting the client. Deletes and restores of locked elements
are refused, board clear preserves them, and moving/deleting a
shape is refused while a locked arrow is bound to it.


## Image elements

Uploaded and pasted images are stored as data URLs in the element
payload, like code-graph charts. The client checks type and size
before reading the file; the server independently checks the data
URL type, base64 validity, decoded size and file signature, and
only accepts PNG, JPEG, GIF and WebP. SVG uploads are refused.


## Copy, paste and duplicate

Copy stores the selected element payloads in local storage (and,
where the browser allows, as a JSON envelope on the system
clipboard), so paste works within a board and across boards.
Pasting creates new elements first, then remaps arrow bindings and
chart table ids from the copied ids to the new server ids once
every create is confirmed. Copies start unlocked. Duplicating a
whole board is a server-side copy of its visible elements and
background into a new board owned by the copier, with the same
reference remapping; members are not copied.


## Minimap

The minimap maps the union of content bounds and the current
viewport into a small canvas, preserving aspect ratio. The mapping
(`minimapTransform`, `worldToMinimap`, `minimapToWorld`) lives in
`geometry.js` with node tests, including the empty-board case.
Clicking or dragging on the minimap recentres the camera; the blue
rectangle always shows the live viewport.


## Comments

Comment threads are `BoardComment` rows: a root row carries the pin
position in world coordinates, replies point at the root. The board
page receives existing threads in its config; create, reply,
resolve and delete travel over the same WebSocket and broadcast to
the board group. Every member may comment and reply, including
viewers - drawing permission is separate and unchanged. A thread
can be resolved by its author, any editor, or the board owner;
deleting is limited to the comment author or the board owner, and
deleting a root deletes its replies. Clearing the drawing does not
delete comments. Duplicating a board copies its threads.
