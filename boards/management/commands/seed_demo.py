"""Seed demo users and two pre-drawn boards.

Safe to run more than once: users and boards are fetched or created,
and sample drawing is only added to a board that has no elements yet.

Demo logins (password for all of them: demo12345):
    ali, ahmed, fatima, ayesha

The sample boards use the real element model - shapes, text, a
freedraw underline, and arrows *bound* to shapes, so moving or
rotating a box in the demo keeps its arrows attached.
"""

import math

from django.contrib.auth import get_user_model
from django.core.management.base import BaseCommand

from boards.code_runner import run_code
from boards.models import Board, BoardElement, Membership

User = get_user_model()
DEMO_PASSWORD = "demo12345"
DEMO_USERS = ["ali", "ahmed", "fatima", "ayesha"]


def element(kind, x, y, width, height, **extra):
    data = {
        "type": kind,
        "x": x,
        "y": y,
        "width": width,
        "height": height,
        "angle": 0,
        "stroke": "#1f2937",
        "fill": "transparent",
        "strokeWidth": 3,
        "opacity": 1,
    }
    data.update(extra)
    return data


def text(x, y, label, size=32, colour="#1f2937"):
    # Rough text metrics; the client re-measures when editing.
    width = max(60, int(len(label) * size * 0.55))
    return element(
        "text", x, y, width, int(size * 1.25),
        text=label, fontSize=size, stroke=colour,
    )


def bound_arrow(start, end, start_id, end_id, start_anchor, end_anchor, colour="#1f2937"):
    """Arrow between two world points, bound to two shapes.

    start_id/end_id are indexes into the element list being built;
    they are resolved to real database ids after creation.
    """
    x = min(start[0], end[0])
    y = min(start[1], end[1])
    return element(
        "arrow",
        x,
        y,
        abs(end[0] - start[0]),
        abs(end[1] - start[1]),
        points=[[start[0] - x, start[1] - y], [end[0] - x, end[1] - y]],
        stroke=colour,
        startBinding={"elementIndex": start_id, "fx": start_anchor[0], "fy": start_anchor[1]},
        endBinding={"elementIndex": end_id, "fx": end_anchor[0], "fy": end_anchor[1]},
    )


def lesson_diagram_elements():
    """A graph lesson: title, axes, parabola, labels, a bound arrow."""
    elements = [
        text(-420, -380, "Quadratic graph: y = x squared", size=44),
        element("line", -300, -300, 0, 640, points=[[0, 640], [0, 0]]),
        element("line", -380, 340, 1060, 0, points=[[0, 0], [1060, 0]]),
        text(-335, -355, "y", size=36),
        text(695, 315, "x", size=36),
    ]
    points = []
    for step in range(-40, 41):
        x = step * 11
        y = 640 - (step * step) * 0.32
        points.append([round(x, 1), round(max(y, 10), 1)])
    elements.append(
        element(
            "freedraw", -440, -300, 880, 640,
            points=points, stroke="#dc2626", strokeWidth=4,
        )
    )
    vertex_index = len(elements)
    elements.append(
        element("ellipse", -22, 318, 44, 44, stroke="#16a34a", fill="#dcfce7")
    )
    label_index = len(elements)
    elements.append(text(60, 300, "vertex (0, 0)", size=30, colour="#16a34a"))
    # Arrow from the label to the vertex circle, bound at both ends.
    elements.append(
        bound_arrow(
            (60, 318), (22, 340),
            label_index, vertex_index,
            (-0.5, 0), (0.5, 0),
            colour="#16a34a",
        )
    )
    elements.append(text(180, -160, "curve rises on both sides", size=30, colour="#dc2626"))
    elements.append(text(-420, 400, "Try: draw y = x squared + 2 in blue", size=30, colour="#2563eb"))
    return elements


def planning_sketch_elements():
    """A planning sketch: three boxes joined by bound arrows, notes."""
    elements = [text(-560, -380, "Weekend workshop plan", size=44)]
    # Hand-drawn style underline.
    points = []
    for step in range(0, 61):
        points.append([round(step * 9, 1), round(math.sin(step / 4) * 4, 1)])
    elements.append(
        element("freedraw", -560, -315, 540, 10, points=points, stroke="#dc2626", strokeWidth=4)
    )
    box1 = len(elements)
    elements.append(element("rectangle", -560, -240, 380, 160, stroke="#2563eb", fill="#dbeafe"))
    elements.append(text(-525, -205, "1. Welcome", size=34))
    elements.append(text(-525, -150, "Introductions and goals", size=26))
    box2 = len(elements)
    elements.append(element("rectangle", -60, -240, 380, 160, stroke="#16a34a", fill="#dcfce7"))
    elements.append(text(-25, -205, "2. Practice", size=34))
    elements.append(text(-25, -150, "Pairs solve problems", size=26))
    box3 = len(elements)
    elements.append(element("rectangle", -60, 40, 380, 160, stroke="#d97706", fill="#fef3c7"))
    elements.append(text(-25, 75, "3. Review", size=34))
    elements.append(text(-25, 130, "Share answers, fix mistakes", size=26))
    # Bound arrows: box1 -> box2 (right edge to left edge),
    # box2 -> box3 (bottom edge to top edge).
    elements.append(
        bound_arrow((-180, -160), (-60, -160), box1, box2, (0.5, 0), (-0.5, 0))
    )
    elements.append(
        bound_arrow((130, -80), (130, 40), box2, box3, (0, 0.5), (0, -0.5))
    )
    elements.append(element("ellipse", 450, -260, 300, 250, stroke="#9333ea", fill="#f3e8ff"))
    elements.append(text(520, -190, "Bring:", size=30, colour="#9333ea"))
    elements.append(text(520, -140, "notebooks", size=28, colour="#9333ea"))
    elements.append(text(520, -95, "markers", size=28, colour="#9333ea"))
    elements.append(
        element("diamond", -520, 60, 220, 160, stroke="#0891b2", fill="#cffafe")
    )
    elements.append(text(-475, 120, "Questions?", size=28, colour="#0891b2"))
    return elements


