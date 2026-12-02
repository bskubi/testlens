# TestLens

Which tests run the code you are reading, and that code's calls in them as worked examples: the arguments it got
(with their types), the call stack that led there, each line it ran with what that line set, and what it returned or
raised. One click from any of them to debugging that test, stopped at that code. And the documentation of what the
code uses, for the versions installed: the exact page of the name under the cursor, and in a trace, everything the
code called with each one's docs. And type hints proposed from the types the tests actually pass and get back.
And examples, tests written to show a reader how the code works: listed first, with the outcomes of a function
that no example shows yet. And tours: an example whose steps the debugger stops at, each explained beside the code.

## Using it

1. **Index.** Click `TestLens: index tests` in the status bar, or run *TestLens: Index tests*. Every test runs once
   under coverage, recording which lines each runs.

   **Reindex one function** after changing it or its tests: the `$(sync)` CodeLens above it (it reads "reindex (file
   changed)" when the file has changed since it was indexed), or *Reindex this function* / *Reindex this file*. It
   runs again the tests the index says reach the function, every test not in the index yet (new ones), and every
   test in a file modified since the last indexing (a test you edited to call it); pytest still collects them all,
   only those run. What they ran replaces what they had run before, everywhere; tests no longer in the project leave
   the index (unless their file failed to import); every other test keeps its lines. If the function's file changed
   since it was indexed, its line numbers moved, so every test reaching any of that file runs again, and the whole
   file is up to date.
2. **Tests here.** Above each function a CodeLens says how many tests run it ("no test runs this" is worth knowing
   too). Click it, or put the cursor in a function (or select lines) and press `Ctrl+Alt+T` / right-click *TestLens:
   Tests that run this code*. A line's hover says how many tests run that line.
3. **Pick one.** In the list (the tests running the most of the code first, failing ones first among equals):
   - `Enter` traces it (4).
   - The debug button sets a breakpoint on the first line of the code that test runs, starts the test under the
     debugger, and removes the breakpoint when the session ends (one of yours on that line is left alone).
     For a whole function, the breakpoint is its first statement (past decorators, the signature and the docstring),
   found in the file as it is now: every call runs it, while the def line runs when the module is imported. Then
   *Continue* (F5) goes to the next call of the function, *Step Over* (F10) to its next line, *Step Into* (F11) into
   a call on the line, *Step Out* (Shift+F11) back to its caller. The debugger's *Call Stack* is the live traceback:
   click a frame to see its caller's variables. `testlens.debug.justMyCode` (on) keeps stepping in the project's
   own code, out of libraries and pytest.
   - The play button runs it in a terminal; the file button opens the test.
4. **Trace.** *Trace all N* (or the `trace` CodeLens, or `Ctrl+Alt+Shift+T`) runs the tests recording every call of
   the code. The panel shows each test's calls; click a call or a line, and its values appear in the editor after
   the lines that set them, with the step's line highlighted. `↑`/`↓` (or `j`/`k`) in the panel walk the lines;
   hover a value in the editor for the types; `Esc` in the editor clears them. A failing test's failure text is in
   the panel too, and *Debug here* from the panel starts the debugger there.
