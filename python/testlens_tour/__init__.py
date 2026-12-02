"""Tours: an example test that says, step by step, what the code it runs is doing.

    def test_zscore_of_constant_values(tour):
        tour.intro("normalize puts values on a common scale. Here every value is the same.")
        tour.when("calc.stats.normalize", sets="m", say="The mean is {m}.")
        tour.when("calc.stats.normalize", sets="sd", show=["sd"], say="The spread is {sd}, so the next line divides by zero.")
        tour.when("calc.stats.normalize", raises=ZeroDivisionError, say="So it raises {raised!r}.")
        with pytest.raises(ZeroDivisionError):
            normalize([4, 4, 4], method="zscore")

A step names a function (a dotted name, or the function itself) and one event in it:
    sets="x"           the function sets the variable x (it stops on the next line, with x set)
    starts=True        the function is called (it stops on its first line, with its arguments)
    returns=True       it returns (it stops in the caller, just after; {returned} is what it returned)
    raises=Exc         an Exc is raised in it or passes through it ({raised} is the exception)
and `nth=` for the nth time (1 by default). `say` is the narration, a str.format template over the function's
variables at that moment (and {returned} or {raised}): "{sd:.3f}", "{x.shape}". `show` names variables whose values
the tour view shows.

Steps happen in the order they are declared. Under plain pytest (Python 3.12 or later), a step that never happens
fails the test: the narration of a tour cannot silently go out of date. A step whose function does not exist, or
never sets the variable it names, fails at once, on any Python. Under TestLens ("Start tour"), the debugger also
stops at each step, and the tour view shows its narration.

Use it with `pytest_plugins = ["testlens_tour"]` in the project's conftest.py, and the package installed
(pip install -e path/to/testlens/python); TestLens loads it in its own runs anyway.
"""
from __future__ import annotations

import importlib
import inspect
import json
import os
import reprlib
import string
import time

import pytest

from . import watch as W

STATE_ENV, TEST_ENV = "TESTLENS_TOUR_STATE", "TESTLENS_TOUR_TEST"
KINDS = ("sets", "starts", "returns", "raises")

_repr = reprlib.Repr()
_repr.maxstring = _repr.maxother = 400
_repr.maxlist = _repr.maxtuple = _repr.maxdict = _repr.maxset = 12
_repr.maxlevel = 3


class TourError(Exception):
    """A step that cannot be watched: its function does not exist, or never does what the step says."""


def _typename(v) -> str:
    t = type(v)
    name = t.__qualname__ if t.__module__ == "builtins" else f"{t.__module__}.{t.__qualname__}"
    shape, dtype = getattr(v, "shape", None), getattr(v, "dtype", None)
    if isinstance(shape, tuple) and dtype is not None:
        name += f"[{', '.join(map(str, shape))}; {dtype}]"
    return name


def _show(v) -> str:
    try:
        return _repr.repr(v)
    except Exception as e:
        return f"<repr failed: {e!r}>"


def _resolve(target):
    """The code object of a function given as a dotted name ("pkg.mod.Class.method") or as the function."""
    if isinstance(target, str):
        parts, obj, err = target.split("."), None, None
        for i in range(len(parts) - 1, 0, -1):
            try:
                obj = importlib.import_module(".".join(parts[:i]))
            except ImportError as e:
                err = e
                continue
            for name in parts[i:]:
                obj = getattr(obj, name, None)
                if obj is None:
                    raise TourError(f"{target}: {'.'.join(parts[:i])} has no {'.'.join(parts[i:])}")
            break
        if obj is None:
            raise TourError(f"{target}: no module of it can be imported ({err})")
        target = obj
    fn = inspect.unwrap(getattr(target, "__func__", target))
    code = getattr(fn, "__code__", None)
    if code is None:
        raise TourError(f"{target!r} is not a Python function")
    return code, f"{fn.__module__}.{fn.__qualname__}"


class Step:
    def __init__(self, n, target, kind, name, exc, nth, say, show):
        self.n, self.kind, self.name, self.exc, self.nth, self.say, self.show = n, kind, name, exc, nth, say, list(show)
        self.code, self.qualname = _resolve(target)
        self.lines = set()
        if kind == "sets":
            self.lines = W.storing_lines(self.code, name)
            if not self.lines:
                raise TourError(f"step {n}: {self.qualname} never sets {name}")

    def describe(self) -> str:
        what = {"sets": f"sets {self.name}", "starts": "is called", "returns": "returns",
                "raises": f"raises {getattr(self.exc, '__name__', self.exc)}"}[self.kind]
        nth = "" if self.nth == 1 else f" (time {self.nth})"
        return f"when {self.qualname} {what}{nth}"

    def as_json(self) -> dict:
        return {"n": self.n, "describe": self.describe(), "say": self.say, "file": self.code.co_filename,
                "line": self.code.co_firstlineno}


