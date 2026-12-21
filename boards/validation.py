"""Server-side validation for scene elements.

The browser sends element payloads over the WebSocket. Nothing is
saved or broadcast until it passes these checks, so a broken or
hostile client cannot store junk on a shared board.
"""

import base64
import binascii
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
    cleaned["locked"] = bool(data.get("locked", False))
    if cleaned["locked"]:
        locked_by = data.get("lockedBy", "")
        if not isinstance(locked_by, str) or len(locked_by) > 150:
            raise ElementError("lockedBy must be a username.")
        cleaned["lockedBy"] = locked_by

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
        if data.get("spray"):
            cleaned["spray"] = True
        colours = data.get("colours")
        if colours is not None:
            if not isinstance(colours, list) or len(colours) != len(cleaned_points):
                raise ElementError("Colours must match the points.")
            cleaned["colours"] = [_colour(c, "point colour") for c in colours]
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

    return _validate_extra(kind, data, cleaned)


STAMPS = {"star", "heart", "smiley", "check", "cross", "thumbsup", "lightbulb", "question"}
BLOCK_KINDS = {"heading", "paragraph", "example", "question"}
CHART_TYPES = {"bar", "line", "pie"}
MAX_CODE_LENGTH = 20_000
MAX_IMAGE_DATA_URL = 3_500_000
IMAGE_DATA_URL_RE = re.compile(
    r"^data:image/(png|jpeg|gif|webp);base64,([A-Za-z0-9+/=]+)$"
)
IMAGE_SIGNATURES = {
    "png": (b"\x89PNG\r\n\x1a\n",),
    "jpeg": (b"\xff\xd8\xff",),
    "gif": (b"GIF87a", b"GIF89a"),
    # WebP is RIFF....WEBP; checked separately below.
    "webp": (b"RIFF",),
}


def validate_image_data_url(value):
    """Return a safe raster-image data URL, or raise ElementError.

    The declared type must match the file signature, so renaming a
    non-image (or an SVG with script) cannot smuggle it onto a board.
    """
    if not isinstance(value, str) or len(value) > MAX_IMAGE_DATA_URL:
        raise ElementError("Image is too large. Use an image under about 2.5 MB.")
    match = IMAGE_DATA_URL_RE.match(value)
    if not match:
        raise ElementError("Image must be a PNG, JPEG, GIF or WebP data URL.")
    image_type, encoded = match.groups()
    try:
        raw = base64.b64decode(encoded, validate=True)
    except (binascii.Error, ValueError):
        raise ElementError("Image data is not valid base64.")
    if image_type == "webp":
        valid = len(raw) >= 12 and raw[:4] == b"RIFF" and raw[8:12] == b"WEBP"
    else:
        valid = any(raw.startswith(sig) for sig in IMAGE_SIGNATURES[image_type])
    if not valid:
        raise ElementError("Image content does not match its file type.")
    return value
MAX_TABLE_ROWS, MAX_TABLE_COLS = 60, 26
MAX_CELL_LENGTH = 500


def _validate_extra(kind, data, cleaned):
    """Validate the richer element types (code, table, chart, ...)."""
    if kind == "codegraph":
        code = data.get("code", "")
        if not isinstance(code, str) or len(code) > MAX_CODE_LENGTH:
            raise ElementError("Code is too long.")
        image = data.get("image", "")
        if image:
            image = validate_image_data_url(image)
            if not image.startswith("data:image/png;base64,"):
                raise ElementError("Chart image must be a PNG data URL.")
        cleaned["code"] = code
        cleaned["image"] = image
    elif kind == "table":
        rows = data.get("rows")
        cols = data.get("cols")
        if (
            isinstance(rows, bool) or not isinstance(rows, int)
            or isinstance(cols, bool) or not isinstance(cols, int)
            or not 1 <= rows <= MAX_TABLE_ROWS
            or not 1 <= cols <= MAX_TABLE_COLS
        ):
            raise ElementError("Table size is out of range.")
        cells = data.get("cells", {})
        if not isinstance(cells, dict) or len(cells) > MAX_TABLE_ROWS * MAX_TABLE_COLS:
            raise ElementError("Table cells must be an object.")
        cleaned_cells = {}
        for ref, value in cells.items():
            if not isinstance(ref, str) or len(ref) > 6:
                raise ElementError("Bad cell reference.")
            if not isinstance(value, str) or len(value) > MAX_CELL_LENGTH:
                raise ElementError("Cell value is too long.")
            if value != "":
                cleaned_cells[ref.upper()] = value
        col_widths = data.get("colWidths")
        if col_widths is not None:
            if not isinstance(col_widths, list) or len(col_widths) != cols:
                raise ElementError("Column widths must match the columns.")
            cleaned["colWidths"] = [
                _number(w, "column width", limit=1000) for w in col_widths
            ]
        cleaned["rows"] = rows
        cleaned["cols"] = cols
        cleaned["cells"] = cleaned_cells
        cleaned["headerRow"] = bool(data.get("headerRow", True))
    elif kind == "chart":
        table_id = data.get("tableId")
        if isinstance(table_id, bool) or not isinstance(table_id, int) or table_id <= 0:
            raise ElementError("Chart needs a table id.")
        chart_type = data.get("chartType", "bar")
        if chart_type not in CHART_TYPES:
            raise ElementError("Chart type must be bar, line or pie.")
        cleaned["tableId"] = table_id
        cleaned["chartType"] = chart_type
        cleaned["title"] = str(data.get("title", ""))[:120]
    elif kind == "frame":
        cleaned["title"] = str(data.get("title", "Page"))[:120] or "Page"
    elif kind == "block":
        block_kind = data.get("blockKind", "paragraph")
        if block_kind not in BLOCK_KINDS:
            raise ElementError("Unknown block kind.")
        text = data.get("text", "")
        answer = data.get("answer", "")
        if not isinstance(text, str) or len(text) > 4000:
            raise ElementError("Block text is too long.")
        if not isinstance(answer, str) or len(answer) > 2000:
            raise ElementError("Block answer is too long.")
        cleaned["blockKind"] = block_kind
        cleaned["text"] = text
        cleaned["answer"] = answer
        cleaned["revealed"] = bool(data.get("revealed", False))
        font_size = _number(data.get("fontSize", 28), "fontSize", limit=MAX_FONT_SIZE)
        cleaned["fontSize"] = font_size
    elif kind == "image":
        cleaned["image"] = validate_image_data_url(data.get("image", ""))
        alt = data.get("alt", "")
        if not isinstance(alt, str) or len(alt) > 200:
            raise ElementError("Image description is too long.")
        cleaned["alt"] = alt
    elif kind == "stamp":
        stamp = data.get("stamp")
        if stamp not in STAMPS:
            raise ElementError("Unknown stamp.")
        cleaned["stamp"] = stamp
    return cleaned


def validate_cursor(data):
    """Clean a live cursor position (world coordinates)."""
    if not isinstance(data, dict):
        raise ElementError("Cursor data must be an object.")
    return {"x": _number(data.get("x"), "x"), "y": _number(data.get("y"), "y")}


def validate_background(value):
    return _colour(value, "background")


MAX_COMMENT_CHARS = 1000


def validate_comment_body(body):
    if not isinstance(body, str):
        raise ElementError("Comment must be text.")
    body = body.strip()
    if not body:
        raise ElementError("Comment cannot be empty.")
    if len(body) > MAX_COMMENT_CHARS:
        raise ElementError(f"Comment is longer than {MAX_COMMENT_CHARS} characters.")
    return body
