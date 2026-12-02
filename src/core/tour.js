/* Tours: a test written as a tour (the `tour` fixture of python/testlens_tour) run under the debugger, which stops
   at each of its steps; this panel, an editor tab beside the code (so the Run and Debug view and the Debug Console
   stay open with it), shows the step's narration and values, and Next continues.

   The test writes its state to a JSON file as it goes (the steps declared, each one reached with its narration
   rendered from the program's values, and at the end the steps that never happened). This file watches the debug
   session's messages: at each stop it reads that state, and if a new step was reached since the last stop, the stop
   is that step's; otherwise it is the user's own breakpoint or a step of theirs, and the view says which step is
   next. Nothing here knows a language: the adapter makes the launch configuration (tourConfig). */
"use strict";
var vscode = require("vscode");
var fs = require("fs"), path = require("path"), os = require("os");

function TourView(handlers, media) {
  this.handlers = handlers;         /* {open(file, line)} */
  this.media = media;               /* the extension's media folder: the page's script, styles, libraries and icon */
  this.panel = null;
  this.run = null;                  /* the tour running: {name, test, state, session, threadId, seen, status, at, ...} */
  this.last = null;                 /* what the panel shows, for a panel opened (or reopened) after the tour started */
}

/* ---- the panel ---- */

/* The tour's panel, beside the code: made, or brought forward without taking the focus. */
TourView.prototype.show = function () {
  if (this.panel) { this.panel.reveal(vscode.ViewColumn.Beside, true); return this.panel; }
  var self = this;
  var media = this.media;
  var p = this.panel = vscode.window.createWebviewPanel("testlens.tour", "Tour", { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true },
    { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [vscode.Uri.file(media)] });
  p.iconPath = vscode.Uri.file(path.join(media, "tour.svg"));
  p.webview.html = page(function (name) { return p.webview.asWebviewUri(vscode.Uri.file(path.join(media, name))).toString(); });
  p.webview.onDidReceiveMessage(function (m) {
    if (m.cmd === "next") self.next();
    else if (m.cmd === "stop") self.stop();
    else if (m.cmd === "open" && m.file) self.handlers.open(m.file, m.line || 1);
    else if (m.cmd === "save" && m.name) self.save(m);
    else if (m.cmd === "copyText") {
      vscode.env.clipboard.writeText(m.text || "");
      vscode.window.setStatusBarMessage("TestLens: copied " + (m.what || "the visual") + " as SVG text.", 5000);
    }
    else if (m.cmd === "ready" && self.last) p.webview.postMessage(self.last);
  });
  p.onDidDispose(function () { if (self.panel === p) self.panel = null; });
  return p;
};

/* Save a visual the panel sends (an SVG's text, or a PNG in base64), where the user chooses: by default in the
   workspace folder, named after the test, the step and the kind of visual. */
TourView.prototype.save = async function (m) {
  var ext = path.extname(m.name).slice(1);
  var where = (this.run && this.run.folder) || os.homedir();
  var uri = await vscode.window.showSaveDialog({
    defaultUri: vscode.Uri.file(path.join(where, m.name)), saveLabel: "Save",
    filters: ext === "png" ? { "PNG image": ["png"] } : { "SVG image": ["svg"] }
  });
  if (!uri) return null;
  fs.writeFileSync(uri.fsPath, m.encoding === "base64" ? Buffer.from(m.data, "base64") : m.data);
  vscode.window.setStatusBarMessage("TestLens: saved " + path.basename(uri.fsPath) + ".", 5000);
  return uri.fsPath;
};

TourView.prototype.post = function (data) {
  this.last = data;
  if (this.panel) {
    this.panel.title = data.status === "finished" ? "Tour (ended)" : data.at ? "Tour: step " + data.at : "Tour";
    this.panel.webview.postMessage(data);
  }
};

/* ---- a tour's run ---- */

TourView.prototype.start = async function (ctx) {
  if (this.run && this.run.session) await this.stop();
  var state = path.join(os.tmpdir(), "testlens-tour-" + process.pid + "-" + Date.now() + ".json");
  var config = await ctx.adapter.tourConfig({ folder: ctx.folder, index: ctx.index, test: ctx.test, state: state });
  this.run = { name: config.name, test: ctx.test, state: state, folder: ctx.folder.uri.fsPath, session: null, threadId: null, seen: 0, status: "starting",
    at: null, pausedAt: null };
  this.show();
  this.refresh();
  var started = await vscode.debug.startDebugging(ctx.folder, config);
  if (!started) { this.run.status = "failed"; this.refresh(); return false; }
  var self = this, run = this.run;
  run.poll = setInterval(function () { if (self.run === run) self.refresh(); }, 400);     /* steps declared, as they are */
  return config;
};

