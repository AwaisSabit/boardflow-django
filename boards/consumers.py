"""Live board WebSocket consumer.

One socket per open board page. The consumer:

- refuses anonymous users and non-members before accepting,
- tracks presence (connection-counted per user) with a distinct
  cursor colour per person, and broadcasts join/leave,
- syncs element operations (create / update / delete / clear /
  background) with a per-element version counter, last-write-wins
  per element - no operational transform, stated honestly,
- streams in-progress freedraw strokes so drawing appears live,
- broadcasts remote cursors in world coordinates with name labels,
- broadcasts the laser pointer (presentation only, never saved),
- runs presenter mode: an owner/editor presents, their camera is
  broadcast, followers track it. Viewers can follow and watch;
  only owners/editors can draw, laser or present. That rule is
  enforced here on the server, not just hidden in the UI.
"""

import hashlib
import time

from channels.db import database_sync_to_async
from channels.generic.websocket import AsyncJsonWebsocketConsumer
from django.db.models import Max

from .models import Board, BoardComment, BoardElement, Membership
from .validation import (
    ElementError,
    validate_background,
    validate_comment_body,
    validate_cursor,
    validate_element,
)

# Presence: board_id -> {user_id: {"username", "count", "colour"}}
# Presenter: board_id -> {"user_id", "username"} or absent.
# In-memory, matching the default in-memory channel layer: one
# Daphne process sees everyone. With Redis and several processes,
# presence/presenter state would need to move into Redis too.
PRESENCE = {}
PRESENTERS = {}

CURSOR_COLOURS = [
    "#dc2626", "#2563eb", "#16a34a", "#d97706", "#9333ea",
    "#0891b2", "#db2777", "#65a30d", "#4f46e5", "#b45309",
    "#0f766e", "#be185d",
]

RATE_LIMIT_MESSAGES = 900
RATE_LIMIT_WINDOW_SECONDS = 10


def cursor_colour(username):
    """Stable, distinct-ish colour per person for their cursor."""
    digest = hashlib.md5(username.encode("utf-8")).hexdigest()
    return CURSOR_COLOURS[int(digest, 16) % len(CURSOR_COLOURS)]


