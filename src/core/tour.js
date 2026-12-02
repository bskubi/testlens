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

function TourView(handlers, icon) {
  this.handlers = handlers;         /* {open(file, line)} */
  this.icon = icon;                 /* the panel's tab icon (a file path), if any */
  this.panel = null;
  this.run = null;                  /* the tour running: {name, test, state, session, threadId, seen, status, at, ...} */
  this.last = null;                 /* what the panel shows, for a panel opened (or reopened) after the tour started */
}

/* ---- the panel ---- */

/* The tour's panel, beside the code: made, or brought forward without taking the focus. */
TourView.prototype.show = function () {
  if (this.panel) { this.panel.reveal(vscode.ViewColumn.Beside, true); return this.panel; }
  var self = this;
  var p = this.panel = vscode.window.createWebviewPanel("testlens.tour", "Tour", { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true },
    { enableScripts: true, retainContextWhenHidden: true });
  if (this.icon) p.iconPath = vscode.Uri.file(this.icon);
  p.webview.html = page();
  p.webview.onDidReceiveMessage(function (m) {
    if (m.cmd === "next") self.next();
    else if (m.cmd === "stop") self.stop();
    else if (m.cmd === "open" && m.file) self.handlers.open(m.file, m.line || 1);
    else if (m.cmd === "ready" && self.last) p.webview.postMessage(self.last);
  });
  p.onDidDispose(function () { if (self.panel === p) self.panel = null; });
  return p;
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
  this.run = { name: config.name, test: ctx.test, state: state, session: null, threadId: null, seen: 0, status: "starting",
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
    steps: st.steps.map(function (s) { return { n: s.n, describe: s.describe, file: s.file, line: s.line, reached: reached[s.n] || null }; }),
    done: st.done, missed: st.missed || [], problems: st.problems || []
  });
};

function page() {
  return '<!doctype html><html><head><meta charset="utf-8"><style>' +
    'body{font-family:var(--vscode-font-family);font-size:var(--vscode-font-size);color:var(--vscode-foreground);padding:0 10px 16px;line-height:1.45}' +
    'h2{font-size:1em;margin:12px 0 4px} .muted{color:var(--vscode-descriptionForeground)}' +
    '.status{margin:10px 0;padding:8px 10px;border-radius:4px;background:var(--vscode-textBlockQuote-background);border-left:3px solid var(--vscode-focusBorder)}' +
    '.say{font-size:1.08em;margin:6px 0 8px} .intro{margin:8px 0 4px}' +
    'button{background:var(--vscode-button-background);color:var(--vscode-button-foreground);border:0;padding:5px 12px;border-radius:2px;cursor:pointer;margin-right:6px}' +
    'button.secondary{background:var(--vscode-button-secondaryBackground);color:var(--vscode-button-secondaryForeground)}' +
    'button:disabled{opacity:.5;cursor:default}' +
    'table{border-collapse:collapse;width:100%;margin:4px 0 8px;font-family:var(--vscode-editor-font-family);font-size:.92em}' +
    'td{padding:3px 6px;border-top:1px solid var(--vscode-panel-border);vertical-align:top} td.n{white-space:nowrap;font-weight:600}' +
    'td.t{color:var(--vscode-descriptionForeground);white-space:nowrap} td.v{word-break:break-all;white-space:pre-wrap}' +
    'ol{padding-left:22px;margin:6px 0} li{margin:3px 0} li.cur{font-weight:600} li.done{color:var(--vscode-descriptionForeground)}' +
    'li.missed{color:var(--vscode-errorForeground)} a{color:var(--vscode-textLink-foreground);cursor:pointer;text-decoration:none}' +
    '.problem{color:var(--vscode-errorForeground)}' +
    '</style></head><body><div id="root"><p class="muted">No tour is running. Start one with <b>Start tour</b> above a test that ' +
    'takes the <code>tour</code> fixture.</p></div><script>' +
    'const vscode=acquireVsCodeApi();const root=document.getElementById("root");' +
    'function esc(s){return String(s==null?"":s).replace(/[&<>"]/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;","\\"":"&quot;"}[c]))}' +
    'function base(f){return String(f||"").split(/[\\\\/]/).pop()}' +
    'function link(w){return w?`<a data-file="${esc(w.file)}" data-line="${w.line}">${esc(base(w.file))}:${w.line}</a>`:""}' +
    'function values(vs){return vs&&vs.length?"<table>"+vs.map(v=>`<tr><td class="n">${esc(v[0])}</td><td class="t">${esc(v[1])}</td><td class="v">${esc(v[2])}</td></tr>`).join("")+"</table>":""}' +
    'function render(d){let h=`<h2>${esc(d.test.split("::").pop())}</h2>`;' +
    'if(d.intro)h+=`<p class="intro">${esc(d.intro)}</p>`;' +
    'const total=d.steps.length,cur=d.at?d.steps.find(s=>s.n===d.at):null;let st="";' +
    'if(d.status==="starting")st="Starting the test under the debugger.";' +
    'else if(d.status==="failed")st="The debugger did not start. The TestLens log may say why.";' +
    'else if(d.status==="running")st="Running"+(d.next?` to step ${d.next}.`:".");' +
    'else if(d.status==="paused"&&cur)st=`Step ${cur.n} of ${total}`;' +
    'else if(d.status==="paused")st=`Paused at your breakpoint or step${d.pausedAt?" in "+link(d.pausedAt):""}. `+(d.next?`Step ${d.next} is next.`:"No steps are left.");' +
    'else if(d.status==="finished"){const m=d.missed||[];st=d.done?(m.length?`The test ended. ${m.length===1?"Step "+m[0]+" never happened":"Steps "+m.join(", ")+" never happened"}: the tour is out of date.`:`The tour is over: all ${total} steps happened.`):"The test ended before the tour did. The test may have failed: its output is in the Debug Console."}' +
    'h+=`<div class="status">${st}`;' +
    'if(cur&&cur.reached){h+=`<div class="say">${esc(cur.reached.say||cur.describe)}</div>`+values(cur.reached.values)+`<div class="muted">${esc(cur.describe)}${cur.reached.where?" · "+(cur.reached.where.raised?"raised in ":"")+link(cur.reached.where):""}</div>`}' +
    'h+="</div>";' +
    'if(d.status==="paused"||d.status==="running")h+=`<button id="next" ${d.status!=="paused"?"disabled":""}>${d.next?"Next: step "+d.next:"Continue to the end"}</button><button id="stop" class="secondary">Stop the tour</button>`;' +
    '(d.problems||[]).forEach(p=>{h+=`<p class="problem">${esc(p)}</p>`});' +
    'if(total){h+="<h2>Steps</h2><ol>"+d.steps.map(s=>{const c=s.n===d.at?"cur":(d.missed||[]).includes(s.n)?"missed":s.reached?"done":"";' +
    'return `<li class="${c}">${esc(s.reached&&s.reached.say?s.reached.say:s.describe)}</li>`}).join("")+"</ol>"}' +
    'root.innerHTML=h;const n=document.getElementById("next");if(n)n.onclick=()=>vscode.postMessage({cmd:"next"});' +
    'const s=document.getElementById("stop");if(s)s.onclick=()=>vscode.postMessage({cmd:"stop"});' +
    'root.querySelectorAll("a[data-file]").forEach(a=>a.onclick=()=>vscode.postMessage({cmd:"open",file:a.dataset.file,line:+a.dataset.line}))}' +
    'window.addEventListener("message",e=>{if(e.data.cmd==="show")render(e.data)});vscode.postMessage({cmd:"ready"});' +
    '</script></body></html>';
}

module.exports = { TourView: TourView, page: page };