class _Values(dict):
    """The names a narration template can use; an unknown one is left as it was written."""

    def __missing__(self, key):
        return "{" + key + "}"


def _render(template: str, values: dict) -> str:
    out = []
    for literal, field, spec, conv in string.Formatter().parse(template):
        out.append(literal)
        if field is None:
            continue
        written = "{" + field + ("!" + conv if conv else "") + (":" + spec if spec else "") + "}"
        try:
            out.append(written.format_map(_Values(values)))
        except Exception:
            out.append(written)
    return "".join(out)


class Tour:
    """The `tour` fixture: a test's steps, watched as it runs."""

    def __init__(self, nodeid: str):
        self.nodeid = nodeid
        path = os.environ.get(STATE_ENV)
        wanted = os.environ.get(TEST_ENV)
        self.state_path = path if path and (not wanted or wanted == nodeid) else None
        self.live = self.state_path is not None
        self.steps: list = []
        self.reached: list = []
        self.intro_text = None
        self.problems: list = []
        self.seq = 0
        self.watch = None
        if W.available():
            try:
                self.watch = W.Watch(self._reached, stop=self.live)
            except RuntimeError as e:
                self.problems.append(f"the tour's steps are not watched: {e}")
        elif self.live:
            self.problems.append("a tour needs Python 3.12 or later to stop at its steps")
        self._write()

    def intro(self, text: str) -> "Tour":
        self.intro_text = text
        self._write()
        return self

    def when(self, target, *, sets: str | None = None, starts: bool = False, returns: bool = False, raises=None,
             nth: int = 1, say: str = "", show=()) -> "Tour":
        chosen = [k for k, v in (("sets", sets), ("starts", starts), ("returns", returns), ("raises", raises)) if v]
        if len(chosen) != 1:
            raise TourError("a step names one event: sets=, starts=, returns= or raises=")
        kind = chosen[0]
        if kind == "raises" and not (isinstance(raises, type) and issubclass(raises, BaseException)):
            raise TourError("raises= takes an exception class")
        if isinstance(show, str):
            show = [show]
        step = Step(len(self.steps) + 1, target, kind, sets, raises, int(nth), say, show)
        self.steps.append(step)
        self._write()
        if self.watch is not None:
            self.watch.add(step)
        return self

    def _reached(self, step, frame, extra: dict) -> None:
        values = dict(frame.f_locals)
        values.update(extra)
        stop_frame = frame.f_back if step.kind == "returns" or ("returned" in extra and step.kind == "sets") else frame
        where = {"file": stop_frame.f_code.co_filename, "line": stop_frame.f_lineno, "func": stop_frame.f_code.co_qualname} \
            if stop_frame is not None else None
        if "raised_at" in extra:                     # it stops where the exception is caught; this is where it began
            where = {"file": extra["raised_at"][0], "line": extra["raised_at"][1], "func": frame.f_code.co_qualname,
                     "raised": True}
        shown = [[n, _typename(values[n]), _show(values[n])] if n in values else [n, "", "(not set here)"] for n in step.show]
        self.reached.append({"step": step.n, "say": _render(step.say, values), "where": where, "values": shown})
        self._write()

    def missed(self) -> list:
        done = {r["step"] for r in self.reached}
        return [s for s in self.steps if s.n not in done]

    def finish(self, passed: bool) -> None:
        if self.watch is not None:
            self.problems.extend(self.watch.problems)
            self.watch.close()
        self.done = True
        self._write(done=True)
        missed = self.missed()
        if passed and self.watch is not None and missed:
            pytest.fail("the tour is out of date: " + "; ".join(f"step {s.n} never happened ({s.describe()})" for s in missed),
                        pytrace=False)

    def _write(self, done: bool = False) -> None:
        if not self.state_path:
            return
        self.seq += 1
        data = {"version": 1, "test": self.nodeid, "seq": self.seq, "time": time.time(), "intro": self.intro_text,
                "steps": [s.as_json() for s in self.steps], "reached": self.reached, "done": done,
                "missed": [s.n for s in self.missed()] if done else [], "problems": self.problems}
        tmp = self.state_path + ".tmp"
        with open(tmp, "w") as f:
            json.dump(data, f)
        os.replace(tmp, self.state_path)


@pytest.hookimpl(hookwrapper=True)
def pytest_runtest_makereport(item, call):
    outcome = yield
    if call.when == "call":
        item._testlens_tour_passed = outcome.get_result().passed


@pytest.fixture
def tour(request):
    t = Tour(request.node.nodeid)
    yield t
    t.finish(getattr(request.node, "_testlens_tour_passed", False))
