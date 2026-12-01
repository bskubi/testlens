"""Checks of the Python adapter's helpers against sample/: the index, and traces of the cases that are easy to get
wrong (an exception out of an inlined comprehension, a caught one, a method, a generator, a doctest).

    python tools/check_python.py PYTHON [PYTHON ...]

Each PYTHON needs pytest and coverage. Exits non-zero on the first failed check.
"""
import json
import os
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
SAMPLE = os.path.join(HERE, "..", "sample")
HELPERS = os.path.join(HERE, "..", "src", "adapters", "python")
STATS = os.path.realpath(os.path.join(SAMPLE, "calc", "stats.py"))
T = "tests/test_stats.py::"


def run(python, helper, *args):
    r = subprocess.run([python, os.path.join(HELPERS, helper), *args], cwd=SAMPLE, capture_output=True, text=True)
    assert r.returncode == 0, f"{helper} failed:\n{r.stdout}\n{r.stderr}"


def trace(python, tmp, start, end, tests, **more):
    spec, out = os.path.join(tmp, "spec.json"), os.path.join(tmp, "trace.json")
    with open(spec, "w") as f:
        json.dump({"file": STATS, "start": start, "end": end, "root": os.path.realpath(SAMPLE), "tests": tests,
                   "pytestArgs": [], **more}, f)
    run(python, "trace_tests.py", spec, out)
    with open(out) as f:
        return {t["id"]: t for t in json.load(f)["tests"]}


