"""The watcher: finds the moment each step of a tour happens, with sys.monitoring (Python 3.12 or later), and, in a
TestLens tour, has the debugger stop there.

Steps are watched one at a time, in order: only the next step's event is listened for, and only in its function's
code (local events), so the rest of the program runs at full speed.

Stopping where the step happens takes care, because the debugger (debugpy) is another sys.monitoring tool and
Python calls the tools of an event from the highest tool id down: this watcher runs before the debugger. A stop is
asked for with debugpy's `_settrace(stop_at_frame=frame)` (what `debugpy.breakpoint()` does for its caller), which
stops at the debugger's next event in that frame. So for a step that happens after a line has run (a variable set):
  - if the debugger listens to that function's lines, ask at the next line: the debugger then sees that same line;
  - if it does not, ask as the line that sets it starts: the debugger starts listening, and its next event is the
    next line.
Either way the stop is on the line after the one that set it, with the value set.
"""
from __future__ import annotations

import dis
import sys

mon = getattr(sys, "monitoring", None)


def available() -> bool:
    return mon is not None


def free_tool() -> int | None:
    for tool in (4, 3, 2, 5):                       # 0 is the debugger's, 1 coverage's
        if mon.get_tool(tool) is None:
            return tool
    return None


def debugger_sees_lines(code) -> bool:
    tool = mon.DEBUGGER_ID
    return bool((mon.get_events(tool) | mon.get_local_events(tool, code)) & mon.events.LINE)


def storing_lines(code, name: str) -> set:
    """The lines of a function that store `name` (an assignment, an augmented one, a for or with target...)."""
    out = set()
    for ins in dis.get_instructions(code):
        if ins.opname.startswith("STORE") and ins.argval == name and ins.positions and ins.positions.lineno:
            out.add(ins.positions.lineno)
    return out


def request_stop(frame) -> str | None:
    """Ask the debugger to stop at its next event in `frame`. None if it did, else why not."""
    try:
        from debugpy.server import api
    except Exception:
        return "debugpy is not importable in this process, so the tour cannot stop"
    if not getattr(api, "_settrace", None):
        return "this debugpy has no _settrace, so the tour cannot stop (TestLens was checked with debugpy 1.8)"
    try:
        if not api.is_client_connected():
            return "no debugger is attached"
        api._settrace(suspend=True, trace_only_current_thread=True, patch_multiprocessing=False, stop_at_frame=frame)
        return None
    except Exception as e:                           # never let the tour break the test
        return f"the debugger refused to stop: {e!r}"


