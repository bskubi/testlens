"""Run a project's tests under coverage, one coverage context per test, and write which tests ran each line.

    python index_tests.py OUT.json ROOT [--select SELECT.json] [pytest args...]

With --select, only some tests run (a partial index, merged into the full one by the extension): SELECT.json is
{"tests": [node ids to run], "known": [every node id the index has], "since": unix time}; also run are tests not in
"known" (new ones) and tests in files modified after "since" (changed ones). Everything is still collected, so the
output says which tests exist ("collected") as well as which ran ("ran").

Run from the folder the tests are run from. ROOT limits what is measured (the project; installed packages are left
out). The index (the format every TestLens adapter writes; see README.md):

    {"version": 1, "adapter": "python", "root": ROOT, "rundir": pytest's rootdir, "created": unix time,
     "exit": pytest's exit code, "branches": true,
     "tests": [{"id": node id, "outcome": "passed" | "failed" | "skipped", "duration": seconds,
                "example": true if marked @pytest.mark.example, "doctest": true if a doctest,
                "tour": true if it takes the tour fixture}, ...],
     "files": {absolute path: {"sha1": of the file when indexed, "lines": {"12": [test index, ...], ...},
                               "arcs": {"12>14": [test index, ...], "12>-4": [...], ...}}}}

Coverage measures branches, so the index also says which tests took each way out of a line that has more than one
(an if, a loop, a match): "arcs", keyed "from>to", where a negative "to" leaves the function (see outcomes.py).
"""
import hashlib
import json
import os
import re
import shutil
import sqlite3
import sys
import tempfile
import time

from _testlens_common import MARKERS, fix_path, is_doctest, need, neutral_args, write_json

OMIT = ["*/site-packages/*", "*/dist-packages/*", "*/.venv/*", "*/venv/*", "*/.tox/*", "*/.nox/*", "*/node_modules/*"]


def main() -> int:
    out, root = sys.argv[1], os.path.realpath(sys.argv[2])
    extra = sys.argv[3:]
    select = None
    if extra[:1] == ["--select"]:
        with open(extra[1]) as f:
            select = json.load(f)
        extra = extra[2:]
    fix_path()
    need("pytest")
    need("coverage")
    import coverage
    import pytest

    work = tempfile.mkdtemp(prefix="testlens-index-")
    cov = coverage.Coverage(data_file=os.path.join(work, "coverage"), branch=True, source=[root], omit=OMIT,
                            config_file=False)

    class Recorder:
        def __init__(self) -> None:
            self.tests: dict = {}
            self.rundir = os.getcwd()
            self.collected: list = []
            self.ran: list = []
            self.broken: list = []         # files whose collection failed: their tests are not known to be gone

        def pytest_configure(self, config) -> None:
            self.rundir = str(getattr(config, "rootpath", None) or config.rootdir)

        def pytest_collectreport(self, report) -> None:
            if report.failed:
                self.broken.append(report.nodeid)

        @pytest.hookimpl(trylast=True)
        def pytest_collection_modifyitems(self, session, config, items) -> None:
            self.collected = [i.nodeid for i in items]
            if select is None:
                self.ran = list(self.collected)
                return
            wanted, known, since = set(select["tests"]), set(select["known"]), float(select.get("since", 0))
            mtimes: dict = {}

            def changed(item) -> bool:
                p = str(getattr(item, "path", None) or item.fspath)
                if p not in mtimes:
                    try:
                        mtimes[p] = os.path.getmtime(p) > since
                    except OSError:
                        mtimes[p] = False
                return mtimes[p]
            keep = [i for i in items if i.nodeid in wanted or i.nodeid not in known or changed(i)]
            drop = [i for i in items if i not in keep]
            items[:] = keep
            if drop:
                config.hook.pytest_deselected(items=drop)
            self.ran = [i.nodeid for i in keep]

        @pytest.hookimpl(hookwrapper=True)
        def pytest_runtest_protocol(self, item, nextitem):
            t = self.tests.setdefault(item.nodeid, {"id": item.nodeid, "outcome": "passed", "duration": 0.0})
            if item.get_closest_marker("example") is not None:
                t["example"] = True
            if is_doctest(item):
                t["doctest"] = True
            if "tour" in getattr(item, "fixturenames", ()):
                t["tour"] = True
            cov.switch_context(item.nodeid)
            yield
            cov.switch_context("")

        def pytest_runtest_logreport(self, report) -> None:
            t = self.tests.setdefault(report.nodeid, {"id": report.nodeid, "outcome": "passed", "duration": 0.0})
            t["duration"] += report.duration
            if report.failed:
                t["outcome"] = "failed"
            elif report.skipped and t["outcome"] == "passed":
                t["outcome"] = "skipped"

    rec = Recorder()
    before = list(sys.path)
    cov.start()
    try:
        code = pytest.main([*neutral_args(), "--continue-on-collection-errors", *extra], plugins=[rec, MARKERS])
    finally:
        cov.stop()

    try:
        data = cov.get_data()
        tests = list(rec.tests.values())
        number = {t["id"]: i for i, t in enumerate(tests)}
        files = measured(data, number)
    finally:
        shutil.rmtree(work, ignore_errors=True)
    added = [p for p in sys.path if p not in before and os.path.isabs(p)]      # by pytest's imports while collecting
    index = {"version": 1, "adapter": "python", "python": sys.executable, "sysPath": added, "root": root,
             "rundir": rec.rundir, "created": time.time(), "exit": int(code), "branches": True, "tests": tests,
             "files": files}
    if select is not None:
        index.update(partial=True, ran=rec.ran, collected=rec.collected, broken=rec.broken)
    write_json(out, index)
    print(f"\ntestlens: {len(tests)} tests, {len(files)} files with lines they run", flush=True)
    return 0


