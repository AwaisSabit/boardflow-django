"""Run small Python chart scripts for code-graph elements.

Safety model, honestly: user code is checked with an AST allowlist
(only matplotlib, numpy, math, statistics, random, datetime,
collections, itertools may be imported; file/network/process access
and dunder tricks are refused), then executed in a separate
subprocess with a hard timeout, resource limits, a throwaway
working directory and no inherited environment beyond the basics.

That reduces risk a lot, but it is NOT a hardened sandbox for
untrusted strangers. BoardFlow code graphs are meant for trusted
class/team use, and the README and UI say so plainly.
"""

import ast
import base64
import json
import os
import subprocess
import sys
import tempfile
import textwrap
import time

ALLOWED_IMPORTS = {
    "matplotlib",
    "matplotlib.pyplot",
    "numpy",
    "math",
    "statistics",
    "random",
    "datetime",
    "collections",
    "itertools",
}

BANNED_NAMES = {
    "open", "eval", "exec", "compile", "__import__", "input",
    "globals", "locals", "vars", "getattr", "setattr", "delattr",
    "memoryview", "breakpoint", "help", "exit", "quit",
}

MAX_CODE_LENGTH = 20_000
MAX_STDOUT = 4_000
MAX_IMAGE_BYTES = 2_500_000
TIMEOUT_SECONDS = 5


class CodeRejected(ValueError):
    """Raised when code fails the static safety check."""


def check_code(code):
    """AST allowlist check. Raises CodeRejected with a plain reason."""
    if not isinstance(code, str) or not code.strip():
        raise CodeRejected("Write some Python code first.")
    if len(code) > MAX_CODE_LENGTH:
        raise CodeRejected(f"Code is too long (max {MAX_CODE_LENGTH} characters).")
    try:
        tree = ast.parse(code)
    except SyntaxError as exc:
        raise CodeRejected(f"Syntax error on line {exc.lineno}: {exc.msg}") from exc

    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                if alias.name not in ALLOWED_IMPORTS:
                    raise CodeRejected(
                        f"Import of '{alias.name}' is not allowed. "
                        f"Allowed: {', '.join(sorted(ALLOWED_IMPORTS))}."
                    )
        elif isinstance(node, ast.ImportFrom):
            module = node.module or ""
            if module not in ALLOWED_IMPORTS:
                raise CodeRejected(
                    f"Import from '{module}' is not allowed. "
                    f"Allowed: {', '.join(sorted(ALLOWED_IMPORTS))}."
                )
            for alias in node.names:
                if alias.name.startswith("_"):
                    raise CodeRejected("Private imports are not allowed.")
        elif isinstance(node, ast.Name):
            if node.id in BANNED_NAMES:
                raise CodeRejected(f"'{node.id}' is not allowed in board code.")
            if node.id.startswith("__"):
                raise CodeRejected("Dunder names are not allowed in board code.")
        elif isinstance(node, ast.Attribute):
            if node.attr.startswith("_"):
                raise CodeRejected(
                    "Private/dunder attribute access is not allowed in board code."
                )
    return True


_RUNNER = textwrap.dedent(
    """
    import io
    import json
    import sys
    import traceback

    payload = json.load(sys.stdin)
    code = payload["code"]
    width_px = payload["width"]
    height_px = payload["height"]

    import matplotlib
    matplotlib.use("Agg")
    import matplotlib.pyplot as plt

    stdout_buffer = io.StringIO()
    real_stdout = sys.stdout
    sys.stdout = stdout_buffer
    error = None
    image_b64 = None
    try:
        namespace = {"__name__": "__board_code__"}
        exec(compile(code, "<board-code>", "exec"), namespace)
        figure = plt.gcf()
        if figure.get_axes():
            dpi = 150
            figure.set_size_inches(
                max(2.0, min(16.0, width_px / dpi)),
                max(2.0, min(12.0, height_px / dpi)),
            )
            buffer = io.BytesIO()
            figure.savefig(buffer, format="png", dpi=dpi, bbox_inches="tight")
            import base64
            image_b64 = base64.b64encode(buffer.getvalue()).decode("ascii")
    except BaseException:
        lines = traceback.format_exc(limit=3).strip().splitlines()
        error = "\\n".join(lines[-3:])
    finally:
        sys.stdout = real_stdout

    json.dump(
        {
            "image": image_b64,
            "stdout": stdout_buffer.getvalue(),
            "error": error,
        },
        real_stdout,
    )
    """
)


