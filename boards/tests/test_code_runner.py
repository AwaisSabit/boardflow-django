import json

from django.contrib.auth import get_user_model
from django.test import TestCase
from django.urls import reverse

from boards.code_runner import check_code, run_code, CodeRejected
from boards.models import Board, Membership

User = get_user_model()

LINE_CHART = (
    "import matplotlib.pyplot as plt\n"
    "plt.plot([1, 2, 3], [2, 4, 9])\n"
    "plt.title('Squares')\n"
    "print('chart ready')\n"
)


class CodeRunnerTests(TestCase):
    def test_line_chart_produces_png_and_stdout(self):
        result = run_code(LINE_CHART)
        self.assertIsNone(result["error"])
        self.assertTrue(result["image"].startswith("data:image/png;base64,"))
        self.assertIn("chart ready", result["stdout"])

    def test_numpy_and_math_allowed(self):
        result = run_code(
            "import numpy as np\n"
            "import math\n"
            "import matplotlib.pyplot as plt\n"
            "x = np.linspace(0, math.pi, 50)\n"
            "plt.plot(x, np.sin(x))\n"
        )
        self.assertIsNone(result["error"])
        self.assertTrue(result["image"])

    def test_syntax_error_is_clean(self):
        result = run_code("x = (")
        self.assertIsNone(result["image"])
        self.assertIn("Syntax error", result["error"])

    def test_runtime_error_shows_message(self):
        result = run_code("raise ValueError('boom')")
        self.assertIsNone(result["image"])
        self.assertIn("boom", result["error"])

    def test_no_chart_is_reported(self):
        result = run_code("print('hello')")
        self.assertIn("No chart", result["error"])
        self.assertIn("hello", result["stdout"])

    def test_disallowed_imports_refused(self):
        for code in (
            "import os",
            "import subprocess",
            "import socket",
            "from os import path",
            "import sys",
        ):
            result = run_code(code)
            self.assertIsNone(result["image"], code)
            self.assertIn("not allowed", result["error"], code)

    def test_open_and_eval_refused(self):
        for code in ("open('x.txt')", "eval('1+1')", "exec('x=1')",
                     "__import__('os')"):
            with self.assertRaises(CodeRejected, msg=code):
                check_code(code)

    def test_dunder_access_refused(self):
        with self.assertRaises(CodeRejected):
            check_code("x = ().__class__")

    def test_infinite_loop_times_out(self):
        result = run_code("while True:\n    pass")
        self.assertIsNone(result["image"])
        self.assertIn("too long", result["error"])


class RunCodeViewTests(TestCase):
    def setUp(self):
        self.owner = User.objects.create_user("ali", password="demo12345")
        self.editor = User.objects.create_user("ahmed", password="demo12345")
        self.viewer = User.objects.create_user("ayesha", password="demo12345")
        self.outsider = User.objects.create_user("outsider", password="demo12345")
        self.board = Board.objects.create(title="Lesson", owner=self.owner)
        Membership.objects.create(board=self.board, user=self.owner, role="owner")
        Membership.objects.create(board=self.board, user=self.editor, role="editor")
        Membership.objects.create(board=self.board, user=self.viewer, role="viewer")
        self.url = reverse("run_board_code", args=[self.board.pk])

    def post_code(self, user, code=LINE_CHART):
        self.client.force_login(user)
        return self.client.post(
            self.url,
            data=json.dumps({"code": code, "width": 720, "height": 480}),
            content_type="application/json",
        )

    def test_editor_can_run_code(self):
        response = self.post_code(self.editor)
        self.assertEqual(response.status_code, 200)
        self.assertTrue(response.json()["image"].startswith("data:image/png"))

    def test_viewer_cannot_run_code(self):
        response = self.post_code(self.viewer)
        self.assertEqual(response.status_code, 403)

    def test_non_member_cannot_run_code(self):
        response = self.post_code(self.outsider)
        self.assertEqual(response.status_code, 404)

    def test_anonymous_cannot_run_code(self):
        response = self.client.post(
            self.url,
            data=json.dumps({"code": LINE_CHART}),
            content_type="application/json",
        )
        self.assertEqual(response.status_code, 302)
