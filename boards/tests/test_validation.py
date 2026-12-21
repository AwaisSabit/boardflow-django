import base64

from django.test import SimpleTestCase

from boards.validation import ElementError, validate_element


def base(kind, **extra):
    data = {
        "type": kind, "x": 0, "y": 0, "width": 100, "height": 60,
        "angle": 0, "stroke": "#1f2937", "fill": "transparent",
        "strokeWidth": 2, "opacity": 1,
    }
    data.update(extra)
    return data


class ValidationTests(SimpleTestCase):
    def test_rectangle_ok(self):
        cleaned = validate_element(base("rectangle"))
        self.assertEqual(cleaned["type"], "rectangle")

    def test_unknown_type_refused(self):
        with self.assertRaises(ElementError):
            validate_element(base("triangle"))

    def test_bad_colour_refused(self):
        with self.assertRaises(ElementError):
            validate_element(base("rectangle", stroke="red"))

    def test_transparent_fill_allowed(self):
        cleaned = validate_element(base("ellipse", fill="transparent"))
        self.assertEqual(cleaned["fill"], "transparent")

    def test_negative_size_refused(self):
        with self.assertRaises(ElementError):
            validate_element(base("rectangle", width=-5))

    def test_absurd_coordinate_refused(self):
        with self.assertRaises(ElementError):
            validate_element(base("rectangle", x=10**9))

    def test_arrow_bindings_validated(self):
        cleaned = validate_element(base(
            "arrow", points=[[0, 0], [100, 0]],
            startBinding={"elementId": 3, "fx": 0.5, "fy": 0},
            endBinding=None,
        ))
        self.assertEqual(cleaned["startBinding"]["elementId"], 3)
        with self.assertRaises(ElementError):
            validate_element(base(
                "arrow", points=[[0, 0], [1, 1]],
                startBinding={"elementId": -1, "fx": 0, "fy": 0},
            ))

    def test_freedraw_spray_and_rainbow_fields(self):
        cleaned = validate_element(base(
            "freedraw", points=[[0, 0], [10, 10]],
            widths=[2, 3], colours=["#ff0000", "#00ff00"], spray=True,
        ))
        self.assertTrue(cleaned["spray"])
        self.assertEqual(cleaned["colours"], ["#ff0000", "#00ff00"])

    def test_table_cells_normalised(self):
        cleaned = validate_element(base(
            "table", rows=3, cols=2,
            cells={"a1": "Item", "B2": "=SUM(B3:B3)", "A3": ""},
        ))
        self.assertEqual(cleaned["cells"], {"A1": "Item", "B2": "=SUM(B3:B3)"})

    def test_table_size_limits(self):
        with self.assertRaises(ElementError):
            validate_element(base("table", rows=500, cols=2, cells={}))

    def test_codegraph_image_must_be_png_data_url(self):
        with self.assertRaises(ElementError):
            validate_element(base(
                "codegraph", code="x = 1", image="https://example.com/x.png"
            ))
        png = b"\x89PNG\r\n\x1a\n" + b"\x00" * 16
        cleaned = validate_element(base(
            "codegraph", code="x = 1",
            image="data:image/png;base64," + base64.b64encode(png).decode(),
        ))
        self.assertEqual(cleaned["code"], "x = 1")

    def test_stamp_and_block_kinds_checked(self):
        self.assertEqual(
            validate_element(base("stamp", stamp="star"))["stamp"], "star"
        )
        with self.assertRaises(ElementError):
            validate_element(base("stamp", stamp="rocket"))
        with self.assertRaises(ElementError):
            validate_element(base("block", blockKind="banner", text="hi"))

    def test_chart_needs_table_id(self):
        with self.assertRaises(ElementError):
            validate_element(base("chart", chartType="bar"))
        cleaned = validate_element(base("chart", chartType="pie", tableId=7))
        self.assertEqual(cleaned["chartType"], "pie")

    def test_text_length_capped(self):
        with self.assertRaises(ElementError):
            validate_element(base("text", text="x" * 2000, fontSize=28))

    def test_lock_fields_validated(self):
        cleaned = validate_element(base("rectangle", locked=True, lockedBy="ali"))
        self.assertTrue(cleaned["locked"])
        self.assertEqual(cleaned["lockedBy"], "ali")
        self.assertFalse(validate_element(base("rectangle"))["locked"])
        with self.assertRaises(ElementError):
            validate_element(base("rectangle", locked=True, lockedBy="x" * 151))

    def test_image_data_url_accepts_real_png(self):
        png = b"\x89PNG\r\n\x1a\n" + b"\x00" * 32
        data_url = "data:image/png;base64," + base64.b64encode(png).decode()
        cleaned = validate_element(base("image", image=data_url, alt="Diagram"))
        self.assertEqual(cleaned["image"], data_url)
        self.assertEqual(cleaned["alt"], "Diagram")

    def test_image_data_url_refuses_spoofed_or_svg_content(self):
        not_png = "data:image/png;base64," + base64.b64encode(b"hello").decode()
        with self.assertRaises(ElementError):
            validate_element(base("image", image=not_png))
        svg = "data:image/svg+xml;base64," + base64.b64encode(
            b"<svg><script>alert(1)</script></svg>"
        ).decode()
        with self.assertRaises(ElementError):
            validate_element(base("image", image=svg))
        with self.assertRaises(ElementError):
            validate_element(base("image", image="data:image/png;base64,not-base64!"))
