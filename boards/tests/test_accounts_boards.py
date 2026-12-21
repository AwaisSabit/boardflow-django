from django.contrib.auth import get_user_model
from django.test import TestCase
from django.urls import reverse

from boards.models import Board, BoardComment, BoardElement, Membership

User = get_user_model()


class AccountTests(TestCase):
    def test_register_creates_account_and_logs_in(self):
        response = self.client.post(
            reverse("register"),
            {
                "username": "sana",
                "password1": "a-strong-password-123",
                "password2": "a-strong-password-123",
            },
        )
        self.assertRedirects(response, reverse("home"))
        self.assertTrue(User.objects.filter(username="sana").exists())

    def test_login_and_logout(self):
        User.objects.create_user("ali", password="demo12345")
        response = self.client.post(
            reverse("login"), {"username": "ali", "password": "demo12345"}
        )
        self.assertRedirects(response, reverse("home"))
        response = self.client.post(reverse("logout"))
        self.assertRedirects(response, reverse("login"))

    def test_home_requires_login(self):
        response = self.client.get(reverse("home"))
        self.assertRedirects(response, reverse("login") + "?next=/")

    def test_healthz(self):
        response = self.client.get(reverse("healthz"))
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json()["status"], "ok")


class BoardPageTests(TestCase):
    def setUp(self):
        self.owner = User.objects.create_user("ali", password="demo12345")
        self.editor = User.objects.create_user("ahmed", password="demo12345")
        self.viewer = User.objects.create_user("ayesha", password="demo12345")
        self.outsider = User.objects.create_user("outsider", password="demo12345")
        self.board = Board.objects.create(title="Lesson", owner=self.owner)
        Membership.objects.create(board=self.board, user=self.owner, role="owner")
        Membership.objects.create(board=self.board, user=self.editor, role="editor")
        Membership.objects.create(board=self.board, user=self.viewer, role="viewer")

    def test_create_board_makes_creator_owner(self):
        self.client.force_login(self.editor)
        response = self.client.post(reverse("create_board"), {"title": "New board"})
        board = Board.objects.get(title="New board")
        self.assertRedirects(response, reverse("board_detail", args=[board.pk]))
        self.assertEqual(board.role_for(self.editor), "owner")
        self.assertEqual(len(board.join_code), 8)

    def test_join_by_code_as_editor(self):
        self.client.force_login(self.outsider)
        response = self.client.post(
            reverse("join_board"), {"code": self.board.join_code.lower()}
        )
        self.assertRedirects(response, reverse("board_detail", args=[self.board.pk]))
        self.assertEqual(self.board.role_for(self.outsider), "editor")

    def test_join_with_bad_code_shows_error(self):
        self.client.force_login(self.outsider)
        self.client.post(reverse("join_board"), {"code": "NOPE1234"})
        self.assertIsNone(self.board.role_for(self.outsider))

    def test_join_twice_keeps_existing_role(self):
        self.client.force_login(self.viewer)
        self.client.post(reverse("join_board"), {"code": self.board.join_code})
        self.assertEqual(self.board.role_for(self.viewer), "viewer")

    def test_member_can_open_board_page(self):
        self.client.force_login(self.viewer)
        response = self.client.get(reverse("board_detail", args=[self.board.pk]))
        self.assertEqual(response.status_code, 200)
        self.assertContains(response, "Lesson")

    def test_non_member_gets_404(self):
        self.client.force_login(self.outsider)
        response = self.client.get(reverse("board_detail", args=[self.board.pk]))
        self.assertEqual(response.status_code, 404)

    def test_anonymous_redirected_to_login(self):
        response = self.client.get(reverse("board_detail", args=[self.board.pk]))
        self.assertEqual(response.status_code, 302)

    def test_owner_invites_member(self):
        self.client.force_login(self.owner)
        self.client.post(
            reverse("invite_member", args=[self.board.pk]),
            {"username": "outsider", "role": "viewer"},
        )
        self.assertEqual(self.board.role_for(self.outsider), "viewer")

    def test_editor_cannot_invite(self):
        self.client.force_login(self.editor)
        self.client.post(
            reverse("invite_member", args=[self.board.pk]),
            {"username": "outsider", "role": "editor"},
        )
        self.assertIsNone(self.board.role_for(self.outsider))

    def test_owner_changes_role_and_removes_member(self):
        membership = Membership.objects.get(board=self.board, user=self.viewer)
        self.client.force_login(self.owner)
        self.client.post(
            reverse("change_role", args=[self.board.pk, membership.pk]),
            {"role": "editor"},
        )
        self.assertEqual(self.board.role_for(self.viewer), "editor")
        self.client.post(
            reverse("remove_member", args=[self.board.pk, membership.pk])
        )
        self.assertIsNone(self.board.role_for(self.viewer))

    def test_owner_role_cannot_be_changed_or_removed(self):
        membership = Membership.objects.get(board=self.board, user=self.owner)
        self.client.force_login(self.owner)
        self.client.post(
            reverse("change_role", args=[self.board.pk, membership.pk]),
            {"role": "viewer"},
        )
        self.assertEqual(self.board.role_for(self.owner), "owner")
        self.client.post(
            reverse("remove_member", args=[self.board.pk, membership.pk])
        )
        self.assertEqual(self.board.role_for(self.owner), "owner")

    def test_member_can_leave_but_owner_cannot(self):
        self.client.force_login(self.editor)
        self.client.post(reverse("leave_board", args=[self.board.pk]))
        self.assertIsNone(self.board.role_for(self.editor))
        self.client.force_login(self.owner)
        self.client.post(reverse("leave_board", args=[self.board.pk]))
        self.assertEqual(self.board.role_for(self.owner), "owner")

    def test_only_owner_can_rename_and_delete(self):
        self.client.force_login(self.editor)
        self.client.post(
            reverse("rename_board", args=[self.board.pk]), {"title": "Hacked"}
        )
        self.board.refresh_from_db()
        self.assertEqual(self.board.title, "Lesson")
        self.client.post(reverse("delete_board", args=[self.board.pk]))
        self.assertTrue(Board.objects.filter(pk=self.board.pk).exists())

        self.client.force_login(self.owner)
        self.client.post(
            reverse("rename_board", args=[self.board.pk]), {"title": "Renamed"}
        )
        self.board.refresh_from_db()
        self.assertEqual(self.board.title, "Renamed")
        self.client.post(reverse("delete_board", args=[self.board.pk]))
        self.assertFalse(Board.objects.filter(pk=self.board.pk).exists())

    def test_home_lists_my_boards_with_roles(self):
        self.client.force_login(self.viewer)
        response = self.client.get(reverse("home"))
        self.assertContains(response, "Lesson")
        self.assertContains(response, "Viewer")


