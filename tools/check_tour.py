"""Checks of tours under a real debugger: the sample's tours (sample/tours) run under debugpy, driven over the Debug
Adapter Protocol as VS Code would, with and without breakpoints of the user's and stepping. Each stop is checked: where
it is, and which step of the tour (if any) the state file says it is.

    python tools/check_tour.py PYTHON [PYTHON ...]

Each PYTHON is 3.12 or later, with pytest and debugpy. Exits non-zero on the first failed check.
Also checked, without a debugger: a tour runs under plain pytest, and a tour out of date fails its test.
"""
import json
import os
import random
import socket
import subprocess
import sys
import tempfile
import time

HERE = os.path.dirname(os.path.abspath(__file__))
SAMPLE = os.path.realpath(os.path.join(HERE, "..", "sample"))
RUN = os.path.realpath(os.path.join(HERE, "..", "src", "adapters", "python", "run_tests.py"))
T = "tours/test_tours.py::"


class Client:
    """A minimal DAP client attached to a debugpy server."""

    def __init__(self, port: int):
        for _ in range(150):
            try:
                self.sock = socket.create_connection(("127.0.0.1", port))
                break
            except OSError:
                time.sleep(0.1)
        else:
            raise RuntimeError("debugpy did not listen")
        self.sock.settimeout(30)
        self.f = self.sock.makefile("rwb", buffering=0)
        self.seq = 0

    def send(self, command, **arguments):
        self.seq += 1
        body = json.dumps({"seq": self.seq, "type": "request", "command": command, "arguments": arguments}).encode()
        self.f.write(b"Content-Length: %d\r\n\r\n" % len(body) + body)
        return self.seq

    def recv(self):
        n = 0
        while True:
            line = self.f.readline().strip()
            if not line:
                break
            if line.lower().startswith(b"content-length"):
                n = int(line.split(b":")[1])
        return json.loads(self.f.read(n))

    def wait(self, pred):
        while True:
            m = self.recv()
            if pred(m):
                return m

    def call(self, command, **arguments):
        i = self.send(command, **arguments)
        return self.wait(lambda m: m.get("type") == "response" and m.get("request_seq") == i)


def tour(python, test, breakpoints=(), actions=()):
    """Run a tour; returns ([(where 'func file:line', step or None)], final state)."""
    with tempfile.TemporaryDirectory() as tmp:
        state = os.path.join(tmp, "state.json")
        port = random.randint(20000, 40000)
        env = dict(os.environ, TESTLENS_TOUR_STATE=state, TESTLENS_TOUR_TEST=test, PYDEVD_DISABLE_FILE_VALIDATION="1")
        log = open(os.path.join(tmp, "out.txt"), "w+")     # a file, not a pipe: debugpy's adapter process inherits
        proc = subprocess.Popen([python, "-Xfrozen_modules=off", "-m", "debugpy", "--listen", f"127.0.0.1:{port}",   # it
                                 "--wait-for-client", RUN, test, "-q", "-p", "no:cacheprovider"],
                                cwd=SAMPLE, env=env, stdout=log, stderr=subprocess.STDOUT, text=True)
        try:
            c = Client(port)
            c.send("initialize", adapterID="debugpy", clientID="check", linesStartAt1=True, columnsStartAt1=True, pathFormat="path")
            c.send("attach", justMyCode=True)
            c.wait(lambda m: m.get("event") == "initialized")
            by = {}
            for b in breakpoints:
                f, line = b.rsplit(":", 1)
                by.setdefault(os.path.join(SAMPLE, f), []).append({"line": int(line)})
            for f, lines in by.items():
                c.call("setBreakpoints", source={"path": f}, breakpoints=lines)
            c.call("setExceptionBreakpoints", filters=[])
            c.call("configurationDone")
            stops, seen, todo = [], 0, list(actions)
            while True:
                m = c.wait(lambda m: m.get("event") in ("stopped", "terminated", "exited"))
                if m["event"] != "stopped":
                    break
                tid = m["body"]["threadId"]
                top = c.call("stackTrace", threadId=tid, levels=1)["body"]["stackFrames"][0]
                st = json.load(open(state)) if os.path.exists(state) else {"reached": []}
                step = st["reached"][-1]["step"] if len(st["reached"]) > seen else None
                seen = len(st["reached"])
                stops.append((f"{top['name']} {os.path.basename(top['source']['path'])}:{top['line']}", step))
                c.call(todo.pop(0) if todo else "continue", threadId=tid)
            proc.wait(timeout=30)
            try:
                c.call("disconnect")
            except OSError:
                pass
            c.sock.close()
            log.seek(0)
            out = log.read()
            if os.environ.get("TESTLENS_TOUR_DEBUG"):
                print(out)
        finally:
            if proc.poll() is None:
                proc.kill()
        with open(state) as f:
            final = json.load(f)
        assert "1 passed" in out, out[-2000:]
        return stops, final


