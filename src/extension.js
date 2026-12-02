/* TestLens: which tests run the code you are reading, and that code's calls in them as worked examples.

   1. Index: an adapter runs every test once, recording which lines each runs (store.js holds the result).
   2. Tests here: for the selection, or the function the cursor is in, the tests that run it, from the index
      (a CodeLens above each function, a line's hover, a command, the editor's context menu).
   3. Run or debug one: debugging sets a breakpoint on the first line of the code that test runs, starts the test
      under the debugger, and removes the breakpoint when the session ends.
   4. Trace: the adapter runs the tests recording each call of the code (arguments, the stack that led there, each
      line with what it set, the result); the panel (view.js) shows them and the editor shows one's values (inline.js).
   5. Docs: the documentation page of the name under the cursor, for the installed version (docs.js); and in the
      trace panel, everything the traced code called, with each one's documentation.
   6. Types: annotations proposed from the types the tests passed and got back, as inlay hints to double-click and
      as one refactoring to review (hints.js).
   7. Examples: tests written to show a reader how the code works (marked as examples; doctests too) are listed
      first; and a function's outcomes (each way a call of it can end, and branches that do something of their
      own) each with the examples that reach it, so the ones with none show.

   Nothing in this file knows a language: that is the adapters' (adapters/index.js). */
"use strict";
var vscode = require("vscode");
var fs = require("fs"), path = require("path"), os = require("os");
var adapters = require("./adapters/index");
var store = require("./core/store");
var Inline = require("./core/inline").Inline;
var View = require("./core/view").View;
var Docs = require("./core/docs").Docs;
var Hints = require("./core/hints").Hints;
var TourView = require("./core/tour").TourView;

var log, theStore, inline, view, callsView, lensEvents, statusItem, docs, hints, tourView;
var lastUses = {};       /* file -> the uses of its latest trace, for finding the docs of names the editor cannot resolve */
var running = {};
var outcomeCache = {};   /* file -> {sha1, result}: the outcomes of its functions, for the text they were found in */
var outcomeLine = null;  /* the decoration marking the outcome active in the outcomes picker */

function activate(context) {
  log = vscode.window.createOutputChannel("TestLens");
  var own = (context.storageUri || context.globalStorageUri).fsPath;        /* where indexes were kept before */
  theStore = new store.Store(store.indexDir(vscode.workspace.getConfiguration("testlens").get("indexDir"), process.env, os.homedir()), own);
  docs = new Docs(path.join(context.globalStorageUri.fsPath, "docs"), log);
  adapters.all.forEach(function (a) { if (a.setLog) a.setLog(log); });
  inline = new Inline();
  hints = new Hints(log);
  function makeView(kind) {
    var v = new View({
      inline: function (trace, t, c, k) { inline.show(trace.file, trace.tests[t].calls[c], k); },
      open: openAt,
      debug: function (id) { if (v.ctx) debugTest(v.ctx, id); },
      run: function (id) { if (v.ctx) runTests(v.ctx, [id]); },
      goto: function (id) { if (v.ctx) gotoTest(v.ctx, id); },
      docs: function (key) { if (v.ctx) openUseDocs(v.ctx, key); },
      clear: function () { inline.clear(); }
    }, kind);
    return v;
  }
  view = makeView("trace");             /* the calls of the code, test by test */
  tourView = new TourView({ open: openAt }, path.join(context.extensionPath || path.join(__dirname, ".."), "media"));
  callsView = makeView("calls");        /* what the code calls, with the docs of each */
  lensEvents = new vscode.EventEmitter();
  statusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
  statusItem.command = "testlens.index";

  var languages = [];
  adapters.all.forEach(function (a) { languages = languages.concat(a.languages); });
  var selector = languages.map(function (l) { return { language: l, scheme: "file" }; });

  outcomeLine = vscode.window.createTextEditorDecorationType({
    isWholeLine: true, backgroundColor: new vscode.ThemeColor("editor.rangeHighlightBackground")
  });
  context.subscriptions.push(
    log, inline, lensEvents, statusItem, outcomeLine,
    vscode.commands.registerCommand("testlens.index", function () { return indexCommand(); }),
    vscode.commands.registerCommand("testlens.testsHere", function (arg) { return testsHere(arg); }),
    vscode.commands.registerCommand("testlens.outcomesHere", function (arg) { return outcomesHere(arg); }),
    vscode.commands.registerCommand("testlens.reindexHere", function (arg) { return reindexHere(arg, false); }),
    vscode.commands.registerCommand("testlens.reindexFile", function () { return reindexHere(null, true); }),
    vscode.commands.registerCommand("testlens.traceHere", function (arg, ids) { return traceHere(arg, ids); }),
    vscode.commands.registerCommand("testlens.whatItCalls", function (arg) { return traceHere(arg, null, "calls"); }),
    vscode.commands.registerCommand("testlens.clearInline", function () { inline.clear(); }),
    vscode.commands.registerCommand("testlens.openDocs", function (arg) { return openDocs(arg); }),
    vscode.commands.registerCommand("testlens.proposeTypes", function (arg) { return proposeTypes(arg, false); }),
    vscode.commands.registerCommand("testlens.proposeTypesFile", function () { return proposeTypes(null, true); }),
    vscode.commands.registerCommand("testlens.reviewTypes", function () {
      var ed = vscode.window.activeTextEditor;
      return ed && hints.review(ed.document);
    }),
    vscode.commands.registerCommand("testlens.clearTypes", function () { hints.clear(); }),
    vscode.languages.registerInlayHintsProvider(selector, {
      provideInlayHints: function (d, r) { return hints.provideInlayHints(d, r); }, onDidChangeInlayHints: hints.onDidChange
    }),
    vscode.commands.registerCommand("testlens.showLog", function () { log.show(); }),
    vscode.commands.registerCommand("testlens.startTour", function (arg) { return startTour(arg); }),
    vscode.commands.registerCommand("testlens.tourNext", function () { return tourView.next(); }),
    vscode.commands.registerCommand("testlens.tourStop", function () { return tourView.stop(); }),
    vscode.debug.registerDebugAdapterTrackerFactory("*", { createDebugAdapterTracker: function (s) { return tourView.tracker(s); } }),
    vscode.languages.registerCodeLensProvider(selector, { provideCodeLenses: provideCodeLenses, onDidChangeCodeLenses: lensEvents.event }),
    vscode.languages.registerHoverProvider(selector, { provideHover: provideHover }),
    vscode.workspace.onDidChangeTextDocument(function (e) {
      if (inline.shown && e.document.uri.toString() === inline.shown.uri && e.contentChanges.length) inline.clear();
      if (e.contentChanges.length) hints.edited(e.document);
    }),
    vscode.workspace.onDidSaveTextDocument(function () { lensEvents.fire(); }),
    vscode.window.onDidChangeActiveTextEditor(updateStatus)
  );
  updateStatus();
  return { store: theStore, testsFor: store.testsFor, docs: docs, hints: hints };      /* for the checks in tools/ */
}

function deactivate() {}

/* ---- where we are --------------------------------------------------------------------------------------------- */