class BoardConsumer(AsyncJsonWebsocketConsumer):
    async def connect(self):
        self.user = self.scope.get("user")
        self.board_id = int(self.scope["url_route"]["kwargs"]["board_id"])
        self.group_name = f"board_{self.board_id}"
        self._message_times = []
        self.role = None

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
                "colour": cursor_colour(self.user.username),
                "presence": presence,
                "presenter": self._presenter_payload(),
            }
        )
        await self._broadcast_presence()

    async def disconnect(self, code):
        if self.role is None:
            return
        await self.channel_layer.group_discard(self.group_name, self.channel_name)
        self._presence_leave()
        # If the presenter has fully left, presentation ends.
        presenter = PRESENTERS.get(self.board_id)
        if presenter and presenter["user_id"] == self.user.id:
            if self.user.id not in PRESENCE.get(self.board_id, {}):
                PRESENTERS.pop(self.board_id, None)
                await self.channel_layer.group_send(
                    self.group_name,
                    {"type": "board.presenter", "presenter": None},
                )
        await self._broadcast_presence()

    @property
    def can_draw(self):
        return self.role in (Membership.Role.OWNER, Membership.Role.EDITOR)

    @property
    def is_presenter(self):
        presenter = PRESENTERS.get(self.board_id)
        return bool(presenter and presenter["user_id"] == self.user.id)

    # -- presence / presenter state ----------------------------------
    def _presence_join(self):
        board_presence = PRESENCE.setdefault(self.board_id, {})
        entry = board_presence.setdefault(
            self.user.id,
            {
                "username": self.user.username,
                "count": 0,
                "colour": cursor_colour(self.user.username),
            },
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
        presenter = PRESENTERS.get(self.board_id)
        board_presence = PRESENCE.get(self.board_id, {})
        return sorted(
            (
                {
                    "username": e["username"],
                    "colour": e["colour"],
                    "presenting": bool(
                        presenter and presenter["username"] == e["username"]
                    ),
                }
                for e in board_presence.values()
            ),
            key=lambda item: item["username"].lower(),
        )

    def _presenter_payload(self):
        presenter = PRESENTERS.get(self.board_id)
        if not presenter:
            return None
        return {
            "username": presenter["username"],
            "colour": cursor_colour(presenter["username"]),
        }

    async def _broadcast_presence(self):
        await self.channel_layer.group_send(
            self.group_name,
            {"type": "board.presence", "presence": self._presence_list()},
        )

    async def board_presence(self, event):
        await self.send_json({"type": "presence", "presence": event["presence"]})

    async def board_presenter(self, event):
        await self.send_json({"type": "presenter", "presenter": event["presenter"]})

    # -- receiving ---------------------------------------------------
    async def receive_json(self, content, **kwargs):
        if not self._within_rate_limit():
            await self._error("You are sending too fast. Slow down a little.")
            return
        if not isinstance(content, dict):
            await self._error("Message must be an object.")
            return
        handler = {
            "element_create": self._handle_element_create,
            "element_update": self._handle_element_update,
            "element_delete": self._handle_element_delete,
            "element_restore": self._handle_element_restore,
            "stroke_chunk": self._handle_stroke_chunk,
            "clear": self._handle_clear,
            "background": self._handle_background,
            "cursor": self._handle_cursor,
            "laser": self._handle_laser,
            "presenter_start": self._handle_presenter_start,
            "presenter_stop": self._handle_presenter_stop,
            "camera": self._handle_camera,
            "comment_create": self.handle_comment_create,
            "comment_reply": self.handle_comment_reply,
            "comment_resolve": self.handle_comment_resolve,
            "comment_delete": self.handle_comment_delete,
        }.get(content.get("type"))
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

    async def _require_draw(self, action="draw"):
        if self.can_draw:
            return True
        await self._error(f"Viewers cannot {action} on this board.")
        return False

    # -- element operations ------------------------------------------
    async def _handle_element_create(self, content):
        if not await self._require_draw():
            return
        try:
            cleaned = validate_element(content.get("element"))
        except ElementError as exc:
            await self._error(str(exc))
            return
        if cleaned.get("locked"):
            cleaned["lockedBy"] = self.user.username
        element = await self._create_element(cleaned)
        await self.channel_layer.group_send(
            self.group_name,
            {
                "type": "board.element_created",
                "element": element,
                "client_id": str(content.get("client_id", ""))[:64],
            },
        )

    async def board_element_created(self, event):
        await self.send_json(
            {
                "type": "element_created",
                "element": event["element"],
                "client_id": event.get("client_id", ""),
            }
        )

    async def _handle_element_update(self, content):
        if not await self._require_draw("edit elements"):
            return
        element_id = content.get("id")
        if isinstance(element_id, bool) or not isinstance(element_id, int):
            await self._error("Element id is required.")
            return
        try:
            cleaned = validate_element(content.get("element"))
        except ElementError as exc:
            await self._error(str(exc))
            return
        z = content.get("z")
        if z is not None and (isinstance(z, bool) or not isinstance(z, (int, float))):
            await self._error("z must be a number.")
            return
        element, error = await self._update_element(element_id, cleaned, z)
        if error:
            await self._error(error)
            return
        await self.channel_layer.group_send(
            self.group_name,
            {"type": "board.element_updated", "element": element},
        )

    async def board_element_updated(self, event):
        await self.send_json({"type": "element_updated", "element": event["element"]})

    async def _handle_element_delete(self, content):
        if not await self._require_draw("delete elements"):
            return
        element_id = content.get("id")
        if isinstance(element_id, bool) or not isinstance(element_id, int):
            await self._error("Element id is required.")
            return
        deleted, error = await self._delete_element(element_id)
        if not deleted:
            await self._error(error or "That element no longer exists.")
            return
        await self.channel_layer.group_send(
            self.group_name,
            {"type": "board.element_deleted", "element_id": element_id},
        )

    async def board_element_deleted(self, event):
        await self.send_json(
            {"type": "element_deleted", "element_id": event["element_id"]}
        )

    async def _handle_element_restore(self, content):
        if not await self._require_draw("restore elements"):
            return
        element_id = content.get("id")
        if isinstance(element_id, bool) or not isinstance(element_id, int):
            await self._error("Element id is required.")
            return
        element, error = await self._restore_element(element_id)
        if error:
            await self._error(error)
            return
        await self.channel_layer.group_send(
            self.group_name,
            {"type": "board.element_created", "element": element, "client_id": ""},
        )

    async def _handle_stroke_chunk(self, content):
        """In-progress freedraw points: broadcast live, never saved."""
        if not await self._require_draw():
            return
        points = content.get("points")
        try:
            cleaned = validate_element(
                {
                    "type": "freedraw",
                    "x": 0,
                    "y": 0,
                    "width": 0,
                    "height": 0,
                    "points": points if isinstance(points, list) and len(points) >= 2 else [[0, 0], [0, 0]],
                    "widths": content.get("widths"),
                    "stroke": content.get("colour", "#1f2937"),
                    "strokeWidth": content.get("width", 2),
                    "opacity": content.get("opacity", 1),
                }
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
                "points": cleaned["points"],
                "widths": cleaned.get("widths"),
                "colour": cleaned["stroke"],
                "width": cleaned["strokeWidth"],
                "opacity": cleaned["opacity"],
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
                "widths": event["widths"],
                "colour": event["colour"],
                "width": event["width"],
                "opacity": event["opacity"],
            }
        )

    async def _handle_clear(self, content):
        if self.role != Membership.Role.OWNER:
            await self._error("Only the board owner can clear the board.")
            return
        deleted_ids = await self._clear_board()
        await self.channel_layer.group_send(
            self.group_name,
            {"type": "board.cleared", "deleted_ids": deleted_ids},
        )

    async def board_cleared(self, event):
        await self.send_json(
            {"type": "board_cleared", "deleted_ids": event.get("deleted_ids", [])}
        )

    async def _handle_background(self, content):
        if not await self._require_draw("change the background"):
            return
        try:
            background = validate_background(content.get("background"))
        except ElementError as exc:
            await self._error(str(exc))
            return
        await self._set_background(background)
        await self.channel_layer.group_send(
            self.group_name,
            {"type": "board.background", "background": background},
        )

    async def board_background(self, event):
        await self.send_json({"type": "background", "background": event["background"]})

    # -- cursor / laser / presenter ----------------------------------
    async def _handle_cursor(self, content):
        try:
            cleaned = validate_cursor(content)
        except ElementError:
            return
        await self.channel_layer.group_send(
            self.group_name,
            {
                "type": "board.cursor",
                "sender": self.channel_name,
                "username": self.user.username,
                "colour": cursor_colour(self.user.username),
                "presenting": self.is_presenter,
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
                "presenting": event["presenting"],
                "x": event["x"],
                "y": event["y"],
            }
        )

    async def _handle_laser(self, content):
        """Laser pointer: live only, never saved to the board."""
        if not await self._require_draw("use the laser pointer"):
            return
        if content.get("off"):
            await self.channel_layer.group_send(
                self.group_name,
                {
                    "type": "board.laser",
                    "sender": self.channel_name,
                    "username": self.user.username,
                    "off": True,
                },
            )
            return
        try:
            cleaned = validate_cursor(content)
        except ElementError:
            return
        await self.channel_layer.group_send(
            self.group_name,
            {
                "type": "board.laser",
                "sender": self.channel_name,
                "username": self.user.username,
                "colour": cursor_colour(self.user.username),
                "presenting": self.is_presenter,
                "off": False,
                **cleaned,
            },
        )

    async def board_laser(self, event):
        if event["sender"] == self.channel_name:
            return
        payload = {
            "type": "laser",
            "username": event["username"],
            "off": event["off"],
        }
        if not event["off"]:
            payload.update(
                {
                    "colour": event["colour"],
                    "presenting": event["presenting"],
                    "x": event["x"],
                    "y": event["y"],
                }
            )
        await self.send_json(payload)

    async def _handle_presenter_start(self, content):
        if not await self._require_draw("present"):
            return
        PRESENTERS[self.board_id] = {
            "user_id": self.user.id,
            "username": self.user.username,
        }
        await self.channel_layer.group_send(
            self.group_name,
            {"type": "board.presenter", "presenter": self._presenter_payload()},
        )
        await self._broadcast_presence()

    async def _handle_presenter_stop(self, content):
        if not self.is_presenter and self.role != Membership.Role.OWNER:
            await self._error("Only the presenter or the owner can stop presenting.")
            return
        PRESENTERS.pop(self.board_id, None)
        await self.channel_layer.group_send(
            self.group_name, {"type": "board.presenter", "presenter": None}
        )
        await self._broadcast_presence()

    async def _handle_camera(self, content):
        """Presenter camera broadcast; followers track it live."""
        if not self.is_presenter:
            return
        camera = content.get("camera")
        if not isinstance(camera, dict):
            return
        try:
            cleaned = {
                "x": float(camera["x"]),
                "y": float(camera["y"]),
                "zoom": float(camera["zoom"]),
            }
        except (KeyError, TypeError, ValueError):
            return
        if not (0.05 <= cleaned["zoom"] <= 10):
            return
        await self.channel_layer.group_send(
            self.group_name,
            {
                "type": "board.camera",
                "sender": self.channel_name,
                "username": self.user.username,
                "camera": cleaned,
            },
        )

    async def board_camera(self, event):
        if event["sender"] == self.channel_name:
            return
        await self.send_json(
            {
                "type": "camera",
                "username": event["username"],
                "camera": event["camera"],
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
    def _create_element(self, cleaned):
        top_z = (
            BoardElement.objects.filter(board_id=self.board_id, is_deleted=False)
            .aggregate(top=Max("z"))["top"]
            or 0
        )
        element = BoardElement.objects.create(
            board_id=self.board_id,
            author=self.user,
            kind=cleaned["type"],
            data=cleaned,
            z=top_z + 1,
        )
        Board.objects.filter(pk=self.board_id).update(updated_at=element.created_at)
        return element.to_payload()

    @staticmethod
    def _same_except_lock(first, second):
        first = {k: v for k, v in first.items() if k not in ("locked", "lockedBy")}
        second = {k: v for k, v in second.items() if k not in ("locked", "lockedBy")}
        return first == second

    @database_sync_to_async
    def _update_element(self, element_id, cleaned, z):
        element = BoardElement.objects.filter(
            pk=element_id, board_id=self.board_id, is_deleted=False
        ).first()
        if element is None:
            return None, "That element no longer exists."

        existing_locked = bool(element.data.get("locked"))
        new_locked = bool(cleaned.get("locked"))
        z_changed = z is not None and float(z) != element.z
        if existing_locked:
            if new_locked:
                return None, "That element is locked. Unlock it before editing."
            locked_by = element.data.get("lockedBy", "")
            if self.role != Membership.Role.OWNER and locked_by != self.user.username:
                return None, "Only the person who locked it or the board owner can unlock it."
            if z_changed or not self._same_except_lock(element.data, cleaned):
                return None, "Unlock the element first, then make other changes."
            cleaned.pop("lockedBy", None)
        elif new_locked:
            if z_changed or not self._same_except_lock(element.data, cleaned):
                return None, "Lock the element first, then make other changes."
            cleaned["lockedBy"] = self.user.username
        else:
            cleaned.pop("lockedBy", None)

        geometry_keys = ("x", "y", "width", "height", "angle", "points")
        if any(element.data.get(key) != cleaned.get(key) for key in geometry_keys):
            locked_arrows = BoardElement.objects.filter(
                board_id=self.board_id, is_deleted=False, kind="arrow"
            ).exclude(pk=element_id)
            for arrow in locked_arrows:
                if not arrow.data.get("locked"):
                    continue
                bindings = (
                    arrow.data.get("startBinding") or {},
                    arrow.data.get("endBinding") or {},
                )
                if any(binding.get("elementId") == element_id for binding in bindings):
                    return None, "Unlock the arrow attached to this element first."

        element.kind = cleaned["type"]
        element.data = cleaned
        if z is not None:
            element.z = float(z)
        element.version += 1
        element.save(update_fields=["kind", "data", "z", "version", "updated_at"])
        return element.to_payload(), None

    @database_sync_to_async
    def _delete_element(self, element_id):
        element = BoardElement.objects.filter(
            pk=element_id, board_id=self.board_id, is_deleted=False
        ).first()
        if element is None:
            return False, "That element no longer exists."
        if element.data.get("locked"):
            return False, "That element is locked. Unlock it before deleting."
        locked_arrows = BoardElement.objects.filter(
            board_id=self.board_id, is_deleted=False, kind="arrow"
        ).exclude(pk=element_id)
        for arrow in locked_arrows:
            if not arrow.data.get("locked"):
                continue
            bindings = (
                arrow.data.get("startBinding") or {},
                arrow.data.get("endBinding") or {},
            )
            if any(binding.get("elementId") == element_id for binding in bindings):
                return False, "Unlock the arrow attached to this element first."
        element.is_deleted = True
        element.save(update_fields=["is_deleted", "updated_at"])
        return True, None

    @database_sync_to_async
    def _restore_element(self, element_id):
        element = BoardElement.objects.filter(
            pk=element_id, board_id=self.board_id, is_deleted=True
        ).first()
        if element is None:
            return None, "That element cannot be restored."
        if element.data.get("locked"):
            return None, "That element is locked and cannot be restored."
        element.is_deleted = False
        element.version += 1
        element.save(update_fields=["is_deleted", "version", "updated_at"])
        return element.to_payload(), None

    @database_sync_to_async
    def _clear_board(self):
        """Clear unlocked elements; locked elements stay on the board."""
        deleted_ids = []
        elements = BoardElement.objects.filter(
            board_id=self.board_id, is_deleted=False
        )
        for element in elements:
            if element.data.get("locked"):
                continue
            element.is_deleted = True
            element.save(update_fields=["is_deleted", "updated_at"])
            deleted_ids.append(element.pk)
        return deleted_ids

    @database_sync_to_async
    def _set_background(self, background):
        Board.objects.filter(pk=self.board_id).update(background=background)

    # Comments: every member, viewers included, may pin and reply.
    # Drawing permissions are separate and unchanged.
    async def _broadcast_comment(self, payload):
        await self.channel_layer.group_send(
            self.group_name, {"type": "board.comment", "payload": payload}
        )

    async def board_comment(self, event):
        await self.send_json(event["payload"])

    async def handle_comment_create(self, content):
        try:
            body = validate_comment_body(content.get("body"))
            point = validate_cursor(content)
        except ElementError as exc:
            await self._error(str(exc))
            return
        comment = await self.db_create_comment(point["x"], point["y"], body)
        await self._broadcast_comment({"type": "comment_created", "comment": comment})

    async def handle_comment_reply(self, content):
        try:
            body = validate_comment_body(content.get("body"))
        except ElementError as exc:
            await self._error(str(exc))
            return
        comment = await self.db_create_reply(content.get("thread_id"), body)
        if comment is None:
            await self._error("That comment thread no longer exists.")
            return
        await self._broadcast_comment({"type": "comment_created", "comment": comment})

    async def handle_comment_resolve(self, content):
        result = await self.db_resolve_comment(
            content.get("thread_id"), bool(content.get("resolved"))
        )
        if result is None:
            await self._error("That comment thread no longer exists.")
            return
        if result is False:
            await self._error(
                "Only the comment author, an editor or the board owner "
                "can resolve this thread."
            )
            return
        await self._broadcast_comment({"type": "comment_updated", "comment": result})

    async def handle_comment_delete(self, content):
        result = await self.db_delete_comment(content.get("id"))
        if result is None:
            await self._error("That comment no longer exists.")
            return
        if result is False:
            await self._error(
                "Only the comment author or the board owner can delete it."
            )
            return
        await self._broadcast_comment(
            {"type": "comment_deleted", "id": result["id"],
             "thread_id": result["thread_id"]}
        )

    @database_sync_to_async
    def db_create_comment(self, x, y, body):
        comment = BoardComment.objects.create(
            board_id=self.board_id, author=self.user, x=x, y=y, body=body
        )
        return comment.thread_payload()

    @database_sync_to_async
    def db_create_reply(self, thread_id, body):
        root = BoardComment.objects.filter(
            pk=thread_id, board_id=self.board_id, parent__isnull=True
        ).first()
        if root is None:
            return None
        reply = BoardComment.objects.create(
            board_id=self.board_id, author=self.user, parent=root,
            x=root.x, y=root.y, body=body,
        )
        return reply.payload()

    @database_sync_to_async
    def db_resolve_comment(self, thread_id, resolved):
        root = (
            BoardComment.objects.filter(
                pk=thread_id, board_id=self.board_id, parent__isnull=True
            )
            .prefetch_related("replies__author")
            .first()
        )
        if root is None:
            return None
        if not (
            root.author_id == self.user.pk
            or self.role in (Membership.Role.OWNER, Membership.Role.EDITOR)
        ):
            return False
        root.resolved = resolved
        root.save(update_fields=["resolved", "updated_at"])
        return root.thread_payload()

    @database_sync_to_async
    def db_delete_comment(self, comment_id):
        comment = BoardComment.objects.filter(
            pk=comment_id, board_id=self.board_id
        ).first()
        if comment is None:
            return None
        if not (
            comment.author_id == self.user.pk
            or self.role == Membership.Role.OWNER
        ):
            return False
        result = {"id": comment.pk, "thread_id": comment.parent_id or comment.pk}
        comment.delete()
        return result
