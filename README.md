# TestLens

Which tests run the code you are reading, and that code's calls in them as worked examples: the arguments it got
(with their types), the call stack that led there, each line it ran with what that line set, and what it returned or
raised. One click from any of them to debugging that test, stopped at that code. And the documentation of what the
code uses, for the versions installed: the exact page of the name under the cursor, and in a trace, everything the
code called with each one's docs. And type hints proposed from the types the tests actually pass and get back.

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

## Python

Needs, in the environment that runs the tests: `pytest`, and `coverage` for indexing (`pip install pytest coverage`).
The interpreter is the one selected in the Python extension (else `.venv/bin/python` in the folder, else `python3`),
or `testlens.python.interpreter`. The project's pytest configuration applies; TestLens turns off pytest-cov and xdist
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
```

The function ranges come from the language's document symbols, the breakpoints and the editor from VS Code, so an
adapter only runs tests. The two files it writes:

**Index**

```
{"version": 1, "adapter", "root": the project, "rundir": where tests are run from, "created": unix seconds, "exit",
 "tests": [{"id", "outcome": "passed" | "failed" | "skipped", "duration": seconds}],
 "files": {absolute real path: {"sha1": of the file when indexed, "lines": {"12": [test index, ...]}}}}
```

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

## Checking

```
uv venv -p 3.12 sample/.venv && VIRTUAL_ENV=sample/.venv uv pip install pytest coverage
node tools/check.js                                  # the extension, in node, with a VS Code stub, against sample/
python3 tools/check_python.py sample/.venv/bin/python [other pythons ...]   # the Python helpers
```

`sample/` is a small untyped project with parametrized tests, a doctest, a class, a generator and a failing test.