/* The debug adapter's messages for the tour's session (registerDebugAdapterTrackerFactory). */
TourView.prototype.tracker = function (session) {
  var run = this.run, self = this;
  if (!run || session.configuration.name !== run.name) return undefined;
  run.session = session;
  return {
    onDidSendMessage: function (m) {
      if (self.run !== run) return;
      if (m.type === "event" && m.event === "stopped") {
        run.threadId = m.body && m.body.threadId;
        var st = self.state(), reached = st ? st.reached.length : 0;
        run.at = reached > run.seen ? st.reached[reached - 1].step : null;    /* a new step reached: this stop is its */
        run.seen = reached;
        run.status = "paused";
        run.pausedAt = null;
        self.refresh();
      } else if (m.type === "response" && m.command === "stackTrace" && m.success && run.status === "paused" && !run.pausedAt) {
        var top = m.body && m.body.stackFrames && m.body.stackFrames[0];
        if (top && top.source && top.source.path) { run.pausedAt = { file: top.source.path, line: top.line, func: top.name }; self.refresh(); }
      } else if (m.type === "event" && m.event === "continued") {
        run.status = "running"; run.at = null; self.refresh();
      } else if (m.type === "event" && (m.event === "terminated" || m.event === "exited")) {
        self.finished(run);
      }
    },
    onExit: function () { self.finished(run); }
  };
};

TourView.prototype.finished = function (run) {
  if (run.status === "finished") return;
  run.status = "finished";
  run.at = null;
  if (run.poll) clearInterval(run.poll);
  var self = this;
  setTimeout(function () { if (self.run === run) self.refresh(); }, 300);      /* the test's last write */
  this.refresh();
};

TourView.prototype.state = function () {
  try { return JSON.parse(fs.readFileSync(this.run.state, "utf8")); } catch (e) { return null; }
};

TourView.prototype.next = function () {
  var run = this.run;
  if (!run || !run.session || run.status !== "paused") return false;
  run.session.customRequest("continue", run.threadId != null ? { threadId: run.threadId } : {});
  run.status = "running";
  this.refresh();
  return true;
};

TourView.prototype.stop = function () {
  var run = this.run;
  if (!run || !run.session) return Promise.resolve();
  return Promise.resolve(vscode.debug.stopDebugging(run.session));
};

/* What the view shows, from the run and its state file. */
TourView.prototype.refresh = function () {
  var run = this.run;
  if (!run) return;
  var st = this.state() || { steps: [], reached: [], intro: null, done: false, missed: [], problems: [] };
  var reached = {};
  st.reached.forEach(function (r) { reached[r.step] = r; });
  var next = null;
  st.steps.forEach(function (s) { if (!reached[s.n] && next === null) next = s.n; });
  this.post({
    cmd: "show", test: run.test, status: run.status, at: run.at, pausedAt: run.pausedAt, next: next, intro: st.intro,
    steps: st.steps.map(function (s) { return { n: s.n, describe: s.describe, file: s.file, line: s.line, at: s.at, reached: reached[s.n] || null }; }),
    diagrams: st.diagrams || {},
    done: st.done, missed: st.missed || [], problems: st.problems || []
  });
};

/* The panel's page: media/tour-panel.js draws it, with the bundled Mermaid and Vega-Lite (media/vendor). uri(name):
   a file of media/ as the webview may load it. */
function page(uri) {
  uri = uri || function (n) { return n; };
  var scripts = ["vendor/mermaid.min.js", "vendor/vega.min.js", "vendor/vega-lite.min.js", "vendor/vega-embed.min.js", "tour-panel.js"];
  return '<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="' + uri("tour-panel.css") + '"></head><body>' +
    '<div id="text"><p class="muted">No tour is running. Start one with <b>Start tour</b> above a test that takes the ' +
    '<code>tour</code> fixture.</p></div><div id="visual"></div>' +
    scripts.map(function (s) { return '<script src="' + uri(s) + '"></script>'; }).join("") + '</body></html>';
}

module.exports = { TourView: TourView, page: page };
