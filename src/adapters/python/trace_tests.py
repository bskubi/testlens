"""Run some tests and record, as worked examples, every call of the code in a range of lines of one file.

    python trace_tests.py SPEC.json OUT.json

Run from the folder the tests are run from. SPEC: {"file", "start", "end" (1-based, inclusive), "root" (the project;
call stacks keep only its frames), "tests": [node id, ...], "pytestArgs": [...], "maxCalls", "maxSteps"}.

A call of a function (or method) is recorded when one of its lines, or its def line, is in the range: its arguments
as it was entered, the stack of the project's frames that led to it, each line in the range as it ran with the local
variables that line changed, and what it returned or raised. Values are recorded as [type, repr]: the type with the
element types of a container (list[int], dict[str, float]) and the shape and dtype of an array, since the code being
read is often untyped. The output (the format every TestLens adapter writes; see README.md):

    {"version": 1, "file", "start", "end", "language": "python", "runtime": Python version, "exit",
     "tests": [{"id", "outcome", "duration", "error": failure text or null, "more_calls": calls not recorded,
                "calls": [{"func", "file", "line", "args": {name: [type, repr]}, "stack": [{"file", "line", "func"}],
                           "steps": [{"line", "set": {name: [type, repr]}, "raised": [type, repr]?}],
                           "truncated": bool, "returned": [type, repr] | null, "raised": [type, repr] | null,
                           "yielded": [[type, repr], ...]}],
                "uses": [{"module", "qualname", "kind": "python" | "builtin", "project": bool, "file", "line",
                          "doc": first sentence | null, "receiver": the type a method was called on | null,
                          "count", "lines": [lines of the range it was called from],
                          "examples": [{"args", "returned", "raised"}] (Python functions only, up to 3)}]}]}

A test's uses are the functions the code in the range called (directly, not through other calls): its own project's,
libraries', the standard library's and builtins (C functions, seen through sys.setprofile, by name only).

The steps' "set" are the variables a line changed (by assignment, or by changing an object's contents): its effect.
sys.settrace, so a debugger cannot be attached to the same run; tracing slows the traced tests, not others.
"""
import dis
import inspect
import json
import os
import re
import reprlib
import sys
import threading
import time
import types

from _testlens_common import MARKERS, fix_path, need, neutral_args, write_json

COMPREHENSIONS = {"<listcomp>", "<dictcomp>", "<setcomp>", "<genexpr>"}
SKIP = COMPREHENSIONS | {"<module>"}
GENERATOR = 0x20 | 0x80 | 0x200        # CO_GENERATOR, CO_COROUTINE, CO_ASYNC_GENERATOR

_repr = reprlib.Repr()
_repr.maxstring = 160
_repr.maxother = 160
_repr.maxlist = _repr.maxtuple = _repr.maxset = _repr.maxfrozenset = _repr.maxdeque = 8
_repr.maxdict = 8
_repr.maxlevel = 3


def _base(t: type) -> str:
    return t.__qualname__ if t.__module__ == "builtins" else f"{t.__module__}.{t.__qualname__}"


def _union(values) -> str:
    names = []
    for x in values:
        n = _base(type(x))
        if n not in names:
            names.append(n)
    return " | ".join(names) if names else "?"


def typename(v: object) -> str:
    """The type, with a container's element types (from its first few elements) and an array's shape and dtype."""
    t = type(v)
    name = _base(t)
    try:
        if isinstance(v, (list, set, frozenset)) and v:
            name += f"[{_union(list(v)[:8])}]"
        elif isinstance(v, tuple) and v and t is tuple:
            name += f"[{', '.join(_base(type(x)) for x in v[:6])}{', ...' if len(v) > 6 else ''}]"
        elif isinstance(v, dict) and v:
            items = list(v.items())[:8]
            name += f"[{_union(k for k, _ in items)}, {_union(x for _, x in items)}]"
        shape = getattr(v, "shape", None)
        if isinstance(shape, tuple) and not isinstance(v, type):
            name += f" shape={shape}"
            dtype = getattr(v, "dtype", None)
            if dtype is not None and not callable(dtype):
                name += f" dtype={dtype}"
    except Exception:
        pass
    return name


