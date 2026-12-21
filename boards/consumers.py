"""Live board WebSocket consumer.

One socket per open board page. The consumer:

- refuses anonymous users and non-members before accepting,
- tracks presence (connection-counted per user, so two tabs still
  count as one person) and broadcasts join/leave,
- streams in-progress strokes and shape previews to everyone else
  so drawing appears as it happens,
- saves finished elements to the database and broadcasts them,
- enforces roles on the server: viewers can watch but every draw,
  undo or clear message from a viewer is refused; only the owner
  can clear the board,
- broadcasts remote cursors with name labels.

Sync model, honestly: finished elements are broadcast last-write
style in arrival order. There is no operational transform - two
people drawing at the same moment simply both appear, which is
exactly right for a whiteboard.
"""

import hashlib
import time

from channels.db import database_sync_to_async
from channels.generic.websocket import AsyncJsonWebsocketConsumer

from .models import Board, BoardElement, Membership
from .validation import ElementError, validate_cursor, validate_element

# Presence registry: board_id -> {user_id: {"username": str, "count": int}}
# In-memory, matching the default in-memory channel layer: one Daphne
# process sees everyone. With Redis and several processes, presence
# would need to move into Redis too (see README limitations).
PRESENCE = {}

CURSOR_COLOURS = [
    "#dc2626", "#2563eb", "#16a34a", "#f59e0b",
    "#9333ea", "#0891b2", "#db2777", "#65a30d",
]

# Simple per-connection flood guard.
RATE_LIMIT_MESSAGES = 600
RATE_LIMIT_WINDOW_SECONDS = 10


def cursor_colour(username):
    digest = hashlib.md5(username.encode("utf-8")).hexdigest()
    return CURSOR_COLOURS[int(digest, 16) % len(CURSOR_COLOURS)]