5. **Docs.** `Ctrl+Alt+D` (or the `docs for …` link in a name's hover, or right-click *Open the documentation of
   this name*) opens the documentation page of the name under the cursor, at its anchor, for the installed version:
   beside the code in VS Code's Simple Browser (`testlens.docs.openIn`; a site that forbids being shown inside
   another page opens in the web browser). **What it calls** (the `$(call-outgoing)` icon above a function and in a
   line's hover, or right-click *What this function calls*) runs the function's tests and lists everything it called
   directly, grouped by package with its version: each with its docstring's first sentence, the lines it was called
   from, examples of its arguments and results (arguments left at their defaults left out), and a link to its docs
   (or, for the project's own, its source). It has its own panel; the trace panel is the calls of the code only.

   How a name is found: the language server says where it is defined (for `np.percentile`, numpy's stub of an
   internal module); that file's module and the enclosing class give its runtime name; the package's docs index
   (`objects.inv`, published by Sphinx sites and MkDocs ones with mkdocstrings, for numpy, pandas, scipy, the
   standard library and most others) gives the page documenting it: `numpy.percentile`, for the installed numpy's
   version. A name with no page of its own gets its class's, then its module's; a package with no docs index, a web
   search of its docs site. Where the language server cannot tell what a name is (an untyped variable's method),
   the latest trace of the code around it can: it recorded what was called on that line.
6. **Type hints.** The `types` CodeLens above a function (or *Propose type hints for this function / this file*)
   runs the tests that reach it, recording only the types of each call's arguments and of what it returned or
   yielded, and proposes an annotation for every parameter and result left unannotated. They appear in the editor
   as inlay hints: hover one for what it was made from ("seen in 6 calls over 6 tests: list[int] ×4, list[float]
   ×1"), double-click it to insert it (with any import it needs); the others move along. *Review all…* (in the
   message, or *Review the proposed type hints*) opens VS Code's refactor preview with each annotation to keep or
   drop. Parameters the tests never passed, and ones seen as more than four different types, get no proposal (the
   log says which and why).

   How observed types become one: `int` with `float` is `float` (and `bool` with `int`, `int`); containers join
   their elements' types (`list[int]` with `list[float]` is `list[float]`; an empty list says nothing about its
   elements); classes join to their nearest common base (`numpy.float64` with `float` is `float`); `None` with `X`
   is `X | None`, as is a parameter defaulting to `None`; a generator returns `Iterator[what it yielded]`. Names are
   written as the file imports them (`np.ndarray` after `import numpy as np`), a class not imported yet gets
   `from module import Name`, and `X | Y` is used on Python 3.10 or later (or with `from __future__ import
   annotations`), `Optional`/`Union` before. The proposals are as good as the tests: a type no test passes is not
   in them.
7. **Examples.** A test marked `@pytest.mark.example` is an example: a test written to show a reader how the code
   works (see [Examples](#examples)). Doctests count too (`testlens.examples.doctests`). Examples come first
   wherever tests are listed. The CodeLens counts them ("2 examples · 6 tests"), the picker has *Trace the
   examples*, and a line's hover says how many of its tests are examples.

   **Outcomes.** Above a function with tests, a second CodeLens says how many of its outcomes have an example
   ("2 of 5 outcomes have an example"). Click it, or right-click *Outcomes of this function*, for the list. An
   outcome is one way a call can end: a `return`, a `raise`, an `except` clause, or the end of the function. A
   branch is an outcome too when it does something of its own, such as an `if` that sets a value and goes on. A
   branch that leads to a `return` is not listed separately, because the `return` already shows it. Each outcome
   has an icon:
   - `$(lightbulb)`: at least one example reaches it.
   - `$(beaker)`: only other tests reach it. One of them may be worth rewriting as an example.
   - `$(circle-slash)`: no test reaches it.

   Moving through the list marks each outcome's line in the editor. Enter traces the examples that reach the
   outcome, or its other tests if it has no example. The list needs the file as it was indexed. After you edit
   the file, reindex it first.

## Tours

A tour is an example test that says, step by step, what the code it runs is doing. You read it beside the code
while the debugger stops at each step:

```python
@pytest.mark.example
def test_zscore_tour(tour):
    tour.intro("normalize puts values on a common scale. With method='zscore', each value becomes its distance "
               "from the mean, in units of the spread.")
    tour.when("calc.stats.normalize", sets="m", show=["m"], say="The mean is {m}.")
    tour.when("calc.stats.normalize", sets="sd", show=["sd"],
              say="The spread is {sd:.3f}. The next line divides each distance by it.")
    tour.when("calc.stats.normalize", returns=True, show=["returned"], say="It returns {returned}.")
    out = normalize([1.0, 2.0, 3.0], method="zscore")
    assert out[1] == 0.0
```

Each step names a function (a dotted name, or the function itself) and one event in it:

| event | the tour stops | the narration can use |
|---|---|---|
| `sets="x"` | on the line after the one that set `x` | the function's variables |
| `starts=True` | on the function's first line | its arguments |
| `returns=True` | in the caller, just after the call | `{returned}` |
| `raises=SomeError` | where the exception is caught | `{raised}`; the view says where it was raised |

`nth=3` waits for the third time. `say` is a `str.format` template over the values at that moment (`{sd:.3f}`,
`{x.shape}`), and `show` lists values to show in a table. Steps happen in the order they are written.

**Start tour** (a CodeLens above each test that takes the `tour` fixture, or the play button in the test picker)
runs the test under the debugger and opens a **Tour** panel: an editor tab beside the code, so that the Run and
Debug view, the Debug Console and the code stay open with it. At each step the panel shows its narration and values
(its tab says which step), and the Debug Console is a REPL at that moment, so you can look further. **Next**
continues to the next step. Your own breakpoints still stop: the panel then says where you are and which step is
next. Stepping by hand works too, and a
step you step onto is shown as that step. A tour cannot go back.

**Pictures.** A step can show a diagram, a chart of the program's values, or a figure, all written compactly in
forms language models write well:

```python
from testlens_tour import chart

tour.diagram("flow", """
flowchart LR
  levels[pooled levels] --> scores[each gap's score] --> breaks[breaks] --> windows[windows]
""")
tour.when(windows.find_breaks, sets="score", at="flow:scores",              # the diagram, with this node lit up
          chart=chart.bars(y="score", rule="delta"), say=...)              # a chart of the values at that moment
tour.record(windows.pick_breaks, "taken", at="flow:breaks",                 # an animation: the chart at every change
            chart=chart.points(x="mid", y="score[candidates]", marks="taken"), say=...)
tour.when(windows.adaptive_windows, returns=True, plot=draw_tiles, say=...) # a matplotlib figure: draw_tiles(v) uses v.pos ...
```

- **Diagrams** are [Mermaid](https://mermaid.js.org): `tour.diagram(name, text)`, and `at="name:node"` on a step
  lights that node up, so the diagram follows the tour. A flowchart's nodes are checked: naming one it does not have
  fails the test.
- **Charts** are [Vega-Lite](https://vega.github.io/vega-lite/), drawn from the values at the step's moment. A field
  is a Python expression over the function's variables (`"m / n"`, `"pos[breaks]"`,
  `"[len(v) for v in out.values()]"`, `returned`). The shortcuts `chart.bars`, `chart.line`, `chart.points`,
  `chart.track` (values along a genome, or one coloured strip) and `chart.heatmap` take `marks=` (red vertical lines
  at these x values), `rule=` (a dashed horizontal line) and `title=`. `chart.vega(spec, **columns)` takes any
  Vega-Lite spec, with rows made from the columns given. A field naming a variable the function does not have fails
  the test when the step is declared; one that cannot be computed at the moment fails it when it happens.
- **Recordings** (`tour.record(function, "variable", chart=...)`) keep the chart's values every time the variable
  changes in a call (without stopping), and happen when the call returns. The panel plays them, with a frame slider:
  a greedy loop choosing, a fit converging, a table filling.
- **Figures**: `plot=f`, where `f(v)` draws with matplotlib from the values (`v.name`) and returns the figure. It
  runs in the test's process, on the real objects, at the step's moment. Without matplotlib installed, the figure is
  left out and the tour goes on.

The panel draws them with Mermaid and Vega-Lite bundled in the extension (`media/vendor`), so it needs no network.
Each has **Copy** (a PNG image on the clipboard; where the panel is not allowed to copy images, the SVG's text
instead), **Save SVG…** and **Save PNG…** (twice its size on screen), named after the test, the step and the visual.
They are drawn light, on white, whatever the editor's theme, to read well in a document or a slide; a recording is
saved at the frame shown.

A step that returns (`returns=True`, or a recording) stops on the caller's next line, so put the call before
another line of the test (an assert): a call on the test's last line has no line after it to stop on, and the
panel says so.

**Tours do not go stale quietly.** Under plain pytest, a step that never happens fails the test ("the tour is out of
date: step 3 never happened"). So does a step whose function does not exist or never sets the variable it names.
That keeps the narration honest in a way comments are not.

Setting up a project:

```
pip install -e /path/to/testlens/python     # the testlens_tour package: the tour fixture
```

and in the project's top-level `conftest.py`:

```python
pytest_plugins = ["testlens_tour"]
```

TestLens loads the plugin in its own runs anyway. Stopping at steps needs Python 3.12 or later (it uses
`sys.monitoring` beside the debugger's own), and VS Code's Python Debugger (debugpy). On older Pythons a tour still
runs as a test, with only the checks of its functions and variables.

How the stops work: the tour watches the next step's event with its own `sys.monitoring` tool, in that function
only. When the step happens, it writes its state (for the view), then asks debugpy to stop in that frame. Python
calls the monitoring tools from the highest id down, so the watcher runs before the debugger. A stop is asked for
when the debugger's next event in that frame is the right line: at the next line if the debugger already listens to
that function's lines, or as the line that sets the value starts if not. The debugger holds one stop at a time, so a
step whose moment comes while the stop before it is still ahead (a step inside a function called from the line that
sets the next step's variable) asks once that stop is past. `TESTLENS_TOUR_DEBUG=/path/to/log` in the launch
environment logs each ask, for when a tour stops in the wrong place. The stop goes through a private function of
debugpy (`_settrace` with `stop_at_frame`, what `debugpy.breakpoint()` uses), so a debugpy that changes it makes
the view say that the tour cannot stop, rather than failing the test.

## Examples

Most tests are written to catch regressions. An example is written to explain: a reader traces it to see how the
code works. So a good example looks different from a good regression test.

- **One behavior per example, named for it.** Name it `test_normalize_rejects_an_unknown_method`, not
  `test_normalize_3`.
- **Small, readable inputs.** Use a few values chosen by hand, so that each value fits on a line in the trace.
- **One example for each outcome.** Together, a function's examples tour what it can do: its usual path, each
  branch, and each error it raises. The outcomes list shows which of these still lack an example.
- **Still asserted.** The assertion keeps the example true as the code changes.

Mark an example with `@pytest.mark.example`. To mark every test in a module, set `pytestmark = pytest.mark.example`
at its top. Register the marker in the project's pytest configuration, so that `--strict-markers` accepts it:

```ini
[pytest]
markers =
    example: an illustrative test, written to show a reader how the code works
```

(TestLens registers it for its own runs too.)

Code is easier to show by example when:

- **Its functions are pure, with explicit inputs.** An example cannot show a global, a setting read deep inside or
  the clock, because they never appear in the arguments.
- **Its functions are small, and each branch is a named step.** Each example then follows one clear path, and its
  trace stays short.
- **Its inputs are cheap to build.** Small constructors or factories work better than a chain of fixtures. When an
  example needs 40 lines of setup, the setup is what the reader learns.
- **Its values print well.** The trace shows values by their `repr`, so a good `__repr__` on the main types helps.
- **It is deterministic.** Seeds are passed in, and nothing depends on order.

## Python

Needs, in the environment that runs the tests: `pytest`, and `coverage` for indexing (`pip install pytest coverage`).
The interpreter is, in this order: `testlens.python.interpreter`; the environment the Python Environments extension
has for the folder (the one in the status bar, when that extension is installed); the interpreter selected in the
Python extension; `.venv/bin/python` in the folder; `python3`. A conda environment given by its folder runs the
`python` in it. The log (*TestLens: Show the log*) says which interpreter it chose and where from. The project's pytest configuration applies; TestLens turns off pytest-cov and xdist
for its runs (their own options, so `addopts` that turn them on still parse). Doctests count as tests if pytest
collects them (`--doctest-modules` in the project's configuration or in `testlens.python.pytestArgs`).

Tracing uses `sys.settrace`, so it slows only the traced tests. Values are `repr`s, shortened; an object without a
`repr` of its own is shown by its attributes; a type is given with a container's element types (`list[float]`,
`dict[str, list]`) and an array's shape and dtype, since the code being read is often untyped. Limits per test:
`testlens.trace.maxCalls` calls, `testlens.trace.maxSteps` lines per call.

## Settings

| setting | default | |
|---|---|---|
| `testlens.codeLens` | true | the counts above functions |
| `testlens.hover` | true | the count in a line's hover |
| `testlens.indexDir` | "" | where test indexes are kept; empty: `~/.cache/testlens/indexes`, shared by your VS Codes on the machine |
| `testlens.examples.doctests` | true | doctests count as examples |
| `testlens.examples.outcomes` | true | the outcomes CodeLens above functions with tests |
| `testlens.trace.maxTests` | 25 | tests traced by *trace all* |
| `testlens.trace.maxCalls` | 20 | calls recorded per test |
| `testlens.trace.maxSteps` | 300 | lines recorded per call |
| `testlens.python.interpreter` | "" | the Python running the tests |
| `testlens.python.pytestArgs` | [] | more pytest arguments, for every run |
| `testlens.python.cwd` | "" | where indexing starts pytest, relative to the workspace folder |
| `testlens.docs.openIn` | beside | `beside` (Simple Browser) or `browser` |
| `testlens.docs.hoverLink` | true | the `docs for …` link in hovers |
| `testlens.docs.sites` | {} | docs sites to try first, by top-level module: `{"mypkg": "https://mypkg.readthedocs.io/en/{version}/"}` |
| `testlens.docs.cacheDays` | 30 | how long a site's docs index is kept |
| `testlens.types.maxTests` | 200 | tests run to observe a function's or a file's types |

Docs indexes are fetched once per site and kept in VS Code's storage for the extension. The sites tried for a
package: `testlens.docs.sites`, a built-in table of the big scientific libraries (versioned URLs first), the
documentation URLs in the package's metadata, then Read the Docs' usual addresses. If `Ctrl+Alt+D` is taken by
your window manager, rebind *TestLens: Open the documentation of this name*.

## Other languages

The core (`src/extension.js`, `src/core/`) knows no language. An adapter (`src/adapters/`, registered in
`src/adapters/index.js`) serves some VS Code language ids and provides:

```
index({folder, out, log, token, select?})           run every test; write the index to `out`. With `select`
                                                    ({tests, known, since}): run those tests, ones not in `known`
                                                    and ones in files modified after `since`, collect all, and add
                                                    "partial": true, "ran", "collected", "broken" (files that failed
                                                    to collect) to the index written
trace({folder, index, file, start, end, tests, limits: {maxCalls, maxSteps}, out, log, token})
                                                    run `tests`; write the trace to `out`
runInTerminal({folder, index, tests})               run them where the output can be read
debugConfig({folder, index, tests})                 a launch configuration debugging them
locate(index, testId) -> {file, line} | null        where a test is defined

and, for documentation:
docsDomain                                          the Sphinx domain of its names ("py")
docsInfo(folder, topModules) -> {runtime, modules: {name: {stdlib} | {dist, version, urls}}}
docSites(top, info, runtime) -> [base URLs]         where its docs may be, versioned first
moduleOf(file, roots) -> {module, project} | null   the module a definition's file is
publicModule(module) -> module                      (optional) the name a module is documented under

and, for type hints (optional):
trace({..., mode: "types"})                         the trace with "functions" (below) instead of the tests' calls
proposeTypes({folder, index, file, text, functions, runtime, log})
                                                    -> {proposals: [{func, kind: "param" | "return", name, annotation,
                                                        edit: {line, col, endLine, endCol, text} (0-based),
                                                        hint: {line, col}, imports, seen, observed}],
                                                        skipped: [{func, name, why}], importLine}
keywords                                            (optional) words with no docs link in the hover

and, for outcomes (optional):
outcomes({folder, file, text, log})                 -> {functions: [{name, def, start, end, outcomes: [{kind: "exit" |
                                                        "handler" | "branch", line, to (a branch's), label, code}]}],
                                                        error?}: an exit or handler is reached by the tests running
                                                        its line, a branch by those that took the arc line>to
```

The function ranges come from the language's document symbols, the breakpoints and the editor from VS Code, so an
adapter only runs tests. The two files it writes:

**Index**

```
{"version": 1, "adapter", "root": the project, "rundir": where tests are run from, "created": unix seconds, "exit",
 "branches": true if it has arcs,
 "tests": [{"id", "outcome": "passed" | "failed" | "skipped", "duration": seconds, "example"?: true, "doctest"?: true}],
 "files": {absolute real path: {"sha1": of the file when indexed, "lines": {"12": [test index, ...]},
                                "arcs": {"12>14": [test index, ...]}}}}
```

`arcs` are the ways out of lines that have more than one (branches), with the tests that took each. A negative
target leaves the function. An index without them still works: only the branch outcomes are missing.

Any per-test line coverage gives this: coverage.py's contexts (Python), `c8`/V8 coverage per test (JavaScript),
`go test -coverprofile` per test, `cargo llvm-cov` per test (Rust), JaCoCo per test (Java).

**Trace**

```
{"version": 1, "language", "runtime", "file", "start", "end" (1-based, inclusive), "exit",
 "tests": [{"id", "outcome", "duration", "error": failure text | null, "more_calls",
            "calls": [{"func", "file", "line": the def line, "args": {name: [type, repr]},
                       "stack": [{"file", "line", "func"}]  (outermost first: the test, ..., the caller),
                       "steps": [{"line", "set": {name: [type, repr]}, "raised": [type, repr]?}],
                       "truncated", "returned": [type, repr] | null, "raised": [type, repr] | null,
                       "yielded": [[type, repr]]}],
            "uses": [{"module", "qualname", "kind": "python" | "builtin", "project", "file", "line", "doc",
                      "receiver", "count", "lines", "examples": [{"args", "returned", "raised", "defaults"}]}]}]}
```

A "types" trace has, instead of the tests' calls, `"functions": [{"func", "name", "line", "calls", "tests",
"names", "kinds", "params": {name: [[type tree, count]]}, "returns": [[type tree, count]], "yields", "raised"}]`;
a type tree is `{"k": "cls", "m": module, "n": qualified name, "mro": ["module:Base", ...]}`, `{"k": "none"}`,
`{"k": "list" | "set" | "frozenset" | "dict" | "tuple", "a": [element trees]}`, `{"k": "union", "a": [...]}`,
`{"k": "callable" | "iterator"}` or `{"k": "type", "a": [class]}`.

A test's uses are what the code in the range called directly: functions of its own project, of libraries, of the
standard library, and builtins (compiled functions, known by name only).

A step is a line that ran in the range, with the variables it changed: its effect. Where a language has no cheap
tracing hook, an adapter can drive its debugger (DAP) instead: break on each line of the range, read the locals,
step.

## Installing

`./install.sh` links this folder into the extensions folder(s) of the user running it; restart VS Code (or *Developer:
Reload Window*). Nothing is built: VS Code reads `src/` as it is.

**VS Code in a browser** (a phone's included), through a Remote Tunnel to this machine: the browser only draws the
editor, and extensions run on the machine, in the VS Code server of the user who started the tunnel (`code tunnel`).
That user runs `./install.sh`, which links TestLens into `~/.vscode-server/extensions` too. Python, pytest,
coverage and the project's environment are the machine's, as on the desktop; the Python and Python Debugger
extensions must be installed in the tunnel too (*Install in Tunnel* in the Extensions view). The test indexes are
shared: they are kept in `~/.cache/testlens/indexes` (`testlens.indexDir`), one per project folder, so the desktop
and the browser use the same index, and indexing in either updates both. An index an older TestLens kept in VS
Code's own storage is moved there the first time it is needed.

## Checking

```
uv venv -p 3.12 sample/.venv && VIRTUAL_ENV=sample/.venv uv pip install pytest coverage
node tools/check.js                                  # the extension, in node, with a VS Code stub, against sample/
python3 tools/check_python.py $PWD/sample/.venv/bin/python [other pythons ...]   # the Python helpers (absolute paths)
```

`sample/` is a small untyped project with parametrized tests, two examples, a doctest, a class, a generator and a
failing test, and three tours (`sample/tours`, outside its testpaths).

```
VIRTUAL_ENV=sample/.venv uv pip install debugpy
python3 tools/check_tour.py $PWD/sample/.venv/bin/python    # tours under a real debugger (Python 3.12 or later)
```
