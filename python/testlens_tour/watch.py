"""The watcher: finds the moment each step of a tour happens, with sys.monitoring (Python 3.12 or later), and, in a
TestLens tour, has the debugger stop there.

Steps are watched one at a time, in order: only the next step's event is listened for, and only in its function's
code (local events; exceptions, which Python only reports program-wide, while an exception step is next), so the
rest of the program runs at full speed.

Stopping where a step happens takes care, because the debugger (debugpy) is another sys.monitoring tool, and Python
calls the tools of an event from the highest tool id down: this watcher runs before the debugger. A stop is asked for
with debugpy's `_settrace(stop_at_frame=frame)` (what `debugpy.breakpoint()` does for its caller), which stops at the
debugger's next event in that frame:
  - a variable set: if the debugger listens to that function's lines, ask at the next line (the debugger then sees
    that same line, after us); if it does not, ask as the line that sets it starts (the debugger starts listening,
    and its next event in the frame is the next line). Either way it stops on the line after, with the value set.
  - a call starting: ask at its start; it stops on the first line.
  - a call returning: ask for its caller's frame; it stops on the caller's next line. If the call was the caller's
    last line there is none: the caller returns first, and the problem is reported (nothing to stop at).
  - an exception: ask where it is caught (EXCEPTION_HANDLED); it stops on the handler's first line.

The debugger holds one stop at a time, so a second ask before the first stop has happened would replace it. That
happens when a step's moment comes while the stop of the one before is still ahead: for instance a step inside a
function called from the line that sets the next step's variable. Then the second ask waits for the first stop's
frame to run on past it (its next event after the stop), and is made then.
"""
from __future__ import annotations

import dis
import sys

mon = getattr(sys, "monitoring", None)
DEBUG = __import__("os").environ.get("TESTLENS_TOUR_DEBUG")      # a file to log the watcher's asks to


