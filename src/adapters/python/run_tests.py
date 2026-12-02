"""Run tests by node id, as `python -m pytest` would, with the project's coverage and xdist plugins turned off so a
debugger's breakpoints hold and every test runs in this process.

    python run_tests.py [node id ...] [pytest args ...]

In a tour (TESTLENS_TOUR_STATE set), pytest's output is kept as it is printed, and if pytest stops before the tour's
test ran (a usage error such as a test it cannot find, a conftest that fails to import...), its error lines go into
the tour's state, for the tour panel to show. The process then ends without raising SystemExit, which a debugger
stops at as an uncaught exception, hiding pytest's message behind it.
"""
import io
import json
import os
import sys
import time

from _testlens_common import MARKERS, fix_path, need, neutral_args


class _Tee(io.TextIOBase):
    """Writes through to a stream, keeping the last of what was written."""

    def __init__(self, stream):
        self.stream, self.kept = stream, []

    def write(self, s):
        self.kept.append(s)
        if len(self.kept) > 4000:
            del self.kept[:2000]
        return self.stream.write(s)

    def flush(self):
        self.stream.flush()

    def isatty(self):
        return False

    @property
    def encoding(self):
        return getattr(self.stream, "encoding", "utf-8")

    def fileno(self):
        return self.stream.fileno()


def _report(state: str, code: int, text: str) -> None:
    """The tour's state, if its test never started: why pytest stopped, from its own output."""
    try:
        with open(state) as f:
            if json.load(f).get("test"):
                return                                   # the tour ran: its state says how it went
    except (OSError, ValueError):
        pass
    lines = [l.rstrip() for l in text.splitlines() if l.strip()]
    errors = [l for l in lines if l.startswith(("ERROR", "E ", "ImportError", "ModuleNotFoundError")) or "Error" in l[:40]]
    shown = (errors or lines)[-12:]
    names = {2: "interrupted", 3: "an internal error", 4: "a usage error", 5: "no tests collected"}
    why = (f"pytest stopped before the tour's test ran (exit {code}: {names.get(code, 'an error')}). "
           f"Its output in the terminal ends: " + " | ".join(shown))
    data = {"version": 1, "test": "", "seq": 1, "time": time.time(), "intro": None, "steps": [], "reached": [], "done": False,
            "missed": [], "problems": [why], "exit": code}
    with open(state + ".tmp", "w") as f:
        json.dump(data, f)
    os.replace(state + ".tmp", state)


if __name__ == "__main__":
    fix_path()
    need("pytest")
    import pytest
    state = os.environ.get("TESTLENS_TOUR_STATE")
    if not state:
        sys.exit(pytest.main([*neutral_args(), *sys.argv[1:]], plugins=[MARKERS]))
    out, err = _Tee(sys.stdout), _Tee(sys.stderr)
    sys.stdout, sys.stderr = out, err
    try:
        code = int(pytest.main([*neutral_args(), *sys.argv[1:]], plugins=[MARKERS]))
    finally:
        sys.stdout, sys.stderr = out.stream, err.stream
    if code not in (0, 1):
        _report(state, code, "".join(out.kept) + "".join(err.kept))
    sys.stdout.flush()
    sys.stderr.flush()
    os._exit(code)
