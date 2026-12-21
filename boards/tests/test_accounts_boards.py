from django.contrib.auth import get_user_model
from django.test import TestCase
from django.urls import reverse

from boards.models import Board, Membership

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