/* The adapter, workspace folder and index for a document. */
function contextFor(doc) {
  var adapter = adapters.forLanguage(doc.languageId);
  var folder = vscode.workspace.getWorkspaceFolder(doc.uri);
  if (!adapter || !folder) return null;
  return { adapter: adapter, folder: folder, index: theStore.get(folder.uri.fsPath, adapter.id) };
}

function updateStatus() {
  var ed = vscode.window.activeTextEditor;
  var c = ed && contextFor(ed.document);
  vscode.commands.executeCommand("setContext", "testlens.supported", !!c);
  if (!c) { statusItem.hide(); return; }
  if (!c.index) {
    statusItem.text = "$(beaker) TestLens: index tests";
    statusItem.tooltip = "Run every test once, recording which lines each runs, so TestLens can say which tests run the code you are reading";
  } else {
    statusItem.text = "$(beaker) " + c.index.tests.length + " tests";
    statusItem.tooltip = "TestLens index of " + c.index.tests.length + " tests, made " + ago(c.index.created) + ". Click to index again.";
  }
  statusItem.show();
}

function ago(t) {
  var s = Date.now() / 1000 - t;
  return s < 90 ? "just now" : s < 5400 ? Math.round(s / 60) + " minutes ago" : s < 129600 ? Math.round(s / 3600) + " hours ago" : Math.round(s / 86400) + " days ago";
}

var FUNCTION_KINDS = null;
function isFunction(kind) {
  if (!FUNCTION_KINDS) FUNCTION_KINDS = [vscode.SymbolKind.Function, vscode.SymbolKind.Method, vscode.SymbolKind.Constructor];
  return FUNCTION_KINDS.indexOf(kind) >= 0;
}

/* The document's functions and methods, nested ones included: [{name, start, end, container}] (1-based lines;
   container: the class a method is in). */
async function functionsOf(doc) {
  var symbols = await vscode.commands.executeCommand("vscode.executeDocumentSymbolProvider", doc.uri);
  var out = [];
  (function walk(list, parent) {
    (list || []).forEach(function (s) {
      var range = s.range || (s.location && s.location.range);
      if (range && isFunction(s.kind)) out.push({ name: s.name, start: range.start.line + 1, end: range.end.line + 1, container: parent });
      if (s.children) walk(s.children, s.kind === vscode.SymbolKind.Class ? (parent ? parent + "::" : "") + s.name : parent);
    });
  })(symbols, "");
  return out;
}

/* The lines a command is about: the argument (from a CodeLens or a hover), else the selection, else the innermost
   function around the cursor, else the cursor's line. */
async function targetOf(arg) {
  if (arg && arg.uri) {
    var d = await vscode.workspace.openTextDocument(vscode.Uri.parse(arg.uri));
    return { doc: d, start: arg.start, end: arg.end, name: arg.name || "" };
  }
  var ed = vscode.window.activeTextEditor;
  if (!ed) return null;
  var doc = ed.document, sel = ed.selection;
  if (!sel.isEmpty) {
    var end = sel.end.line + (sel.end.character === 0 && sel.end.line > sel.start.line ? 0 : 1);
    return { doc: doc, start: sel.start.line + 1, end: end, name: "" };
  }
  var line = sel.active.line + 1, best = null;
  (await functionsOf(doc)).forEach(function (f) {
    if (f.start <= line && line <= f.end && (!best || f.end - f.start < best.end - best.start)) best = f;
  });
  return best ? { doc: doc, start: best.start, end: best.end, name: best.name } : { doc: doc, start: line, end: line, name: "" };
}

function describe(target) {
  var file = path.basename(target.doc.uri.fsPath);
  var lines = target.start === target.end ? "line " + target.start : "lines " + target.start + "–" + target.end;
  return (target.name ? target.name + " (" + file + ", " + lines + ")" : file + ", " + lines);
}

/* ---- 1. the index --------------------------------------------------------------------------------------------- */

async function indexCommand(doc) {
  var ed = vscode.window.activeTextEditor;
  doc = doc || (ed && ed.document);
  var c = doc && contextFor(doc);
  if (!c) {
    var folder = vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders[0];
    if (!folder) { vscode.window.showWarningMessage("TestLens: open a folder first."); return null; }
    c = { adapter: adapters.all[0], folder: folder };
  }
  return buildIndex(c.folder, c.adapter);
}

async function buildIndex(folder, adapter) {
  var key = folder.uri.fsPath + "|" + adapter.id;
  if (running[key]) return running[key];
  var out = theStore.path(folder.uri.fsPath, adapter.id);
  running[key] = Promise.resolve(vscode.window.withProgress({
    location: vscode.ProgressLocation.Notification, cancellable: true,
    title: "TestLens: running " + folder.name + "'s tests to index them"
  }, function (progress, token) {
    log.appendLine("\n== index " + folder.name + " (" + adapter.label + ") " + new Date().toLocaleString());
    return adapter.index({ folder: folder, out: out, log: log, token: token });
  })).then(function () {
    var index = theStore.get(folder.uri.fsPath, adapter.id);
    var failed = index.tests.filter(function (t) { return t.outcome === "failed"; }).length;
    vscode.window.showInformationMessage("TestLens: indexed " + index.tests.length + " tests" + (failed ? " (" + failed + " failing)" : "") +
      " over " + Object.keys(index.files).length + " files.");
    lensEvents.fire();
    updateStatus();
    return index;
  }, function (e) {
    if (e.message !== "cancelled") {
      vscode.window.showErrorMessage("TestLens: " + e.message, "Show log").then(function (b) { if (b) log.show(); });
    }
    return null;
  }).then(function (r) { delete running[key]; return r; });
  return running[key];
}

async function needIndex(c, doc) {
  if (c.index) return c.index;
  var b = await vscode.window.showInformationMessage(
    "TestLens needs to run " + c.folder.name + "'s tests once to learn which lines each runs.", "Index tests");
  if (!b) return null;
  return buildIndex(c.folder, c.adapter);
}

/* Reindex a function (or a file): run again the tests the index says reach it, and any tests that are new or in
   files changed since; merge what they ran into the index (store.merge). If the file changed since it was indexed,
   its line numbers moved: then every test reaching any of it runs again, so the whole file is up to date. */