SAMPLE_CODE = """import matplotlib.pyplot as plt

x = [1, 2, 3, 4, 5]
y = [value * value for value in x]
plt.plot(x, y, marker='o')
plt.title('y = x squared')
plt.xlabel('x')
plt.ylabel('y')
plt.grid(True)
"""


def spreadsheet_elements():
    """A small sales table; its chart is added after creation."""
    return [
        element(
            "table", -560, 320, 560, 264,
            rows=6, cols=3, headerRow=True,
            cells={
                "A1": "Month", "B1": "Sales", "C1": "Notes",
                "A2": "Jan", "B2": "120",
                "A3": "Feb", "B3": "145",
                "A4": "Mar", "B4": "132",
                "A5": "Apr", "B5": "168",
                "A6": "Total", "B6": "=SUM(B2:B5)", "C6": "formula",
            },
        )
    ]


def textbook_elements():
    """Two textbook frames: worked example, then practice question."""
    return [
        element("frame", -700, -420, 900, 640, title="Page 1 - Worked example", fill="transparent"),
        element(
            "block", -640, -340, 780, 90,
            blockKind="heading", text="Solving linear equations",
            answer="", revealed=False, fontSize=44, fill="transparent",
        ),
        element(
            "block", -640, -220, 780, 200,
            blockKind="example",
            text="Worked example: 3x + 5 = 20. Subtract 5 from both sides: 3x = 15. Divide by 3: x = 5.",
            answer="", revealed=False, fontSize=30, fill="transparent",
        ),
        element(
            "block", -640, 20, 780, 150,
            blockKind="paragraph",
            text="The golden rule: whatever you do to one side of the equation, do the same to the other side.",
            answer="", revealed=False, fontSize=28, fill="transparent",
        ),
        element("frame", 320, -420, 900, 640, title="Page 2 - Practice", fill="transparent"),
        element(
            "block", 380, -340, 780, 220,
            blockKind="question",
            text="Practice: solve 2x + 6 = 18.",
            answer="Subtract 6: 2x = 12, so x = 6.",
            revealed=False, fontSize=32, fill="transparent",
        ),
        element(
            "block", 380, -80, 780, 150,
            blockKind="paragraph",
            text="Try it on the board, then the presenter reveals the answer.",
            answer="", revealed=False, fontSize=28, fill="transparent",
        ),
    ]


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
                planning_sketch_elements() + spreadsheet_elements(),
            ),
            (
                "Textbook Lesson",
                users["ali"],
                [
                    (users["fatima"], Membership.Role.EDITOR),
                    (users["ayesha"], Membership.Role.VIEWER),
                ],
                textbook_elements(),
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
                created = []
                for z, data in enumerate(elements, start=1):
                    created.append(
                        BoardElement.objects.create(
                            board=board,
                            author=owner,
                            kind=data["type"],
                            data=data,
                            z=z,
                        )
                    )
                # Resolve seed-time elementIndex bindings to real ids.
                for data, row in zip(elements, created):
                    changed = False
                    for key in ("startBinding", "endBinding"):
                        binding = data.get(key)
                        if binding and "elementIndex" in binding:
                            binding = {
                                "elementId": created[binding["elementIndex"]].pk,
                                "fx": binding["fx"],
                                "fy": binding["fy"],
                            }
                            data[key] = binding
                            changed = True
                    if changed:
                        row.data = data
                        row.save(update_fields=["data"])
                self._add_extras(board, owner, created)
                self.stdout.write(
                    f"Seeded board '{title}' with {board.elements.count()} elements "
                    f"(join code {board.join_code})."
                )
            else:
                self.stdout.write(
                    f"Board '{title}' already has drawing; left as is "
                    f"(join code {board.join_code})."
                )
        self._success_message()

    def _add_extras(self, board, owner, created):
        """Chart beside the spreadsheet; code graph on the textbook."""
        for row in created:
            if row.kind == "table":
                BoardElement.objects.create(
                    board=board,
                    author=owner,
                    kind="chart",
                    z=row.z + 0.5,
                    data=element(
                        "chart", row.data["x"] + 640, row.data["y"], 520, 380,
                        tableId=row.pk, chartType="bar",
                        title="Monthly sales", fill="transparent",
                    ),
                )
        if board.title == "Textbook Lesson":
            result = run_code(SAMPLE_CODE, width_px=840, height_px=560)
            BoardElement.objects.create(
                board=board,
                author=owner,
                kind="codegraph",
                z=50,
                data=element(
                    "codegraph", 380, 120, 520, 360,
                    code=SAMPLE_CODE, image=result["image"] or "",
                    fill="transparent",
                ),
            )

    def _success_message(self):
        self.stdout.write(
            self.style.SUCCESS(
                "Demo ready. Log in as ali / ahmed / fatima / ayesha "
                f"with password {DEMO_PASSWORD}."
            )
        )
