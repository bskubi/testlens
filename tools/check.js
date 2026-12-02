/* Checks of the extension, run in plain node against sample/ with the VS Code stub: every step a user takes, from
   indexing to stepping through a traced call in the editor.

     node tools/check.js            (sample/.venv must have pytest and coverage: see README.md)
*/
"use strict";
var fs = require("fs"), path = require("path"), cp = require("child_process"), os = require("os");
var ROOT = path.join(__dirname, "..");
var SAMPLE = fs.realpathSync(path.join(ROOT, "sample"));
var STATS = path.join(SAMPLE, "calc", "stats.py");
var T = "tests/test_stats.py::";

var fails = [], n = 0;
function check(cond, what) { n++; if (!cond) { fails.push(what); console.log("FAIL " + what); } }
function eq(a, b, what) { check(JSON.stringify(a) === JSON.stringify(b), what + ": " + JSON.stringify(a) + " vs " + JSON.stringify(b)); }

/* ---- the files parse; the manifest matches the code ---- */
(function walk(d) {
  fs.readdirSync(d).forEach(function (f) {
    var p = path.join(d, f);
    if (f === "node_modules" || f === "sample" || f === "vendor" || f[0] === ".") return;
    if (fs.statSync(p).isDirectory()) walk(p);
    else if (/\.js$/.test(f)) {
      try { cp.execFileSync(process.execPath, ["--check", p], { stdio: "pipe" }); n++; }
      catch (e) { check(false, "syntax error in " + path.relative(ROOT, p) + ": " + String(e.stderr).split("\n").slice(0, 4).join(" ")); }
    }
  });
})(ROOT);
var pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
var src = fs.readFileSync(path.join(ROOT, "src", "extension.js"), "utf8");
var registered = (src.match(/registerCommand\("([^"]+)"/g) || []).map(function (s) { return s.match(/"([^"]+)"/)[1]; }).sort();
eq(pkg.contributes.commands.map(function (c) { return c.command; }).sort(), registered, "manifest commands are the registered ones");
pkg.contributes.commands.forEach(function (c) { check(pkg.activationEvents.indexOf("onCommand:" + c.command) >= 0, "activation event for " + c.command); });

/* ---- the inline text of a call, without an editor ---- */
var annotations = null;