async function reindexHere(arg, wholeFile) {
  var target;
  if (wholeFile) {
    var ed = vscode.window.activeTextEditor;
    if (!ed) return null;
    target = { doc: ed.document, start: 1, end: ed.document.lineCount, name: "" };
  } else {
    target = await targetOf(arg);
  }
  if (!target) return null;
  var c = contextFor(target.doc);
  if (!c) { vscode.window.showWarningMessage("TestLens has no adapter for " + target.doc.languageId + " files yet."); return null; }
  if (!c.index) return buildIndex(c.folder, c.adapter);
  var index = c.index, file = store.real(target.doc.uri.fsPath);
  if (target.doc.isDirty) await target.doc.save();
  var changed = store.stale(index, file, target.doc.getText());
  var ids = store.testsFor(index, file, changed ? 1 : target.start, changed ? 1e9 : target.end).map(function (t) { return t.test.id; });
  var what = wholeFile ? path.basename(file) : describe(target);
  var key = c.folder.uri.fsPath + "|" + c.adapter.id;
  if (running[key]) await running[key];
  var out = path.join(os.tmpdir(), "testlens-reindex-" + process.pid + "-" + Date.now() + ".json");
  var select = { tests: ids, known: index.tests.map(function (t) { return t.id; }), since: index.updated || index.created };
  var part;
  try {
    await vscode.window.withProgress({
      location: vscode.ProgressLocation.Notification, cancellable: true,
      title: "TestLens: reindexing " + what + ": " + ids.length + " test" + (ids.length === 1 ? "" : "s") + ", and any new or changed ones"
    }, function (progress, token) {
      log.appendLine("\n== reindex " + what + (changed ? " (changed since indexed: all its file's tests)" : "") + ": " + ids.join(" "));
      return c.adapter.index({ folder: c.folder, index: index, out: out, log: log, token: token, select: select });
    });
    part = JSON.parse(fs.readFileSync(out, "utf8"));
  } catch (e) {
    if (e.message !== "cancelled") vscode.window.showErrorMessage("TestLens: " + e.message, "Show log").then(function (b) { if (b) log.show(); });
    return null;
  } finally {
    try { fs.unlinkSync(out); } catch (e) { /* not written */ }
  }
  var fresh = theStore.save(c.folder.uri.fsPath, c.adapter.id, store.merge(index, part));
  var known = {};
  index.tests.forEach(function (t) { known[t.id] = true; });
  var added = part.ran.filter(function (id) { return !known[id]; }).length;
  var gone = index.tests.length + added - fresh.tests.length;
  var now = store.testsFor(fresh, file, target.start, target.end).length;
  lensEvents.fire();
  updateStatus();
  vscode.window.showInformationMessage("TestLens: reindexed " + what + ": ran " + part.ran.length + " test" + (part.ran.length === 1 ? "" : "s") +
    (added ? " (" + added + " new)" : "") + (gone > 0 ? ", " + gone + " gone from the project" : "") + "; " +
    (now ? now + " test" + (now === 1 ? " runs" : "s run") + " it now." : "no test runs it."));
  return { index: fresh, ran: part.ran, added: added, gone: gone, now: now };
}

/* ---- 2. tests here: CodeLens, hover, picker ------------------------------------------------------------------- */

async function provideCodeLenses(doc) {
  if (!vscode.workspace.getConfiguration("testlens", doc.uri).get("codeLens")) return [];
  var c = contextFor(doc);
  if (!c || !c.index) return [];
  var conf = vscode.workspace.getConfiguration("testlens", doc.uri), doctests = conf.get("examples.doctests") !== false;
  var isStale = store.stale(c.index, doc.uri.fsPath, doc.getText());
  var found = !isStale && conf.get("examples.outcomes") !== false ? await outcomesOfFile(c, doc) : null;
  var lenses = [];
  (await functionsOf(doc)).forEach(function (f) {
    var tests = store.testsFor(c.index, doc.uri.fsPath, f.start, f.end);
    var range = new vscode.Range(f.start - 1, 0, f.start - 1, 0);
    var arg = { uri: doc.uri.toString(), start: f.start, end: f.end, name: f.name };
    var tour = tourOf(c, doc, f);
    if (tour) {
      lenses.push(new vscode.CodeLens(range, { title: "$(play-circle) Start tour", command: "testlens.startTour", arguments: [{ test: tour }],
        tooltip: "Run this test under the debugger, stopping at each step of its tour, with the step's explanation in a Tour panel beside the code" }));
    }
    var failing = tests.filter(function (t) { return t.test.outcome === "failed"; }).length;
    var examples = tests.filter(function (t) { return store.isExample(t.test, doctests); }).length;
    var title = tests.length
      ? (examples ? "$(lightbulb) " + examples + " example" + (examples === 1 ? "" : "s") + " · " : "") +
        "$(beaker) " + tests.length + " test" + (tests.length === 1 ? "" : "s") + (failing ? " (" + failing + " failing)" : "")
      : "$(circle-slash) no test runs this";
    lenses.push(new vscode.CodeLens(range, { title: title, command: "testlens.testsHere", arguments: [arg],
      tooltip: tests.length ? "Pick a test that runs " + f.name + " to trace, debug or run" + (examples ? " (examples first)" : "") : "Reindex it if tests were added" }));
    var fo = found && tests.length ? functionAt(found, f.start, f.end) : null;
    if (fo && fo.outcomes.length > 1) {
      var rows = outcomeRows(c.index, doc.uri.fsPath, fo, doctests);
      var shown = rows.filter(function (r) { return r.examples && r.examples.length; }).length;
      var unknown = rows.some(function (r) { return !r.tests; });
      lenses.push(new vscode.CodeLens(range, {
        title: unknown ? "$(list-tree) " + rows.length + " outcomes" : shown === rows.length ? "$(lightbulb) all " + rows.length + " outcomes have an example"
          : "$(list-tree) " + shown + " of " + rows.length + " outcomes have an example",
        command: "testlens.outcomesHere", arguments: [arg],
        tooltip: "The ways a call of " + f.name + " can end, and its branches that do something of their own, each with the examples that reach it" +
          (unknown ? ". Index the tests again to see which tests take each branch." : "")
      }));
    }
    if (tests.length) {
      lenses.push(new vscode.CodeLens(range, { title: "$(pulse) trace", command: "testlens.traceHere", arguments: [arg],
        tooltip: "Run these tests recording every call of " + f.name + ", and show the calls as worked examples" }));
      lenses.push(new vscode.CodeLens(range, { title: "$(symbol-parameter) types", command: "testlens.proposeTypes", arguments: [arg],
        tooltip: "Propose type hints for " + f.name + " from the types its tests pass it and get back" }));
      lenses.push(new vscode.CodeLens(range, { title: "$(call-outgoing)", command: "testlens.whatItCalls", arguments: [arg],
        tooltip: "What " + f.name + " calls, with the docs of each" }));
    }
    lenses.push(new vscode.CodeLens(range, { title: isStale ? "$(sync) reindex (file changed)" : "$(sync)", command: "testlens.reindexHere", arguments: [arg],
      tooltip: "Reindex " + f.name + ": run its tests again, and any new tests or tests in changed files" +
        (isStale ? " (this file changed since it was indexed, so every test of the file runs again)" : "") }));
  });
  return lenses;
}

