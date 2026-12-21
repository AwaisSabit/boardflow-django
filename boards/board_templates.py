"""Starter templates for new boards.

A template is a list of ordinary BoardElement payloads. References
between template elements (arrow bindings and a chart's table) use
temporary index fields while the list is being built; apply_template
resolves them to real database ids as each element is created and
validates every payload with the same rules used for live edits.
"""

from .models import BoardElement
from .validation import validate_element

TEMPLATE_CHOICES = [
    ("blank", "Blank board"),
    ("lesson", "Lesson (textbook pages)"),
    ("brainstorm", "Brainstorm (topic and branches)"),
    ("kanban", "Kanban (To do / Doing / Done)"),
    ("flowchart", "Flowchart (bound arrows)"),
]
TEMPLATE_NAMES = {name for name, _label in TEMPLATE_CHOICES}


def _element(kind, x, y, width, height, **extra):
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


def _text(x, y, label, size=30, colour="#1f2937"):
    return _element(
        "text", x, y, max(80, int(len(label) * size * 0.56)),
        int(size * 1.25), text=label, fontSize=size, stroke=colour,
    )


def _bound_arrow(start, end, start_index, end_index, start_anchor, end_anchor):
    x = min(start[0], end[0])
    y = min(start[1], end[1])
    return _element(
        "arrow", x, y, abs(end[0] - start[0]), abs(end[1] - start[1]),
        points=[[start[0] - x, start[1] - y], [end[0] - x, end[1] - y]],
        _startBindingIndex=start_index,
        _endBindingIndex=end_index,
        _startAnchor=start_anchor,
        _endAnchor=end_anchor,
    )


def _lesson_elements():
    return [
        _element("frame", -760, -440, 900, 680, title="Page 1 - Learn"),
        _element(
            "block", -700, -350, 780, 90, blockKind="heading",
            text="Lesson title", answer="", revealed=False, fontSize=44,
        ),
        _element(
            "block", -700, -220, 780, 210, blockKind="example",
            text="Worked example: write the first solved example here.",
            answer="", revealed=False, fontSize=30,
        ),
        _element(
            "block", -700, 30, 780, 150, blockKind="paragraph",
            text="Key idea: explain the rule in one or two clear sentences.",
            answer="", revealed=False, fontSize=28,
        ),
        _element("frame", 280, -440, 900, 680, title="Page 2 - Practice"),
        _element(
            "block", 340, -350, 780, 230, blockKind="question",
            text="Practice question: write a question for learners to try.",
            answer="Write the answer here, then reveal it during the lesson.",
            revealed=False, fontSize=32,
        ),
        _element(
            "block", 340, -60, 780, 150, blockKind="paragraph",
            text="Learners can draw their working anywhere on this page.",
            answer="", revealed=False, fontSize=28,
        ),
    ]


def _brainstorm_elements():
    elements = [
        _element("ellipse", -210, -110, 420, 220, stroke="#2563eb", fill="#dbeafe"),
        _text(-125, -28, "Main topic", size=42, colour="#2563eb"),
    ]
    branches = [
        (-760, -390, "Ideas", "#16a34a", "#dcfce7", (-210, -70), (-0.5, -0.25)),
        (-760, 190, "Questions", "#d97706", "#fef3c7", (-210, 70), (-0.5, 0.25)),
        (430, -390, "Examples", "#9333ea", "#f3e8ff", (210, -70), (0.5, -0.25)),
        (430, 190, "Next steps", "#0891b2", "#cffafe", (210, 70), (0.5, 0.25)),
    ]
    for x, y, label, stroke, fill, start, anchor in branches:
        branch_index = len(elements)
        elements.append(
            _element("rectangle", x, y, 330, 150, stroke=stroke, fill=fill)
        )
        elements.append(_text(x + 35, y + 48, label, size=34, colour=stroke))
        end = (x + 330, y + 75) if x < 0 else (x, y + 75)
        end_anchor = (0.5, 0) if x < 0 else (-0.5, 0)
        elements.append(
            _bound_arrow(start, end, 0, branch_index, anchor, end_anchor)
        )
    return elements


