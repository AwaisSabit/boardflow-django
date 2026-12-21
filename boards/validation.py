"""Server-side validation for drawing elements.

The browser sends drawing payloads over the WebSocket. Nothing is
saved or broadcast until it passes these checks, so a broken or
hostile client cannot store junk on a shared board.
"""

import re

from .models import BOARD_HEIGHT, BOARD_WIDTH, BoardElement

COLOUR_RE = re.compile(r"^#[0-9a-fA-F]{6}$")
MAX_POINTS = 5000
MAX_TEXT_LENGTH = 200
MIN_WIDTH, MAX_WIDTH = 1, 60
MIN_FONT_SIZE, MAX_FONT_SIZE = 10, 120
SHAPES = {"line", "rectangle", "circle"}
# A little slack outside the board so strokes can run off the edge.
COORD_MARGIN = 200


class ElementError(ValueError):
    """Raised when a drawing payload is not acceptable."""


def _number(value, name):
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ElementError(f"{name} must be a number.")
    return float(value)


def _coord_x(value, name="x"):
    value = _number(value, name)
    if not -COORD_MARGIN <= value <= BOARD_WIDTH + COORD_MARGIN:
        raise ElementError(f"{name} is outside the board.")
    return round(value, 1)


def _coord_y(value, name="y"):
    value = _number(value, name)
    if not -COORD_MARGIN <= value <= BOARD_HEIGHT + COORD_MARGIN:
        raise ElementError(f"{name} is outside the board.")
    return round(value, 1)


def _colour(value):
    if not isinstance(value, str) or not COLOUR_RE.match(value):
        raise ElementError("Colour must look like #1f2937.")
    return value.lower()


def _width(value):
    value = _number(value, "width")
    if not MIN_WIDTH <= value <= MAX_WIDTH:
        raise ElementError(f"Brush width must be between {MIN_WIDTH} and {MAX_WIDTH}.")
    return round(value, 1)


def validate_element(kind, data):
    """Return a cleaned element payload, or raise ElementError."""
    if kind not in BoardElement.Kind.values:
        raise ElementError("Unknown element kind.")
    if not isinstance(data, dict):
        raise ElementError("Element data must be an object.")

    if kind == BoardElement.Kind.STROKE:
        points = data.get("points")
        if not isinstance(points, list) or not points:
            raise ElementError("A stroke needs at least one point.")
        if len(points) > MAX_POINTS:
            raise ElementError(f"A stroke can have at most {MAX_POINTS} points.")
        cleaned_points = []
        for point in points:
            if not isinstance(point, (list, tuple)) or len(point) != 2:
                raise ElementError("Each point must be an [x, y] pair.")
            cleaned_points.append([_coord_x(point[0]), _coord_y(point[1])])
        return {
            "points": cleaned_points,
            "colour": _colour(data.get("colour")),
            "width": _width(data.get("width")),
            "eraser": bool(data.get("eraser", False)),
        }

    if kind == BoardElement.Kind.SHAPE:
        shape = data.get("shape")
        if shape not in SHAPES:
            raise ElementError("Shape must be line, rectangle or circle.")
        return {
            "shape": shape,
            "x1": _coord_x(data.get("x1"), "x1"),
            "y1": _coord_y(data.get("y1"), "y1"),
            "x2": _coord_x(data.get("x2"), "x2"),
            "y2": _coord_y(data.get("y2"), "y2"),
            "colour": _colour(data.get("colour")),
            "width": _width(data.get("width")),
        }

    # Text label.
    text = data.get("text")
    if not isinstance(text, str) or not text.strip():
        raise ElementError("Text label cannot be empty.")
    if len(text) > MAX_TEXT_LENGTH:
        raise ElementError(f"Text label can be at most {MAX_TEXT_LENGTH} characters.")
    size = _number(data.get("size", 28), "size")
    if not MIN_FONT_SIZE <= size <= MAX_FONT_SIZE:
        raise ElementError(
            f"Font size must be between {MIN_FONT_SIZE} and {MAX_FONT_SIZE}."
        )
    return {
        "x": _coord_x(data.get("x")),
        "y": _coord_y(data.get("y")),
        "text": text.strip(),
        "colour": _colour(data.get("colour")),
        "size": round(size, 1),
    }


def validate_cursor(data):
    """Clean a live cursor position, or raise ElementError."""
    if not isinstance(data, dict):
        raise ElementError("Cursor data must be an object.")
    return {"x": _coord_x(data.get("x")), "y": _coord_y(data.get("y"))}