async function provideHover(doc, pos) {
  var conf = vscode.workspace.getConfiguration("testlens", doc.uri);
  var c = contextFor(doc);
  if (!c) return null;
  var parts = [], line = pos.line + 1;
  var word = doc.getWordRangeAtPosition(pos);
  word = word ? doc.getText(word) : "";
  if (conf.get("docs.hoverLink") && /^[A-Za-z_]\w*$/.test(word) && (c.adapter.keywords || []).indexOf(word) < 0) {
    var where = encodeURIComponent(JSON.stringify([{ uri: doc.uri.toString(), line: pos.line, character: pos.character }]));
    parts.push("[$(book) docs for " + word + "](command:testlens.openDocs?" + where + " \"Open the documentation of " + word + " for the installed version\")");
  }
  if (c.index && conf.get("hover")) {
    var fn = null;
    (await functionsOf(doc)).forEach(function (f) {
      if (f.start <= line && line <= f.end && (!fn || f.end - f.start < fn.end - fn.start)) fn = f;
    });
    if (fn && store.testsFor(c.index, doc.uri.fsPath, fn.start, fn.end).length) {
      var it = encodeURIComponent(JSON.stringify([{ uri: doc.uri.toString(), start: fn.start, end: fn.end, name: fn.name }]));
      parts.push("[$(call-outgoing)](command:testlens.whatItCalls?" + it + " \"What " + fn.name + " calls, with the docs of each\")");
    }
  }
  var tests = c.index && conf.get("hover") ? store.testsFor(c.index, doc.uri.fsPath, line, line) : [];
  if (tests.length) {
    var arg = encodeURIComponent(JSON.stringify([{ uri: doc.uri.toString(), start: line, end: line }]));
    var ex = tests.filter(function (t) { return store.isExample(t.test, conf.get("examples.doctests") !== false); }).length;
    parts.push(tests.length + " test" + (tests.length === 1 ? " runs" : "s run") + " this line" +
      (ex ? " (" + (ex === tests.length ? (ex === 1 ? "an example" : "all examples") : ex + (ex === 1 ? " is an example" : " are examples")) + ")" : "") + ": " +
      "[pick one](command:testlens.testsHere?" + arg + ") · [trace this line](command:testlens.traceHere?" + arg + ")");
  }
  if (!parts.length) return null;
  var md = new vscode.MarkdownString("TestLens: " + parts.join(" · "));
  md.isTrusted = true;
  md.supportThemeIcons = true;
  return new vscode.Hover(md);
}

function outcomeIcon(o) {
  return o === "passed" ? "$(pass)" : o === "failed" ? "$(error)" : "$(circle-slash)";
}

function shortId(id) {
  var parts = id.split("::");
  return parts.slice(1).join("::") || id;
}

/* The node id of a test function that takes the `tour` fixture, or null. */
function tourOf(c, doc, f) {
  if (!c.adapter.tourConfig || !/^test/.test(f.name) || !c.index) return null;
  var header = [];
  for (var l = f.start; l <= Math.min(f.end, f.start + 12); l++) header.push(doc.lineAt(l - 1).text);
  var m = /def\s+\w+\s*\(([^)]*)\)/.exec(header.join(" "));
  return m && c.adapter.tourParam.test(m[1]) ? c.adapter.testId(c.index, store.real(doc.uri.fsPath), f.name, f.container) : null;
}

/* Start a tour: arg is {test: node id} (from the CodeLens or the picker). */
async function startTour(arg) {
  var test = arg && (arg.test || (typeof arg === "string" ? arg : null));
  var ed = vscode.window.activeTextEditor;
  var c = ed && contextFor(ed.document);
  if (!c) {
    var folder = vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders[0];
    if (!folder) return null;
    c = { adapter: adapters.all[0], folder: folder, index: theStore.get(folder.uri.fsPath, adapters.all[0].id) };
  }
  if (!c.adapter.tourConfig) { vscode.window.showWarningMessage("TestLens cannot run tours of " + c.adapter.label + " tests yet."); return null; }
  var index = await needIndex(c, ed && ed.document);
  if (!index || !test) return null;
  if (ed && ed.document.isDirty) await ed.document.save();
  log.appendLine("\n== tour " + test);
  return tourView.start({ adapter: c.adapter, folder: c.folder, index: index, test: test });
}

var BUTTONS = null, TOUR_BUTTON = null;
function buttons(t) {
  if (!TOUR_BUTTON) TOUR_BUTTON = { iconPath: new vscode.ThemeIcon("play-circle"), tooltip: "Start this test's tour", act: "tour" };
  if (t && t.tour) return [TOUR_BUTTON].concat(buttons());
  if (!BUTTONS) {
    BUTTONS = [
      { iconPath: new vscode.ThemeIcon("debug-alt"), tooltip: "Debug: stop at the first line of this code the test runs", act: "debug" },
      { iconPath: new vscode.ThemeIcon("play"), tooltip: "Run in a terminal", act: "run" },
      { iconPath: new vscode.ThemeIcon("go-to-file"), tooltip: "Go to the test", act: "goto" }
    ];
  }
  return BUTTONS;
}

async function testsHere(arg) {
  var target = await targetOf(arg);
  if (!target) return;
  var c = contextFor(target.doc);
  if (!c) { vscode.window.showWarningMessage("TestLens has no adapter for " + target.doc.languageId + " files yet."); return; }
  var index = await needIndex(c, target.doc);
  if (!index) return;
  c.index = index;
  var file = target.doc.uri.fsPath;
  var tests = store.testsFor(index, file, target.start, target.end);
  var reached = store.linesRun(index, file, target.start, target.end);
  if (!tests.length) {
    var b = await vscode.window.showInformationMessage("TestLens: no test runs " + describe(target) + " (index made " + ago(index.created) + ").", "Index again");
    if (b) buildIndex(c.folder, c.adapter);
    return;
  }
  var doctests = vscode.workspace.getConfiguration("testlens", target.doc.uri).get("examples.doctests") !== false;
  var examples = tests.filter(function (t) { return store.isExample(t.test, doctests); });
  var others = tests.filter(function (t) { return !store.isExample(t.test, doctests); });
  var qp = vscode.window.createQuickPick();
  qp.title = "Tests that run " + describe(target) + (store.stale(index, file, target.doc.getText()) ? "   (the file changed since indexing: lines may be off)" : "");
  qp.placeholder = "Enter: trace the test and show its calls as worked examples · buttons: debug here, run, go to the test";
  qp.matchOnDetail = true;
  function item(t) {
    return {
      label: outcomeIcon(t.test.outcome) + " " + shortId(t.test.id),
      description: t.lines.length + " of " + reached + " lines run here · " + Math.round(t.test.duration * 1000) + " ms",
      detail: t.test.id, id: t.test.id, buttons: buttons(t.test)
    };
  }
  var items = [{ label: "$(pulse) Trace all " + tests.length, description: "run them recording every call of this code", all: true }];
  if (examples.length && others.length) {
    items.push({ label: "$(lightbulb) Trace the " + (examples.length === 1 ? "example" : examples.length + " examples"),
      description: "only the tests written to show how this code works", ids: examples.map(function (t) { return t.test.id; }) });
  }
  if (examples.length) {
    items.push({ label: examples.length === 1 ? "example" : "examples", kind: vscode.QuickPickItemKind.Separator });
    items = items.concat(examples.map(item));
    if (others.length) items.push({ label: "other tests", kind: vscode.QuickPickItemKind.Separator });
  } else {
    items.push({ label: "one test", kind: vscode.QuickPickItemKind.Separator });
  }
  qp.items = items.concat(others.map(item));
  qp.onDidTriggerItemButton(function (e) {
    var ctx = { adapter: c.adapter, folder: c.folder, index: index, file: file, start: target.start, end: target.end, name: target.name };
    qp.hide();
    if (e.button.act === "debug") debugTest(ctx, e.item.id);
    else if (e.button.act === "run") runTests(ctx, [e.item.id]);
    else if (e.button.act === "tour") startTour({ test: e.item.id });
    else gotoTest(ctx, e.item.id);
  });
  qp.onDidAccept(function () {
    var item = qp.selectedItems[0];
    qp.hide();
    if (!item) return;
    traceHere({ uri: target.doc.uri.toString(), start: target.start, end: target.end, name: target.name }, item.all ? null : item.ids || [item.id]);
  });
  qp.onDidHide(function () { qp.dispose(); });
  qp.show();
}

