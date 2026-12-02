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

from . import chart
from . import chart as _chart
from . import watch as W

STATE_ENV, TEST_ENV = "TESTLENS_TOUR_STATE", "TESTLENS_TOUR_TEST"
KINDS = ("sets", "starts", "returns", "raises")

_repr = reprlib.Repr()
_repr.maxstring = _repr.maxother = 400
_repr.maxlist = _repr.maxtuple = _repr.maxdict = _repr.maxset = 12
_repr.maxlevel = 3


def _freeze(v):
    """A copy of a value as it is now (a recording keeps it while the program goes on changing it)."""
    tolist = getattr(v, "tolist", None)
    if tolist is not None:
        return tolist()
    if isinstance(v, (list, tuple, set, range)):
        return [_freeze(x) for x in v]
    return v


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
    return code, f"{fn.__module__}.{fn.__qualname__}", fn


class Step:
    def __init__(self, n, target, kind, name, exc, nth, say, show, at=None, chart=None, plot=None, diagrams=None):
        self.n, self.kind, self.name, self.exc, self.nth, self.say, self.show = n, kind, name, exc, nth, say, list(show)
        self.code, self.qualname, self.fn = _resolve(target)
        self.at, self.chart, self.plot = at, chart, plot
        self.lines = set()
        local = set(self.code.co_varnames) | set(self.code.co_cellvars) | set(self.code.co_freevars)
        if kind == "sets":
            self.lines = W.storing_lines(self.code, name)
            if not self.lines:
                raise TourError(f"step {n}: {self.qualname} never sets {name}")
        if kind == "record" and name not in local:
            raise TourError(f"step {n}: {self.qualname} has no variable {name} to record")
        if chart is not None:
            if not isinstance(chart, _chart.Chart):
                raise TourError(f"step {n}: chart= takes a chart (testlens_tour.chart.bars(...) and the like)")
            known = local | {"returned", "raised"} | set(self.fn.__globals__) | _chart.BUILTINS
            unknown = sorted(chart.names() - known)
            if unknown:
                raise TourError(f"step {n}: the chart uses {', '.join(unknown)}, which {self.qualname} does not have")
        if plot is not None and not callable(plot):
            raise TourError(f"step {n}: plot= takes a function of the values (v.name), drawing a matplotlib figure")
        if at is not None:
            d, _, node = at.partition(":")
            if d not in (diagrams or {}):
                raise TourError(f"step {n}: at={at!r} names no diagram of the tour (tour.diagram declares one)")
            nodes = diagrams[d]["nodes"]
            if node and nodes is not None and node not in nodes:
                raise TourError(f"step {n}: diagram {d} has no node {node} (it has {', '.join(sorted(nodes))})")

    def describe(self) -> str:
        what = {"sets": f"sets {self.name}", "starts": "is called", "returns": "returns",
                "raises": f"raises {getattr(self.exc, '__name__', self.exc)}",
                "record": f"returns, recording {self.name}"}[self.kind]
        nth = "" if self.nth == 1 else f" (time {self.nth})"
        return f"when {self.qualname} {what}{nth}"

    def as_json(self) -> dict:
        return {"n": self.n, "describe": self.describe(), "say": self.say, "file": self.code.co_filename,
                "line": self.code.co_firstlineno, "at": self.at}


MERMAID_WORDS = {"graph", "flowchart", "subgraph", "end", "classDef", "class", "style", "click", "linkStyle", "direction",
                 "LR", "RL", "TD", "TB", "BT", "default"}


def _mermaid_nodes(text: str):
    """The node ids of a Mermaid flowchart (None for other kinds of diagram: their parts are not checked)."""
    import re
    lines = [l.strip() for l in text.strip().splitlines() if l.strip() and not l.strip().startswith("%%")]
    if not lines or not re.match(r"(graph|flowchart)\b", lines[0]):
        return None
    nodes = set()
    for line in lines[1:]:
        if re.match(r"(classDef|class|style|click|linkStyle|direction)\b", line):
            continue
        line = re.sub(r"\|[^|]*\|", " ", line)                                    # edge labels: -->|text|
        line = re.sub(r"(--|==|-\.)\s+[^-=.>]+?\s+(-->|---|==>|\.->)", " --> ", line)     # and -- text -->
        line = re.sub(r'"[^"]*"', " ", line)
        for _ in range(3):                                                         # node labels, nested shapes
            line = re.sub(r"(\[[^\[\]]*\]|\([^()]*\)|\{[^{}]*\}|(?<=\w)>[^\]]*\])", " ", line)   # id>label]: asymmetric
        line = re.sub(r":::\w+", " ", line)
        for word in re.findall(r"[A-Za-z_][\w-]*", line):
            if word not in MERMAID_WORDS:
                nodes.add(word)
    return nodes