class Watch:
    """Watches a tour's steps in order. `reached(step, frame, extra)` is called when one happens (before any stop);
    with `stop=True`, the debugger is then asked to stop there."""

    def __init__(self, reached, stop: bool):
        self.reached, self.stop = reached, stop
        self.tool = free_tool()
        if self.tool is None:
            raise RuntimeError("every sys.monitoring tool id is in use")
        mon.use_tool_id(self.tool, "testlens-tour")
        E = mon.events
        for event, fn in ((E.LINE, self._line), (E.PY_START, self._start), (E.PY_RETURN, self._return),
                          (E.RAISE, self._raise), (E.PY_UNWIND, self._unwind), (E.EXCEPTION_HANDLED, self._handled)):
            mon.register_callback(self.tool, event, fn)
        self.queue: list = []
        self.step = None
        self.count = 0
        self.pending: dict = {}                      # frame id -> stop still to be asked for (bool), for a "sets" step
        self.seen_exc: set = set()
        self.caught = None                           # an exception step that happened: stop where it is caught
        self.problems: list = []

    def close(self) -> None:
        if self.step is not None:
            mon.set_local_events(self.tool, self.step.code, 0)
        mon.set_events(self.tool, 0)
        for event in (mon.events.LINE, mon.events.PY_START, mon.events.PY_RETURN, mon.events.RAISE, mon.events.PY_UNWIND,
                      mon.events.EXCEPTION_HANDLED):
            mon.register_callback(self.tool, event, None)
        mon.free_tool_id(self.tool)

    def add(self, step) -> None:
        self.queue.append(step)
        if self.step is None:
            self._next()

    def _next(self) -> None:
        if self.step is not None:
            mon.set_local_events(self.tool, self.step.code, 0)
        mon.set_events(self.tool, mon.events.EXCEPTION_HANDLED if self.caught is not None else 0)
        self.step, self.count, self.pending = (self.queue.pop(0) if self.queue else None), 0, {}
        if self.step is None:
            return
        E, s = mon.events, self.step
        local = {"sets": E.LINE | E.PY_RETURN, "starts": E.PY_START, "returns": E.PY_RETURN, "raises": 0}[s.kind]
        mon.set_local_events(self.tool, s.code, local)
        if s.kind == "raises":                       # exception events can only be watched program-wide (filtered here)
            mon.set_events(self.tool, E.RAISE | E.PY_UNWIND | (E.EXCEPTION_HANDLED if self.caught is not None else 0))
        mon.restart_events()

    def _fire(self, frame, stop_frame, extra: dict, ask: bool = True) -> bool:
        """The step happened: report it, watch the next one, and ask for a stop. True if a stop was asked for."""
        step = self.step
        self._next()
        self.reached(step, frame, extra)
        if self.stop and ask and stop_frame is not None:
            why = request_stop(stop_frame)
            if why:
                self.problems.append(why)
            return not why
        return False

    def _mine(self, code) -> bool:
        return self.step is not None and code is self.step.code

    # ---- a variable set: stop on the line after the one that set it ----

    def _line(self, code, line):
        if not self._mine(code) or self.step.kind != "sets":
            return
        frame = sys._getframe(1)
        asked = False
        if id(frame) in self.pending:                # the line that set it has run
            ask = self.pending.pop(id(frame))
            asked = self._fire(frame, frame, {}, ask)
            if not self._mine(code) or self.step.kind != "sets":
                return                               # the next step is about something else
        if line in self.step.lines:                  # a line that sets it is about to run (this line may also
            self.count += 1                          # have been the moment of the step before)
            if self.count < self.step.nth:
                return
            if self.stop and (asked or debugger_sees_lines(code)):    # (a second ask now would merge with the first)
                self.pending[id(frame)] = True       # ask at the next line, which the debugger then sees after us
                mon.restart_events()
            else:
                self.pending[id(frame)] = False      # ask now: the debugger's next event here is the next line
                if self.stop:
                    why = request_stop(frame)
                    if why:
                        self.problems.append(why)

    # ---- a call starting: stop on its first line ----

    def _start(self, code, offset):
        if not self._mine(code) or self.step.kind != "starts":
            return
        self.count += 1
        if self.count == self.step.nth:
            frame = sys._getframe(1)
            self._fire(frame, frame, {})

    # ---- a call returning: stop in the caller, just after it ----

    def _return(self, code, offset, value):
        if not self._mine(code):
            return
        frame = sys._getframe(1)
        if self.step.kind == "sets" and id(frame) in self.pending:     # it set it on the last line it ran
            ask = self.pending.pop(id(frame))
            self._fire(frame, frame.f_back, {"returned": value}, ask)
            return
        if self.step.kind != "returns":
            return
        self.count += 1
        if self.count == self.step.nth:
            self._fire(frame, frame.f_back, {"returned": value})

    # ---- an exception: stop where it was raised, or in the caller it goes up to ----

    def _raise(self, code, offset, exc):
        if self._mine(code):
            self._raised(sys._getframe(1), exc)

    def _raised(self, frame, exc):
        if self.step.kind != "raises" or not isinstance(exc, self.step.exc) or id(exc) in self.seen_exc:
            return
        self.seen_exc.add(id(exc))
        self.count += 1
        if self.count == self.step.nth:
            # The frame that raised runs no further line (the exception leaves it), so the debugger stops where the
            # exception is caught: the handler's first line (an except clause, or after a `with pytest.raises`).
            self.caught = exc
            self._fire(frame, None, {"raised": exc, "raised_at": (frame.f_code.co_filename, frame.f_lineno)}, False)
            mon.set_events(self.tool, mon.get_events(self.tool) | mon.events.EXCEPTION_HANDLED)

    def _handled(self, code, offset, exc):
        if self.caught is None or exc is not self.caught:
            return
        self.caught = None
        mon.set_events(self.tool, mon.get_events(self.tool) & ~mon.events.EXCEPTION_HANDLED)
        if self.stop:
            why = request_stop(sys._getframe(1))
            if why:
                self.problems.append(why)

    def _unwind(self, code, offset, exc):
        if self._mine(code):
            self._raised(sys._getframe(1), exc)                                        # raised in a function it called