/* ---- 7. examples: a function's outcomes, and the examples that reach each ------------------------------------- */

/* The outcomes of a document's functions, found by the adapter for its current text (once per text). */
async function outcomesOfFile(c, doc) {
  if (!c.adapter.outcomes) return null;
  var file = doc.uri.fsPath, sha = store.sha1(doc.getText()), hit = outcomeCache[file];
  if (hit && hit.sha1 === sha) return hit.result;
  var result = Promise.resolve(c.adapter.outcomes({ folder: c.folder, file: file, text: doc.getText(), log: log })).then(function (r) {
    if (r.error) log.appendLine("outcomes: " + path.basename(file) + ": " + r.error);
    return r;
  }, function (e) {
    log.appendLine("outcomes: " + path.basename(file) + ": " + e.message);
    return { functions: [], error: e.message };
  });
  outcomeCache[file] = { sha1: sha, result: result };
  return result;
}

/* The function a range is about: the first whose def line is in it (the function itself, not one nested in it),
   else the innermost one around its first line. */
function functionAt(found, start, end) {
  var fs_ = (found && found.functions) || [], best = null;
  fs_.forEach(function (f) { if (f.def >= start && f.def <= end && (!best || f.def < best.def)) best = f; });
  if (best) return best;
  fs_.forEach(function (f) { if (f.start <= start && start <= f.end && (!best || f.end - f.start < best.end - best.start)) best = f; });
  return best;
}

/* Each outcome with the tests reaching it and the examples among them (both null if the index cannot tell). */
function outcomeRows(index, file, fo, doctests) {
  return fo.outcomes.map(function (o) {
    var tests = store.reaching(index, file, o);
    return { o: o, tests: tests, examples: tests && tests.filter(function (i) { return store.isExample(index.tests[i], doctests); }) };
  });
}

function outcomeWhere(o) {
  return "line " + o.line + (o.kind === "branch" ? " → " + (o.to > 0 ? "line " + o.to : "leaves") : "");
}

/* A picker of a function's outcomes: Enter traces the examples reaching one (its tests if it has none). */
async function outcomesHere(arg) {
  var target = await targetOf(arg);
  if (!target) return null;
  var c = contextFor(target.doc);
  if (!c || !c.adapter.outcomes) { vscode.window.showWarningMessage("TestLens cannot find outcomes in " + target.doc.languageId + " files yet."); return null; }
  var index = await needIndex(c, target.doc);
  if (!index) return null;
  c.index = index;
  var file = store.real(target.doc.uri.fsPath);
  if (store.stale(index, file, target.doc.getText())) {
    var b = await vscode.window.showWarningMessage("TestLens: " + path.basename(file) + " changed since it was indexed, so the tests' lines no longer match it. Reindex it first.", "Reindex this file");
    if (b) await reindexHere(null, true);
    return null;
  }
  var found = await outcomesOfFile(c, target.doc);
  if (found && found.error) { vscode.window.showErrorMessage("TestLens: cannot find the outcomes of " + path.basename(file) + ": " + found.error, "Show log").then(function (x) { if (x) log.show(); }); return null; }
  var fo = functionAt(found, target.start, target.end);
  if (!fo) { vscode.window.showInformationMessage("TestLens: there is no function at " + describe(target) + "."); return null; }
  var conf = vscode.workspace.getConfiguration("testlens", target.doc.uri);
  var rows = outcomeRows(index, file, fo, conf.get("examples.doctests") !== false);
  var shown = rows.filter(function (r) { return r.examples && r.examples.length; }).length;
  var fn = { uri: target.doc.uri.toString(), start: fo.start, end: fo.end, name: fo.name };
  var qp = vscode.window.createQuickPick();
  qp.title = "Outcomes of " + fo.name + ": " + shown + " of " + rows.length + " have an example";
  qp.placeholder = "Enter traces the examples that reach an outcome, or its tests if it has no example";
  qp.matchOnDescription = true;
  qp.items = rows.map(function (r) {
    var n = r.tests ? r.tests.length : 0, e = r.examples ? r.examples.length : 0;
    return {
      label: (!r.tests ? "$(question)" : e ? "$(lightbulb)" : n ? "$(beaker)" : "$(circle-slash)") + " " + r.o.label,
      description: outcomeWhere(r.o) + " · " + (!r.tests ? "index again to see the tests that take it"
        : e ? e + " example" + (e === 1 ? "" : "s") + (n > e ? ", " + (n - e) + " other test" + (n - e === 1 ? "" : "s") : "")
        : n ? "no example · " + n + " test" + (n === 1 ? " reaches" : "s reach") + " it" : "no test reaches it"),
      detail: r.o.when || r.o.code, row: r
    };
  });
  var ed = vscode.window.visibleTextEditors.filter(function (e) { return e.document.uri.toString() === target.doc.uri.toString(); })[0];
  function mark(items) {
    if (!ed || !items || !items[0]) return;
    var line = items[0].row.o.line - 1, r = new vscode.Range(line, 0, line, 0);
    ed.setDecorations(outcomeLine, [r]);
    ed.revealRange(r, vscode.TextEditorRevealType ? vscode.TextEditorRevealType.InCenterIfOutsideViewport : undefined);
  }
  qp.onDidChangeActive(mark);
  qp.onDidAccept(function () {
    var it = qp.selectedItems[0];
    qp.hide();
    if (!it) return;
    var r = it.row, idx = r.examples && r.examples.length ? r.examples : (r.tests || []).slice(0, conf.get("trace.maxTests"));
    if (!idx.length) {
      vscode.window.showInformationMessage("TestLens: no test reaches \"" + r.o.label + "\" (" + outcomeWhere(r.o) + "). An example of it would be a new test.");
      return;
    }
    traceHere(fn, idx.map(function (i) { return index.tests[i].id; }));
  });
  qp.onDidHide(function () { if (ed) ed.setDecorations(outcomeLine, []); qp.dispose(); });
  qp.show();
  return { function: fo, rows: rows };
}

/* ---- 3. run, debug, go to ------------------------------------------------------------------------------------- */

function runTests(ctx, ids) {
  return ctx.adapter.runInTerminal({ folder: ctx.folder, index: ctx.index, tests: ids });
}

async function gotoTest(ctx, id) {
  var at = ctx.adapter.locate(ctx.index, id);
  if (!at) { vscode.window.showWarningMessage("TestLens: cannot find where " + id + " is defined."); return; }
  return openAt(at.file, at.line);
}