def show(v: object) -> str:
    """repr, shortened; an object with no repr of its own shown by its attributes, which say more than an address."""
    try:
        t = type(v)
        if t.__repr__ is object.__repr__ and hasattr(v, "__dict__") and not isinstance(v, type):
            attrs = ", ".join(f"{k}={_repr.repr(x)}" for k, x in list(vars(v).items())[:8] if not k.startswith("__"))
            return f"{t.__qualname__}({attrs})"
        return _repr.repr(v)
    except Exception as e:                                  # a repr that fails is still worth seeing
        return f"<repr failed: {type(e).__name__}: {e}>"


def value(v: object) -> list:
    return [typename(v), show(v)]


def snapshot(local: dict) -> dict:
    out = {}
    for k, v in local.items():
        if k.startswith("__") or type(v).__name__ == "module":
            continue
        out[k] = value(v)
    return out


def summary(doc):
    """A docstring's first sentence, skipping the signature line a C function's docstring starts with."""
    if not isinstance(doc, str) or not doc.strip():
        return None
    for para in inspect.cleandoc(doc).split("\n\n"):
        one = " ".join(para.split())
        if not one or re.match(r"^[\w.]+\(.*\)(\s*->.*)?$", one):
            continue
        m = re.match(r"(.+?[.!?])(\s|$)", one)
        return (m.group(1) if m else one)[:300]
    return None


def defaults_of(fn, code) -> dict:
    """A function's parameters with defaults, as shown: an example leaves out the arguments left at their default."""
    out = {}
    try:
        pos = code.co_varnames[:code.co_argcount]
        for name, v in zip(pos[len(pos) - len(fn.__defaults__ or ()):], fn.__defaults__ or ()):
            out[name] = show(v)
        for name, v in (fn.__kwdefaults__ or {}).items():
            out[name] = show(v)
        flags = code.co_flags
        n = code.co_argcount + code.co_kwonlyargcount
        if flags & 0x04:                                      # *args left empty, **kwargs too, say nothing either
            out[code.co_varnames[n]] = show(())
            n += 1
        if flags & 0x08:
            out[code.co_varnames[n]] = show({})
    except Exception:
        pass
    return out


def lines_of(code) -> set:
    if hasattr(code, "co_lines"):
        return {line for _, _, line in code.co_lines() if line is not None}
    return {line for _, line in dis.findlinestarts(code)}


