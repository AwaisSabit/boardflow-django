from django.contrib.auth import get_user_model
from django.core.management import call_command
from django.test import TestCase

from boards.models import Board, BoardElement

User = get_user_model()


class SeedDemoTests(TestCase):
    def test_seed_creates_users_and_boards(self):
        call_command("seed_demo")
        for username in ("ali", "ahmed", "fatima", "ayesha"):
            self.assertTrue(User.objects.filter(username=username).exists())
        self.assertEqual(Board.objects.count(), 3)

    def test_seed_is_idempotent(self):
        call_command("seed_demo")
        counts = {
            board.title: board.elements.count() for board in Board.objects.all()
        }
        call_command("seed_demo")
        self.assertEqual(Board.objects.count(), 3)
        for board in Board.objects.all():
            self.assertEqual(board.elements.count(), counts[board.title])

    def test_lesson_board_has_bound_arrow(self):
        call_command("seed_demo")
        board = Board.objects.get(title="Lesson Diagram")
        arrows = board.elements.filter(kind="arrow")
        self.assertTrue(arrows.exists())
        arrow = arrows.first()
        self.assertIsNotNone(arrow.data["endBinding"]["elementId"])
        bound_id = arrow.data["endBinding"]["elementId"]
        self.assertTrue(board.elements.filter(pk=bound_id).exists())

    def test_planning_board_has_table_and_chart(self):
        call_command("seed_demo")
        board = Board.objects.get(title="Planning Sketch")
        table = board.elements.get(kind="table")
        self.assertEqual(table.data["cells"]["B6"], "=SUM(B2:B5)")
        chart = board.elements.get(kind="chart")
        self.assertEqual(chart.data["tableId"], table.pk)
        self.assertEqual(chart.data["chartType"], "bar")

    def test_textbook_board_has_frames_blocks_and_code_graph(self):
        call_command("seed_demo")
        board = Board.objects.get(title="Textbook Lesson")
        frames = board.elements.filter(kind="frame").order_by("z")
        self.assertEqual(frames.count(), 2)
        self.assertIn("Page 1", frames[0].data["title"])
        self.assertIn("Page 2", frames[1].data["title"])
        blocks = board.elements.filter(kind="block")
        kinds = {block.data["blockKind"] for block in blocks}
        self.assertTrue({"heading", "example", "question"} <= kinds)
        question = blocks.get(data__blockKind="question")
        self.assertFalse(question.data["revealed"])
        self.assertTrue(question.data["answer"])
        code = board.elements.get(kind="codegraph")
        self.assertIn("matplotlib", code.data["code"])
        self.assertTrue(code.data["image"].startswith("data:image/png;base64,"))

    def test_demo_password_works(self):
        call_command("seed_demo")
        self.assertTrue(self.client.login(username="ali", password="demo12345"))