async function openAt(file, line) {
  var doc = await vscode.workspace.openTextDocument(vscode.Uri.file(file));
  var r = new vscode.Range(Math.max(line - 1, 0), 0, Math.max(line - 1, 0), 0);
  await vscode.window.showTextDocument(doc, { viewColumn: vscode.ViewColumn.One, selection: r });
}

/* Where debugging a test should stop. For a whole function: its first statement, in the file as it is now (every
   call runs it; its def line runs at import, and an index older than the file has its lines shifted). For lines
   chosen inside one: the first of them the test runs, if the index is up to date, else the first of them. */
function firstLineRun(ctx, id) {
  var text = fs.readFileSync(ctx.file, "utf8");
  var first = ctx.adapter.firstStatement ? ctx.adapter.firstStatement(text.split("\n"), ctx.start) : null;
  if (first && first <= ctx.end) return first;
  if (store.stale(ctx.index, ctx.file, text)) return ctx.start;
  var tests = store.testsFor(ctx.index, ctx.file, ctx.start, ctx.end);
  for (var i = 0; i < tests.length; i++) if (tests[i].test.id === id) return Math.min.apply(null, tests[i].lines);
  return ctx.start;
}

async function debugTest(ctx, id) {
  var line = firstLineRun(ctx, id);
  var uri = vscode.Uri.file(ctx.file);
  var have = vscode.debug.breakpoints.some(function (b) {
    return b.location && b.location.uri.fsPath === uri.fsPath && b.location.range.start.line === line - 1;
  });
  var bp = null;
  if (!have) {
    bp = new vscode.SourceBreakpoint(new vscode.Location(uri, new vscode.Position(line - 1, 0)), true);
    vscode.debug.addBreakpoints([bp]);
  }
  var config = await ctx.adapter.debugConfig({ folder: ctx.folder, index: ctx.index, tests: [id] });
  log.appendLine("\n== debug " + id + " stopping at " + path.basename(ctx.file) + ":" + line + "\n" + JSON.stringify(config, null, 2));
  var started = await vscode.debug.startDebugging(ctx.folder, config);
  if (!bp) return started;
  if (!started) { vscode.debug.removeBreakpoints([bp]); return false; }
  var sub = vscode.debug.onDidTerminateDebugSession(function (s) {
    if (s.name !== config.name) return;
    vscode.debug.removeBreakpoints([bp]);
    sub.dispose();
  });
  return true;
}

/* ---- 4. trace ------------------------------------------------------------------------------------------------- */

/* Why tests the index says run some code recorded no call of it: another copy of the file ran (the package is
   installed as a copy, or imported from another checkout), or the tests ran with another interpreter than the
   index was made with. "" if neither shows. */
function whyNoCalls(index, trace, file) {
  var why = [];
  var errs = (trace.diagnostics && trace.diagnostics.collectErrors) || [];
  if (errs.length) {
    var lines = errs[0].text.trim().split("\n"), last = lines[lines.length - 1];
    why.push("the tests could not be imported (" + errs[0].nodeid + ": " + last + "), so none of them ran. The log has the whole error." +
      (/No module named/.test(last) ? " A package of the project is not importable on its own: install it (pip install -e .) or add its folder to pytest's pythonpath setting." : ""));
  }
  if (trace.elsewhere && trace.elsewhere.length) {
    why.push("the tests ran " + trace.elsewhere[0] + (trace.elsewhere.length > 1 ? " (and " + (trace.elsewhere.length - 1) + " more)" : "") +
      ", not " + file + ": the package is imported from another copy (installed as a copy in that environment, or another" +
      " checkout first on the path). Installing it in editable mode (pip install -e .) makes the tests run this file.");
  }
  var d = trace.diagnostics || {};
  var displaced = Object.keys(d.displaced || {});
  if (displaced.length) {
    why.push("something replaced TestLens's trace function during the tests (" + d.displaced[displaced[0]] + " after " + displaced[0] +
      "): a plugin or the code under test calls sys.settrace, so nothing after it could be recorded.");
  }
  if (index.python && trace.python && index.python !== trace.python) {
    why.push("the index was made with " + index.python + " but this ran with " + trace.python +
      " (the interpreter selected changed): reindex, or select the interpreter the index was made with.");
  }
  return why.join(" Also, ");
}

/* Trace some code through its tests, and show its calls test by test (the trace panel), or what it calls with the
   docs of each ("calls": the calls panel). */
async function traceHere(arg, ids, show) {
  var target = await targetOf(arg);
  if (!target) return;
  var c = contextFor(target.doc);
  if (!c) { vscode.window.showWarningMessage("TestLens has no adapter for " + target.doc.languageId + " files yet."); return; }
  var index = await needIndex(c, target.doc);
  if (!index) return;
  var file = store.real(target.doc.uri.fsPath);
  var conf = vscode.workspace.getConfiguration("testlens", target.doc.uri);
  var found = store.testsFor(index, file, target.start, target.end);
  if (!ids) {
    ids = store.examplesFirst(found, conf.get("examples.doctests") !== false).slice(0, conf.get("trace.maxTests")).map(function (t) { return t.test.id; });
    if (!ids.length) { vscode.window.showInformationMessage("TestLens: no test runs " + describe(target) + "."); return; }
  }
  if (target.doc.isDirty) await target.doc.save();
  var out = path.join(os.tmpdir(), "testlens-trace-" + process.pid + "-" + Date.now() + ".json");
  var ctx = { adapter: c.adapter, folder: c.folder, index: index, file: file, start: target.start, end: target.end, name: target.name };
  try {
    await vscode.window.withProgress({
      location: vscode.ProgressLocation.Notification, cancellable: true,
      title: "TestLens: tracing " + describe(target) + " through " + ids.length + " test" + (ids.length === 1 ? "" : "s")
    }, function (progress, token) {
      log.appendLine("\n== trace " + describe(target) + ": " + ids.join(" "));
      return c.adapter.trace({ folder: c.folder, index: index, file: file, start: target.start, end: target.end, tests: ids,
        limits: { maxCalls: conf.get("trace.maxCalls"), maxSteps: conf.get("trace.maxSteps") }, out: out, log: log, token: token });
    });
  } catch (e) {
    if (e.message !== "cancelled") vscode.window.showErrorMessage("TestLens: " + e.message, "Show log").then(function (b) { if (b) log.show(); });
    return;
  }
  var trace = JSON.parse(fs.readFileSync(out, "utf8"));
  try { fs.unlinkSync(out); fs.unlinkSync(out + ".spec.json"); } catch (e) { /* the temp dir's own cleanup will do */ }
  var none = trace.tests.every(function (t) { return !t.calls.length; });
  var why = none ? whyNoCalls(index, trace, file) : "";
  if (none) {
    log.appendLine("trace: no call of " + describe(target) + " recorded in " + trace.tests.length + " tests" + (why ? ": " + why : ""));
    log.appendLine("trace: index made with " + (index.python || "an unrecorded interpreter") + "; this trace: " + JSON.stringify({
      python: trace.python, file: trace.file, start: trace.start, end: trace.end,
      outcomes: trace.tests.map(function (t) { return t.id + " " + t.outcome; }), diagnostics: trace.diagnostics }, null, 1));
    vscode.window.showWarningMessage("TestLens: " + (trace.tests.length ? "the tests ran but never called " + describe(target) + "." : "no test ran.") +
      (why ? " Probably " + why : " The index may be out of date: reindex it."), "Show log").then(function (b) { if (b) log.show(); });
  }
  var source = {};
  for (var l = target.start; l <= target.end && l <= target.doc.lineCount; l++) source[l] = target.doc.lineAt(l - 1).text;
  lastUses[file] = mergeUses(trace);                 /* for finding the docs of names the editor cannot resolve */
  if (show === "calls") {
    var uses = await groupUses(c, lastUses[file]);
    callsView.ctx = Object.assign(ctx, { uses: uses, found: {} });
    callsView.show(trace, { title: "what " + describe(target) + " calls", source: source, uses: uses, why: why, only: "uses" });
    resolveUses(callsView.ctx, target.doc.uri, callsView);
    return trace;
  }
  view.ctx = ctx;
  view.show(trace, { title: describe(target), source: source, why: why });
  return trace;
}