def check(python):
    S = "normalize stats.py:"
    stops, st = tour(python, T + "test_zscore_tour")
    assert stops == [(S + "5", 1), (S + "15", 2), (S + "16", 3), ("test_zscore_tour test_tours.py:21", 4)], stops
    assert [r["say"] for r in st["reached"]][1:3] == ["The mean is 2.0.",
        "The spread (standard deviation) is 0.816. The next line divides each distance by it."], st["reached"]
    assert st["reached"][2]["values"] == [["sd", "float", "0.816496580927726"]], st["reached"][2]
    assert st["done"] and not st["missed"] and not st["problems"], st

    # the user's breakpoints: one before a step's line (its own stop), one on a step's line (one stop, the step's)
    stops, _ = tour(python, T + "test_zscore_tour", ["calc/stats.py:14", "calc/stats.py:16"])
    steps = [s for s in stops if s[1]]
    assert stops[:4] == [(S + "5", 1), (S + "14", None), (S + "15", 2), (S + "16", 3)], stops
    assert [s[1] for s in steps] == [1, 2, 3, 4], stops

    # stepping by hand onto a step's line: one stop, the step's; and on from it
    stops, _ = tour(python, T + "test_zscore_tour", ["calc/stats.py:13"], ["continue", "next", "next", "next"])
    assert stops == [(S + "5", 1), (S + "13", None), (S + "14", None), (S + "15", 2), (S + "16", 3),
                     ("test_zscore_tour test_tours.py:21", 4)], stops

    # an exception: it stops where it is caught (the with pytest.raises line), and says where it was raised
    stops, st = tour(python, T + "test_unknown_method_tour")
    assert stops == [("test_unknown_method_tour test_tours.py:27", 1)], stops
    assert st["reached"][0]["where"]["line"] == 17 and st["reached"][0]["where"]["raised"], st["reached"][0]
    assert st["reached"][0]["say"] == "No branch takes method 'rank', so it raises ValueError('unknown method rank').", st

    # a step inside a function called from the line that sets the next step's variable: each stops in turn
    stops, st = tour(python, T + "test_mean_inside_normalize_tour")
    assert stops == [("mean stats.py:26", 1), (S + "15", 2), (S + "16", 3)], stops
    assert [r["say"] for r in st["reached"]] == ["normalize asks mean for the mean of [1.0, 2.0, 3.0].",
                                                 "Back in normalize, m is 2.0.", "And the spread is 0.816."], st

    # visuals: a diagram's node per step, a chart of the values, a matplotlib figure
    stops, st = tour(python, T + "test_zscore_in_pictures_tour")
    assert [s[1] for s in stops] == [1, 2, 3], stops
    assert "flowchart LR" in st["diagrams"]["zscore"], st["diagrams"]
    r1, r2, r3 = st["reached"]
    assert [r1["at"], r2["at"], r3["at"]] == ["zscore:mean", "zscore:spread", "zscore:scaled"]
    bars, rule = r1["chart"]["layer"]
    assert [d["y"] for d in bars["data"]["values"]] == [1.0, 2.0, 3.0, 6.0] and rule["data"]["values"] == [{"y": 3.0, "frame": 0}], r1["chart"]
    assert r2["plot"].startswith("<svg") and "chart" not in r2, r2.keys()
    pts = r3["chart"]["layer"][0]["data"]["values"]
    assert [p["x"] for p in pts] == [1.0, 2.0, 3.0, 6.0] and abs(pts[3]["y"] - 1.6035674514745464) < 1e-9, pts
    assert not st["problems"], st["problems"]

    # a recording: the chart at every change of the variable, played by a frame slider; it stops after the call
    stops, st = tour(python, T + "test_binning_recorded_tour")
    assert stops == [("test_binning_recorded_tour test_tours.py:82", 1)], stops
    r = st["reached"][0]
    assert r["frames"] == 7, r["frames"]                       # out: {} then one change per record
    spec = r["chart"]
    assert spec["params"][0]["bind"]["max"] == 6 and spec["layer"][0]["transform"][0] == {"filter": "datum.frame == frame"}
    last = [d for d in spec["layer"][0]["data"]["values"] if d["frame"] == 6]
    assert sorted((d["x"], d["y"]) for d in last) == [(0, 2), (1, 2), (2, 2)], last

    # the nth time a variable is set, in a generator
    stops, st = tour(python, T + "test_running_totals_tour")
    assert stops == [("running_totals stats.py:45", 1)], stops
    assert st["reached"][0]["say"] == "After adding 2, the running total is 3.", st