class Tracer:
    def __init__(self, spec: dict) -> None:
        self.target = os.path.realpath(spec["file"])
        self.start, self.end = int(spec["start"]), int(spec["end"])
        self.root = os.path.realpath(spec.get("root") or os.getcwd())
        self.max_calls = int(spec.get("maxCalls", 20))
        self.max_steps = int(spec.get("maxSteps", 300))
        self.same_file: dict = {}
        self.elsewhere: set = set()     # files named like the target that ran instead of it (another copy)
        self.target_seen = False         # did any code of the target file run (or was it imported) while tracing?
        self.displaced: dict = {}        # test -> the trace function found in place of ours after it
        self.wanted_code: dict = {}
        self.frames: dict = {}
        self.meta: dict = {}
        self.defaults: dict = {}
        self.test = None

    # ---- which code is recorded ----
    def is_target(self, filename: str) -> bool:
        r = self.same_file.get(filename)
        if r is None:
            real = os.path.realpath(filename)
            r = self.same_file[filename] = real == self.target
            if r:
                self.target_seen = True
            if not r and os.path.basename(real) == os.path.basename(self.target):
                self.elsewhere.add(real)
        return r

    def wanted(self, code) -> bool:
        r = self.wanted_code.get(code)
        if r is None:
            r = False
            if code.co_name not in SKIP and self.is_target(code.co_filename):
                lines = lines_of(code) | {code.co_firstlineno}
                r = any(self.start <= line <= self.end for line in lines)
            self.wanted_code[code] = r
        return r

    def ours(self, filename: str) -> bool:
        if filename.startswith("<doctest"):
            return True
        if filename.startswith("<") or "site-packages" in filename or "dist-packages" in filename:
            return False
        real = os.path.realpath(filename)
        return real.startswith(self.root + os.sep) and real != os.path.realpath(__file__)

    def stack(self, frame) -> list:
        out = []
        while frame is not None and len(out) < 40:
            if self.ours(frame.f_code.co_filename):
                f = frame.f_code.co_filename
                out.append({"file": f if f.startswith("<") else os.path.realpath(f), "line": frame.f_lineno,
                            "func": getattr(frame.f_code, "co_qualname", frame.f_code.co_name)})
            frame = frame.f_back
        return out[::-1]                                      # outermost (the test) first, as a traceback reads

    # ---- the trace functions ----
    def global_trace(self, frame, event, arg):
        if event != "call" or self.test is None:
            return None
        if not self.wanted(frame.f_code):
            caller = self.traced_caller(frame.f_back)
            if caller is not None and frame.f_code.co_name not in COMPREHENSIONS:
                return self.use_python(frame, caller)
            return None
        if frame in self.frames:                              # a generator resumed: the same call goes on
            return self.local_trace
        test = self.test
        if len(test["calls"]) >= self.max_calls:
            test["more_calls"] += 1
            return None
        code = frame.f_code
        call = {"func": getattr(code, "co_qualname", code.co_name), "file": self.target, "line": code.co_firstlineno,
                "args": snapshot(frame.f_locals), "stack": self.stack(frame.f_back), "steps": [],
                "truncated": False, "returned": None, "raised": None, "yielded": []}
        test["calls"].append(call)
        self.frames[frame] = {"call": call, "prev": None, "before": None, "exc": None,
                              "exc_line": None, "generator": bool(code.co_flags & GENERATOR)}
        return self.local_trace

    # ---- what the traced code calls ----
    def traced_caller(self, frame):
        """The frame, if it is a traced call (or a comprehension of one) running a line in the range: the line."""
        if frame is None:
            return None
        if frame not in self.frames:
            if frame.f_code.co_name not in COMPREHENSIONS or frame.f_back not in self.frames:
                return None
        return frame if self.in_range(frame.f_lineno) else None

    def use(self, meta: dict, line: int, receiver):
        uses = self.test["_uses"]
        key = (meta["module"], meta["qualname"], receiver)
        rec = uses.get(key)
        if rec is None:
            rec = uses[key] = dict(meta, receiver=receiver, count=0, lines=[], examples=[])
        rec["count"] += 1
        if line not in rec["lines"] and len(rec["lines"]) < 20:
            rec["lines"].append(line)
        return rec

    def use_python(self, frame, caller):
        code = frame.f_code
        if code.co_name.startswith("_") and not code.co_name.startswith("__") and not self.ours(code.co_filename):
            return None                             # a library's private helper (import machinery, a dispatcher)
        meta = self.meta.get(code)
        receiver = None
        names = code.co_varnames[:code.co_argcount]
        first = frame.f_locals.get(names[0]) if names and names[0] in ("self", "cls") else None
        if first is not None:
            t = first if names[0] == "cls" and isinstance(first, type) else type(first)
            receiver = f"{t.__module__}.{t.__qualname__}"
        if meta is None:
            filename = code.co_filename
            fn = frame.f_globals.get(code.co_name)
            if first is not None:
                fn = getattr(first if isinstance(first, type) else type(first), code.co_name, fn)
            fn = getattr(fn, "__func__", fn)
            same = getattr(fn, "__code__", None) is code or (callable(fn) and getattr(fn, "__name__", None) == code.co_name)
            doc = fn.__doc__ if same else None                # (by name: a wrapper, such as numpy's dispatchers)
            impl = fn
            for attr in ("_implementation", "__wrapped__"):          # numpy's dispatchers, functools.wraps
                if getattr(impl, "__code__", None) is not code and getattr(impl, attr, None) is not None:
                    impl = getattr(impl, attr)
            self.defaults[code] = defaults_of(impl, code) if getattr(impl, "__code__", None) is code else {}
            qualname = getattr(code, "co_qualname", None)
            if qualname is None:                              # Python < 3.11: the class from the receiver's MRO
                qualname = code.co_name
                if first is not None:
                    for k in (first if isinstance(first, type) else type(first)).__mro__:
                        f = getattr(k.__dict__.get(code.co_name), "__func__", k.__dict__.get(code.co_name))
                        if getattr(f, "__code__", None) is code:
                            qualname = f"{k.__qualname__}.{code.co_name}"
                            break
            meta = self.meta[code] = {
                "module": frame.f_globals.get("__name__", "?"), "qualname": qualname,
                "kind": "python", "project": self.ours(filename) and not filename.startswith("<"),
                "file": filename if filename.startswith("<") else os.path.realpath(filename), "line": code.co_firstlineno,
                "doc": summary(doc)}
        rec = self.use(meta, caller.f_lineno, receiver)
        if len(rec["examples"]) >= 3:
            return None
        dflt = self.defaults.get(code, {})
        args = {k: v for k, v in snapshot(frame.f_locals).items() if k not in ("self", "cls") and dflt.get(k, v[1] + "?") != v[1]}
        ex = {"args": args, "returned": None, "raised": None, "defaults": sum(1 for k in dflt if k not in args)}
        rec["examples"].append(ex)
        state = {"exc": None}

        def until_return(f, event, arg):                       # what the call returned or raised
            if event == "exception":
                state["exc"] = arg[1]
            elif event == "line":
                state["exc"] = None
            elif event == "return":
                if state["exc"] is not None:
                    ex["raised"] = value(state["exc"])
                else:
                    ex["returned"] = value(arg)
            return until_return
        return until_return

    def profile(self, frame, event, arg):
        """C functions (builtins, methods of builtin types, compiled libraries') called by the traced code: sys.settrace
        does not see them. Their arguments are out of reach, so only their names and where they were called."""
        if event != "c_call" or self.test is None:
            return
        caller = self.traced_caller(frame)
        if caller is None:
            return
        owner = getattr(arg, "__self__", None)
        qual = getattr(arg, "__qualname__", None) or getattr(arg, "__name__", "?")
        module = getattr(arg, "__module__", None)
        receiver = None
        if isinstance(owner, types.ModuleType):
            module = module or owner.__name__
        elif owner is not None:
            t = owner if isinstance(owner, type) else type(owner)
            module = module or t.__module__
            receiver = f"{t.__module__}.{t.__qualname__}"
        key = (module, qual)
        meta = self.meta.get(key)
        if meta is None:
            meta = self.meta[key] = {"module": module or "builtins", "qualname": qual, "kind": "builtin", "project": False,
                                     "file": None, "line": None, "doc": summary(getattr(arg, "__doc__", None))}
        self.use(meta, caller.f_lineno, receiver)

    def in_range(self, line) -> bool:
        return line is not None and self.start <= line <= self.end

    def settle(self, frame, st: dict, exc=None):
        """Record the line that just finished (st["prev"]) with what it changed; return the locals now, if taken."""
        prev, call = st["prev"], st["call"]
        if not self.in_range(prev):
            return None
        if len(call["steps"]) >= self.max_steps:
            call["truncated"] = True
            return None
        after = snapshot(frame.f_locals)
        before = st["before"] or {}
        step = {"line": prev, "set": {k: v for k, v in after.items() if before.get(k) != v}}
        if exc is not None:
            step["raised"] = value(exc)
        call["steps"].append(step)
        return after

    def local_trace(self, frame, event, arg):
        st = self.frames.get(frame)
        if st is None:
            return None
        if event == "line":
            line = frame.f_lineno
            if st["exc"] is not None and line == st["exc_line"]:
                return self.local_trace         # cleanup on the raising line (an inlined comprehension's), not a catch
            after = self.settle(frame, st)
            st["prev"], st["exc"] = line, None
            if self.in_range(line) and len(st["call"]["steps"]) < self.max_steps:
                st["before"] = after if after is not None else snapshot(frame.f_locals)
        elif event == "exception":
            st["exc"], st["exc_line"] = arg[1], frame.f_lineno
        elif event == "return":
            exc = st["exc"]
            self.settle(frame, st, exc)
            call = st["call"]
            if exc is not None:
                call["raised"] = value(exc)
                del self.frames[frame]
            elif st["generator"]:
                if len(call["yielded"]) < 20:
                    call["yielded"].append(value(arg))
                st["prev"], st["before"] = None, None
            else:
                call["returned"] = value(arg)
                del self.frames[frame]
        return self.local_trace