def check(python):
    with tempfile.TemporaryDirectory() as tmp:
        idx = os.path.join(tmp, "index.json")
        run(python, "index_tests.py", idx, os.path.realpath(SAMPLE))
        with open(idx) as f:
            d = json.load(f)
        ids = [t["id"] for t in d["tests"]]
        assert "calc/stats.py::calc.stats.mean" in ids, ids                       # doctests are tests too
        assert {t["id"]: t["outcome"] for t in d["tests"]}[T + "test_zscore_constant"] == "failed"
        lines = d["files"][STATS]["lines"]
        on = lambda line: {ids[i] for i in lines.get(str(line), [])}             # noqa: E731
        assert on(16) == {T + "test_zscore", T + "test_zscore_constant"}, on(16)   # the zscore branch's last line
        assert on(26) >= {"calc/stats.py::calc.stats.mean", T + "test_mean"}, on(26)
        assert not any(os.sep + ".venv" + os.sep in p for p in d["files"]), "installed packages measured"

        # examples: marked tests, and doctests; which tests took each branch
        flags = {t["id"]: (t.get("example", False), t.get("doctest", False)) for t in d["tests"]}
        assert flags[T + "test_zscore"] == (True, False) and flags[T + "test_mean"] == (False, False), flags
        assert flags["calc/stats.py::calc.stats.mean"] == (False, True), flags
        assert d["branches"] is True
        arcs = d["files"][STATS]["arcs"]
        took = lambda arc: {ids[i] for i in arcs.get(arc, [])}                    # noqa: E731
        assert took("13>17") == {T + "test_unknown_method"}, took("13>17")         # zscore? no: the raise
        assert took("10>11") == {T + "test_minmax[values1-expected1]"}, took("10>11")
        assert took("43>-41") == {T + "test_running_totals"}, took("43>-41")       # the loop ends, leaving the function
        assert "14>15" not in arcs, "arcs kept only from lines with more than one way out"

        # the outcomes of each function
        r = subprocess.run([python, os.path.join(HELPERS, "outcomes.py"), STATS], cwd=SAMPLE, capture_output=True,
                           text=True, input=open(STATS).read())
        assert r.returncode == 0, r.stderr
        fns = {f["name"]: f for f in json.loads(r.stdout)["functions"]}
        got = lambda name: [(o["kind"], o["line"], o.get("to"), o["label"]) for o in fns[name]["outcomes"]]  # noqa: E731
        assert got("normalize") == [("exit", 6, None, "returns []"), ("exit", 11, None, "returns [0.0 for _ in values]"),
                                    ("exit", 12, None, "returns [(v - lo) / span for v in values]"),
                                    ("exit", 16, None, "returns [(v - m) / sd for v in values]"),
                                    ("exit", 17, None, 'raises ValueError(f"unknown method {method}")')], got("normalize")
        assert got("running_totals") == [("branch", 43, 44, "`for v in values` runs its body"),
                                         ("branch", 43, -41, "`for v in values` ends, then it finishes")], got("running_totals")
        assert got("__init__") == [("exit", 31, None, "returns None (after line 31)")], got("__init__")
        assert [o["when"] for o in fns["normalize"]["outcomes"]] == [
            "when `not values`", 'when `method == "minmax"` and `span == 0`', 'when `method == "minmax"`',
            'when `method == "zscore"`', ""], fns["normalize"]["outcomes"]
        assert (fns["mean"]["start"], fns["mean"]["def"], fns["mean"]["end"]) == (20, 20, 26)
        probe = (
            "import functools\n\n"
            "@functools.lru_cache\n"
            "def f(x):\n"                       # 4
            "    try:\n"
            "        y = int(x)\n"
            "    except ValueError:\n"
            "        y = 0\n"                   # 8
            "    if y:\n"
            "        print(y)\n"
            "    return y\n"                    # 11
            "\n"
            "def h(xs):\n"                      # 13
            "    for x in xs:\n"
            "        if x:\n"
            "            return x\n"            # 16
            "\n"
            "def g(e):\n"                       # 18
            "    base = None\n"
            "    if e == 1:\n"                  # 20
            "        if e > 0:\n"
            "            base = 1\n"
            "    elif e == 2:\n"                # 23
            "        base = 2\n"
            "    if base:\n"                    # 25
            "        return base\n"
            "    return None\n")                # 27
        r = subprocess.run([python, os.path.join(HELPERS, "outcomes.py"), "probe.py"], cwd=SAMPLE, capture_output=True,
                           text=True, input=probe)
        fns = {f["name"]: f for f in json.loads(r.stdout)["functions"]}
        assert (fns["f"]["start"], fns["f"]["def"]) == (3, 4), fns["f"]
        # a handler; an if that does something of its own both ways; a branch to a return is said by the return
        assert got("f") == [("handler", 8, None, "catches ValueError"), ("branch", 9, 10, "`y` is true"),
                            ("branch", 9, 11, "`y` is false"), ("exit", 11, None, "returns y")], got("f")
        assert got("h") == [("branch", 14, -13, "`for x in xs` ends, then it returns"), ("branch", 15, 14, "`x` is false"),
                            ("exit", 16, None, "returns x")], got("h")
        # a branch leading to another branch line is said by that line's branches: of the chain, only the ends
        assert got("g") == [("branch", 21, 22, "`e > 0` is true"), ("branch", 21, 25, "`e > 0` is false"),
                            ("branch", 23, 24, "`e == 2` is true"), ("branch", 23, 25, "`e == 2` is false"),
                            ("exit", 26, None, "returns base"), ("exit", 27, None, "returns None")], got("g")
        whens = {o["line"]: o["when"] for o in fns["g"]["outcomes"]}
        assert whens == {21: "when `e == 1`", 23: "", 26: "when `base`", 27: ""}, whens
        whens = {o["line"]: o["when"] for o in fns["f"]["outcomes"]}
        assert whens[8] == "", whens                                            # its label says what it catches
        r = subprocess.run([python, os.path.join(HELPERS, "outcomes.py"), "bad.py"], cwd=SAMPLE, capture_output=True,
                           text=True, input="def f(:\n")
        assert "does not parse" in json.loads(r.stdout)["error"], r.stdout

        tr = trace(python, tmp, 4, 17, [T + "test_zscore", T + "test_zscore_constant", T + "test_unknown_method"])
        ok, bad, unk = tr[T + "test_zscore"], tr[T + "test_zscore_constant"], tr[T + "test_unknown_method"]
        c = ok["calls"][0]
        assert c["func"] == "normalize" and c["args"]["values"] == ["list[float]", "[1.0, 2.0, 3.0]"], c["args"]
        assert [s["line"] for s in c["steps"]][:5] == [5, 7, 13, 14, 15], c["steps"]
        assert c["steps"][3]["set"] == {"m": ["float", "2.0"]}, c["steps"][3]
        assert c["returned"][0] == "list[float]" and c["raised"] is None
        assert [f["func"] for f in c["stack"]] == ["test_zscore"], c["stack"]
        b = bad["calls"][0]
        assert bad["outcome"] == "failed" and "ZeroDivisionError" in bad["error"]
        assert b["raised"] and b["raised"][0] == "ZeroDivisionError" and b["returned"] is None, (b["raised"], b["returned"])
        assert b["steps"][-1]["line"] == 16 and b["steps"][-1].get("raised"), b["steps"][-1]
        u = unk["calls"][0]
        assert u["raised"][0] == "ValueError" and u["steps"][-1]["line"] == 17, u
        assert unk["outcome"] == "passed"                                          # pytest.raises caught it

        tr = trace(python, tmp, 34, 38, [T + "test_binner"])                       # a method; an untyped object
        c = tr[T + "test_binner"]["calls"][0]
        assert c["func"] == "Binner.bin" or c["func"] == "bin", c["func"]
        assert c["args"]["self"] == ["calc.stats.Binner", "Binner(width=3)"], c["args"]["self"]
        assert c["args"]["records"][0] == "list[dict]", c["args"]["records"]
        assert c["returned"][0] == "dict[int, list]", c["returned"]
        assert any("b" in s["set"] for s in c["steps"]), c["steps"]

        tr = trace(python, tmp, 41, 45, [T + "test_running_totals"])               # a generator: one call, its yields
        t = tr[T + "test_running_totals"]
        assert len(t["calls"]) == 1, len(t["calls"])
        assert [y[1] for y in t["calls"][0]["yielded"]][:3] == ["1", "3", "6"], t["calls"][0]["yielded"]

        tr = trace(python, tmp, 20, 26, ["calc/stats.py::calc.stats.mean"], pytestArgs=[])  # a doctest's frames
        c = tr["calc/stats.py::calc.stats.mean"]["calls"][0]
        assert c["stack"] and c["stack"][-1]["file"].startswith("<doctest"), c["stack"]
        assert c["returned"] == ["float", "2.0"], c["returned"]

        tr = trace(python, tmp, 48, 60, [T + "test_summarize"])                   # what the code calls
        uses = tr[T + "test_summarize"]["uses"]
        got = [(u["module"].split(".")[0], u["qualname"], u["kind"]) for u in uses]
        assert got == [("numpy", "asarray", "builtin"), ("numpy", "percentile", "python"), ("collections", "Counter.__init__", "python"),
                       ("json", "dumps", "python"), ("statistics", "median", "python"), ("builtins", "len", "builtin"),
                       ("collections", "Counter.most_common", "python"), ("calc", "Binner.__init__", "python"),
                       ("calc", "Binner.bin", "python")], got
        by = {u["qualname"]: u for u in uses}
        assert by["len"]["lines"] == [59, 60] and by["len"]["count"] == 2, by["len"]
        assert by["Counter.most_common"]["receiver"] == "collections.Counter", by["Counter.most_common"]
        assert by["percentile"]["doc"].startswith("Compute the q-th percentile"), by["percentile"]["doc"]
        assert by["median"]["examples"][0]["returned"] == ["float", "2.5"], by["median"]["examples"]
        assert by["Binner.bin"]["project"] and not by["median"]["project"]

        tr = trace(python, tmp, 4, 17, [T + "test_zscore"], maxSteps=3, maxCalls=1)
        c = tr[T + "test_zscore"]["calls"][0]
        assert len(c["steps"]) == 3 and c["truncated"], c