def _log(text: str) -> None:
    with open(DEBUG, "a") as f:
        f.write(text + "\n")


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

    def __init__(self, reached, stop: bool, snap=None):
        self.reached, self.stop, self.snap = reached, stop, snap
        self.tool = free_tool()
        if self.tool is None:
            raise RuntimeError("every sys.monitoring tool id is in use")
        mon.use_tool_id(self.tool, "testlens-tour")
        E = mon.events
        self.callbacks = ((E.LINE, self._line), (E.PY_START, self._start), (E.PY_RETURN, self._return),
                          (E.RAISE, self._raise), (E.PY_UNWIND, self._unwind), (E.EXCEPTION_HANDLED, self._handled))
        for event, fn in self.callbacks:
            mon.register_callback(self.tool, event, fn)
        self.queue: list = []
        self.step = None
        self.count = 0
        self.pending: dict = {}                      # frame id -> ask for the stop there (bool), for a "sets" step
        self.seen_exc: set = set()
        self.caught = None                           # an exception step that happened: stop where it is caught
        self.ahead = None                            # [frame, events still to come there before the stop, the
        self.waiting: list = []                      #   event (tick) that was the stop] of the stop asked for and not
        self.tick = 0                                #   yet past; frames whose ask waits on it; events handled
        self.local: dict = {}                        # code -> the local events set for it
        self.problems: list = []

    def close(self) -> None:
        for code in list(self.local):
            mon.set_local_events(self.tool, code, 0)
        mon.set_events(self.tool, 0)
        for event, _ in self.callbacks:
            mon.register_callback(self.tool, event, None)
        mon.free_tool_id(self.tool)

    # ---- which events are listened for ----

    def _listen(self, restart: bool = False) -> None:
        E, want = mon.events, {}
        s = self.step
        if s is not None:
            want[s.code] = {"sets": E.LINE | E.PY_RETURN, "starts": E.PY_START, "returns": E.PY_RETURN, "raises": 0,
                            "record": E.LINE | E.PY_RETURN}[s.kind]
        if self.ahead is not None:                   # follow the stop's frame, to know when the stop is past
            code = self.ahead[0].f_code
            want[code] = want.get(code, 0) | E.LINE | E.PY_RETURN
        for code in set(self.local) | set(want):
            ev = want.get(code, 0)
            if self.local.get(code) != ev:
                mon.set_local_events(self.tool, code, ev)
                self.local[code] = ev
        glob = (E.RAISE | E.PY_UNWIND if s is not None and s.kind == "raises" else 0) | \
               (E.EXCEPTION_HANDLED if self.caught is not None else 0)
        mon.set_events(self.tool, glob)
        if restart:                                  # turn back on events any tool (the debugger) switched off; only
            mon.restart_events()                     # where it must see the next event (it changes where it stops)

    def add(self, step) -> None:
        self.queue.append(step)
        if self.step is None:
            self._next()

    def _next(self, stop_coming: bool = False, here=None) -> None:
        """Watch the next step. stop_coming: a stop is about to be asked for (the step just reached), so an ask this
        step needs at once waits behind it. here: the frame of the event being handled, which handles itself."""
        self.step, self.count, self.pending = (self.queue.pop(0) if self.queue else None), 0, {}
        self._listen(restart=self.step is not None)
        s = self.step
        if s is None or s.kind != "sets":
            return
        # a frame of the function already in the middle of a line that sets it (it called the code of the step
        # before): the line started before we listened, so it counts now
        f = sys._getframe(1)
        while f is not None:
            if f is not here and f.f_code is s.code and f.f_lineno in s.lines:
                self.count += 1
                if self.count == s.nth:
                    self.pending[id(f)] = False      # report at its next line; ask for the stop now (it is ahead)
                    if stop_coming:
                        self.waiting.append(f)
                    else:
                        self._ask(f, stop_is_now=False)
                    return
            f = f.f_back

    # ---- asking for stops, one at a time ----

    def _ask(self, frame, stop_is_now: bool) -> None:
        """Ask for a stop at the debugger's next event in `frame` (stop_is_now: that is the event being handled now,
        which the debugger sees after us); or, while another stop is still ahead, once it is past."""
        if not self.stop:
            return
        if self.ahead is not None:
            self.waiting.append(frame)
            return
        why = request_stop(frame)
        if DEBUG:
            _log(f"ask {frame.f_code.co_name}:{frame.f_lineno} now={stop_is_now} -> {why}")
        if why:
            self.problems.append(why)
            return
        self.ahead = [frame, 0 if stop_is_now else 1, self.tick if stop_is_now else None]
        self._listen()

    def _passing(self, frame, returning: bool = False) -> None:
        """At every event: is the stop asked for past? Its frame's next event is the stop (unless the stop is this
        very event); any event after that one, anywhere, comes after the stop. Past it, make the ask that waits."""
        self.tick += 1
        a = self.ahead
        if a is None:
            return
        if a[2] is None:                             # the stop is still to come: at this frame's next event
            if frame is a[0]:
                a[1], a[2] = 0, self.tick            # this event is the stop
                if returning:                        # ...but the frame is leaving: no line of it is left to stop at
                    self.problems.append(f"a stop was asked for in {frame.f_code.co_name} as it returned, so the tour did "
                                         f"not stop there (a step's call on the last line of its caller has no next line "
                                         f"to stop at: put a line after it)")
            return
        if self.tick == a[2]:
            return
        self.ahead = None
        self._listen()
        if self.waiting:
            w = self.waiting.pop(0)                  # in this very frame, at a line: the debugger sees this line after us
            self._ask(w, stop_is_now=w is frame and not returning)
            if self.ahead is not None and self.ahead[2] == self.tick:
                return

    def _fire(self, frame, stop_frame, extra: dict, ask: bool = True, stop_is_now: bool = False) -> None:
        """The step happened: report it (before any stop), watch the next one, and ask for the stop."""
        step = self.step
        asking = ask and stop_frame is not None and self.stop
        self._next(stop_coming=asking, here=frame)   # (before asking: changing a function's events after the ask
        self.reached(step, frame, extra)             # can move where the debugger stops)
        if asking:
            self._ask(stop_frame, stop_is_now)

    def _mine(self, code) -> bool:
        return self.step is not None and code is self.step.code

    # ---- a variable set: stop on the line after the one that set it ----

    def _line(self, code, line):
        frame = sys._getframe(1)
        self._passing(frame)
        if self._mine(code) and self.step.kind == "record":
            if self.snap is not None:
                self.snap(self.step, frame)
            return
        if not self._mine(code) or self.step.kind != "sets":
            return
        if id(frame) in self.pending:                # the line that set it has run: this line is the moment
            ask = self.pending.pop(id(frame))
            self._fire(frame, frame, {}, ask, stop_is_now=True)
            if not self._mine(code) or self.step.kind != "sets":
                return                               # the next step is about something else
        if line in self.step.lines:                  # a line that sets it is about to run
            self.count += 1
            if self.count < self.step.nth:
                return
            if not self.stop or self.ahead is not None or debugger_sees_lines(code):
                self.pending[id(frame)] = True       # ask at the next line, which the debugger sees after us
                mon.restart_events()
            else:
                self.pending[id(frame)] = False      # ask now: the debugger's next event here is the next line
                self._ask(frame, stop_is_now=False)

    # ---- a call starting: stop on its first line ----

    def _start(self, code, offset):
        self._passing(sys._getframe(1))
        if not self._mine(code) or self.step.kind != "starts":
            return
        self.count += 1
        if self.count == self.step.nth:
            frame = sys._getframe(1)
            self._fire(frame, frame, {})

    # ---- a call returning: stop in the caller, just after it ----

    def _return(self, code, offset, value):
        frame = sys._getframe(1)
        if DEBUG:
            _log(f"return {code.co_name} ahead={self.ahead and (self.ahead[0].f_code.co_name, self.ahead[1])} step={self.step and self.step.kind}")
        self._passing(frame, returning=True)
        if not self._mine(code):
            return
        if self.step.kind == "sets" and id(frame) in self.pending:     # it set it on the last line it ran
            ask = self.pending.pop(id(frame))
            self._fire(frame, frame.f_back, {"returned": value}, ask)
            return
        if self.step.kind == "record" and self.snap is not None:
            self.snap(self.step, frame)                                # its value as the call ends
        if self.step.kind not in ("returns", "record"):
            return
        self.count += 1
        if self.count == self.step.nth:
            self._fire(frame, frame.f_back, {"returned": value, "frame_id": id(frame)})

    # ---- an exception: stop where it is caught; the view says where it was raised ----

    def _raise(self, code, offset, exc):
        self._passing(sys._getframe(1))
        if self._mine(code):
            self._raised(sys._getframe(1), exc)

    def _unwind(self, code, offset, exc):
        self._passing(sys._getframe(1), returning=True)
        if self._mine(code):
            self._raised(sys._getframe(1), exc)      # raised in a function it called, passing through it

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

    def _handled(self, code, offset, exc):
        self._passing(sys._getframe(1))
        if self.caught is None or exc is not self.caught:
            return
        self.caught = None
        self._listen()
        self._ask(sys._getframe(1), stop_is_now=False)
