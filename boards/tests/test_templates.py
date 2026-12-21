from django.contrib.auth import get_user_model
from django.test import TestCase
from django.urls import reverse

from boards.board_templates import TEMPLATE_CHOICES, apply_template, template_elements
from boards.models import Board, Membership
from boards.validation import validate_element

User = get_user_model()


class BoardTemplateTests(TestCase):
    def setUp(self):
        self.user = User.objects.create_user("ali", password="demo12345")
        self.client.force_login(self.user)

    def create(self, template):
        response = self.client.post(
            reverse("create_board"),
            {"title": f"{template} board", "template": template},
        )
        board = Board.objects.get(title=f"{template} board")
        self.assertRedirects(response, reverse("board_detail", args=[board.pk]))
        return board

    def test_template_picker_lists_every_template(self):
        response = self.client.get(reverse("home"))
        for _name, label in TEMPLATE_CHOICES:
            self.assertContains(response, label)

    def test_blank_template_creates_an_empty_board(self):
        board = self.create("blank")
        self.assertEqual(board.elements.count(), 0)
        self.assertEqual(board.role_for(self.user), Membership.Role.OWNER)

    def test_each_template_seeds_real_valid_elements(self):
        for template in ("lesson", "brainstorm", "kanban", "flowchart"):
            with self.subTest(template=template):
                board = self.create(template)
                elements = list(board.visible_elements())
                self.assertGreaterEqual(len(elements), 7)
                for element in elements:
                    cleaned = validate_element(element.data)
                    self.assertEqual(cleaned["type"], element.kind)
                self.assertEqual(
                    [element.z for element in elements],
                    list(range(1, len(elements) + 1)),
                )

    def test_lesson_template_has_frames_and_question(self):
        board = self.create("lesson")
        kinds = [element.kind for element in board.visible_elements()]
        self.assertEqual(kinds.count("frame"), 2)
        blocks = [
            element.data["blockKind"]
            for element in board.visible_elements()
            if element.kind == "block"
        ]
        self.assertIn("example", blocks)
        self.assertIn("question", blocks)

    def test_kanban_template_has_three_columns(self):
        board = self.create("kanban")
        labels = {
            element.data.get("text")
            for element in board.visible_elements()
            if element.kind == "text"
        }
        self.assertTrue({"To do", "Doing", "Done"}.issubset(labels))

    def test_template_arrow_bindings_resolve_to_board_elements(self):
        for template in ("brainstorm", "flowchart"):
            with self.subTest(template=template):
                board = self.create(template)
                ids = set(board.elements.values_list("pk", flat=True))
                arrows = [
                    element for element in board.visible_elements()
                    if element.kind == "arrow"
                ]
                self.assertGreaterEqual(len(arrows), 4)
                for arrow in arrows:
                    for key in ("startBinding", "endBinding"):
                        binding = arrow.data.get(key)
                        self.assertIsNotNone(binding)
                        self.assertIn(binding["elementId"], ids)

    def test_unknown_template_is_rejected_by_the_form(self):
        response = self.client.post(
            reverse("create_board"),
            {"title": "Nope", "template": "secret"},
        )
        self.assertRedirects(response, reverse("home"))
        self.assertFalse(Board.objects.filter(title="Nope").exists())

    def test_apply_template_returns_created_rows(self):
        board = Board.objects.create(title="Direct", owner=self.user)
        created = apply_template(board, "flowchart", self.user)
        self.assertEqual(len(created), len(template_elements("flowchart")))
        self.assertTrue(all(row.board_id == board.pk for row in created))