def apply(source, proposals, import_line):
    """The source with every proposal's edit (and the imports they need) applied, as VS Code would."""
    lines = source.splitlines(keepends=True)
    for p in sorted(proposals, key=lambda p: (p["edit"]["line"], p["edit"]["col"]), reverse=True):
        e = p["edit"]
        assert e["line"] == e["endLine"], e
        s = lines[e["line"]]
        lines[e["line"]] = s[:e["col"]] + e["text"] + s[e["endCol"]:]
    imports = sorted({i for p in proposals for i in p["imports"].splitlines(keepends=True)})
    lines[import_line:import_line] = imports
    return "".join(lines)


def check_types(python):
    import shutil
    with tempfile.TemporaryDirectory() as tmp:
        spec, out = os.path.join(tmp, "spec.json"), os.path.join(tmp, "types.json")
        with open(spec, "w") as f:
            json.dump({"mode": "types", "file": STATS, "start": 1, "end": 10000, "root": os.path.realpath(SAMPLE),
                       "tests": ["calc/stats.py::calc.stats.mean", "tests/test_stats.py"], "pytestArgs": []}, f)
        run(python, "trace_tests.py", spec, out)
        with open(out) as f:
            obs = json.load(f)
        runtime = subprocess.run([python, "-c", "import sys; print('%d.%d' % sys.version_info[:2])"], capture_output=True, text=True).stdout.strip()
        with open(spec, "w") as f:
            json.dump({"functions": obs["functions"], "runtime": runtime, "module": "calc.stats"}, f)
        with open(STATS) as f:
            source = f.read()
        r = subprocess.run([python, os.path.join(HELPERS, "annotate.py"), spec], input=source, capture_output=True, text=True)
        assert r.returncode == 0, r.stderr
        got = json.loads(r.stdout)
        ann = {(p["func"], p["name"]): p["annotation"] for p in got["proposals"]}
        want = {("normalize", "values"): "list[float]", ("normalize", "method"): "str", ("normalize", "return"): "list[float]",
                ("mean", "return"): "float", ("Binner.__init__", "width"): "int", ("Binner.__init__", "return"): "None",
                ("Binner.bin", "records"): "list[dict[str, float | str]]", ("Binner.bin", "return"): "dict[int, list[dict]]",
                ("running_totals", "return"): "Iterator[int]", ("summarize", "bins"): "int", ("summarize", "return"): "str"}
        for k, v in want.items():
            assert ann.get(k) == v, (k, ann.get(k), v)
        assert not any(p["name"] in ("self", "cls") for p in got["proposals"])
        # everything applied: it still compiles, and its tests do as before
        copy = os.path.join(tmp, "sample")
        shutil.copytree(SAMPLE, copy, ignore=shutil.ignore_patterns(".venv", "__pycache__", ".pytest_cache"))
        new = apply(source, got["proposals"], got["importLine"])
        assert "def normalize(values: list[float], method: str = \"minmax\") -> list[float]:" in new, new[:400]
        assert "def running_totals(values: list[int]) -> Iterator[int]:" in new
        assert "from collections.abc import Iterator\n" in new
        with open(os.path.join(copy, "calc", "stats.py"), "w") as f:
            f.write(new)
        r = subprocess.run([python, "-m", "pytest", "-q", "-p", "no:cacheprovider"], cwd=copy, capture_output=True, text=True)
        assert "1 failed, 10 passed" in r.stdout, r.stdout[-800:]

    # tests running another copy of the file (an installed copy, another checkout): said, not just "no calls"
    with tempfile.TemporaryDirectory() as tmp:
        copy = os.path.join(tmp, "elsewhere")
        shutil.copytree(SAMPLE, copy, ignore=shutil.ignore_patterns(".venv", "__pycache__", ".pytest_cache"))
        spec, out = os.path.join(tmp, "spec.json"), os.path.join(tmp, "trace.json")
        with open(spec, "w") as f:
            json.dump({"file": STATS, "start": 20, "end": 26, "root": copy, "tests": [T + "test_mean"], "pytestArgs": []}, f)
        r = subprocess.run([python, os.path.join(HELPERS, "trace_tests.py"), spec, out], cwd=copy, capture_output=True, text=True)
        assert r.returncode == 0, r.stderr
        with open(out) as f:
            d = json.load(f)
        assert not d["tests"][0]["calls"], d["tests"][0]["calls"]
        assert d["elsewhere"] == [os.path.realpath(os.path.join(copy, "calc", "stats.py"))], d["elsewhere"]
        assert d["python"], d

    # a src/ layout, not installed, importable only because collecting src/ for doctests puts it on the path (hich)
    with tempfile.TemporaryDirectory() as tmp:
        proj = os.path.join(tmp, "proj")
        os.makedirs(os.path.join(proj, "src", "pkg"))
        os.makedirs(os.path.join(proj, "tests"))
        files = {"pyproject.toml": '[tool.pytest.ini_options]\ntestpaths = ["src", "tests"]\naddopts = "--doctest-modules"\n',
                 "src/pkg/__init__.py": "", "src/pkg/mod.py": 'def double(x):\n    """\n    >>> double(2)\n    4\n    """\n    return x * 2\n',
                 "tests/test_mod.py": "from pkg.mod import double\n\n\ndef test_double():\n    assert double(3) == 6\n"}
        for name, text in files.items():
            with open(os.path.join(proj, name), "w") as f:
                f.write(text)
        idx = os.path.join(tmp, "index.json")
        r = subprocess.run([python, os.path.join(HELPERS, "index_tests.py"), idx, proj], cwd=proj, capture_output=True, text=True)
        assert r.returncode == 0, r.stdout + r.stderr
        with open(idx) as f:
            d = json.load(f)
        src = os.path.join(os.path.realpath(proj), "src")
        assert [t["id"] for t in d["tests"]] == ["src/pkg/mod.py::pkg.mod.double", "tests/test_mod.py::test_double"], d["tests"]
        assert any(os.path.realpath(p) == src for p in d["sysPath"]), d["sysPath"]
        mod = os.path.realpath(os.path.join(proj, "src", "pkg", "mod.py"))
        spec, out = os.path.join(tmp, "spec.json"), os.path.join(tmp, "trace.json")
        with open(spec, "w") as f:
            json.dump({"file": mod, "start": 1, "end": 6, "root": proj, "tests": ["tests/test_mod.py::test_double"], "pytestArgs": []}, f)
        env = dict(os.environ)
        env.pop("TESTLENS_PATH", None)
        subprocess.run([python, os.path.join(HELPERS, "trace_tests.py"), spec, out], cwd=proj, capture_output=True, env=env)
        with open(out) as f:
            bare = json.load(f)
        errs = bare["diagnostics"]["collectErrors"]
        assert not bare["tests"] and errs and "No module named 'pkg'" in errs[0]["text"], bare        # what happened to hich
        env["TESTLENS_PATH"] = os.pathsep.join(d["sysPath"])
        subprocess.run([python, os.path.join(HELPERS, "trace_tests.py"), spec, out], cwd=proj, capture_output=True, env=env)
        with open(out) as f:
            fixed = json.load(f)
        assert fixed["tests"][0]["outcome"] == "passed" and fixed["tests"][0]["calls"][0]["returned"] == ["int", "6"], fixed

    # the joining rules, directly
    sys.path.insert(0, HELPERS)
    import annotate as A
    cls = lambda m, n, mro=(): {"k": "cls", "m": m, "n": n, "mro": list(mro)}      # noqa: E731
    names = A.Names(__import__("ast").parse("import numpy as np\nfrom pathlib import Path\n"), "pkg.mod", True)
    R = lambda nodes: names.render(A.join(nodes))                                    # noqa: E731
    assert R([cls("builtins", "bool"), cls("builtins", "int")]) == "int"
    assert R([cls("numpy", "float64", ["builtins:float", "numpy:floating"]), cls("builtins", "float")]) == "float"
    assert R([cls("numpy", "ndarray")]) == "np.ndarray"
    assert R([cls("pathlib", "PosixPath", ["pathlib:Path", "pathlib:PurePosixPath", "pathlib:PurePath"]), cls("pathlib", "Path", ["pathlib:PurePath"])]) == "Path"
    assert R([cls("builtins", "str"), {"k": "none"}]) == "str | None"
    assert R([cls("pkg.mod", "Thing"), cls("other.lib", "Widget")]) == "Thing | Widget" and names.needed == {"other.lib": ["Widget"]}
    assert A.join([cls("builtins", n) for n in ("str", "bytes", "list", "dict", "set")])["k"] == "toomany"
    assert R([{"k": "tuple", "a": [cls("builtins", "int"), cls("builtins", "str")]}, {"k": "tuple", "a": [cls("builtins", "float"), cls("builtins", "str")]}]) == "tuple[float, str]"
    assert R([{"k": "tuple", "a": [cls("builtins", "int")]}, {"k": "tuple", "a": [cls("builtins", "int"), cls("builtins", "int")]}]) == "tuple[int, ...]"
    old = A.Names(__import__("ast").parse(""), "m", False)
    assert old.render(A.join([cls("builtins", "str"), {"k": "none"}])) == "Optional[str]" and old.needed == {"typing": ["Optional"]}