def check_plain(python):
    """Without a debugger: the tours pass; one out of date fails, saying which step never happened."""
    r = subprocess.run([python, RUN, "tours", "-q", "-p", "no:cacheprovider"], cwd=SAMPLE, capture_output=True, text=True)
    assert "6 passed" in r.stdout, r.stdout[-2000:]
    with tempfile.TemporaryDirectory(dir=SAMPLE) as tmp:
        with open(os.path.join(tmp, "test_stale.py"), "w") as f:
            f.write("from calc.stats import normalize\n\n\n"
                    "def test_stale(tour):\n"
                    "    tour.when('calc.stats.normalize', sets='sd', say='never, with minmax')\n"
                    "    normalize([1, 2])\n\n\n"
                    "def test_missing(tour):\n"
                    "    tour.when('calc.stats.normalize', sets='spread', say='no such variable')\n")
        r = subprocess.run([python, RUN, tmp, "-q", "-p", "no:cacheprovider"], cwd=SAMPLE, capture_output=True, text=True)
        assert "the tour is out of date: step 1 never happened (when calc.stats.normalize sets sd)" in r.stdout, r.stdout[-3000:]
        assert "step 1: calc.stats.normalize never sets spread" in r.stdout, r.stdout[-3000:]
    # pytest stopping before the tour's test runs: its message goes into the tour's state, and the process ends
    # without raising SystemExit (a debugger would stop there, hiding the message)
    with tempfile.TemporaryDirectory() as tmp:
        state = os.path.join(tmp, "state.json")
        r = subprocess.run([python, RUN, T + "test_no_such_tour", "-p", "no:cacheprovider"], cwd=SAMPLE, capture_output=True,
                           text=True, env=dict(os.environ, TESTLENS_TOUR_STATE=state))
        assert r.returncode == 4 and "SystemExit" not in r.stderr, (r.returncode, r.stderr[-1000:])
        with open(state) as f:
            problems = json.load(f)["problems"]
        assert len(problems) == 1 and "exit 4: a usage error" in problems[0] and "not found" in problems[0], problems
    # charts and diagrams are checked when they are declared
    with tempfile.TemporaryDirectory(dir=SAMPLE) as tmp:
        with open(os.path.join(tmp, "test_bad_visuals.py"), "w") as f:
            f.write("from testlens_tour import chart\n\n\n"
                    "def test_chart_of_nothing(tour):\n"
                    "    tour.when('calc.stats.normalize', sets='m', chart=chart.bars(y='spread'))\n\n\n"
                    "def test_no_such_node(tour):\n"
                    "    tour.diagram('d', 'flowchart LR\\n  a[one] --> b[two]')\n"
                    "    tour.when('calc.stats.normalize', sets='m', at='d:c')\n")
        r = subprocess.run([python, RUN, tmp, "-q", "-p", "no:cacheprovider"], cwd=SAMPLE, capture_output=True, text=True)
        assert "the chart uses spread, which calc.stats.normalize does not have" in r.stdout, r.stdout[-3000:]
        assert "diagram d has no node c (it has a, b)" in r.stdout, r.stdout[-3000:]


if __name__ == "__main__":
    for py in sys.argv[1:]:
        check_plain(py)
        check(py)
        v = subprocess.run([py, "--version"], capture_output=True, text=True).stdout.strip()
        print(f"ok  {v}")