module.exports = { activate: activate, deactivate: deactivate };

/* ---- 5. documentation ----------------------------------------------------------------------------------------- */

function docsSettings(uri) {
  var conf = vscode.workspace.getConfiguration("testlens", uri);
  return { sites: conf.get("docs.sites") || {}, cacheDays: conf.get("docs.cacheDays") || 30, openIn: conf.get("docs.openIn") || "beside" };
}

function contains(r, p) {
  return (p.line > r.start.line || (p.line === r.start.line && p.character >= r.start.character)) &&
    (p.line < r.end.line || (p.line === r.end.line && p.character <= r.end.character));
}

/* The names of the symbols enclosing a position of a file (a class, then its method): its qualified name there. */
async function symbolChain(uri, pos) {
  await vscode.workspace.openTextDocument(uri);
  var level = (await vscode.commands.executeCommand("vscode.executeDocumentSymbolProvider", uri)) || [];
  var chain = [];
  while (level && level.length) {
    var hit = null, hitSize = Infinity;
    level.forEach(function (s) {
      var r = s.range || (s.location && s.location.range);
      if (!r || !contains(r, pos)) return;
      var size = (r.end.line - r.start.line) * 10000 + (r.end.character - r.start.character);
      if (size < hitSize) { hit = s; hitSize = size; }
    });
    if (!hit) break;
    chain.push(hit);
    level = hit.children;
  }
  var K = vscode.SymbolKind, containers = [K.Class, K.Function, K.Method, K.Constructor, K.Interface, K.Struct, K.Enum, K.Module, K.Namespace];
  var names = [];
  chain.forEach(function (s, i) {
    var last = i === chain.length - 1;
    if (last && s.selectionRange && contains(s.selectionRange, pos)) names.push(s.name);
    else if (!last && containers.indexOf(s.kind) >= 0) names.push(s.name);
  });
  return names;
}

/* What the name at a position is: {module, qualname, receiver?} from where the language server says it is defined,
   or from the latest trace (a call made on that line under that name), or {project: true, uri, line} for the
   project's own code. */
async function docsTarget(c, doc, pos) {
  var wr = doc.getWordRangeAtPosition(pos), word = wr ? doc.getText(wr) : "";
  var defs = (await vscode.commands.executeCommand("vscode.executeDefinitionProvider", doc.uri, pos)) || [];
  var roots = [c.folder.uri.fsPath].concat(c.index ? [c.index.root, c.index.rundir] : []);
  for (var i = 0; i < defs.length; i++) {
    var d = defs[i], uri = d.targetUri || d.uri, range = d.targetSelectionRange || d.targetRange || d.range;
    if (!uri || !range) continue;
    var mod = c.adapter.moduleOf(uri.fsPath, roots);
    if (!mod) continue;
    if (mod.project) return { project: true, uri: uri, line: range.start.line + 1, word: word };
    return { module: mod.module, qualname: (await symbolChain(uri, range.start)).join("."), word: word };
  }
  var line = pos.line + 1;
  var u = (lastUses[store.real(doc.uri.fsPath)] || []).filter(function (u) {
    var q = u.qualname.replace(/\.__init__$/, "").split(".");
    return u.lines.indexOf(line) >= 0 && q[q.length - 1] === word;
  })[0];
  if (u) {
    if (u.project) return { project: true, uri: vscode.Uri.file(u.file), line: u.line, word: word };
    return { module: u.module, qualname: u.qualname, receiver: u.receiver, word: word, fromTrace: true };
  }
  return { word: word };
}

async function openDocs(arg) {
  var doc, pos;
  if (arg && arg.uri) {
    doc = await vscode.workspace.openTextDocument(vscode.Uri.parse(arg.uri));
    pos = new vscode.Position(arg.line, arg.character);
  } else {
    var ed = vscode.window.activeTextEditor;
    if (!ed) return null;
    doc = ed.document;
    pos = ed.selection.active;
  }
  var c = contextFor(doc);
  if (!c) { vscode.window.showWarningMessage("TestLens has no adapter for " + doc.languageId + " files yet."); return null; }
  var t = await docsTarget(c, doc, pos);
  if (t.project) {
    var b = await vscode.window.showInformationMessage("TestLens: " + t.word + " is this project's own (" + path.basename(t.uri.fsPath) + ":" + t.line + "), with no published docs.", "Go to it");
    if (b) await openAt(t.uri.fsPath, t.line);
    return t;
  }
  if (!t.module) {
    vscode.window.showInformationMessage("TestLens: cannot tell what " + (t.word || "this") + " is: the language server finds no definition. " +
      "Tracing the code around it (Ctrl+Alt+Shift+T) records what it calls, and then its docs can be found.");
    return t;
  }
  var settings = docsSettings(doc.uri);
  var r = await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: "TestLens: finding the docs of " + t.word },
    function () { return docs.find(c.adapter, c.folder, t, settings); });
  await openUrl(r.url, settings);
  if (!r.exact) vscode.window.setStatusBarMessage("TestLens: " + r.name + ": " + r.note, 8000);
  return r;
}

async function openUrl(url, settings) {
  if (settings.openIn === "beside" && !/duckduckgo\.com/.test(url) && await docs.canFrame(url)) {
    try {
      await vscode.commands.executeCommand("simpleBrowser.api.open", vscode.Uri.parse(url), { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true });
      return;
    } catch (e) { log.appendLine("docs: the Simple Browser could not open " + url + ": " + e.message); }
  }
  await vscode.env.openExternal(vscode.Uri.parse(url));
}

/* The traced tests' uses as one list: the same function called in several tests once, with all its lines. */
function mergeUses(trace) {
  var by = {}, order = [];
  trace.tests.forEach(function (t) {
    (t.uses || []).forEach(function (u) {
      var key = u.module + "|" + u.qualname + "|" + (u.receiver || "");
      var m = by[key];
      if (!m) { m = by[key] = Object.assign({}, u, { key: key, count: 0, lines: [], tests: 0, examples: [] }); order.push(key); }
      m.count += u.count;
      m.tests++;
      u.lines.forEach(function (l) { if (m.lines.indexOf(l) < 0) m.lines.push(l); });
      (u.examples || []).forEach(function (e) {
        var a = JSON.stringify(e.args);
        if (m.examples.length < 3 && !m.examples.some(function (x) { return JSON.stringify(x.args) === a; })) m.examples.push(e);
      });
    });
  });
  return order.map(function (k) { by[k].lines.sort(function (a, b) { return a - b; }); return by[k]; })
    .sort(function (a, b) { return a.lines[0] - b.lines[0]; });
}

