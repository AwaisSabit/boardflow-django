"""Server-side validation for scene elements.

The browser sends element payloads over the WebSocket. Nothing is
saved or broadcast until it passes these checks, so a broken or
hostile client cannot store junk on a shared board.
"""

import math
import re

from .models import ELEMENT_TYPES

COLOUR_RE = re.compile(r"^#[0-9a-fA-F]{6}$")
MAX_POINTS = 5000
MAX_TEXT_LENGTH = 1000
MAX_COORD = 1_000_000  # infinite board, but not absurd numbers
MAX_SIZE = 100_000
MIN_STROKE_WIDTH, MAX_STROKE_WIDTH = 0.5, 80
MIN_FONT_SIZE, MAX_FONT_SIZE = 8, 200


class ElementError(ValueError):
    """Raised when an element payload is not acceptable."""


def _number(value, name, limit=MAX_COORD):
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ElementError(f"{name} must be a number.")
    value = float(value)
    if not math.isfinite(value) or abs(value) > limit:
        raise ElementError(f"{name} is out of range.")
    return round(value, 2)


def _colour(value, name="colour", allow_transparent=False):
    if allow_transparent and value == "transparent":
        return "transparent"
    if not isinstance(value, str) or not COLOUR_RE.match(value):
        raise ElementError(f"{name} must look like #1f2937.")
    return value.lower()


def _binding(value, name):
    if value is None:
        return None
    if not isinstance(value, dict):
        raise ElementError(f"{name} must be an object or null.")
    element_id = value.get("elementId")
    if isinstance(element_id, bool) or not isinstance(element_id, int) or element_id <= 0:
        raise ElementError(f"{name}.elementId must be a positive id.")
    return {
        "elementId": element_id,
        # Anchor as a fraction of the shape's size from its centre;
        # allow some overshoot for endpoints bound just outside.
        "fx": _number(value.get("fx"), f"{name}.fx", limit=2),
        "fy": _number(value.get("fy"), f"{name}.fy", limit=2),
    }


def validate_element(data):
    """Return a cleaned element payload, or raise ElementError."""
    if not isinstance(data, dict):
        raise ElementError("Element data must be an object.")
    kind = data.get("type")
    if kind not in ELEMENT_TYPES:
        raise ElementError("Unknown element type.")

    cleaned = {
        "type": kind,
        "x": _number(data.get("x"), "x"),
        "y": _number(data.get("y"), "y"),
        "width": _number(data.get("width"), "width", limit=MAX_SIZE),
        "height": _number(data.get("height"), "height", limit=MAX_SIZE),
        "angle": _number(data.get("angle", 0), "angle", limit=100),
        "stroke": _colour(data.get("stroke", "#1f2937"), "stroke"),
        "fill": _colour(data.get("fill", "transparent"), "fill", allow_transparent=True),
        "strokeWidth": _number(data.get("strokeWidth", 2), "strokeWidth", limit=MAX_STROKE_WIDTH),
        "opacity": _number(data.get("opacity", 1), "opacity", limit=1),
    }
    if cleaned["width"] < 0 or cleaned["height"] < 0:
        raise ElementError("Width and height cannot be negative.")
    if not MIN_STROKE_WIDTH <= cleaned["strokeWidth"] <= MAX_STROKE_WIDTH:
        raise ElementError("Stroke width is out of range.")
    if not 0 < cleaned["opacity"] <= 1:
        raise ElementError("Opacity must be between 0 and 1.")

    if kind in ("line", "arrow", "freedraw"):
        points = data.get("points")
        if not isinstance(points, list) or len(points) < 2:
            raise ElementError("This element needs at least two points.")
        if len(points) > MAX_POINTS:
            raise ElementError(f"An element can have at most {MAX_POINTS} points.")
        cleaned_points = []
        for point in points:
            if not isinstance(point, (list, tuple)) or len(point) != 2:
                raise ElementError("Each point must be an [x, y] pair.")
            cleaned_points.append(
                [_number(point[0], "point x"), _number(point[1], "point y")]
            )
        cleaned["points"] = cleaned_points
        widths = data.get("widths")
        if widths is not None:
            if not isinstance(widths, list) or len(widths) != len(cleaned_points):
                raise ElementError("Widths must match the points.")
            cleaned["widths"] = [
                _number(w, "point width", limit=MAX_STROKE_WIDTH) for w in widths
            ]
        if kind == "arrow":
            cleaned["startBinding"] = _binding(data.get("startBinding"), "startBinding")
            cleaned["endBinding"] = _binding(data.get("endBinding"), "endBinding")

    if kind == "text":
        text = data.get("text")
        if not isinstance(text, str) or not text.strip():
            raise ElementError("Text cannot be empty.")
        if len(text) > MAX_TEXT_LENGTH:
            raise ElementError(f"Text can be at most {MAX_TEXT_LENGTH} characters.")
        font_size = _number(data.get("fontSize", 28), "fontSize", limit=MAX_FONT_SIZE)
        if not MIN_FONT_SIZE <= font_size <= MAX_FONT_SIZE:
            raise ElementError("Font size is out of range.")
        cleaned["text"] = text
        cleaned["fontSize"] = font_size

    return cleaned


def validate_cursor(data):
    """Clean a live cursor position (world coordinates)."""
    if not isinstance(data, dict):
        raise ElementError("Cursor data must be an object.")
    return {"x": _number(data.get("x"), "x"), "y": _number(data.get("y"), "y")}


def validate_background(value):
    return _colour(value, "background")