# ---- types: the observed type of each parameter and result, for proposing annotations (spec "mode": "types") ----

FUNCTIONS = (types.FunctionType, types.MethodType, types.BuiltinFunctionType, types.BuiltinMethodType)
SIMPLE = (bool, int, float, complex, str, bytes)


def public_module(t: type) -> str:
    """The shortest module a class can be imported from: pandas for pandas.core.frame.DataFrame."""
    mod = t.__module__ or "builtins"
    if "." in t.__qualname__:
        return mod
    parts = mod.split(".")
    for i in range(1, len(parts)):
        m = sys.modules.get(".".join(parts[:i]))
        try:
            if m is not None and getattr(m, t.__name__, None) is t:
                return ".".join(parts[:i])
        except Exception:
            pass
    return mod


def cls_node(t: type) -> dict:
    bases = []
    for b in t.__mro__[1:8]:
        if b is not object:
            bases.append(f"{public_module(b)}:{b.__qualname__}")
    return {"k": "cls", "m": public_module(t), "n": t.__qualname__, "mro": bases}


def alternatives(nodes) -> list:
    seen, out = set(), []
    for n in nodes:
        key = json.dumps(n, sort_keys=True)
        if key not in seen:
            seen.add(key)
            out.append(n)
    return out[:6]


def tree(v, depth: int = 0) -> dict:
    """A value's type as a tree an annotation can be made from: containers with their elements' types (from up to
    20 elements, to depth 2), classes by their public module, with their bases for finding a common one."""
    t = type(v)
    if v is None:
        return {"k": "none"}
    if t in SIMPLE:
        return {"k": "cls", "m": "builtins", "n": t.__name__, "mro": []}
    if isinstance(v, type):
        return {"k": "type", "a": [cls_node(v)]}
    if isinstance(v, FUNCTIONS) or (callable(v) and t.__name__ == "partial"):
        return {"k": "callable"}
    if isinstance(v, (types.GeneratorType, types.AsyncGeneratorType)) or t.__name__ in ("generator", "map", "filter", "zip"):
        return {"k": "iterator"}
    if depth >= 2:
        return {"k": t.__name__, "a": []} if t in (list, set, frozenset, dict, tuple) else cls_node(t)
    try:
        if t in (list, set, frozenset):
            items = list(v)[:20]
            return {"k": t.__name__, "a": [{"k": "union", "a": alternatives(tree(x, depth + 1) for x in items)}] if items else []}
        if t is tuple:
            if len(v) <= 6:
                return {"k": "tuple", "a": [tree(x, depth + 1) for x in v]}
            return {"k": "tuple", "var": True, "a": [{"k": "union", "a": alternatives(tree(x, depth + 1) for x in v[:20])}]}
        if t is dict:
            items = list(v.items())[:20]
            if not items:
                return {"k": "dict", "a": []}
            return {"k": "dict", "a": [{"k": "union", "a": alternatives(tree(k, depth + 1) for k, _ in items)},
                                       {"k": "union", "a": alternatives(tree(x, depth + 1) for _, x in items)}]}
    except Exception:
        pass
    return cls_node(t)