def branch_lines(path: str) -> set:
    """The lines with more than one way out, as coverage's parser sees them."""
    from coverage.parser import PythonParser
    try:
        p = PythonParser(filename=path)
        p.parse_source()
        return {line for line, n in p.exit_counts().items() if n > 1}
    except Exception:
        return set()


def arcs_by_context(data, number: dict) -> dict:
    """{path: {(from, to): {test index, ...}}}, read from coverage's data file (a SQLite database whose arc table has
    been the same since coverage 5); if that fails, through the public API, one test at a time (slower)."""
    out: dict = {}
    try:
        db = sqlite3.connect(data.data_filename())
        try:
            rows = db.execute("select file.path, context.context, arc.fromno, arc.tono from arc "
                              "join file on file.id = arc.file_id join context on context.id = arc.context_id").fetchall()
        finally:
            db.close()
        for path, context, a, b in rows:
            if context in number:
                out.setdefault(path, {}).setdefault((a, b), set()).add(number[context])
        return out
    except Exception:
        out = {}
    for context, i in number.items():
        data.set_query_contexts([re.escape(context) + "$"])
        for path in data.measured_files():
            for arc in data.arcs(path) or ():
                out.setdefault(path, {}).setdefault(arc, set()).add(i)
    data.set_query_contexts(None)
    return out


def measured(data, number: dict) -> dict:
    """The index's "files": for each file the tests ran, which tests ran each line, and which took each branch."""
    by_path = arcs_by_context(data, number)
    files = {}
    for path in data.measured_files():
        lines = {}
        for line, contexts in data.contexts_by_lineno(path).items():
            ids = sorted({number[c] for c in contexts if c in number})
            if ids:
                lines[str(line)] = ids
        if not lines:
            continue
        real = os.path.realpath(path)
        try:
            with open(real, "rb") as f:
                sha1 = hashlib.sha1(f.read()).hexdigest()
        except OSError:
            continue
        branches = branch_lines(real)
        arcs = {f"{a}>{b}": sorted(ids) for (a, b), ids in by_path.get(path, {}).items() if a in branches}
        files[real] = {"sha1": sha1, "lines": lines, "arcs": arcs}
    return files


if __name__ == "__main__":
    sys.exit(main())
