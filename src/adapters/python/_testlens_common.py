"""What the Python helpers share: the arguments that make a pytest run ours (one process, no coverage plugin of the
project's own, our plugin's hooks reached), and the path setup `python -m pytest` would have done.

The helpers are run as `python HELPER.py ...` from the folder the tests run in. Python puts the helper's own folder first
on sys.path; `python -m pytest` puts the current folder there instead, and a project that is not installed relies on
that to import itself. fix_path() does what `-m pytest` would.
"""
import importlib.util
import json
import os
import sys


def fix_path() -> None:
    """The path `python -m pytest` would start with, and the folders the full run's pytest added to it while
    collecting (the index records them: TESTLENS_PATH), so that running some tests imports as running all did.

    The helpers' own folder moves to the end rather than going: a worker started by "spawn" or "forkserver" (a
    ProcessPoolExecutor, multiprocessing) imports the parent's main script again, and that script, a helper here,
    imports _testlens_common. At the end, it cannot shadow any of the project's modules."""
    here = os.path.dirname(os.path.abspath(__file__))
    sys.path[:] = [p for p in sys.path if os.path.abspath(p or ".") != here]
    sys.path.insert(0, os.getcwd())
    sys.path.append(here)
    tours = os.path.join(here, "..", "..", "..", "python")      # the testlens_tour package, if not installed
    if os.path.isdir(tours):
        sys.path.append(os.path.realpath(tours))
    for p in reversed([p for p in os.environ.get("TESTLENS_PATH", "").split(os.pathsep) if p]):
        if p not in sys.path:
            sys.path.insert(1, p)


def neutral_args() -> list:
    """Arguments that keep a project's pytest configuration from getting in the way: pytest-cov (its own tracer would
    displace ours, and it breaks breakpoints) and xdist (tests in other processes are out of our reach). Each is
    turned off by its own option, which is accepted even when the project's addopts turn it on; an option for a
    plugin that is not installed would be an error, so only installed plugins get one."""
    args = []
    if importlib.util.find_spec("pytest_cov") is not None:
        args.append("--no-cov")
    if importlib.util.find_spec("xdist") is not None:
        args += ["-n", "0"]
    return args


def need(module: str) -> None:
    if importlib.util.find_spec(module) is None:
        sys.stderr.write(f"testlens: {module} is not installed for {sys.executable}. Install it in that environment "
                         f"(pip install {module}), or set testlens.python.interpreter to an interpreter that has it.\n")
        sys.exit(3)


def write_json(path: str, data: object) -> None:
    tmp = path + ".tmp"
    with open(tmp, "w") as f:
        json.dump(data, f)
    os.replace(tmp, path)


class _Markers:
    """Registers the `example` marker for TestLens's own runs, so a project using --strict-markers does not fail on
    it before registering it in its own configuration (README.md says how); and loads the tour plugin (the `tour`
    fixture) if the project's conftest.py did not."""

    def pytest_configure(self, config) -> None:
        config.addinivalue_line("markers", "example: an illustrative test, written to show a reader how the code works "
                                           "(TestLens lists these first)")
        try:                                                     # the `tour` fixture, if the project did not load it
            config.pluginmanager.import_plugin("testlens_tour")
        except ImportError:
            pass


MARKERS = _Markers()


def is_doctest(item) -> bool:
    return any(c.__name__ == "DoctestItem" for c in type(item).__mro__)
