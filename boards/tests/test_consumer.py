import asyncio
import base64
import json

from channels.testing import WebsocketCommunicator
from django.contrib.auth import get_user_model
from django.test import Client, TransactionTestCase

from boards.models import Board, BoardComment, BoardElement, Membership
from config.asgi import application

User = get_user_model()


def rect(x=0, y=0):
    return {
        "type": "rectangle", "x": x, "y": y, "width": 120, "height": 80,
        "angle": 0, "stroke": "#1f2937", "fill": "#dbeafe",
        "strokeWidth": 2, "opacity": 1,
    }


class ConsumerTests(TransactionTestCase):
    def setUp(self):
        self.owner = User.objects.create_user("ali", password="demo12345")
        self.editor = User.objects.create_user("ahmed", password="demo12345")
        self.viewer = User.objects.create_user("ayesha", password="demo12345")
        self.outsider = User.objects.create_user("outsider", password="demo12345")
        self.board = Board.objects.create(title="Lesson", owner=self.owner)
        Membership.objects.create(board=self.board, user=self.owner, role="owner")
        Membership.objects.create(board=self.board, user=self.editor, role="editor")
        Membership.objects.create(board=self.board, user=self.viewer, role="viewer")
        for user in (self.owner, self.editor, self.viewer, self.outsider):
            self.cookie_for(user)

    def cookie_for(self, user):
        # Computed in setUp (sync context); force_login touches the
        # database and cannot run inside the async test body.
        if not hasattr(self, "_cookies"):
            self._cookies = {}
        if user.pk not in self._cookies:
            client = Client()
            client.force_login(user)
            self._cookies[user.pk] = client.cookies["sessionid"].value
        return self._cookies[user.pk]

    def communicator(self, user):
        cookie = self._cookies[user.pk]
        return WebsocketCommunicator(
            application,
            f"/ws/board/{self.board.pk}/",
            headers=[(b"cookie", f"sessionid={cookie}".encode())],
        )

    async def connect(self, user):
        comm = self.communicator(user)
        connected, _ = await comm.connect()
        self.assertTrue(connected)
        ready = await comm.receive_json_from()
        self.assertEqual(ready["type"], "ready")
        # Drain the presence broadcast that follows.
        await comm.receive_json_from()
        return comm, ready

    def test_anonymous_socket_refused(self):
        async def run():
            comm = WebsocketCommunicator(
                application, f"/ws/board/{self.board.pk}/"
            )
            connected, code = await comm.connect()
            self.assertFalse(connected)
            self.assertEqual(code, 4401)

        asyncio.run(run())

    def test_non_member_socket_refused(self):
        async def run():
            comm = self.communicator(self.outsider)
            connected, code = await comm.connect()
            self.assertFalse(connected)
            self.assertEqual(code, 4403)

        asyncio.run(run())

    def test_ready_carries_role_and_colour(self):
        async def run():
            comm, ready = await self.connect(self.viewer)
            self.assertEqual(ready["role"], "viewer")
            self.assertFalse(ready["can_draw"])
            self.assertTrue(ready["colour"].startswith("#"))
            await comm.disconnect()

        asyncio.run(run())

    def test_element_create_broadcasts_and_persists(self):
        async def run():
            owner_comm, _ = await self.connect(self.owner)
            editor_comm, _ = await self.connect(self.editor)
            await owner_comm.receive_json_from()  # presence update
            await editor_comm.send_json_to(
                {"type": "element_create", "element": rect(), "client_id": "c1"}
            )
            for comm in (owner_comm, editor_comm):
                message = await comm.receive_json_from()
                self.assertEqual(message["type"], "element_created")
                self.assertEqual(message["element"]["type"], "rectangle")
                self.assertEqual(message["element"]["version"], 1)
            await owner_comm.disconnect()
            await editor_comm.disconnect()

        asyncio.run(run())
        self.assertEqual(BoardElement.objects.filter(board=self.board).count(), 1)


    def test_image_element_broadcasts_and_persists(self):
        png = b"\x89PNG\r\n\x1a\n" + b"\x00" * 32
        image = {
            "type": "image", "x": 10, "y": 20, "width": 320, "height": 240,
            "angle": 0, "stroke": "#1f2937", "fill": "transparent",
            "strokeWidth": 2, "opacity": 1,
            "image": "data:image/png;base64," + base64.b64encode(png).decode(),
            "alt": "Lesson diagram",
        }

        async def run():
            owner_comm, _ = await self.connect(self.owner)
            editor_comm, _ = await self.connect(self.editor)
            await owner_comm.receive_json_from()
            await editor_comm.send_json_to(
                {"type": "element_create", "element": image, "client_id": "img1"}
            )
            for comm in (owner_comm, editor_comm):
                message = await comm.receive_json_from()
                self.assertEqual(message["element"]["type"], "image")
                self.assertEqual(message["element"]["alt"], "Lesson diagram")
            await owner_comm.disconnect()
            await editor_comm.disconnect()

        asyncio.run(run())
        element = BoardElement.objects.get(board=self.board, kind="image")
        self.assertEqual(element.data["image"], image["image"])


    def test_viewer_can_comment_and_reply_but_not_draw(self):
        async def run():
            owner_comm, _ = await self.connect(self.owner)
            viewer_comm, _ = await self.connect(self.viewer)
            await owner_comm.receive_json_from()  # presence for viewer
            await viewer_comm.send_json_to(
                {"type": "comment_create", "x": 120, "y": 80,
                 "body": "Please check this step"}
            )
            thread_id = None
            for comm in (owner_comm, viewer_comm):
                message = await comm.receive_json_from()
                self.assertEqual(message["type"], "comment_created")
                self.assertEqual(message["comment"]["author"], "ayesha")
                self.assertEqual(message["comment"]["x"], 120)
                thread_id = message["comment"]["id"]
            await viewer_comm.send_json_to(
                {"type": "comment_reply", "thread_id": thread_id,
                 "body": "It is the second line"}
            )
            for comm in (owner_comm, viewer_comm):
                message = await comm.receive_json_from()
                self.assertEqual(message["comment"]["parent_id"], thread_id)
            # Drawing is still refused for the viewer.
            await viewer_comm.send_json_to(
                {"type": "element_create", "element": rect(), "client_id": "v1"}
            )
            message = await viewer_comm.receive_json_from()
            self.assertEqual(message["type"], "error")
            await owner_comm.disconnect()
            await viewer_comm.disconnect()

        asyncio.run(run())
        root = BoardComment.objects.get(board=self.board, parent__isnull=True)
        self.assertEqual(root.author, self.viewer)
        self.assertEqual(root.replies.count(), 1)
        self.assertEqual(BoardElement.objects.filter(board=self.board).count(), 0)

    def test_comment_resolve_permissions(self):
        root = BoardComment.objects.create(
            board=self.board, author=self.editor, x=0, y=0, body="Question"
        )

        async def run():
            viewer_comm, _ = await self.connect(self.viewer)
            # A viewer cannot resolve someone else's thread.
            await viewer_comm.send_json_to(
                {"type": "comment_resolve", "thread_id": root.pk, "resolved": True}
            )
            message = await viewer_comm.receive_json_from()
            self.assertEqual(message["type"], "error")
            await viewer_comm.disconnect()

            editor_comm, _ = await self.connect(self.editor)
            await editor_comm.send_json_to(
                {"type": "comment_resolve", "thread_id": root.pk, "resolved": True}
            )
            message = await editor_comm.receive_json_from()
            self.assertEqual(message["type"], "comment_updated")
            self.assertTrue(message["comment"]["resolved"])
            await editor_comm.disconnect()

        asyncio.run(run())
        root.refresh_from_db()
        self.assertTrue(root.resolved)

    def test_comment_author_can_resolve_own_thread_and_delete(self):
        root = BoardComment.objects.create(
            board=self.board, author=self.viewer, x=5, y=5, body="Mine"
        )
        reply = BoardComment.objects.create(
            board=self.board, author=self.editor, parent=root, x=5, y=5,
            body="Answer",
        )

        async def run():
            viewer_comm, _ = await self.connect(self.viewer)
            await viewer_comm.send_json_to(
                {"type": "comment_resolve", "thread_id": root.pk, "resolved": True}
            )
            message = await viewer_comm.receive_json_from()
            self.assertTrue(message["comment"]["resolved"])
            # The viewer cannot delete the editor's reply.
            await viewer_comm.send_json_to(
                {"type": "comment_delete", "id": reply.pk}
            )
            message = await viewer_comm.receive_json_from()
            self.assertEqual(message["type"], "error")
            # Deleting the root removes the whole thread.
            await viewer_comm.send_json_to(
                {"type": "comment_delete", "id": root.pk}
            )
            message = await viewer_comm.receive_json_from()
            self.assertEqual(message["type"], "comment_deleted")
            await viewer_comm.disconnect()

        asyncio.run(run())
        self.assertEqual(BoardComment.objects.filter(board=self.board).count(), 0)

    def test_empty_and_overlong_comments_are_refused(self):
        async def run():
            viewer_comm, _ = await self.connect(self.viewer)
            for body in ("   ", "x" * 1001):
                await viewer_comm.send_json_to(
                    {"type": "comment_create", "x": 0, "y": 0, "body": body}
                )
                message = await viewer_comm.receive_json_from()
                self.assertEqual(message["type"], "error")
            await viewer_comm.disconnect()

        asyncio.run(run())
        self.assertEqual(BoardComment.objects.count(), 0)

    def test_element_update_bumps_version(self):
        element = BoardElement.objects.create(
            board=self.board, author=self.owner, kind="rectangle", data=rect(), z=1
        )

        async def run():
            comm, _ = await self.connect(self.editor)
            moved = rect(x=50, y=60)
            moved["angle"] = 0.5
            await comm.send_json_to(
                {"type": "element_update", "id": element.pk, "element": moved}
            )
            message = await comm.receive_json_from()
            self.assertEqual(message["type"], "element_updated")
            self.assertEqual(message["element"]["version"], 2)
            self.assertEqual(message["element"]["x"], 50)
            await comm.disconnect()

        asyncio.run(run())
        element.refresh_from_db()
        self.assertEqual(element.version, 2)
        self.assertEqual(element.data["angle"], 0.5)

    def test_viewer_cannot_create_update_or_delete(self):
        element = BoardElement.objects.create(
            board=self.board, author=self.owner, kind="rectangle", data=rect(), z=1
        )

        async def run():
            comm, _ = await self.connect(self.viewer)
            for payload in (
                {"type": "element_create", "element": rect()},
                {"type": "element_update", "id": element.pk, "element": rect(9, 9)},
                {"type": "element_delete", "id": element.pk},
                {"type": "laser", "x": 1, "y": 2},
                {"type": "presenter_start"},
            ):
                await comm.send_json_to(payload)
                message = await comm.receive_json_from()
                self.assertEqual(message["type"], "error", payload)
            await comm.disconnect()

        asyncio.run(run())
        self.assertEqual(BoardElement.objects.filter(board=self.board).count(), 1)
        element.refresh_from_db()
        self.assertFalse(element.is_deleted)

    def test_delete_and_restore_round_trip(self):
        element = BoardElement.objects.create(
            board=self.board, author=self.owner, kind="rectangle", data=rect(), z=1
        )

        async def run():
            comm, _ = await self.connect(self.owner)
            await comm.send_json_to({"type": "element_delete", "id": element.pk})
            message = await comm.receive_json_from()
            self.assertEqual(message["type"], "element_deleted")
            await comm.send_json_to({"type": "element_restore", "id": element.pk})
            message = await comm.receive_json_from()
            self.assertEqual(message["type"], "element_created")
            self.assertEqual(message["element"]["id"], element.pk)
            await comm.disconnect()

        asyncio.run(run())
        element.refresh_from_db()
        self.assertFalse(element.is_deleted)

    def test_update_of_deleted_element_refused(self):
        element = BoardElement.objects.create(
            board=self.board, author=self.owner, kind="rectangle",
            data=rect(), z=1, is_deleted=True,
        )

        async def run():
            comm, _ = await self.connect(self.owner)
            await comm.send_json_to(
                {"type": "element_update", "id": element.pk, "element": rect(5, 5)}
            )
            message = await comm.receive_json_from()
            self.assertEqual(message["type"], "error")
            await comm.disconnect()

        asyncio.run(run())


    def test_lock_unlock_rules_are_enforced_on_the_server(self):
        element = BoardElement.objects.create(
            board=self.board, author=self.owner, kind="rectangle", data=rect(), z=1
        )

        async def run():
            editor_comm, _ = await self.connect(self.editor)
            owner_comm, _ = await self.connect(self.owner)
            await editor_comm.receive_json_from()  # presence

            locked = dict(rect(), locked=True, lockedBy="spoofed")
            await editor_comm.send_json_to(
                {"type": "element_update", "id": element.pk, "element": locked}
            )
            for comm in (editor_comm, owner_comm):
                message = await comm.receive_json_from()
                self.assertTrue(message["element"]["locked"])
                # Server stamps the locker; the client cannot spoof it.
                self.assertEqual(message["element"]["lockedBy"], "ahmed")

            # Locked: move and delete are refused.
            await editor_comm.send_json_to(
                {"type": "element_update", "id": element.pk,
                 "element": dict(rect(50, 50), locked=True, lockedBy="ahmed")}
            )
            self.assertEqual((await editor_comm.receive_json_from())["type"], "error")
            await editor_comm.send_json_to(
                {"type": "element_delete", "id": element.pk}
            )
            self.assertEqual((await editor_comm.receive_json_from())["type"], "error")

            # The locker can unlock, but only as an unlock-only change.
            await editor_comm.send_json_to(
                {"type": "element_update", "id": element.pk,
                 "element": dict(rect(50, 50), locked=False)}
            )
            self.assertEqual((await editor_comm.receive_json_from())["type"], "error")
            await editor_comm.send_json_to(
                {"type": "element_update", "id": element.pk,
                 "element": dict(rect(), locked=False)}
            )
            for comm in (editor_comm, owner_comm):
                message = await comm.receive_json_from()
                self.assertFalse(message["element"]["locked"])

            await editor_comm.disconnect()
            await owner_comm.disconnect()

        asyncio.run(run())
        element.refresh_from_db()
        self.assertFalse(element.data["locked"])
        self.assertFalse(element.is_deleted)

    def test_only_locker_or_owner_can_unlock(self):
        data = dict(rect(), locked=True, lockedBy="ahmed")
        element = BoardElement.objects.create(
            board=self.board, author=self.editor, kind="rectangle", data=data, z=1
        )
        other_editor = User.objects.create_user("fatima", password="demo12345")
        Membership.objects.create(board=self.board, user=other_editor, role="editor")
        self.cookie_for(other_editor)

        async def run():
            comm, _ = await self.connect(other_editor)
            await comm.send_json_to(
                {"type": "element_update", "id": element.pk,
                 "element": dict(rect(), locked=False)}
            )
            self.assertEqual((await comm.receive_json_from())["type"], "error")
            await comm.disconnect()

            owner_comm, _ = await self.connect(self.owner)
            await owner_comm.send_json_to(
                {"type": "element_update", "id": element.pk,
                 "element": dict(rect(), locked=False)}
            )
            message = await owner_comm.receive_json_from()
            self.assertFalse(message["element"]["locked"])
            await owner_comm.disconnect()

        asyncio.run(run())

    def test_clear_board_preserves_locked_elements(self):
        BoardElement.objects.create(
            board=self.board, author=self.owner, kind="rectangle", data=rect(), z=1
        )
        locked = BoardElement.objects.create(
            board=self.board, author=self.owner, kind="rectangle",
            data=dict(rect(200, 0), locked=True, lockedBy="ali"), z=2,
        )

        async def run():
            comm, _ = await self.connect(self.owner)
            await comm.send_json_to({"type": "clear"})
            message = await comm.receive_json_from()
            self.assertEqual(message["type"], "board_cleared")
            self.assertNotIn(locked.pk, message["deleted_ids"])
            self.assertEqual(len(message["deleted_ids"]), 1)
            await comm.disconnect()

        asyncio.run(run())
        self.assertEqual(
            [el.pk for el in self.board.visible_elements()], [locked.pk]
        )

    def test_locked_arrow_blocks_shape_move_and_delete(self):
        shape = BoardElement.objects.create(
            board=self.board, author=self.owner, kind="rectangle", data=rect(), z=1
        )
        BoardElement.objects.create(
            board=self.board, author=self.owner, kind="arrow", z=2,
            data={
                "type": "arrow", "x": 120, "y": 40, "width": 100, "height": 0,
                "angle": 0, "stroke": "#1f2937", "fill": "transparent",
                "strokeWidth": 2, "opacity": 1,
                "points": [[0, 0], [100, 0]],
                "startBinding": {"elementId": shape.pk, "fx": 0.5, "fy": 0},
                "endBinding": None, "locked": True, "lockedBy": "ali",
            },
        )

        async def run():
            comm, _ = await self.connect(self.owner)
            await comm.send_json_to(
                {"type": "element_update", "id": shape.pk, "element": rect(40, 0)}
            )
            self.assertEqual((await comm.receive_json_from())["type"], "error")
            await comm.send_json_to({"type": "element_delete", "id": shape.pk})
            self.assertEqual((await comm.receive_json_from())["type"], "error")
            await comm.disconnect()

        asyncio.run(run())
        shape.refresh_from_db()
        self.assertFalse(shape.is_deleted)
        self.assertEqual(shape.data["x"], 0)

    def test_only_owner_can_clear(self):
        BoardElement.objects.create(
            board=self.board, author=self.owner, kind="rectangle", data=rect(), z=1
        )

        async def run():
            editor_comm, _ = await self.connect(self.editor)
            await editor_comm.send_json_to({"type": "clear"})
            message = await editor_comm.receive_json_from()
            self.assertEqual(message["type"], "error")
            await editor_comm.disconnect()

            owner_comm, _ = await self.connect(self.owner)
            await owner_comm.send_json_to({"type": "clear"})
            message = await owner_comm.receive_json_from()
            self.assertEqual(message["type"], "board_cleared")
            await owner_comm.disconnect()

        asyncio.run(run())
        self.assertEqual(self.board.visible_elements().count(), 0)

    def test_presence_counts_connections_per_user(self):
        async def run():
            first, ready = await self.connect(self.owner)
            self.assertEqual(len(ready["presence"]), 1)
            second = self.communicator(self.owner)
            connected, _ = await second.connect()
            self.assertTrue(connected)
            ready2 = await second.receive_json_from()
            # Same user, two tabs: still one person present.
            self.assertEqual(len(ready2["presence"]), 1)
            await second.receive_json_from()
            await first.receive_json_from()
            editor_comm, ready3 = await self.connect(self.editor)
            self.assertEqual(len(ready3["presence"]), 2)
            colours = {p["username"]: p["colour"] for p in ready3["presence"]}
            self.assertEqual(len(set(colours.values())), 2)
            await first.disconnect()
            await second.disconnect()
            await editor_comm.disconnect()

        asyncio.run(run())

    def test_cursor_broadcast_with_identity(self):
        async def run():
            owner_comm, _ = await self.connect(self.owner)
            editor_comm, _ = await self.connect(self.editor)
            await owner_comm.receive_json_from()  # presence
            await editor_comm.send_json_to({"type": "cursor", "x": 123, "y": 45})
            message = await owner_comm.receive_json_from()
            self.assertEqual(message["type"], "cursor")
            self.assertEqual(message["username"], "ahmed")
            self.assertEqual(message["x"], 123)
            self.assertTrue(message["colour"].startswith("#"))
            await owner_comm.disconnect()
            await editor_comm.disconnect()

        asyncio.run(run())

    def test_laser_broadcasts_but_never_persists(self):
        async def run():
            owner_comm, _ = await self.connect(self.owner)
            editor_comm, _ = await self.connect(self.editor)
            await owner_comm.receive_json_from()
            await editor_comm.send_json_to({"type": "laser", "x": 10, "y": 20})
            message = await owner_comm.receive_json_from()
            self.assertEqual(message["type"], "laser")
            self.assertEqual(message["username"], "ahmed")
            await editor_comm.send_json_to({"type": "laser", "off": True})
            message = await owner_comm.receive_json_from()
            self.assertTrue(message["off"])
            await owner_comm.disconnect()
            await editor_comm.disconnect()

        asyncio.run(run())
        # Nothing about the laser is stored on the board.
        self.assertEqual(BoardElement.objects.filter(board=self.board).count(), 0)

    def test_presenter_start_camera_and_stop(self):
        async def run():
            owner_comm, _ = await self.connect(self.owner)
            viewer_comm, _ = await self.connect(self.viewer)
            await owner_comm.receive_json_from()  # presence

            await owner_comm.send_json_to({"type": "presenter_start"})
            for comm in (owner_comm, viewer_comm):
                message = await comm.receive_json_from()
                self.assertEqual(message["type"], "presenter")
                self.assertEqual(message["presenter"]["username"], "ali")
                await comm.receive_json_from()  # presence with badge

            await owner_comm.send_json_to(
                {"type": "camera", "camera": {"x": 100, "y": 50, "zoom": 1.5}}
            )
            message = await viewer_comm.receive_json_from()
            self.assertEqual(message["type"], "camera")
            self.assertEqual(message["camera"]["zoom"], 1.5)

            # A non-presenter's camera is ignored.
            await viewer_comm.send_json_to(
                {"type": "camera", "camera": {"x": 0, "y": 0, "zoom": 1}}
            )
            await owner_comm.send_json_to({"type": "presenter_stop"})
            message = await viewer_comm.receive_json_from()
            self.assertEqual(message["type"], "presenter")
            self.assertIsNone(message["presenter"])
            await owner_comm.disconnect()
            await viewer_comm.disconnect()

        asyncio.run(run())

    def test_table_cell_edit_syncs_and_persists(self):
        table = BoardElement.objects.create(
            board=self.board, author=self.owner, kind="table", z=1,
            data={
                "type": "table", "x": 0, "y": 0, "width": 400, "height": 200,
                "angle": 0, "stroke": "#1f2937", "fill": "transparent",
                "strokeWidth": 2, "opacity": 1, "rows": 3, "cols": 2,
                "headerRow": True, "cells": {"A1": "Item", "B2": "10"},
            },
        )

        async def run():
            comm, _ = await self.connect(self.editor)
            updated = dict(table.data)
            updated["cells"] = {"A1": "Item", "B2": "25", "B3": "=SUM(B2:B2)"}
            await comm.send_json_to(
                {"type": "element_update", "id": table.pk, "element": updated}
            )
            message = await comm.receive_json_from()
            self.assertEqual(message["element"]["cells"]["B2"], "25")
            await comm.disconnect()

        asyncio.run(run())
        table.refresh_from_db()
        self.assertEqual(table.data["cells"]["B3"], "=SUM(B2:B2)")

    def test_block_reveal_broadcasts(self):
        block = BoardElement.objects.create(
            board=self.board, author=self.owner, kind="block", z=1,
            data={
                "type": "block", "x": 0, "y": 0, "width": 500, "height": 180,
                "angle": 0, "stroke": "#1f2937", "fill": "transparent",
                "strokeWidth": 2, "opacity": 1, "blockKind": "question",
                "text": "Solve 2x = 10", "answer": "x = 5",
                "revealed": False, "fontSize": 28,
            },
        )

        async def run():
            owner_comm, _ = await self.connect(self.owner)
            viewer_comm, _ = await self.connect(self.viewer)
            await owner_comm.receive_json_from()
            revealed = dict(block.data, revealed=True)
            await owner_comm.send_json_to(
                {"type": "element_update", "id": block.pk, "element": revealed}
            )
            message = await viewer_comm.receive_json_from()
            self.assertEqual(message["type"], "element_updated")
            self.assertTrue(message["element"]["revealed"])
            await owner_comm.disconnect()
            await viewer_comm.disconnect()

        asyncio.run(run())

    def test_invalid_element_refused_with_error(self):
        async def run():
            comm, _ = await self.connect(self.owner)
            await comm.send_json_to(
                {"type": "element_create", "element": {"type": "rectangle"}}
            )
            message = await comm.receive_json_from()
            self.assertEqual(message["type"], "error")
            await comm.disconnect()

        asyncio.run(run())
        self.assertEqual(BoardElement.objects.filter(board=self.board).count(), 0)

    def test_background_change_broadcasts_and_persists(self):
        async def run():
            comm, _ = await self.connect(self.editor)
            await comm.send_json_to({"type": "background", "background": "#fef3c7"})
            message = await comm.receive_json_from()
            self.assertEqual(message["type"], "background")
            self.assertEqual(message["background"], "#fef3c7")
            await comm.disconnect()

        asyncio.run(run())
        self.board.refresh_from_db()
        self.assertEqual(self.board.background, "#fef3c7")

    def test_replay_order_is_z_order(self):
        for z in (3, 1, 2):
            BoardElement.objects.create(
                board=self.board, author=self.owner, kind="rectangle",
                data=rect(x=z), z=z,
            )
        ordered = [el.z for el in self.board.visible_elements()]
        self.assertEqual(ordered, [1, 2, 3])