def _svg_of(plot, values: dict) -> str:
    """A matplotlib figure (or axes) drawn by plot(v) as SVG text."""
    import io
    import sys as _sys
    import types
    if "matplotlib.pyplot" not in _sys.modules:
        import matplotlib
        matplotlib.use("Agg")
    import matplotlib.pyplot as plt
    out = plot(types.SimpleNamespace(**values))
    fig = getattr(out, "figure", None) if out is not None and not hasattr(out, "savefig") else out
    if fig is None:
        fig = plt.gcf()
    buf = io.StringIO()
    fig.savefig(buf, format="svg", bbox_inches="tight")
    plt.close(fig)
    text = buf.getvalue()
    return text[text.find("<svg"):]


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
        self.diagrams: dict = {}
        self.stale: list = []                        # charts or plots that could not be drawn
        self.frames: dict = {}                       # a recording step's frames so far, per call (frame id)
        self.intro_text = None
        self.problems: list = []
        self.seq = 0
        self.watch = None
        if W.available():
            try:
                self.watch = W.Watch(self._reached, stop=self.live, snap=self._snap)
            except RuntimeError as e:
                self.problems.append(f"the tour's steps are not watched: {e}")
        elif self.live:
            self.problems.append("a tour needs Python 3.12 or later to stop at its steps")
        self._write()

    def intro(self, text: str) -> "Tour":
        self.intro_text = text
        self._write()
        return self

    def diagram(self, name: str, mermaid: str) -> "Tour":
        """A Mermaid diagram the tour's steps can point into (at="name:node" lights the node up)."""
        self.diagrams[name] = {"text": mermaid.strip(), "nodes": _mermaid_nodes(mermaid)}
        self._write()
        return self

    def record(self, target, name: str, *, chart=None, say: str = "", show=(), nth: int = 1, at=None) -> "Tour":
        """A step that records `name` every time it changes in a call of `target` (the nth), and happens when that
        call returns: the chart is drawn for every change, and the tour panel plays them."""
        if chart is None:
            raise TourError("a recording needs chart= (what to draw for each change)")
        return self._add(target, "record", name, None, nth, say, show, at, chart, None)

    def when(self, target, *, sets: str | None = None, starts: bool = False, returns: bool = False, raises=None,
             nth: int = 1, say: str = "", show=(), at=None, chart=None, plot=None) -> "Tour":
        chosen = [k for k, v in (("sets", sets), ("starts", starts), ("returns", returns), ("raises", raises)) if v]
        if len(chosen) != 1:
            raise TourError("a step names one event: sets=, starts=, returns= or raises=")
        kind = chosen[0]
        if kind == "raises" and not (isinstance(raises, type) and issubclass(raises, BaseException)):
            raise TourError("raises= takes an exception class")
        return self._add(target, kind, sets, raises, nth, say, show, at, chart, plot)

    def _add(self, target, kind, name, exc, nth, say, show, at, chart, plot) -> "Tour":
        if isinstance(show, str):
            show = [show]
        step = Step(len(self.steps) + 1, target, kind, name, exc, int(nth), say, show, at, chart, plot, self.diagrams)
        self.steps.append(step)
        self._write()
        if self.watch is not None:
            self.watch.add(step)
        return self

    def _reached(self, step, frame, extra: dict) -> None:
        values = dict(frame.f_locals)
        values.update(extra)
        stop_frame = frame.f_back if step.kind in ("returns", "record") or ("returned" in extra and step.kind == "sets") else frame
        where = {"file": stop_frame.f_code.co_filename, "line": stop_frame.f_lineno, "func": stop_frame.f_code.co_qualname} \
            if stop_frame is not None else None
        if "raised_at" in extra:                     # it stops where the exception is caught; this is where it began
            where = {"file": extra["raised_at"][0], "line": extra["raised_at"][1], "func": frame.f_code.co_qualname,
                     "raised": True}
        shown = [[n, _typename(values[n]), _show(values[n])] if n in values else [n, "", "(not set here)"] for n in step.show]
        entry = {"step": step.n, "say": _render(step.say, values), "where": where, "values": shown, "at": step.at}
        try:
            if step.kind == "record":
                frames = self.frames.pop(extra.get("frame_id"), [])
                entry["frames"] = len(frames)
                if frames:
                    entry["chart"] = step.chart.spec(frames)
                else:
                    self._stale(step, f"{step.name} never changed in the call")
            elif step.chart is not None:
                entry["chart"] = step.chart.spec([step.chart.evaluate(values, step.fn.__globals__)])
            if step.plot is not None:
                try:
                    import matplotlib  # noqa: F401
                except ImportError:            # not the tour's fault: the figure is left out, the tour goes on
                    self.problems.append(f"step {step.n}'s figure needs matplotlib, which is not installed here")
                else:
                    entry["plot"] = _svg_of(step.plot, values)
        except Exception as e:
            self._stale(step, f"{type(e).__name__}: {e}")
        self.reached.append(entry)
        self._write()

    def _stale(self, step, why: str) -> None:
        self.stale.append(f"step {step.n} cannot be drawn: {why}")
        self.problems.append(self.stale[-1])

    def _snap(self, step, frame) -> None:
        """A line of a recorded call: if the recorded variable changed, keep the chart's columns at this moment."""
        values = frame.f_locals
        if step.name not in values:
            return
        key = id(frame)
        now = _chart._list(values[step.name])
        frames = self.frames.setdefault(key, [])
        last = getattr(step, "_last", {})
        if last.get(key) == now:
            return
        last[key] = now
        step._last = last
        try:
            cols = step.chart.evaluate(dict(values), step.fn.__globals__)
        except Exception as e:
            if not any(x.startswith(f"step {step.n} ") for x in self.stale):
                self._stale(step, str(e))
            return
        frames.append({k: _freeze(v) for k, v in cols.items()})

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
        if passed and self.watch is not None and (missed or self.stale):
            pytest.fail("the tour is out of date: " + "; ".join(
                [f"step {s.n} never happened ({s.describe()})" for s in missed] + self.stale), pytrace=False)

    def _write(self, done: bool = False) -> None:
        if not self.state_path:
            return
        self.seq += 1
        data = {"version": 1, "test": self.nodeid, "seq": self.seq, "time": time.time(), "intro": self.intro_text,
                "diagrams": {k: v["text"] for k, v in self.diagrams.items()},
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