def _kanban_elements():
    elements = [_text(-720, -470, "Team board", size=46)]
    columns = [
        (-720, "To do", "#2563eb", "#dbeafe", ["Plan the work", "Gather materials"]),
        (-220, "Doing", "#d97706", "#fef3c7", ["Build the first version"]),
        (280, "Done", "#16a34a", "#dcfce7", ["Agree the goal"]),
    ]
    for x, title, stroke, fill, cards in columns:
        elements.append(
            _element("rectangle", x, -370, 430, 760, stroke=stroke, fill=fill)
        )
        elements.append(_text(x + 28, -330, title, size=38, colour=stroke))
        for index, card in enumerate(cards):
            y = -240 + index * 170
            elements.append(
                _element(
                    "rectangle", x + 28, y, 374, 130,
                    stroke="#94a3b8", fill="#ffffff",
                )
            )
            elements.append(_text(x + 52, y + 38, card, size=28))
    return elements


def _flowchart_elements():
    elements = [
        _element("ellipse", -180, -480, 360, 130, stroke="#16a34a", fill="#dcfce7"),
        _text(-65, -435, "Start", size=38, colour="#16a34a"),
        _element("rectangle", -230, -240, 460, 150, stroke="#2563eb", fill="#dbeafe"),
        _text(-145, -190, "Do the work", size=36, colour="#2563eb"),
        _element("diamond", -230, 10, 460, 230, stroke="#d97706", fill="#fef3c7"),
        _text(-120, 105, "Is it right?", size=34, colour="#92400e"),
        _element("ellipse", -180, 350, 360, 130, stroke="#9333ea", fill="#f3e8ff"),
        _text(-55, 395, "Finish", size=38, colour="#9333ea"),
        _element("rectangle", 430, 45, 380, 150, stroke="#dc2626", fill="#fee2e2"),
        _text(500, 95, "Fix and retry", size=34, colour="#dc2626"),
    ]
    # Indexes: 0 start, 2 process, 4 decision, 6 finish, 8 retry.
    elements.extend([
        _bound_arrow((0, -350), (0, -240), 0, 2, (0, 0.5), (0, -0.5)),
        _bound_arrow((0, -90), (0, 10), 2, 4, (0, 0.5), (0, -0.5)),
        _bound_arrow((0, 240), (0, 350), 4, 6, (0, 0.5), (0, -0.5)),
        _bound_arrow((230, 125), (430, 120), 4, 8, (0.5, 0), (-0.5, 0)),
        _bound_arrow((620, 45), (230, -165), 8, 2, (0, -0.5), (0.5, 0)),
    ])
    elements.append(_text(45, 270, "yes", size=28, colour="#16a34a"))
    elements.append(_text(300, 70, "no", size=28, colour="#dc2626"))
    return elements


def template_elements(template_name):
    """Return fresh payloads for a template name (blank if unknown)."""
    builders = {
        "lesson": _lesson_elements,
        "brainstorm": _brainstorm_elements,
        "kanban": _kanban_elements,
        "flowchart": _flowchart_elements,
    }
    builder = builders.get(template_name)
    return builder() if builder else []


def apply_template(board, template_name, author):
    """Create a template's elements on a board and return the rows."""
    created = []
    for z, raw in enumerate(template_elements(template_name), start=1):
        data = dict(raw)
        start_index = data.pop("_startBindingIndex", None)
        end_index = data.pop("_endBindingIndex", None)
        start_anchor = data.pop("_startAnchor", None)
        end_anchor = data.pop("_endAnchor", None)
        table_index = data.pop("_tableIndex", None)
        if start_index is not None:
            data["startBinding"] = {
                "elementId": created[start_index].pk,
                "fx": start_anchor[0],
                "fy": start_anchor[1],
            }
        if end_index is not None:
            data["endBinding"] = {
                "elementId": created[end_index].pk,
                "fx": end_anchor[0],
                "fy": end_anchor[1],
            }
        if table_index is not None:
            data["tableId"] = created[table_index].pk
        cleaned = validate_element(data)
        created.append(
            BoardElement.objects.create(
                board=board,
                author=author,
                kind=cleaned["type"],
                data=cleaned,
                z=z,
            )
        )
    return created
