"""Run tests by node id, as `python -m pytest` would, with the project's coverage and xdist plugins turned off so a
debugger's breakpoints hold and every test runs in this process.

    python run_tests.py [node id ...] [pytest args ...]
"""
import sys

from _testlens_common import MARKERS, fix_path, need, neutral_args

if __name__ == "__main__":
    fix_path()
    need("pytest")
    import pytest
    sys.exit(pytest.main([*neutral_args(), *sys.argv[1:]], plugins=[MARKERS]))
