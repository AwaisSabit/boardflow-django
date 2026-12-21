"""Seed demo users and two pre-drawn boards.

Safe to run more than once: users and boards are fetched or created,
and sample drawing is only added to a board that has no elements yet.

Demo logins (password for all of them: demo12345):
    ali, ahmed, fatima, ayesha
"""

import math

from django.contrib.auth import get_user_model
from django.core.management.base import BaseCommand

from boards.models import Board, BoardElement, Membership

User = get_user_model()
DEMO_PASSWORD = "demo12345"
DEMO_USERS = ["ali", "ahmed", "fatima", "ayesha"]


def stroke(points, colour="#1f2937", width=4):
    return BoardElement.Kind.STROKE, {
        "points": points,
        "colour": colour,
        "width": width,
        "eraser": False,
    }


def shape(name, x1, y1, x2, y2, colour="#2563eb", width=4):
    return BoardElement.Kind.SHAPE, {
        "shape": name,
        "x1": x1,
        "y1": y1,
        "x2": x2,
        "y2": y2,
        "colour": colour,
        "width": width,
    }


def text(x, y, label, colour="#1f2937", size=32):
    return BoardElement.Kind.TEXT, {
        "x": x,
        "y": y,
        "text": label,
        "colour": colour,
        "size": size,
    }


def lesson_diagram_elements():
    """A simple graph lesson: axes, a curve, labels."""
    elements = [
        text(120, 70, "Quadratic graph: y = x squared", size=40),
        # Axes.
        shape("line", 220, 820, 220, 180, colour="#1f2937"),
        shape("line", 140, 820, 1200, 820, colour="#1f2937"),
        text(190, 130, "y", size=36),
        text(1215, 800, "x", size=36),
        # Arrow heads.
        shape("line", 220, 180, 200, 220, colour="#1f2937"),
        shape("line", 220, 180, 240, 220, colour="#1f2937"),
        shape("line", 1200, 820, 1160, 800, colour="#1f2937"),
        shape("line", 1200, 820, 1160, 840, colour="#1f2937"),
    ]
    # Parabola points, vertex at (620, 820).
    points = []
    for step in range(-40, 41):
        x = 620 + step * 11
        y = 820 - (step * step) * 0.32
        points.append([round(x, 1), round(max(y, 190), 1)])
    elements.append(stroke(points, colour="#dc2626", width=5))
    elements.extend(
        [
            shape("circle", 600, 800, 640, 840, colour="#16a34a", width=4),
            text(655, 790, "vertex (0, 0)", colour="#16a34a", size=30),
            text(880, 300, "curve rises on both sides", colour="#dc2626", size=30),
            text(120, 890, "Try: draw y = x squared + 2 in blue", colour="#2563eb", size=30),
        ]
    )
    return elements


def planning_sketch_elements():
    """A small planning sketch: boxes, arrows, notes."""
    elements = [
        text(110, 70, "Weekend workshop plan", size=40),
        shape("rectangle", 140, 200, 520, 360, colour="#2563eb", width=4),
        text(175, 235, "1. Welcome", size=34),
        text(175, 285, "Introductions and goals", size=26),
        shape("line", 520, 280, 640, 280, colour="#1f2937"),
        shape("line", 640, 280, 610, 262, colour="#1f2937"),
        shape("line", 640, 280, 610, 298, colour="#1f2937"),
        shape("rectangle", 640, 200, 1020, 360, colour="#16a34a", width=4),
        text(675, 235, "2. Practice", size=34),
        text(675, 285, "Pairs solve problems", size=26),
        shape("line", 830, 360, 830, 470, colour="#1f2937"),
        shape("line", 830, 470, 812, 440, colour="#1f2937"),
        shape("line", 830, 470, 848, 440, colour="#1f2937"),
        shape("rectangle", 640, 470, 1020, 630, colour="#f59e0b", width=4),
        text(675, 505, "3. Review", size=34),
        text(675, 555, "Share answers, fix mistakes", size=26),
        shape("circle", 1150, 230, 1450, 480, colour="#9333ea", width=4),
        text(1210, 320, "Bring:", colour="#9333ea", size=30),
        text(1210, 365, "notebooks", colour="#9333ea", size=28),
        text(1210, 405, "markers", colour="#9333ea", size=28),
    ]
    # A hand-drawn style underline (gentle sine wave).
    points = []
    for step in range(0, 61):
        x = 110 + step * 9
        y = 140 + math.sin(step / 4) * 4
        points.append([round(x, 1), round(y, 1)])
    elements.append(stroke(points, colour="#dc2626", width=4))
    return elements


class Command(BaseCommand):
    help = "Create demo users and two pre-drawn sample boards (idempotent)."

    def handle(self, *args, **options):
        users = {}
        for username in DEMO_USERS:
            user, created = User.objects.get_or_create(username=username)
            if created:
                user.set_password(DEMO_PASSWORD)
                user.save()
            users[username] = user

        boards = [
            (
                "Lesson Diagram",
                users["ali"],
                [
                    (users["ahmed"], Membership.Role.EDITOR),
                    (users["fatima"], Membership.Role.EDITOR),
                    (users["ayesha"], Membership.Role.VIEWER),
                ],
                lesson_diagram_elements(),
            ),
            (
                "Planning Sketch",
                users["fatima"],
                [
                    (users["ali"], Membership.Role.EDITOR),
                    (users["ahmed"], Membership.Role.VIEWER),
                ],
                planning_sketch_elements(),
            ),
        ]

        for title, owner, members, elements in boards:
            board, _ = Board.objects.get_or_create(title=title, owner=owner)
            Membership.objects.get_or_create(
                board=board, user=owner, defaults={"role": Membership.Role.OWNER}
            )
            for user, role in members:
                Membership.objects.get_or_create(
                    board=board, user=user, defaults={"role": role}
                )
            if not board.elements.exists():
                for kind, data in elements:
                    BoardElement.objects.create(
                        board=board, author=owner, kind=kind, data=data
                    )
                self.stdout.write(
                    f"Seeded board '{title}' with {len(elements)} elements "
                    f"(join code {board.join_code})."
                )
            else:
                self.stdout.write(
                    f"Board '{title}' already has drawing; left as is "
                    f"(join code {board.join_code})."
                )

        self.stdout.write(
            self.style.SUCCESS(
                "Demo ready. Log in as ali / ahmed / fatima / ayesha "
                f"with password {DEMO_PASSWORD}."
            )
        )