async function main() {
  var DEFS = {};
  var OPTS = { folder: SAMPLE, answers: {}, definitions: DEFS, extensions: {}, settings: {} };
  var stub = require("./vscode-stub").load(OPTS);
  var vscode = stub.vscode, rec = stub.rec;
  annotations = require("../src/core/inline").annotations;
  var storage = fs.mkdtempSync(path.join(os.tmpdir(), "testlens-check-"));
  var context = { subscriptions: [], storageUri: vscode.Uri.file(storage), globalStorageUri: vscode.Uri.file(storage) };
  OPTS.settings["testlens.indexDir"] = path.join(storage, "indexes");     /* not the real ~/.cache */
  rec.storageDir = path.join(storage, "indexes");
  storeChecks(storage);
  stub.ext.activate(context);
  var ed = stub.open(STATS, 15);                                            /* the cursor in normalize's zscore branch */
  eq(rec.context["testlens.supported"], true, "a Python file is supported");
  check(/index tests/.test(rec.status.text), "the status bar offers to index: " + rec.status.text);
  eq(await rec.lensProvider.provideCodeLenses(ed.document), [], "no CodeLens before indexing");

  /* 1. index */
  var index = await vscode.commands.executeCommand("testlens.index");
  check(index && index.tests.length === 11, "indexed the sample's 11 tests" + (index ? "" : "\n" + rec.log.text.slice(-2000)));
  if (!index) return;
  check(rec.messages.some(function (m) { return /indexed 11 tests \(1 failing\)/.test(m[1]); }), "says how many were indexed and failed");
  eq(rec.status.text, "$(beaker) 11 tests", "the status bar counts them");

  /* 2. tests here */
  var lenses = await rec.lensProvider.provideCodeLenses(ed.document);
  var titles = lenses.map(function (l) { return l.range.start.line + 1 + " " + l.command.title; });
  eq(titles.slice(0, 3), ["4 $(lightbulb) 2 examples · $(beaker) 6 tests (1 failing)", "4 $(list-tree) 2 of 5 outcomes have an example",
    "4 $(pulse) trace"], "normalize's CodeLens: its examples, and how many of its outcomes have one");
  check(titles.indexOf("33 $(beaker) 2 tests") >= 0 && titles.indexOf("41 $(beaker) 1 test") >= 0, "a method's and a generator's CodeLens: " + titles.join(" | "));
  var hover = await rec.hoverProvider.provideHover(ed.document, new vscode.Position(15, 0));
  check(hover && /2 tests run this line/.test(hover.contents.value) && hover.contents.isTrusted, "the hover of line 16");
  eq(await rec.hoverProvider.provideHover(ed.document, new vscode.Position(0, 0)), null, "no hover on a docstring's line no test runs");

  await vscode.commands.executeCommand("testlens.testsHere");               /* the cursor's function: normalize */
  var qp = rec.picks[rec.picks.length - 1];
  check(/Tests that run normalize \(stats\.py, lines 4–17\)/.test(qp.title), "the picker's title: " + qp.title);
  var tests = qp.items.filter(function (i) { return i.id; });
  eq(tests.length, 6, "the picker lists normalize's tests");
  eq(qp.items[0].label, "$(pulse) Trace all 6", "the first item traces them all");
  eq([qp.items[1].label, qp.items[1].ids], ["$(lightbulb) Trace the 2 examples", [T + "test_zscore", T + "test_unknown_method"]], "the second traces the examples");
  eq(qp.items.filter(function (i) { return i.kind === vscode.QuickPickItemKind.Separator; }).map(function (i) { return i.label; }),
    ["examples", "other tests"], "examples, then the other tests");
  check(/^\$\(error\) test_zscore_constant/.test(tests.filter(function (t) { return /constant/.test(t.id); })[0].label), "a failing test is marked");
  eq(tests.map(function (t) { return t.id.split("::")[1]; }).slice(0, 3), ["test_zscore", "test_unknown_method", "test_zscore_constant"],
    "examples first; in each part the test running most of the lines first, failing first among equals");

  /* 3. debug, run, go to */
  var constant = tests[2];
  qp.button(constant, "debug");
  await new Promise(function (r) { setTimeout(r, 20); });
  var config = rec.debug[rec.debug.length - 1];
  check(config && config.program === path.join(ROOT, "src", "adapters", "python", "run_tests.py"), "debugs through run_tests.py");
  eq(config.args.slice(0, 1), [T + "test_zscore_constant"], "debugs the chosen test");
  eq([config.cwd, config.python, config.justMyCode], [SAMPLE, path.join(SAMPLE, ".venv", "bin", "python"), true], "in the rootdir, with the project's Python, its own code only");
  var bps = vscode.debug.breakpoints;
  check(bps.length === 1 && bps[0].location.range.start.line === 4, "a breakpoint on line 5, normalize's first statement (not its def line, which runs at import)");
  stub.terminate(config);
  eq(vscode.debug.breakpoints.length, 0, "the breakpoint goes when the session ends");

  vscode.debug.addBreakpoints([new vscode.SourceBreakpoint(new vscode.Location(vscode.Uri.file(STATS), new vscode.Position(4, 0)), true)]);
  await vscode.commands.executeCommand("testlens.testsHere");
  qp = rec.picks[rec.picks.length - 1];
  qp.button(qp.items.filter(function (i) { return i.id; })[0], "debug");
  await new Promise(function (r) { setTimeout(r, 20); });
  stub.terminate(rec.debug[rec.debug.length - 1]);
  eq(vscode.debug.breakpoints.length, 1, "a breakpoint the user had is left alone");
  vscode.debug.breakpoints = [];

  await vscode.commands.executeCommand("testlens.testsHere");
  qp = rec.picks[rec.picks.length - 1];
  qp.button(qp.items.filter(function (i) { return /constant/.test(i.id || ""); })[0], "run");
  await new Promise(function (r) { setTimeout(r, 20); });
  var sent = rec.terminals[0] && rec.terminals[0].sent[0];
  check(sent && sent.indexOf("run_tests.py") >= 0 && sent.indexOf(T + "test_zscore_constant") >= 0 && sent.indexOf("cd " + SAMPLE) === 0, "runs in a terminal: " + sent);

  await vscode.commands.executeCommand("testlens.testsHere");
  qp = rec.picks[rec.picks.length - 1];
  qp.button(qp.items.filter(function (i) { return i.id === T + "test_zscore"; })[0], "goto");
  await new Promise(function (r) { setTimeout(r, 20); });
  var shown = vscode.window.visibleTextEditors.filter(function (e) { return /test_stats\.py$/.test(e.document.fileName); });
  check(shown.length === 1, "goes to the test's file");
  var doctest = rec.ext = require("../src/adapters/python/adapter").locate(index, "calc/stats.py::calc.stats.mean");
  eq(doctest, { file: STATS, line: 20 }, "a doctest is found at its function");

  /* 4. trace all of normalize's tests */
  ed = stub.open(STATS, 15);
  await vscode.commands.executeCommand("testlens.testsHere");
  qp = rec.picks[rec.picks.length - 1];
  qp.accept(qp.items[0]);
  for (var w = 0; w < 200 && !rec.panels.length; w++) await new Promise(function (r) { setTimeout(r, 50); });
  var panel = rec.panels[0];
  check(!!panel, "tracing opens the panel" + (panel ? "" : "\n" + rec.log.text.slice(-3000)));
  if (!panel) return;
  var data = JSON.parse(panel.webview.html.match(/var DATA = (.*?);\(function/)[1]);
  eq(data.trace.tests.length, 6, "all six tests traced");
  check(!data.meta.uses && panel.webview.html.indexOf("What it calls") < 0, "the trace panel is the calls of the code only");
  check(titles.some(function (s) { return s === "4 $(call-outgoing)"; }), "a discrete what-it-calls icon above the function");
  if (process.env.TESTLENS_PREVIEW) fs.writeFileSync(process.env.TESTLENS_PREVIEW, panel.webview.html);
  var z = data.trace.tests.filter(function (t) { return t.id === T + "test_zscore"; })[0];
  eq(z.calls[0].args.values, ["list[float]", "[1.0, 2.0, 3.0]"], "a call's arguments, typed");
  eq(data.meta.source["14"], "        m = mean(values)", "the panel has the lines' source");
  check(panel.webview.html.indexOf("Content-Security-Policy") > 0, "the panel has a content security policy");

  /* the panel's choice shown in the editor */
  var zi = data.trace.tests.indexOf(data.trace.tests.filter(function (t) { return t.id === T + "test_zscore"; })[0]);
  panel.post({ cmd: "inline", test: zi, call: 0, step: 3 });
  await new Promise(function (r) { setTimeout(r, 20); });
  var e = vscode.window.visibleTextEditors.filter(function (x) { return x.document.fileName === STATS; })[0];
  var after = Object.keys(e.decorations).map(function (k) { return e.decorations[k]; }).filter(function (l) { return l.length && l[0].renderOptions; })[0];
  var text = after.map(function (d) { return d.range.start.line + 1 + ": " + d.renderOptions.after.contentText; });
  eq(text, ["4: called with values = [1.0, 2.0, 3.0], method = 'zscore'", "5: ", "7: ", "13: ", "14: m = 2.0"].filter(function (s) { return !/: $/.test(s); }),
    "step 4 of the call: its arguments and what line 14 set");
  eq(rec.context["testlens.inlineShown"], true, "Esc can clear them");
  var current = Object.keys(e.decorations).map(function (k) { return e.decorations[k]; }).filter(function (l) { return l.length === 1 && !l[0].renderOptions; })[0];
  check(current && current[0].range.start.line === 13, "the step's line is highlighted");
  panel.post({ cmd: "inline", test: zi, call: 0, step: z.calls[0].steps.length - 1 });
  await new Promise(function (r) { setTimeout(r, 20); });
  after = Object.keys(e.decorations).map(function (k) { return e.decorations[k]; }).filter(function (l) { return l.length && l[0].renderOptions; })[0];
  var last = after[after.length - 1].renderOptions.after.contentText;
  check(/×4/.test(last) && /→ returns \[-1\.22/.test(last), "the whole call: a line's runs counted, the return value at the end: " + last);
  stub.edit(e.document);
  eq(Object.keys(e.decorations).every(function (k) { return !e.decorations[k].length; }), true, "editing the file clears them");

  /* a failing call, from the hover's command */
  ed = stub.open(STATS, 16);
  stub.select(ed, 16, 16);
  await vscode.commands.executeCommand("testlens.traceHere", { uri: ed.document.uri.toString(), start: 16, end: 16 }, [T + "test_zscore_constant"]);
  data = JSON.parse(rec.panels[0].webview.html.match(/var DATA = (.*?);\(function/)[1]);
  var bad = data.trace.tests[0];
  check(bad.outcome === "failed" && /ZeroDivisionError/.test(bad.error) && bad.calls[0].raised[0] === "ZeroDivisionError", "a failing test's error and its call's exception");
  var a = annotations(bad.calls[0], bad.calls[0].steps.length - 1);
  check(/✖ raises/.test(a[a.length - 1].text) && /\*\*Raises\*\* `ZeroDivisionError`/.test(a[a.length - 1].hover), "the exception shown on the raising line: " + JSON.stringify(a[a.length - 1]));
  check(/\| `values` \| `list\[int\]` \|/.test(a[0].hover), "the hover has the arguments' types");

  await docsChecks(stub, DEFS);
  await typesChecks(stub);
  await outcomesChecks(stub);
  await reindexChecks(stub);
  await tourChecks(stub);
  await interpreterChecks(stub, OPTS);
}

/* ---- tours: Start tour, the launch, and the Tour panel following the debug session ---- */
async function tourChecks(stub) {
  var vscode = stub.vscode, rec = stub.rec;
  var TOURS = path.join(SAMPLE, "tours", "test_tours.py");
  var d = stub.doc(TOURS);
  d.setText(fs.readFileSync(TOURS, "utf8"));
  var lenses = (await rec.lensProvider.provideCodeLenses(d)).filter(function (l) { return l.command.command === "testlens.startTour"; });
  eq(lenses.map(function (l) { return [l.range.start.line + 1, l.command.title, l.command.arguments[0].test]; }), [
    [10, "$(play-circle) Start tour", "tours/test_tours.py::test_zscore_tour"],
    [25, "$(play-circle) Start tour", "tours/test_tours.py::test_unknown_method_tour"],
    [32, "$(play-circle) Start tour", "tours/test_tours.py::test_running_totals_tour"],
    [39, "$(play-circle) Start tour", "tours/test_tours.py::test_mean_inside_normalize_tour"],
    [61, "$(play-circle) Start tour", "tours/test_tours.py::test_zscore_in_pictures_tour"],
    [77, "$(play-circle) Start tour", "tours/test_tours.py::test_binning_recorded_tour"]], "Start tour above each test taking the tour fixture (not above draw_spread, a helper)");
  var stats = (await rec.lensProvider.provideCodeLenses(stub.doc(STATS))).filter(function (l) { return l.command.command === "testlens.startTour"; });
  eq(stats.length, 0, "not above other functions");

  stub.open(TOURS, 10);
  var T = "tours/test_tours.py::test_zscore_tour";
  var config = await vscode.commands.executeCommand("testlens.startTour", { test: T });
  var state = config.env.TESTLENS_TOUR_STATE;
  eq([config.name, config.args[0], config.env.TESTLENS_TOUR_TEST, config.rules, path.basename(config.program)],
    ["TestLens tour: " + T, T, T, [{ module: "testlens_tour", include: false }], "run_tests.py"],
    "the tour runs the test under the debugger, telling the plugin where to write its state; the tour's own code is not stepped into");
  var v = rec.panels.filter(function (p) { return p.id === "testlens.tour"; }).pop();
  check(!!v, "a Tour panel opens");
  eq([v.shown.viewColumn, v.shown.preserveFocus, v.options.enableScripts, v.options.retainContextWhenHidden],
    [vscode.ViewColumn.Beside, true, true, true], "beside the code, leaving the focus there (the Run and Debug view and the Debug Console stay open)");
  check(/No tour is running/.test(v.webview.html), "with the tour page");
  function last() { return v.posted[v.posted.length - 1]; }
  eq(last().status, "starting", "starting");

  var steps = [{ n: 1, describe: "when calc.stats.normalize is called", file: STATS, line: 4 },
               { n: 2, describe: "when calc.stats.normalize sets m", file: STATS, line: 4 },
               { n: 3, describe: "when calc.stats.normalize sets sd", file: STATS, line: 4 }];
  function write(reached, done, missed) {
    fs.writeFileSync(state, JSON.stringify({ version: 1, test: T, seq: 1, intro: "normalize puts values on a common scale.", steps: steps,
      reached: reached, done: !!done, missed: missed || [], problems: [] }));
  }
  var r1 = { step: 1, say: "normalize is called with [1.0, 2.0, 3.0].", where: { file: STATS, line: 5, func: "normalize" },
    values: [["values", "list", "[1.0, 2.0, 3.0]"]] };
  write([r1]);
  stub.dap({ type: "event", event: "stopped", body: { reason: "breakpoint", threadId: 7 } });
  var m = last();
  eq(v.title, "Tour: step 1", "the tab says the step");
  eq([m.status, m.at, m.next, m.intro, m.steps[0].reached.say, m.steps[0].reached.values[0][2]],
    ["paused", 1, 2, "normalize puts values on a common scale.", "normalize is called with [1.0, 2.0, 3.0].", "[1.0, 2.0, 3.0]"],
    "stopped at step 1: its narration and values, step 2 next");
  v.post({ cmd: "next" });
  var session = rec.sessions[rec.sessions.length - 1].session;
  eq(session.requests[session.requests.length - 1], ["continue", { threadId: 7 }], "Next continues the stopped thread");
  stub.dap({ type: "event", event: "continued", body: { threadId: 7 } });
  eq([last().status, last().at], ["running", null], "running to the next step");

  stub.dap({ type: "event", event: "stopped", body: { reason: "breakpoint", threadId: 7 } });
  stub.dap({ type: "response", command: "stackTrace", success: true, body: { stackFrames: [{ name: "normalize", line: 14, source: { path: STATS } }] } });
  m = last();
  eq([m.status, m.at, m.next, m.pausedAt && m.pausedAt.line], ["paused", null, 2, 14], "a stop with no new step: the user's breakpoint, where it is, and the step next");

  var r2 = { step: 2, say: "The mean is 2.0.", where: { file: STATS, line: 15, func: "normalize" }, values: [] };
  write([r1, r2]);
  stub.dap({ type: "event", event: "continued", body: {} });
  stub.dap({ type: "event", event: "stopped", body: { reason: "breakpoint", threadId: 7 } });
  eq([last().at, last().next], [2, 3], "step 2");

  write([r1, r2], true, [3]);
  stub.dap({ type: "event", event: "terminated" });
  m = last();
  eq([m.status, m.done, m.missed, v.title], ["finished", true, [3], "Tour (ended)"], "the test ended with step 3 never reached: the tour is out of date");
  var view = fs.readFileSync(path.join(ROOT, "media", "tour-panel.js"), "utf8");
  check(/never happened"\}: the tour is out of date/.test(view) && /all \$\{total\} steps happened/.test(view), "the panel says either");
  ["mermaid.min.js", "vega.min.js", "vega-lite.min.js", "vega-embed.min.js", "tour-panel.js", "tour-panel.css"].forEach(function (f) {
    check(v.webview.html.indexOf("webview:" + path.join(ROOT, "media", f.indexOf(".min.") > 0 ? "vendor/" + f : f)) >= 0, "the page loads " + f + " from the extension");
  });
  eq(v.options.localResourceRoots.map(function (u) { return u.fsPath; }), [path.join(ROOT, "media")], "and may load nothing else");

  /* a visual saved from the panel: where the user chooses (by default the workspace folder), as text or bytes */
  var saveDir = fs.mkdtempSync(path.join(os.tmpdir(), "testlens-save-"));
  rec.saveAnswer = path.join(saveDir, "flow.svg");
  v.post({ cmd: "save", name: "test_zscore_tour-step2-flow.svg", data: "<svg xmlns='http://www.w3.org/2000/svg'/>", encoding: "utf8" });
  await new Promise(function (r) { setTimeout(r, 20); });
  var dlg = rec.saveDialogs[rec.saveDialogs.length - 1];
  eq([dlg.defaultUri.fsPath, Object.keys(dlg.filters)], [path.join(SAMPLE, "test_zscore_tour-step2-flow.svg"), ["SVG image"]], "Save offers the workspace folder, named after the test, step and diagram");
  eq(fs.readFileSync(rec.saveAnswer, "utf8"), "<svg xmlns='http://www.w3.org/2000/svg'/>", "and writes the SVG there");
  rec.saveAnswer = path.join(saveDir, "chart.png");
  v.post({ cmd: "save", name: "x-step3-chart.png", data: Buffer.from([137, 80, 78, 71]).toString("base64"), encoding: "base64" });
  await new Promise(function (r) { setTimeout(r, 20); });
  eq(Array.from(fs.readFileSync(rec.saveAnswer)), [137, 80, 78, 71], "a PNG is written as bytes");
  v.post({ cmd: "copyText", text: "<svg/>", what: "the SVG of x" });
  eq(rec.clipboard, "<svg/>", "Copy, where the panel cannot copy an image, puts the SVG's text on the clipboard");
  fs.rmdirSync(saveDir, { recursive: true });

  /* a second tour replaces the first; Stop the tour stops its session */
  var panels = rec.panels.length;
  config = await vscode.commands.executeCommand("testlens.startTour", { test: "tours/test_tours.py::test_unknown_method_tour" });
  eq([rec.panels.length, v.revealed > 0], [panels, true], "a second tour reuses the panel, bringing it forward");
  await vscode.commands.executeCommand("testlens.tourStop");
  eq(rec.stoppedSessions.length, 2, "starting a tour stops the one before; Stop the tour stops its debug session");
  eq(last().status, "finished", "and the view says it ended");
}

/* ---- where indexes are kept: one folder for every VS Code of the user (desktop, and a tunnel's server) ---- */
function storeChecks(tmp) {
  var store = require("../src/core/store");
  eq([store.indexDir("", {}, "/home/u"), store.indexDir("", { XDG_CACHE_HOME: "/c" }, "/home/u"), store.indexDir("~/ix", {}, "/home/u")],
    ["/home/u/.cache/testlens/indexes", "/c/testlens/indexes", "/home/u/ix"], "indexes in the user's cache folder, or the setting's (~ expanded)");
  var shared = path.join(tmp, "shared"), own = path.join(tmp, "own-desktop");
  fs.mkdirSync(own, { recursive: true });
  var old = new store.Store(own);                                        /* an index kept the old way, before */
  fs.writeFileSync(old.path(SAMPLE, "python"), JSON.stringify({ version: 1, tests: [{ id: "t" }], files: {} }));
  var desktop = new store.Store(shared, own), tunnel = new store.Store(shared, path.join(tmp, "own-tunnel"));
  eq(desktop.get(SAMPLE, "python").tests[0].id, "t", "an index kept the old way is moved to the shared folder, not made again");
  eq(tunnel.get(SAMPLE, "python").tests[0].id, "t", "and the tunnel's VS Code finds it there");
  var later = { version: 1, tests: [{ id: "t" }, { id: "u" }], files: {} };
  tunnel.save(SAMPLE, "python", later);
  eq(desktop.get(SAMPLE, "python").tests.length, 2, "indexing in one updates the other");
}

/* ---- which Python runs the tests ---- */
async function interpreterChecks(stub, OPTS) {
  var vscode = stub.vscode, rec = stub.rec;
  var adapter = require("../src/adapters/python/adapter");
  var folder = vscode.workspace.workspaceFolders[0];
  var envs = fs.mkdtempSync(path.join(os.tmpdir(), "testlens-envs-"));
  function env(name) {                                                 /* a conda-like environment: a folder with bin/python */
    var dir = path.join(envs, name);
    fs.mkdirSync(path.join(dir, "bin"), { recursive: true });
    fs.writeFileSync(path.join(dir, "bin", "python"), "");
    return dir;
  }
  var mc = env("template-mc"), base = env("base");
  function said() { var m = rec.log.text.match(/interpreter: [^\n]*/g); return m[m.length - 1]; }
  try {
    OPTS.extensions["ms-python.vscode-python-envs"] = { getEnvironment: function () {
      return Promise.resolve({ displayName: "template-mc", environmentPath: vscode.Uri.file(mc), execInfo: { run: { executable: "conda" } } });
    } };
    OPTS.extensions["ms-python.python"] = { environments: {
      getActiveEnvironmentPath: function () { return { id: "base", path: path.join(base, "bin", "python") }; },
      resolveEnvironment: function () { return Promise.resolve({ executable: { uri: vscode.Uri.file(path.join(base, "bin", "python")) } }); }
    } };
    eq(await adapter.interpreter(folder), path.join(mc, "bin", "python"),
      "the Python Environments extension's environment first (the status bar's), its folder's python when it is run through conda");
    check(/template-mc.*from the Python Environments extension \(template-mc\)/.test(said()), "the log says which and where from: " + said());

    delete OPTS.extensions["ms-python.vscode-python-envs"];
    OPTS.extensions["ms-python.python"] = { environments: {
      getActiveEnvironmentPath: function () { return { id: "template-mc", path: mc }; },              /* the folder, not its python */
      resolveEnvironment: function () { return Promise.resolve({ executable: { uri: undefined, sysPrefix: mc } }); }
    }, settings: { getExecutionDetails: function () { return { execCommand: [path.join(base, "bin", "python")] }; } } };
    eq(await adapter.interpreter(folder), path.join(mc, "bin", "python"),
      "the Python extension's selection given by its folder: the python in it, not the execution details' base");

    OPTS.extensions["ms-python.python"].environments.resolveEnvironment = function () {
      return Promise.resolve({ executable: { uri: vscode.Uri.file(path.join(mc, "bin", "python")) } });
    };
    OPTS.extensions["ms-python.python"].environments.getActiveEnvironmentPath = function () { return { id: "template-mc" }; };
    eq(await adapter.interpreter(folder), path.join(mc, "bin", "python"), "resolved to its executable");

    OPTS.settings["testlens.python.interpreter"] = "/usr/bin/python3";
    eq(await adapter.interpreter(folder), "/usr/bin/python3", "the setting wins");
    check(/from the setting testlens\.python\.interpreter/.test(said()), "and the log says so");
    var index = await vscode.commands.executeCommand("testlens.index");
    var err = rec.messages[rec.messages.length - 1];
    check(index === null && err[0] === "error" && /pytest or coverage is not installed for \/usr\/bin\/python3 \(from the setting/.test(err[1]),
      "an interpreter without pytest: the error names it, and where it came from: " + err[1]);

    delete OPTS.settings["testlens.python.interpreter"];
    OPTS.extensions = {};
    eq(await adapter.interpreter(folder), path.join(SAMPLE, ".venv", "bin", "python"), "with no extension, the folder's .venv");
  } finally {
    OPTS.extensions = {};
    delete OPTS.settings["testlens.python.interpreter"];
    fs.rmdirSync(envs, { recursive: true });
  }
}

/* ---- 7. examples: the outcomes of a function, and the examples that reach each ---- */
async function outcomesChecks(stub) {
  var vscode = stub.vscode, rec = stub.rec;
  stub.doc(STATS).setText(fs.readFileSync(STATS, "utf8"));                /* the types checks left hints in it */
  var ed = stub.open(STATS, 15);
  var hover = await rec.hoverProvider.provideHover(ed.document, new vscode.Position(16, 0));
  check(hover && /1 test runs this line \(an example\)/.test(hover.contents.value), "a line's hover says its test is an example: " + (hover && hover.contents.value));
  hover = await rec.hoverProvider.provideHover(ed.document, new vscode.Position(15, 0));
  check(hover && /2 tests run this line \(1 is an example\)/.test(hover.contents.value), "and how many of its tests are: " + (hover && hover.contents.value));

  var r = await vscode.commands.executeCommand("testlens.outcomesHere");
  var qp = rec.picks[rec.picks.length - 1];
  eq(qp.title, "Outcomes of normalize: 2 of 5 have an example", "the outcomes picker's title");
  eq(qp.items.map(function (i) { return i.label; }), ["$(beaker) returns []", "$(beaker) returns [0.0 for _ in values]",
    "$(beaker) returns [(v - lo) / span for v in values]", "$(lightbulb) returns [(v - m) / sd for v in values]",
    "$(lightbulb) raises ValueError(f\"unknown method {method}\")"], "normalize's outcomes: each way a call ends, marked if an example shows it");
  eq([qp.items[0].description, qp.items[3].description, qp.items[4].description],
    ["line 6 · no example · 1 test reaches it", "line 16 · 1 example, 1 other test", "line 17 · 1 example"], "how many examples and tests reach each");
  eq([qp.items[1].detail, qp.items[4].detail], ["when `method == \"minmax\"` and `span == 0`", "raise ValueError(f\"unknown method {method}\")"],
    "with what leads to it, else the line's code");
  qp.activate(qp.items[4]);
  var deco = Object.keys(ed.decorations).map(function (k) { return ed.decorations[k]; }).filter(function (l) { return l && l.length; });
  check(deco.length === 1 && deco[0][0].start.line === 16 && ed.revealed && ed.revealed.start.line === 16, "the active outcome's line is marked in the editor");

  async function traced(accept) {
    var before = rec.panels[0].webview.html;
    accept();
    for (var w = 0; w < 200 && rec.panels[0].webview.html === before; w++) await new Promise(function (res) { setTimeout(res, 50); });
    return JSON.parse(rec.panels[0].webview.html.match(/var DATA = (.*?);\(function/)[1]).trace.tests.map(function (t) { return t.id.split("::")[1]; });
  }
  eq(await traced(function () { qp.accept(qp.items[3]); }), ["test_zscore"], "Enter on an outcome with an example traces the example only");
  eq(Object.keys(ed.decorations).filter(function (k) { return ed.decorations[k] && ed.decorations[k].length; }).length, 0, "the mark goes when the picker closes");
  await vscode.commands.executeCommand("testlens.outcomesHere");
  qp = rec.picks[rec.picks.length - 1];
  eq(await traced(function () { qp.accept(qp.items[0]); }), ["test_minmax[values2-expected2]"], "on one with no example, the tests reaching it");

  var lenses = await rec.lensProvider.provideCodeLenses(ed.document);
  var titles = lenses.map(function (l) { return l.range.start.line + 1 + " " + l.command.title; });
  check(titles.indexOf("41 $(list-tree) 0 of 2 outcomes have an example") >= 0, "a generator's outcomes: its loop runs, and ends: " + titles.join(" | "));
  check(!titles.some(function (t) { return /^(20|30) .*outcome/.test(t); }), "no outcomes lens on a function with one way to end");
  check(titles.indexOf("20 $(lightbulb) 2 examples · $(beaker) 4 tests (1 failing)") >= 0, "a doctest is an example (mean's, and test_zscore, which calls it)");
  r = await vscode.commands.executeCommand("testlens.outcomesHere", { uri: ed.document.uri.toString(), start: 41, end: 45, name: "running_totals" });
  eq(r.rows.map(function (x) { return [x.o.label, x.tests.length, x.examples.length]; }),
    [["`for v in values` runs its body", 1, 0], ["`for v in values` ends, then it finishes", 1, 0]], "a branch's tests: those that took it");
  rec.picks[rec.picks.length - 1].hide();
}

/* ---- reindexing a function: its tests, new ones, changed ones; merged into the index ---- */
async function reindexChecks(stub) {
  var vscode = stub.vscode, rec = stub.rec;
  var TESTS = path.join(SAMPLE, "tests", "test_stats.py");
  var stats0 = fs.readFileSync(STATS, "utf8"), tests0 = fs.readFileSync(TESTS, "utf8");
  var d = stub.doc(STATS);
  d.setText(stats0);
  var store = require("../src/core/store");
  function current() {
    var s = new store.Store(rec.storageDir);
    return s.get(SAMPLE, "python");
  }
  function sorted(o) { return Object.keys(o).sort().map(function (k) { return [k, o[k]]; }); }
  function testsOf(start, end) { return store.testsFor(current(), STATS, start, end).map(function (x) { return x.test.id.split("::")[1]; }).sort(); }
  var normalizeBefore = testsOf(4, 17), arcsBefore = sorted(current().files[STATS].arcs);
  try {
    var r = await vscode.commands.executeCommand("testlens.reindexHere", { uri: d.uri.toString(), start: 20, end: 26, name: "mean" });
    eq([r.ran.length, r.added, r.gone, r.now], [4, 0, 0, 4], "reindexing mean, unchanged: its 4 tests ran again");
    eq(current().tests.length, 11, "the index keeps every test");
    eq(testsOf(4, 17), normalizeBefore, "other functions' tests kept");
    var cur = current(), ex = cur.tests.filter(function (t) { return t.example || t.doctest; }).map(function (t) { return t.id.split("::")[1]; }).sort();
    eq([ex, cur.branches], [["calc.stats.mean", "test_unknown_method", "test_zscore"], true], "a reindex keeps which tests are examples, and the branches");
    eq(sorted(cur.files[STATS].arcs), arcsBefore, "and the arcs, each with the same tests");
    check(/reindexed mean \(stats\.py, lines 20–26\): ran 4 tests; 4 tests run it now\./.test(rec.messages[rec.messages.length - 1][1]), "says what it did: " + rec.messages[rec.messages.length - 1][1]);

    await new Promise(function (res) { setTimeout(res, 20); });
    fs.writeFileSync(TESTS, tests0 + "\n\ndef test_mean_one():\n    from calc.stats import mean\n    assert mean([5]) == 5.0\n");
    r = await vscode.commands.executeCommand("testlens.reindexHere", { uri: d.uri.toString(), start: 20, end: 26, name: "mean" });
    eq([r.added, r.now], [1, 5], "a new test is found and run, and now runs mean");
    check(r.ran.length === 12 - 0 - 1 + 1, "with the changed test file's tests: " + r.ran.length);
    check(testsOf(20, 26).indexOf("test_mean_one") >= 0, "the new test is in the index");

    await new Promise(function (res) { setTimeout(res, 20); });
    fs.writeFileSync(TESTS, tests0);
    r = await vscode.commands.executeCommand("testlens.reindexHere", { uri: d.uri.toString(), start: 20, end: 26, name: "mean" });
    eq([r.gone, r.now, current().tests.length], [1, 4, 11], "a deleted test leaves the index");

    /* the file changes: every line below moves; reindexing one function brings the whole file up to date */
    fs.writeFileSync(STATS, "# a comment\n# and another\n" + stats0);
    d.setText(fs.readFileSync(STATS, "utf8"));
    var lenses = await rec.lensProvider.provideCodeLenses(d);
    check(lenses.some(function (l) { return l.command.title === "$(sync) reindex (file changed)"; }), "the CodeLens offers to reindex a changed file");
    check(!lenses.some(function (l) { return /outcomes/.test(l.command.title); }), "no outcomes on a changed file: its lines no longer match the index");
    var said = rec.messages.length;
    await vscode.commands.executeCommand("testlens.outcomesHere", { uri: d.uri.toString(), start: 6, end: 19, name: "normalize" });
    check(rec.messages.length > said && /changed since it was indexed.*Reindex it first/.test(rec.messages[rec.messages.length - 1][1]), "the outcomes command asks for a reindex first");
    vscode.debug.breakpoints = [];
    await vscode.commands.executeCommand("testlens.testsHere", { uri: d.uri.toString(), start: 22, end: 28, name: "mean" });
    var qp = rec.picks[rec.picks.length - 1];
    qp.button(qp.items.filter(function (i) { return i.id; })[0], "debug");
    await new Promise(function (res) { setTimeout(res, 50); });
    eq(vscode.debug.breakpoints.map(function (b) { return b.location.range.start.line + 1; }), [28],
      "with the index out of date, the breakpoint still goes on mean's first statement, past its docstring");
    stub.terminate(rec.debug[rec.debug.length - 1]);
    r = await vscode.commands.executeCommand("testlens.reindexHere", { uri: d.uri.toString(), start: 22, end: 28, name: "mean" });
    check(r.ran.length >= 10, "a changed file: every test of the file ran again (" + r.ran.length + ")");
    eq(testsOf(6, 19), normalizeBefore, "normalize's tests found at its new lines");
    eq(store.reaching(current(), STATS, { kind: "branch", line: 45, to: -43 }).map(function (i) { return current().tests[i].id.split("::")[1]; }),
      ["test_running_totals"], "and the branches at theirs");
    eq(store.stale(current(), STATS, d.getText()), false, "the file is up to date again");
  } finally {
    fs.writeFileSync(STATS, stats0);
    fs.writeFileSync(TESTS, tests0);
    d.setText(stats0);
  }
  await vscode.commands.executeCommand("testlens.reindexFile");
  eq([current().tests.length, store.stale(current(), STATS, stats0)], [11, false], "reindexing the restored file restores the index");
}

/* ---- 6. type hints from the tests ---- */
async function typesChecks(stub) {
  var vscode = stub.vscode, rec = stub.rec;
  var d = stub.doc(STATS);
  function hintsOn(line) {
    return rec.inlayProvider.provideInlayHints(d, new vscode.Range(0, 0, d.lineCount, 0))
      .filter(function (h) { return line === undefined || h.position.line === line - 1; })
      .map(function (h) { return h.position.character + " " + h.label; });
  }
  var lenses = await rec.lensProvider.provideCodeLenses(d);
  var lens = lenses.filter(function (l) { return l.command.command === "testlens.proposeTypes"; })[0];
  check(lens && lens.command.title === "$(symbol-parameter) types" && lens.range.start.line === 3, "a types CodeLens above normalize");
  var r = await vscode.commands.executeCommand(lens.command.command, lens.command.arguments[0]);
  eq(r.proposals.map(function (p) { return p.name + " " + p.annotation; }), ["values list[float]", "method str", "return list[float]"], "normalize's proposals");
  check(/3 type hints proposed for normalize/.test(rec.messages[rec.messages.length - 1][1]), "says how many were proposed");
  eq(hintsOn(4), ["20 : list[float]", "28 : str", "38 -> list[float]"], "shown as inlay hints on normalize's def line");
  var h = rec.inlayProvider.provideInlayHints(d, new vscode.Range(3, 0, 3, 99))[0];
  check(/seen in 6 calls over 6 tests: list\[int\] ×4, list ×1, list\[float\] ×1/.test(h.tooltip.value), "a hint says what it was made from: " + h.tooltip.value);

  /* double-click the first: it is inserted, and the others move along */
  var e = new vscode.WorkspaceEdit();
  h.textEdits.forEach(function (te) { e.replace(d.uri, te.range, te.newText); });
  await vscode.workspace.applyEdit(e);
  eq(d.lineAt(3).text, 'def normalize(values: list[float], method="minmax"):', "the hint inserted");
  eq(hintsOn(4), [], "the old hints go at once (they would sit in the wrong places)");
  for (var w = 0; w < 100 && !hintsOn(4).length; w++) await new Promise(function (res) { setTimeout(res, 50); });
  eq(hintsOn(4), ["41 : str", "51 -> list[float]"], "the others, proposed again for the new text");

  /* the whole file, reviewed and applied */
  var ed = stub.open(STATS, 1);
  r = await vscode.commands.executeCommand("testlens.proposeTypesFile");
  check(r.proposals.length >= 12, "the file's proposals: " + r.proposals.length);
  await vscode.commands.executeCommand("testlens.reviewTypes");
  var applied = rec.applied[rec.applied.length - 1];
  check(applied.meta && applied.meta.isRefactoring && applied.entries.every(function (x) { return x.meta && x.meta.needsConfirmation; }),
    "review is a refactoring each of whose edits can be kept or dropped");
  check(applied.entries.some(function (x) { return x.meta.label === "imports" && x.newText === "from collections.abc import Iterator\n"; }), "with the import it needs");
  var text = d.getText();
  ["def normalize(values: list[float], method: str = \"minmax\") -> list[float]:", "def mean(values: list[float]) -> float:",
    "    def __init__(self, width: int) -> None:", "    def bin(self, records: list[dict[str, float | str]], key: str) -> dict[int, list[dict]]:",
    "def running_totals(values: list[int]) -> Iterator[int]:", "def summarize(values: list[int], bins: int = 3) -> str:"].forEach(function (s) {
    check(text.indexOf(s) >= 0, "annotated: " + s);
  });
  var tmp = path.join(os.tmpdir(), "testlens-annotated-" + process.pid + ".py");
  fs.writeFileSync(tmp, text);
  try { cp.execFileSync(path.join(SAMPLE, ".venv", "bin", "python"), ["-m", "py_compile", tmp], { stdio: "pipe" }); n++; }
  catch (x) { check(false, "the annotated file compiles: " + String(x.stderr)); }
  fs.unlinkSync(tmp);
  await vscode.commands.executeCommand("testlens.clearTypes");
  eq(hintsOn(), [], "cleared");
}

/* ---- 5. documentation (fetches the real docs indexes of Python and numpy) ---- */
async function docsChecks(stub, DEFS) {
  var vscode = stub.vscode, rec = stub.rec;
  var site = path.join(SAMPLE, ".venv", "lib", "python3.12", "site-packages");
  var stdlib = path.join(path.dirname(fs.realpathSync(path.join(SAMPLE, ".venv", "bin", "python"))), "..", "lib", "python3.12");
  function lineOf(file, re) { var ls = fs.readFileSync(file, "utf8").split("\n"); for (var i = 0; i < ls.length; i++) if (re.test(ls[i])) return i + 1; return 0; }
  var npFile = path.join(site, "numpy", "lib", "_function_base_impl.pyi");
  DEFS.percentile = { file: npFile, line: lineOf(npFile, /^def percentile\(/) };
  DEFS.median = { file: path.join(stdlib, "statistics.py"), line: lineOf(path.join(stdlib, "statistics.py"), /^def median\(/) };
  var coll = path.join(stdlib, "collections", "__init__.py");
  DEFS.most_common = { file: coll, line: lineOf(coll, /^    def most_common\(/) };
  DEFS.Binner = { file: STATS, line: 31 };
  var src = fs.readFileSync(STATS, "utf8").split("\n");
  function at(word, line) { return { uri: vscode.Uri.file(STATS).toString(), line: line - 1, character: src[line - 1].indexOf(word) + 1 }; }
  var npv = JSON.parse(cp.execFileSync(path.join(SAMPLE, ".venv", "bin", "python"), ["-c", "import numpy, json; print(json.dumps(numpy.__version__))"]).toString());
  var mm = npv.split(".").slice(0, 2).join(".");

  var hover = await rec.hoverProvider.provideHover(stub.doc(STATS), new vscode.Position(55, src[55].indexOf("percentile") + 2));
  check(hover && /docs for percentile\]\(command:testlens\.openDocs\?/.test(hover.contents.value), "a name's hover links its docs");
  var punct = await rec.hoverProvider.provideHover(stub.doc(STATS), new vscode.Position(55, src[55].indexOf("=") + 0));
  check(punct && !/docs for/.test(punct.contents.value) && /1 test runs this line/.test(punct.contents.value), "no docs link on punctuation, the line's tests still");

  var r = await vscode.commands.executeCommand("testlens.openDocs", at("percentile", 56));
  eq(rec.opened[rec.opened.length - 1], "https://numpy.org/doc/" + mm + "/reference/generated/numpy.percentile.html#numpy.percentile",
    "np.percentile, defined in numpy's stub of an internal module, opens numpy.percentile's page for the installed numpy (" + npv + ")");
  r = await vscode.commands.executeCommand("testlens.openDocs", at("median", 58));
  eq(rec.opened[rec.opened.length - 1], "https://docs.python.org/3.12/library/statistics.html#statistics.median", "statistics.median, for the running Python");
  r = await vscode.commands.executeCommand("testlens.openDocs", at("most_common", 59));
  eq(r && r.name, "collections.Counter.most_common", "a method, by its class and name in the defining file");
  var n = rec.messages.length;
  await vscode.commands.executeCommand("testlens.openDocs", at("Binner", 60));
  check(rec.messages.length === n + 1 && /Binner is this project's own \(stats\.py:31\)/.test(rec.messages[n][1]), "the project's own code: offers its source");
  delete DEFS.most_common;
  r = await vscode.commands.executeCommand("testlens.openDocs", at("most_common", 59));
  check(r && !r.url && !r.module, "untraced and with no definition: says it cannot tell");

  /* layer 2: what summarize calls */
  check(/\[\$\(call-outgoing\)\]\(command:testlens\.whatItCalls\?/.test(hover.contents.value), "the hover has the what-it-calls icon");
  var trPanels = rec.panels.length;
  await vscode.commands.executeCommand("testlens.whatItCalls", { uri: vscode.Uri.file(STATS).toString(), start: 48, end: 60, name: "summarize" });
  eq(rec.panels.length, trPanels + 1, "what it calls opens its own panel, leaving the trace's");
  var panel = rec.panels[rec.panels.length - 1], data = JSON.parse(panel.webview.html.match(/var DATA = (.*?);\(function/)[1]);
  check(/What summarize/.test(panel.title) && data.meta.only === "uses", "titled what summarize calls: " + panel.title);
  var uses = data.meta.uses, names = uses.map(function (u) { return u.module + ":" + u.qualname; });
  eq(names, ["numpy:asarray", "numpy.lib._function_base_impl:percentile", "collections:Counter.__init__", "json:dumps", "statistics:median",
    "builtins:len", "collections:Counter.most_common", "calc.stats:Binner.__init__", "calc.stats:Binner.bin"], "the calls summarize makes, in line order");
  var groups = {};
  uses.forEach(function (u) { groups[u.qualname] = u.group; });
  eq([groups.percentile, groups.median, groups["Binner.bin"]], ["numpy " + npv, "Python 3.12 (standard library and builtins)", "this project"], "grouped by package, with versions");
  var pct = uses.filter(function (u) { return u.qualname === "percentile"; })[0];
  check(/^Compute the q-th percentile/.test(pct.doc) && pct.examples[0].returned[0] === "numpy.ndarray shape=(3,) dtype=float64", "a call's summary and an example of it");
  for (var w = 0; w < 400 && panel.posted.length < 7; w++) await new Promise(function (res) { setTimeout(res, 50); });
  var found = {};
  panel.posted.forEach(function (m) { found[m.key.split("|")[1]] = m; });
  eq([found.percentile && found.percentile.name, found.len && found.len.name, found["Counter.__init__"] && found["Counter.__init__"].name, found.asarray && found.asarray.name],
    ["numpy.percentile", "len", "collections.Counter", "numpy.asarray"], "each library call's docs found, in the background");
  if (process.env.TESTLENS_PREVIEW) {
    fs.writeFileSync(process.env.TESTLENS_PREVIEW.replace(/\.html$/, "-uses.html"), panel.webview.html);
    fs.writeFileSync(process.env.TESTLENS_PREVIEW.replace(/\.html$/, "-uses.json"), JSON.stringify(panel.posted));
  }
  panel.post({ cmd: "docs", key: pct.key });
  await new Promise(function (res) { setTimeout(res, 50); });
  check(/numpy\.percentile\.html/.test(rec.opened[rec.opened.length - 1]), "a call's name in the panel opens its docs");
  var bin = uses.filter(function (u) { return u.qualname === "Binner.bin"; })[0];
  panel.post({ cmd: "docs", key: bin.key });
  await new Promise(function (res) { setTimeout(res, 50); });
  check(vscode.window.visibleTextEditors.some(function (e) { return e.document.fileName === STATS; }), "the project's own call opens its source");

  /* layer 1 again: an untyped name, found through the trace */
  r = await vscode.commands.executeCommand("testlens.openDocs", at("most_common", 59));
  eq(r && r.name, "collections.Counter.most_common", "with no definition, the latest trace says what the name was");

  /* sites */
  var api = stub.ext.activate ? null : null;
  var D = require("../src/core/docs");
  var dd = new D.Docs(fs.mkdtempSync(path.join(os.tmpdir(), "testlens-docs-")), { appendLine: function () {} });
  eq([await dd.canFrame("https://matplotlib.org/stable/"), await dd.canFrame("https://docs.python.org/3/")], [false, true], "a site forbidding frames is known");
  var py = require("../src/adapters/python/adapter");
  var miss = await dd.find(py, stub.folder, { module: "calc", qualname: "nothing" }, { sites: {} });
  check(/^https:\/\/duckduckgo\.com\/\?q=/.test(miss.url) && !miss.exact, "no docs index: a web search");
}

main().then(function () {
  console.log(n + " checks, " + fails.length + " failed");
  process.exit(fails.length ? 1 : 0);
}, function (e) {
  console.log("CRASH " + (e && e.stack || e));
  process.exit(2);
});