class DuplicateAndSearchTests(TestCase):
    def setUp(self):
        self.owner = User.objects.create_user("ali", password="demo12345")
        self.viewer = User.objects.create_user("ayesha", password="demo12345")
        self.outsider = User.objects.create_user("outsider", password="demo12345")
        self.board = Board.objects.create(
            title="Maths lesson", owner=self.owner, background="#fef3c7"
        )
        Membership.objects.create(board=self.board, user=self.owner, role="owner")
        Membership.objects.create(board=self.board, user=self.viewer, role="viewer")
        shape = BoardElement.objects.create(
            board=self.board, author=self.owner, kind="rectangle", z=1,
            data={"type": "rectangle", "x": 0, "y": 0, "width": 100, "height": 60,
                  "angle": 0, "stroke": "#1f2937", "fill": "transparent",
                  "strokeWidth": 2, "opacity": 1},
        )
        table = BoardElement.objects.create(
            board=self.board, author=self.owner, kind="table", z=2,
            data={"type": "table", "x": 200, "y": 0, "width": 300, "height": 150,
                  "angle": 0, "stroke": "#1f2937", "fill": "transparent",
                  "strokeWidth": 2, "opacity": 1, "rows": 2, "cols": 2,
                  "headerRow": True, "cells": {"A1": "Item", "B2": "5"}},
        )
        BoardElement.objects.create(
            board=self.board, author=self.owner, kind="arrow", z=3,
            data={"type": "arrow", "x": 100, "y": 30, "width": 100, "height": 0,
                  "angle": 0, "stroke": "#1f2937", "fill": "transparent",
                  "strokeWidth": 2, "opacity": 1, "points": [[0, 0], [100, 0]],
                  "startBinding": {"elementId": shape.pk, "fx": 0.5, "fy": 0},
                  "endBinding": None},
        )
        BoardElement.objects.create(
            board=self.board, author=self.owner, kind="chart", z=4,
            data={"type": "chart", "x": 200, "y": 220, "width": 300, "height": 200,
                  "angle": 0, "stroke": "#1f2937", "fill": "transparent",
                  "strokeWidth": 2, "opacity": 1, "tableId": table.pk,
                  "chartType": "bar", "title": "Sales"},
        )
        BoardElement.objects.create(
            board=self.board, author=self.owner, kind="text", z=5, is_deleted=True,
            data={"type": "text", "x": 0, "y": 0, "width": 80, "height": 30,
                  "angle": 0, "stroke": "#1f2937", "fill": "transparent",
                  "strokeWidth": 2, "opacity": 1, "text": "gone", "fontSize": 28},
        )
        self.shape = shape
        self.table = table

    def test_duplicate_copies_elements_and_remaps_references(self):
        self.client.force_login(self.owner)
        response = self.client.post(reverse("duplicate_board", args=[self.board.pk]))
        copy = Board.objects.get(title="Copy of Maths lesson")
        self.assertRedirects(response, reverse("board_detail", args=[copy.pk]))
        self.assertEqual(copy.owner, self.owner)
        self.assertEqual(copy.background, "#fef3c7")
        self.assertNotEqual(copy.join_code, self.board.join_code)
        elements = list(copy.visible_elements())
        self.assertEqual(len(elements), 4)  # deleted element not copied
        by_kind = {element.kind: element for element in elements}
        self.assertEqual(
            by_kind["arrow"].data["startBinding"]["elementId"],
            by_kind["rectangle"].pk,
        )
        self.assertEqual(by_kind["chart"].data["tableId"], by_kind["table"].pk)

    def test_duplicate_does_not_copy_members(self):
        self.client.force_login(self.viewer)
        self.client.post(reverse("duplicate_board", args=[self.board.pk]))
        copy = Board.objects.get(title="Copy of Maths lesson")
        # The viewer becomes owner of their own copy; nobody else is on it.
        self.assertEqual(copy.owner, self.viewer)
        self.assertEqual(
            list(copy.memberships.values_list("user__username", "role")),
            [("ayesha", "owner")],
        )

    def test_non_member_cannot_duplicate(self):
        self.client.force_login(self.outsider)
        response = self.client.post(reverse("duplicate_board", args=[self.board.pk]))
        self.assertEqual(response.status_code, 404)
        self.assertFalse(Board.objects.filter(title="Copy of Maths lesson").exists())

    def test_home_search_filters_boards_by_title(self):
        other = Board.objects.create(title="Science club", owner=self.owner)
        Membership.objects.create(board=other, user=self.owner, role="owner")
        self.client.force_login(self.owner)
        response = self.client.get(reverse("home"), {"q": "maths"})
        self.assertContains(response, "Maths lesson")
        self.assertNotContains(response, "Science club")
        response = self.client.get(reverse("home"), {"q": "nothing-matches"})
        self.assertContains(response, "No boards match")

    def test_duplicate_copies_comment_threads(self):
        root = BoardComment.objects.create(
            board=self.board, author=self.owner, x=40, y=50,
            body="Check this", resolved=True,
        )
        BoardComment.objects.create(
            board=self.board, author=self.viewer, parent=root, x=40, y=50,
            body="Checked",
        )
        self.client.force_login(self.owner)
        self.client.post(reverse("duplicate_board", args=[self.board.pk]))
        copy = Board.objects.get(title="Copy of Maths lesson")
        copied_root = copy.comments.get(parent__isnull=True)
        self.assertEqual(copied_root.body, "Check this")
        self.assertTrue(copied_root.resolved)
        self.assertEqual(copied_root.author, self.owner)
        self.assertEqual(
            [reply.body for reply in copied_root.replies.all()], ["Checked"]
        )