class TypeTracer(Tracer):
    """Only each call's parameter types and what it returned or yielded: cheap enough to run over a whole file."""

    def __init__(self, spec: dict) -> None:
        super().__init__(spec)
        self.functions: dict = {}
        self.max_samples = int(spec.get("maxCalls", 200))

    def record(self, code) -> dict:
        r = self.functions.get(code)
        if r is None:
            n = code.co_argcount + code.co_kwonlyargcount
            names = list(code.co_varnames[:n])
            kinds = ["pos"] * n
            if code.co_flags & 0x04:
                names.append(code.co_varnames[n]); kinds.append("star"); n += 1
            if code.co_flags & 0x08:
                names.append(code.co_varnames[n]); kinds.append("kwstar")
            r = self.functions[code] = {"func": getattr(code, "co_qualname", None), "name": code.co_name,
                                        "line": code.co_firstlineno, "calls": 0, "tests": [], "names": names, "kinds": kinds,
                                        "params": {}, "returns": {}, "yields": {}, "raised": {}}
        return r

    @staticmethod
    def count(table: dict, node: dict) -> None:
        key = json.dumps(node, sort_keys=True)
        if key in table:
            table[key][1] += 1
        else:
            table[key] = [node, 1]

    def global_trace(self, frame, event, arg):
        if event != "call" or self.test is None or not self.wanted(frame.f_code):
            return None
        code = frame.f_code
        if frame in self.frames:
            return self.local_trace
        r = self.record(code)
        if r["func"] is None:                                  # Python < 3.11: the qualified name from the class
            r["func"] = code.co_name
            first = frame.f_locals.get(r["names"][0]) if r["names"] and r["names"][0] in ("self", "cls") else None
            if first is not None:
                for k in (first if isinstance(first, type) else type(first)).__mro__:
                    f = getattr(k.__dict__.get(code.co_name), "__func__", k.__dict__.get(code.co_name))
                    if getattr(f, "__code__", None) is code:
                        r["func"] = f"{k.__qualname__}.{code.co_name}"
                        break
        r["calls"] += 1
        if self.test["id"] not in r["tests"]:
            r["tests"].append(self.test["id"])
        sample = r["calls"] <= self.max_samples
        if sample:
            local = frame.f_locals
            for name, kind in zip(r["names"], r["kinds"]):
                if name not in local:
                    continue
                v = local[name]
                table = r["params"].setdefault(name, {})
                if kind == "star":
                    for x in list(v)[:20]:
                        self.count(table, tree(x))
                elif kind == "kwstar":
                    for x in list(v.values())[:20]:
                        self.count(table, tree(x))
                else:
                    self.count(table, tree(v))
        self.frames[frame] = {"r": r, "exc": None, "exc_line": None, "sample": sample,
                              "generator": bool(code.co_flags & GENERATOR)}
        return self.local_trace

    def local_trace(self, frame, event, arg):
        st = self.frames.get(frame)
        if st is None:
            return None
        if event == "line":
            if st["exc"] is not None and frame.f_lineno != st["exc_line"]:
                st["exc"] = None
        elif event == "exception":
            st["exc"], st["exc_line"] = arg[1], frame.f_lineno
        elif event == "return":
            r = st["r"]
            if st["exc"] is not None:
                name = type(st["exc"]).__name__
                r["raised"][name] = r["raised"].get(name, 0) + 1
                del self.frames[frame]
            elif st["generator"]:
                if st["sample"] and arg is not None:
                    self.count(r["yields"], tree(arg))
            else:
                if st["sample"]:
                    self.count(r["returns"], tree(arg))
                del self.frames[frame]
        return self.local_trace

    def profile(self, frame, event, arg):
        return None

    def result(self) -> list:
        out = []
        for r in self.functions.values():
            out.append(dict(r, params={k: list(v.values()) for k, v in r["params"].items()},
                            returns=list(r["returns"].values()), yields=list(r["yields"].values())))
        return sorted(out, key=lambda r: r["line"])