class BoardConsumer(AsyncJsonWebsocketConsumer):
    async def connect(self):
        self.user = self.scope.get("user")
        self.board_id = int(self.scope["url_route"]["kwargs"]["board_id"])
        self.group_name = f"board_{self.board_id}"
        self._message_times = []

        if not self.user or not self.user.is_authenticated:
            await self.close(code=4401)
            return

        self.role = await self._get_role()
        if self.role is None:
            await self.close(code=4403)
            return

        await self.channel_layer.group_add(self.group_name, self.channel_name)
        await self.accept()

        presence = self._presence_join()
        await self.send_json(
            {
                "type": "ready",
                "role": self.role,
                "can_draw": self.can_draw,
                "presence": presence,
            }
        )
        await self._broadcast_presence()

    async def disconnect(self, code):
        if getattr(self, "role", None) is None:
            return
        await self.channel_layer.group_discard(self.group_name, self.channel_name)
        self._presence_leave()
        await self._broadcast_presence()

    @property
    def can_draw(self):
        return self.role in (Membership.Role.OWNER, Membership.Role.EDITOR)

    # -- presence ----------------------------------------------------
    def _presence_join(self):
        board_presence = PRESENCE.setdefault(self.board_id, {})
        entry = board_presence.setdefault(
            self.user.id, {"username": self.user.username, "count": 0}
        )
        entry["count"] += 1
        return self._presence_list()

    def _presence_leave(self):
        board_presence = PRESENCE.get(self.board_id, {})
        entry = board_presence.get(self.user.id)
        if entry:
            entry["count"] -= 1
            if entry["count"] <= 0:
                del board_presence[self.user.id]
        if not board_presence:
            PRESENCE.pop(self.board_id, None)

    def _presence_list(self):
        board_presence = PRESENCE.get(self.board_id, {})
        return sorted(
            (
                {"username": e["username"], "colour": cursor_colour(e["username"])}
                for e in board_presence.values()
            ),
            key=lambda item: item["username"].lower(),
        )

    async def _broadcast_presence(self):
        await self.channel_layer.group_send(
            self.group_name,
            {"type": "board.presence", "presence": self._presence_list()},
        )

    async def board_presence(self, event):
        await self.send_json({"type": "presence", "presence": event["presence"]})

    # -- receiving ---------------------------------------------------
    async def receive_json(self, content, **kwargs):
        if not self._within_rate_limit():
            await self._error("You are sending too fast. Slow down a little.")
            return
        if not isinstance(content, dict):
            await self._error("Message must be an object.")
            return

        message_type = content.get("type")
        handler = {
            "stroke_chunk": self._handle_stroke_chunk,
            "preview_shape": self._handle_preview_shape,
            "element_add": self._handle_element_add,
            "undo": self._handle_undo,
            "redo": self._handle_redo,
            "clear": self._handle_clear,
            "cursor": self._handle_cursor,
        }.get(message_type)
        if handler is None:
            await self._error("Unknown message type.")
            return
        await handler(content)

    def _within_rate_limit(self):
        now = time.monotonic()
        self._message_times = [
            t for t in self._message_times if now - t < RATE_LIMIT_WINDOW_SECONDS
        ]
        self._message_times.append(now)
        return len(self._message_times) <= RATE_LIMIT_MESSAGES

    async def _error(self, message):
        await self.send_json({"type": "error", "message": message})

    async def _require_draw(self):
        if self.can_draw:
            return True
        await self._error("Viewers cannot draw on this board.")
        return False

    async def _handle_stroke_chunk(self, content):
        """In-progress stroke points: broadcast live, never saved."""
        if not await self._require_draw():
            return
        try:
            cleaned = validate_element(
                BoardElement.Kind.STROKE,
                {
                    "points": content.get("points"),
                    "colour": content.get("colour"),
                    "width": content.get("width"),
                    "eraser": content.get("eraser", False),
                },
            )
        except ElementError as exc:
            await self._error(str(exc))
            return
        await self.channel_layer.group_send(
            self.group_name,
            {
                "type": "board.stroke_chunk",
                "sender": self.channel_name,
                "client_id": str(content.get("client_id", ""))[:64],
                "username": self.user.username,
                **cleaned,
            },
        )

    async def board_stroke_chunk(self, event):
        if event["sender"] == self.channel_name:
            return
        await self.send_json(
            {
                "type": "stroke_chunk",
                "client_id": event["client_id"],
                "username": event["username"],
                "points": event["points"],
                "colour": event["colour"],
                "width": event["width"],
                "eraser": event["eraser"],
            }
        )

    async def _handle_preview_shape(self, content):
        if not await self._require_draw():
            return
        try:
            cleaned = validate_element(BoardElement.Kind.SHAPE, content.get("data"))
        except ElementError as exc:
            await self._error(str(exc))
            return
        await self.channel_layer.group_send(
            self.group_name,
            {
                "type": "board.preview_shape",
                "sender": self.channel_name,
                "client_id": str(content.get("client_id", ""))[:64],
                "username": self.user.username,
                "data": cleaned,
            },
        )

    async def board_preview_shape(self, event):
        if event["sender"] == self.channel_name:
            return
        await self.send_json(
            {
                "type": "preview_shape",
                "client_id": event["client_id"],
                "username": event["username"],
                "data": event["data"],
            }
        )

    async def _handle_element_add(self, content):
        if not await self._require_draw():
            return
        kind = content.get("kind")
        try:
            cleaned = validate_element(kind, content.get("data"))
        except ElementError as exc:
            await self._error(str(exc))
            return
        element = await self._save_element(kind, cleaned)
        await self.channel_layer.group_send(
            self.group_name,
            {
                "type": "board.element_added",
                "element": element,
                "client_id": str(content.get("client_id", ""))[:64],
            },
        )

    async def board_element_added(self, event):
        await self.send_json(
            {
                "type": "element_added",
                "element": event["element"],
                "client_id": event.get("client_id", ""),
            }
        )

    async def _handle_undo(self, content):
        if not await self._require_draw():
            return
        element_id = await self._undo_own()
        if element_id is None:
            await self._error("Nothing of yours to undo.")
            return
        await self.channel_layer.group_send(
            self.group_name,
            {"type": "board.element_removed", "element_id": element_id},
        )

    async def board_element_removed(self, event):
        await self.send_json(
            {"type": "element_removed", "element_id": event["element_id"]}
        )

    async def _handle_redo(self, content):
        if not await self._require_draw():
            return
        element = await self._redo_own()
        if element is None:
            await self._error("Nothing of yours to redo.")
            return
        await self.channel_layer.group_send(
            self.group_name,
            {"type": "board.element_added", "element": element, "client_id": ""},
        )

    async def _handle_clear(self, content):
        if self.role != Membership.Role.OWNER:
            await self._error("Only the board owner can clear the board.")
            return
        await self._clear_board()
        await self.channel_layer.group_send(
            self.group_name, {"type": "board.cleared"}
        )

    async def board_cleared(self, event):
        await self.send_json({"type": "board_cleared"})

    async def _handle_cursor(self, content):
        try:
            cleaned = validate_cursor(content)
        except ElementError:
            return  # Cursors are decoration; drop bad ones silently.
        await self.channel_layer.group_send(
            self.group_name,
            {
                "type": "board.cursor",
                "sender": self.channel_name,
                "username": self.user.username,
                "colour": cursor_colour(self.user.username),
                **cleaned,
            },
        )

    async def board_cursor(self, event):
        if event["sender"] == self.channel_name:
            return
        await self.send_json(
            {
                "type": "cursor",
                "username": event["username"],
                "colour": event["colour"],
                "x": event["x"],
                "y": event["y"],
            }
        )

    # -- database ----------------------------------------------------
    @database_sync_to_async
    def _get_role(self):
        board = Board.objects.filter(pk=self.board_id).first()
        if board is None:
            return None
        return board.role_for(self.user)

    @database_sync_to_async
    def _save_element(self, kind, cleaned):
        element = BoardElement.objects.create(
            board_id=self.board_id, author=self.user, kind=kind, data=cleaned
        )
        Board.objects.filter(pk=self.board_id).update(updated_at=element.created_at)
        return element.to_payload()

    @database_sync_to_async
    def _undo_own(self):
        element = (
            BoardElement.objects.filter(
                board_id=self.board_id, author=self.user, is_deleted=False
            )
            .order_by("-id")
            .first()
        )
        if element is None:
            return None
        element.undo()
        return element.pk

    @database_sync_to_async
    def _redo_own(self):
        element = (
            BoardElement.objects.filter(
                board_id=self.board_id,
                author=self.user,
                is_deleted=True,
                undone_at__isnull=False,
            )
            .order_by("-undone_at", "-id")
            .first()
        )
        if element is None:
            return None
        element.redo()
        return element.to_payload()

    @database_sync_to_async
    def _clear_board(self):
        BoardElement.objects.filter(board_id=self.board_id).delete()