/* Each use's group: the project, the standard library, or a library (with its installed version). */
async function groupUses(c, uses) {
  var tops = [];
  uses.forEach(function (u) {
    var top = (c.adapter.publicModule ? c.adapter.publicModule(u.module) : u.module).split(".")[0];
    u.top = top;
    if (!u.project && tops.indexOf(top) < 0) tops.push(top);
  });
  var info = { modules: {}, runtime: "" };
  if (tops.length) {
    try { info = await docs.infoFor(c.adapter, c.folder, tops); } catch (e) { log.appendLine("docs: " + e.message); }
  }
  uses.forEach(function (u) {
    var i = info.modules[u.top];
    if (u.project) u.group = "this project";
    else if (i && i.stdlib) u.group = c.adapter.label.split(" ")[0] + " " + (info.runtime || "") + " (standard library and builtins)";
    else if (i && i.dist) u.group = i.dist + " " + i.version;
    else u.group = u.top;
  });
  return uses;
}

/* Find every library use's docs in the background, telling the panel as each is found. */
function resolveUses(ctx, uri, panel) {
  var settings = docsSettings(uri);
  ctx.uses.forEach(function (u) {
    if (u.project) return;
    ctx.found[u.key] = docs.find(ctx.adapter, ctx.folder, { module: u.module, qualname: u.qualname, receiver: u.receiver }, settings)
      .then(function (r) { panel.post({ cmd: "resolved", key: u.key, name: r.name, url: r.url, exact: r.exact, note: r.note, label: r.label }); return r; },
        function (e) { log.appendLine("docs: " + u.module + "." + u.qualname + ": " + e.message); return null; });
  });
}

async function openUseDocs(ctx, key) {
  var u = ctx.uses.filter(function (x) { return x.key === key; })[0];
  if (!u) return;
  if (u.project) return openAt(u.file, u.line);
  var r = await ctx.found[key];
  if (r) await openUrl(r.url, docsSettings(vscode.Uri.file(ctx.file)));
}

/* ---- 6. types ------------------------------------------------------------------------------------------------- */

async function proposeTypes(arg, wholeFile) {
  var target;
  if (wholeFile) {
    var ed = vscode.window.activeTextEditor;
    if (!ed) return null;
    target = { doc: ed.document, start: 1, end: ed.document.lineCount, name: "" };
  } else {
    target = await targetOf(arg);
  }
  if (!target) return null;
  var c = contextFor(target.doc);
  if (!c || !c.adapter.proposeTypes) { vscode.window.showWarningMessage("TestLens cannot propose types for " + target.doc.languageId + " files yet."); return null; }
  var index = await needIndex(c, target.doc);
  if (!index) return null;
  var file = store.real(target.doc.uri.fsPath);
  var conf = vscode.workspace.getConfiguration("testlens", target.doc.uri);
  var ids = store.testsFor(index, file, target.start, target.end).slice(0, conf.get("types.maxTests")).map(function (t) { return t.test.id; });
  var what = wholeFile ? path.basename(file) : describe(target);
  if (!ids.length) { vscode.window.showInformationMessage("TestLens: no test runs " + what + ", so there are no types to go on."); return null; }
  if (target.doc.isDirty) await target.doc.save();
  var out = path.join(os.tmpdir(), "testlens-types-" + process.pid + "-" + Date.now() + ".json");
  var ctx = { adapter: c.adapter, folder: c.folder, index: index, file: file };
  try {
    await vscode.window.withProgress({
      location: vscode.ProgressLocation.Notification, cancellable: true,
      title: "TestLens: recording the types " + ids.length + " test" + (ids.length === 1 ? "" : "s") + " pass to " + what
    }, function (progress, token) {
      log.appendLine("\n== types " + what + ": " + ids.join(" "));
      return c.adapter.trace({ folder: c.folder, index: index, file: file, start: target.start, end: target.end, tests: ids, mode: "types",
        limits: { maxCalls: 200, maxSteps: 0 }, out: out, log: log, token: token });
    });
  } catch (e) {
    if (e.message !== "cancelled") vscode.window.showErrorMessage("TestLens: " + e.message, "Show log").then(function (b) { if (b) log.show(); });
    return null;
  }
  var trace = JSON.parse(fs.readFileSync(out, "utf8"));
  try { fs.unlinkSync(out); fs.unlinkSync(out + ".spec.json"); } catch (e) { /* the temp dir's own cleanup will do */ }
  if (!trace.functions.length) {
    var why = whyNoCalls(index, trace, file);
    log.appendLine("types: no call of " + what + " recorded in " + ids.length + " tests" + (why ? ": " + why : ""));
    log.appendLine("types: index made with " + (index.python || "an unrecorded interpreter") + "; this run: " + JSON.stringify({
      python: trace.python, file: trace.file, outcomes: trace.tests.map(function (t) { return t.id + " " + t.outcome; }),
      diagnostics: trace.diagnostics }, null, 1));
    vscode.window.showWarningMessage("TestLens: " + (trace.tests.length ? "the tests ran but never called " + what + "." : "no test ran.") +
      (why ? " Probably " + why : " The index may be out of date: reindex it."), "Show log").then(function (b) { if (b) log.show(); });
    return null;
  }
  var result;
  try { result = await hints.observe(ctx, target.doc, trace); } catch (e) {
    vscode.window.showErrorMessage("TestLens: " + e.message, "Show log").then(function (b) { if (b) log.show(); });
    return null;
  }
  if (!result) return null;
  function inside(line) { return line + 1 >= target.start && line + 1 <= target.end; }
  var mine = result.proposals.filter(function (p) { return inside(p.edit.line); });
  var names = {};
  trace.functions.forEach(function (f) { names[f.func || f.name] = true; });
  var left = result.skipped.filter(function (s) { return names[s.func]; });
  left.forEach(function (s) { log.appendLine("types: no proposal for " + s.func + " " + s.name + ": " + s.why); });
  var msg = "TestLens: " + (mine.length ? mine.length + " type hint" + (mine.length === 1 ? "" : "s") + " proposed for " + what +
    " from " + ids.length + " test" + (ids.length === 1 ? "" : "s") + ", shown in the editor: double-click one to insert it."
    : "nothing to propose for " + what + ": its parameters and results are annotated, or were never seen.") +
    (left.length ? " " + left.length + " left out (the log says why)." : "");
  var buttons = mine.length ? ["Review all…", "Clear"] : [];
  vscode.window.showInformationMessage.apply(vscode.window, [msg].concat(buttons)).then(function (b) {
    if (b === "Review all…") hints.review(target.doc, function (p) { return inside(p.edit.line); });
    else if (b === "Clear") hints.clear(target.doc.uri);
  });
  return { proposals: mine, skipped: left };
}