def _limit_resources():
    """POSIX resource limits for the child process (best effort)."""
    try:
        import resource

        resource.setrlimit(resource.RLIMIT_CPU, (TIMEOUT_SECONDS, TIMEOUT_SECONDS + 1))
        memory = 768 * 1024 * 1024
        resource.setrlimit(resource.RLIMIT_AS, (memory, memory))
        file_size = 8 * 1024 * 1024
        resource.setrlimit(resource.RLIMIT_FSIZE, (file_size, file_size))
    except Exception:
        pass


def run_code(code, width_px=720, height_px=480):
    """Run chart code; return {"image", "stdout", "error"}.

    ``image`` is a PNG data URL or None. Errors are plain strings
    meant for display; this function does not raise for user errors.
    """
    try:
        check_code(code)
    except CodeRejected as exc:
        return {"image": None, "stdout": "", "error": str(exc)}

    width_px = max(200, min(2400, int(width_px or 720)))
    height_px = max(150, min(1800, int(height_px or 480)))

    with tempfile.TemporaryDirectory(prefix="boardflow-code-") as tmp:
        env = {
            "PATH": os.environ.get("PATH", ""),
            "HOME": tmp,
            "MPLBACKEND": "Agg",
            "MPLCONFIGDIR": tmp,
            "PYTHONNOUSERSITE": "1",
        }
        started = time.monotonic()
        try:
            completed = subprocess.run(
                [sys.executable, "-I", "-c", _RUNNER],
                input=json.dumps(
                    {"code": code, "width": width_px, "height": height_px}
                ),
                capture_output=True,
                text=True,
                timeout=TIMEOUT_SECONDS + 2,
                cwd=tmp,
                env=env,
                preexec_fn=_limit_resources if os.name == "posix" else None,
            )
        except subprocess.TimeoutExpired:
            return {
                "image": None,
                "stdout": "",
                "error": f"Code took too long and was stopped after {TIMEOUT_SECONDS} seconds.",
            }

    if completed.returncode != 0 or not completed.stdout.strip():
        # The CPU resource limit may kill the child just before the
        # subprocess timeout fires; report that as a timeout too.
        if time.monotonic() - started >= TIMEOUT_SECONDS - 0.5:
            return {
                "image": None,
                "stdout": "",
                "error": f"Code took too long and was stopped after {TIMEOUT_SECONDS} seconds.",
            }
        detail = (completed.stderr or "").strip().splitlines()
        message = detail[-1] if detail else "The code runner stopped unexpectedly."
        return {"image": None, "stdout": "", "error": message[:500]}

    try:
        result = json.loads(completed.stdout)
    except json.JSONDecodeError:
        return {"image": None, "stdout": "", "error": "The code runner returned no result."}

    image = None
    if result.get("image"):
        raw = base64.b64decode(result["image"], validate=False)
        if len(raw) > MAX_IMAGE_BYTES:
            return {
                "image": None,
                "stdout": (result.get("stdout") or "")[:MAX_STDOUT],
                "error": "The chart image is too large. Try a simpler chart.",
            }
        image = "data:image/png;base64," + result["image"]

    error = result.get("error")
    if not error and not image:
        error = "No chart was drawn. Create a matplotlib figure, for example plt.plot(...)."

    return {
        "image": image,
        "stdout": (result.get("stdout") or "")[:MAX_STDOUT],
        "error": error,
    }