def main() -> int:
    with open(sys.argv[1]) as f:
        spec = json.load(f)
    out = sys.argv[2]
    fix_path()
    need("pytest")
    import pytest

    types_mode = spec.get("mode") == "types"
    tracer = TypeTracer(spec) if types_mode else Tracer(spec)
    tests: dict = {}
    errors: list = []                  # modules that could not be collected (an import error: none of their tests ran)

    class Plugin:
        @pytest.hookimpl(hookwrapper=True)
        def pytest_runtest_protocol(self, item, nextitem):
            t = tests.setdefault(item.nodeid, {"id": item.nodeid, "outcome": "passed", "duration": 0.0, "error": None,
                                               "more_calls": 0, "calls": [], "_uses": {}})
            tracer.test = t
            threading.settrace(tracer.global_trace)
            sys.settrace(tracer.global_trace)
            sys.setprofile(tracer.profile)
            try:
                yield
            finally:
                now = sys.gettrace()
                if now != tracer.global_trace and now != tracer.local_trace and t["id"] not in tracer.displaced:
                    tracer.displaced[t["id"]] = repr(now)
                sys.setprofile(None)
                sys.settrace(None)
                threading.settrace(None)                       # type: ignore[arg-type]
                tracer.test = None
                tracer.frames.clear()

        def pytest_collectreport(self, report) -> None:
            if report.failed:
                errors.append({"nodeid": report.nodeid, "text": (report.longreprtext or "")[-3000:]})

        def pytest_runtest_logreport(self, report) -> None:
            t = tests.get(report.nodeid)
            if t is None:
                return
            t["duration"] += report.duration
            if report.failed:
                t["outcome"] = "failed"
                text = report.longreprtext or ""
                t["error"] = (t["error"] + "\n\n" if t["error"] else "") + text[-6000:]
            elif report.skipped and t["outcome"] == "passed":
                t["outcome"] = "skipped"

    def diagnostics() -> dict:
        """What a trace recording no call needs explained: another copy, a displaced trace function, the path."""
        base = os.path.basename(tracer.target)
        loaded = sorted({os.path.realpath(m.__file__) for m in list(sys.modules.values())
                         if getattr(m, "__file__", None) and os.path.basename(m.__file__) == base})
        return {"targetRan": tracer.target_seen, "loaded": loaded, "displaced": tracer.displaced, "collectErrors": errors,
                "sysPath": sys.path[:6], "cwd": os.getcwd(), "pytest": pytest.__version__}

    began = time.time()
    code = pytest.main([*spec["tests"], *neutral_args(), "-p", "no:cacheprovider", "-q", *spec.get("pytestArgs", [])],
                       plugins=[Plugin(), MARKERS])
    if types_mode:
        write_json(out, {"version": 1, "mode": "types", "language": "python", "runtime": sys.version.split()[0],
                         "python": sys.executable, "elsewhere": sorted(tracer.elsewhere), "diagnostics": diagnostics(),
                         "file": tracer.target, "exit": int(code), "seconds": time.time() - began,
                         "tests": [{"id": t["id"], "outcome": t["outcome"]} for t in tests.values()],
                         "functions": tracer.result()})
        return 0
    order = {t: i for i, t in enumerate(spec["tests"])}
    for t in tests.values():
        t["uses"] = sorted(t.pop("_uses").values(), key=lambda u: (u["lines"][0], u["module"], u["qualname"]))
    write_json(out, {"version": 1, "language": "python", "runtime": sys.version.split()[0], "python": sys.executable,
                     "elsewhere": sorted(tracer.elsewhere), "diagnostics": diagnostics(), "file": tracer.target,
                     "start": tracer.start, "end": tracer.end, "exit": int(code), "seconds": time.time() - began,
                     "tests": sorted(tests.values(), key=lambda t: order.get(t["id"], len(order)))})
    return 0


if __name__ == "__main__":
    sys.exit(main())