WORKERS = """import multiprocessing
from concurrent.futures import ProcessPoolExecutor


def square(x):
    return x * x


def test_pool(method="forkserver"):
    with ProcessPoolExecutor(2, mp_context=multiprocessing.get_context(method)) as pool:
        assert list(pool.map(square, range(4))) == [0, 1, 4, 9]


def test_spawn():
    test_pool("spawn")
"""


def check_workers(python):
    """Tests whose workers are started by forkserver or spawn pass under the helpers as under pytest: such a worker
    imports the helper (the parent's main script) again, and the helper's imports must still be found."""
    with tempfile.TemporaryDirectory() as tmp:
        os.mkdir(os.path.join(tmp, "tests"))
        with open(os.path.join(tmp, "tests", "test_workers.py"), "w") as f:
            f.write(WORKERS)
        idx = os.path.join(tmp, "index.json")
        r = subprocess.run([python, os.path.join(HELPERS, "index_tests.py"), idx, tmp, "-p", "no:cacheprovider"], cwd=tmp,
                           capture_output=True, text=True)
        assert r.returncode == 0, r.stdout + r.stderr
        with open(idx) as f:
            outcomes = {t["id"]: t["outcome"] for t in json.load(f)["tests"]}
        assert set(outcomes.values()) == {"passed"} and len(outcomes) == 2, (outcomes, r.stdout[-2000:])
        spec, out = os.path.join(tmp, "spec.json"), os.path.join(tmp, "trace.json")
        with open(spec, "w") as f:
            json.dump({"file": os.path.join(tmp, "tests", "test_workers.py"), "start": 9, "end": 11, "root": tmp,
                       "tests": list(outcomes), "pytestArgs": ["-p", "no:cacheprovider"]}, f)
        r = subprocess.run([python, os.path.join(HELPERS, "trace_tests.py"), spec, out], cwd=tmp, capture_output=True, text=True)
        with open(out) as f:
            traced = {t["id"]: t["outcome"] for t in json.load(f)["tests"]}
        assert set(traced.values()) == {"passed"}, (traced, r.stdout[-2000:])


if __name__ == "__main__":
    for py in sys.argv[1:]:
        check(py)
        check_workers(py)
        check_types(py)
        v = subprocess.run([py, "--version"], capture_output=True, text=True).stdout.strip()
        print(f"ok  {v}")
