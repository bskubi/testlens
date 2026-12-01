/* The trace panel: each test's calls of the traced code as worked examples (arguments with their types, the call
   stack that led there, the lines it ran with what each set, what it returned or raised), and the test's failure.
   Choosing a call or a step shows its values in the editor (inline.js); the arrow keys walk the steps. */
"use strict";
var vscode = require("vscode");
var path = require("path");

function View(handlers, kind) {
  this.kind = kind || "trace";
  this.panel = null;
  this.handlers = handlers;      /* {inline(trace, t, c, k), open(file, line), debug(id), run(id), goto(id), docs(key), clear()} */
  this.trace = null;
}

/* meta: {title, source: {line: text}, uses: [the calls the traced code made, merged over the tests, each with its group]} */
View.prototype.show = function (trace, meta) {
  var self = this;
  this.trace = trace;
  if (!this.panel) {
    this.panel = vscode.window.createWebviewPanel("testlens." + this.kind, "TestLens", { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true },
      { enableScripts: true, retainContextWhenHidden: true });
    this.panel.onDidDispose(function () { self.panel = null; self.handlers.clear(); });
    this.panel.webview.onDidReceiveMessage(function (m) { self.receive(m); });
  }
  this.panel.title = "TestLens: " + meta.title.charAt(0).toUpperCase() + meta.title.slice(1);
  this.panel.webview.html = html(trace, meta, nonce());
  this.panel.reveal(vscode.ViewColumn.Beside, true);
};

/* A message to the panel (the docs of a call, found after the panel was shown). */
View.prototype.post = function (m) {
  if (this.panel) this.panel.webview.postMessage(m);
};

View.prototype.receive = function (m) {
  var h = this.handlers, t = this.trace;
  if (m.cmd === "inline") h.inline(t, m.test, m.call, m.step);
  else if (m.cmd === "open") h.open(m.file, m.line);
  else if (m.cmd === "debug") h.debug(m.id);
  else if (m.cmd === "run") h.run(m.id);
  else if (m.cmd === "goto") h.goto(m.id);
  else if (m.cmd === "docs") h.docs(m.key);
  else if (m.cmd === "clear") h.clear();
};

function nonce() {
  var s = "", c = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  for (var i = 0; i < 32; i++) s += c.charAt(Math.floor(Math.random() * c.length));
  return s;
}

function html(trace, meta, n) {
  var data = JSON.stringify({ trace: trace, meta: meta }).replace(/</g, "\\u003c");
  return '<!doctype html><html><head><meta charset="utf-8">' +
    '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'nonce-' + n + '\'; script-src \'nonce-' + n + '\';">' +
    '<style nonce="' + n + '">' + CSS + '</style></head><body><div id="app"></div>' +
    '<script nonce="' + n + '">var DATA = ' + data + ';' + SCRIPT + '</script></body></html>';
}

var CSS = [
  "body { font-family: var(--vscode-font-family); font-size: var(--vscode-font-size); color: var(--vscode-foreground); padding: 0 12px 40px; }",
  "code, .mono, pre { font-family: var(--vscode-editor-font-family); font-size: var(--vscode-editor-font-size); }",
  "h1 { font-size: 1.1em; font-weight: 600; margin: 12px 0 2px; }",
  ".sub { color: var(--vscode-descriptionForeground); margin-bottom: 10px; }",
  ".hint { color: var(--vscode-descriptionForeground); font-size: .92em; }",
  "details.test { border-top: 1px solid var(--vscode-panel-border); padding: 6px 0; }",
  "details.test > summary { cursor: pointer; display: flex; gap: 8px; align-items: baseline; flex-wrap: wrap; }",
  ".ok { color: var(--vscode-testing-iconPassed, #3fb950); } .bad { color: var(--vscode-testing-iconFailed, #f85149); } .skip { color: var(--vscode-descriptionForeground); }",
  ".id { font-family: var(--vscode-editor-font-family); overflow-wrap: anywhere; }",
  ".actions { margin-left: auto; display: flex; gap: 4px; }",
  "button { font: inherit; font-size: .9em; color: var(--vscode-button-secondaryForeground); background: var(--vscode-button-secondaryBackground); border: 0; border-radius: 3px; padding: 2px 8px; cursor: pointer; }",
  "button:hover { background: var(--vscode-button-secondaryHoverBackground); }",
  "button.primary { color: var(--vscode-button-foreground); background: var(--vscode-button-background); }",
  "pre.error { white-space: pre-wrap; background: var(--vscode-textCodeBlock-background); border-left: 3px solid var(--vscode-testing-iconFailed, #f85149); padding: 6px 8px; max-height: 260px; overflow: auto; }",
  ".call { margin: 8px 0 8px 14px; border-left: 2px solid var(--vscode-panel-border); padding-left: 10px; }",
  ".call.sel { border-left-color: var(--vscode-focusBorder); }",
  ".callhead { cursor: pointer; font-family: var(--vscode-editor-font-family); overflow-wrap: anywhere; }",
  ".callhead:hover { text-decoration: underline; }",
  ".label { color: var(--vscode-descriptionForeground); font-size: .85em; text-transform: uppercase; letter-spacing: .04em; margin-top: 6px; }",
  "details.sec { margin-top: 4px; } details.sec > summary { cursor: pointer; padding: 1px 0; } details.sec > summary:hover .label { color: var(--vscode-foreground); }",
  "details.sec > summary .hint { font-size: .85em; } details.sec[open] > summary .hint { display: none; }",
  "table { border-collapse: collapse; margin: 2px 0; } td { padding: 1px 10px 1px 0; vertical-align: top; }",
  "td.n { font-family: var(--vscode-editor-font-family); } td.t { color: var(--vscode-symbolIcon-classForeground, #4ec9b0); font-family: var(--vscode-editor-font-family); font-size: .92em; } td.v { font-family: var(--vscode-editor-font-family); overflow-wrap: anywhere; }",
  ".stack a, a.loc { color: var(--vscode-textLink-foreground); cursor: pointer; text-decoration: none; font-family: var(--vscode-editor-font-family); }",
  ".stack a:hover, a.loc:hover { text-decoration: underline; }",
  ".steps { font-family: var(--vscode-editor-font-family); }",
  ".step { display: grid; grid-template-columns: 3.2em minmax(0, 1fr); gap: 8px; padding: 1px 4px; cursor: pointer; border-radius: 3px; }",
  ".step:hover { background: var(--vscode-list-hoverBackground); }",
  ".step.sel { background: var(--vscode-list-activeSelectionBackground); color: var(--vscode-list-activeSelectionForeground); }",
  ".ln { color: var(--vscode-editorLineNumber-foreground); text-align: right; }",
  ".src { white-space: pre; overflow: hidden; text-overflow: ellipsis; }",
  ".set { color: var(--vscode-debugTokenExpression-value, var(--vscode-descriptionForeground)); padding-left: 1.5em; white-space: pre-wrap; overflow-wrap: anywhere; }",
  ".step.sel .set { color: inherit; }",
  ".result { margin-top: 4px; font-family: var(--vscode-editor-font-family); overflow-wrap: anywhere; }",
  ".raise { color: var(--vscode-testing-iconFailed, #f85149); }",
  ".none { color: var(--vscode-descriptionForeground); font-style: italic; }",
  "h2 { font-size: 1em; font-weight: 600; margin: 14px 0 2px; }",
  ".uses { margin-bottom: 14px; }",
  ".group { margin: 8px 0 2px; color: var(--vscode-descriptionForeground); font-size: .85em; text-transform: uppercase; letter-spacing: .04em; }",
  ".use { padding: 3px 0 3px 10px; border-left: 2px solid var(--vscode-panel-border); margin: 2px 0; }",
  ".use .name { font-family: var(--vscode-editor-font-family); color: var(--vscode-textLink-foreground); cursor: pointer; }",
  ".use .name:hover { text-decoration: underline; }",
  ".use .where { color: var(--vscode-descriptionForeground); font-size: .9em; margin-left: 6px; }",
  ".use .note { color: var(--vscode-descriptionForeground); font-size: .9em; font-style: italic; margin-left: 6px; }",
  ".use .doc { margin: 1px 0; }",
  ".use .ex { font-family: var(--vscode-editor-font-family); font-size: .92em; color: var(--vscode-debugTokenExpression-value, var(--vscode-descriptionForeground)); overflow-wrap: anywhere; }"
].join("\n");

/* The panel's own script (runs in the webview). */
var SCRIPT = "(" + function () {
  var vscode = acquireVsCodeApi();
  var T = DATA.trace, M = DATA.meta, sel = null;
  function esc(s) { return String(s).replace(/[&<>"]/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]; }); }
  function base(f) { return f.charAt(0) === "<" ? f : f.split(/[\\/]/).pop(); }
  function vals(v) {
    var ks = Object.keys(v);
    if (!ks.length) return '<span class="none">none</span>';
    return "<table>" + ks.map(function (k) {
      return '<tr><td class="n">' + esc(k) + '</td><td class="t">' + esc(v[k][0]) + '</td><td class="v">' + esc(v[k][1]) + "</td></tr>";
    }).join("") + "</table>";
  }
  function brief(v) {
    return Object.keys(v).map(function (k) { var r = v[k][1]; return k + "=" + (r.length > 40 ? r.slice(0, 39) + "…" : r); }).join(", ");
  }
  function icon(o) { return o === "passed" ? '<span class="ok">✔</span>' : o === "failed" ? '<span class="bad">✖</span>' : '<span class="skip">○</span>'; }

  function display(u) {
    var q = u.qualname;
    if (/\.__init__$/.test(q)) return q.replace(/\.__init__$/, "") + "(…)";
    if (u.kind === "builtin" && u.receiver && u.receiver.indexOf("builtins.") !== 0 && q.indexOf(".") < 0) return u.receiver.split(".").pop() + "." + q;
    return (u.project || u.module === "builtins" ? "" : u.module + ".") + q;
  }
  function example(e) {
    var a = Object.keys(e.args).map(function (k) { var v = e.args[k]; return k + "=" + (v[1].length > 50 ? v[1].slice(0, 49) + "…" : v[1]); }).join(", ");
    var r = e.raised ? "✖ " + e.raised[0] : e.returned ? "→ " + e.returned[0] + "  " + (e.returned[1].length > 60 ? e.returned[1].slice(0, 59) + "…" : e.returned[1]) : "";
    var title = Object.keys(e.args).map(function (k) { return k + ": " + e.args[k][0]; }).join(", ");
    var more = e.defaults ? (a ? ", " : "") + "…" + e.defaults + " at their defaults" : "";
    return '<div class="ex" title="' + esc(title) + '">(' + esc(a) + '<span class="hint">' + esc(more) + "</span>) " + esc(r) + "</div>";
  }
  function uses() {
    var U = M.uses || [];
    if (!U.length) return "";
    var h = '<section class="uses"><div class="hint">Everything it called directly, over all the tests that reach it. A name opens its documentation, for the installed version (or, for this project\'s own, its source).</div>';
    var groups = [];
    U.forEach(function (u) { if (groups.indexOf(u.group) < 0) groups.push(u.group); });
    groups.sort(function (a, b) { return (b === "this project") - (a === "this project"); });
    groups.forEach(function (g) {
      h += '<div class="group">' + esc(g) + "</div>";
      U.filter(function (u) { return u.group === g; }).forEach(function (u) {
        h += '<div class="use"><span class="name" data-act="docs" data-key="' + esc(u.key) + '" id="u-' + esc(u.key) + '" data-kind="' +
          (u.kind === "builtin" && u.receiver && u.qualname.indexOf(".") < 0 ? "builtin-method" : "") + '" title="' +
          esc(u.project ? "Go to its source" : "Open its documentation") + '">' + esc(display(u)) + "</span>" +
          '<span class="where">line' + (u.lines.length > 1 ? "s " : " ") + u.lines.join(", ") + (u.count > 1 ? " · ×" + u.count : "") + '</span><span class="note" id="n-' + esc(u.key) + '">' + (u.project ? "" : "finding its docs…") + "</span>";
        if (u.doc) h += '<div class="doc">' + esc(u.doc) + "</div>";
        (u.examples || []).forEach(function (e) { h += example(e); });
        if (u.kind === "builtin") h += '<div class="hint">compiled: its arguments cannot be recorded</div>';
        h += "</div>";
      });
    });
    return h + "</section>";
  }
  window.addEventListener("message", function (ev) {
    var m = ev.data;
    if (!m || m.cmd !== "resolved") return;
    var name = document.getElementById("u-" + m.key), note = document.getElementById("n-" + m.key);
    if (name) {
      name.title = "Open " + m.url;
      if (m.exact && name.dataset.kind !== "builtin-method") name.textContent = m.name + (/\(…\)$/.test(name.textContent) ? "(…)" : "");
    }
    if (note) note.textContent = m.exact ? m.label : m.note + (m.name ? " (" + m.name + ") · " + m.label : "");
  });

  /* Sections open or closed as last chosen (in any call: a new panel starts that way too). */
  var saved = vscode.getState() || {};
  var OPEN = Object.assign({ stack: false, args: true, lines: true }, saved.open || {});
  function sec(kind, label, summary, body) {
    return '<details class="sec" data-sec="' + kind + '"' + (OPEN[kind] ? " open" : "") + '><summary><span class="label">' + label +
      '</span> <span class="hint">' + summary + "</span></summary>" + body + "</details>";
  }
  document.addEventListener("toggle", function (e) {
    var d = e.target;
    if (!d.classList || !d.classList.contains("sec")) return;
    OPEN[d.dataset.sec] = d.open;
    vscode.setState({ open: OPEN });
  }, true);

  function render() {
    var h = "<h1>" + esc(M.title.charAt(0).toUpperCase() + M.title.slice(1)) + "</h1>";
    if (M.only === "uses") {
      if (M.why) h += '<pre class="error">No call of this code was recorded: probably ' + esc(M.why) + "</pre>";
      h += uses() || '<div class="none">It called nothing outside itself in the traced tests.</div>';
      document.getElementById("app").innerHTML = h;
      return;
    }
    var n = 0; T.tests.forEach(function (t) { n += t.calls.length; });
    h += '<div class="sub">' + T.tests.length + " test" + (T.tests.length === 1 ? "" : "s") + ", " + n + " recorded call" + (n === 1 ? "" : "s") +
      " · " + esc(T.language || "") + " " + esc(T.runtime || "") + ' · <button data-act="clear">clear the editor</button></div>';
    if (M.why) h += '<pre class="error">No call of this code was recorded: probably ' + esc(M.why) + "</pre>";
    h += '<div class="hint">Click a call or a line to see its values in the editor; ↑ ↓ walk the lines of the chosen call, Esc in the editor clears them.</div>';
    T.tests.forEach(function (t, ti) {
      h += '<details class="test"' + (ti === 0 || t.outcome === "failed" ? " open" : "") + "><summary>" + icon(t.outcome) +
        ' <span class="id">' + esc(t.id) + '</span> <span class="hint">' + (t.duration * 1000).toFixed(0) + " ms</span>" +
        '<span class="actions"><button class="primary" data-act="debug" data-id="' + esc(t.id) + '" title="Debug this test, stopping at the first line of this code it runs">Debug here</button>' +
        '<button data-act="run" data-id="' + esc(t.id) + '">Run</button><button data-act="goto" data-id="' + esc(t.id) + '">Go to test</button></span></summary>';
      if (t.error) h += '<details><summary class="bad">failure</summary><pre class="error">' + esc(t.error) + "</pre></details>";
      if (!t.calls.length) h += '<div class="none">' + (t.outcome === "failed" ? "It failed before reaching this code." : "This code was not called (the index may be out of date).") + "</div>";
      t.calls.forEach(function (c, ci) {
        h += '<div class="call" id="c' + ti + "_" + ci + '">';
        h += '<div class="callhead" data-act="call" data-t="' + ti + '" data-c="' + ci + '">' + (t.calls.length > 1 ? "call " + (ci + 1) + ": " : "") +
          esc(c.func) + "(" + esc(brief(c.args)) + ")</div>";
        if (c.stack.length) {
          h += sec("stack", "how it got here", c.stack.length + " frame" + (c.stack.length === 1 ? "" : "s") + " from " + esc(c.stack[0].func),
            '<div class="stack">' + c.stack.map(function (f) {
              return f.file.charAt(0) === "<" ? esc(f.func) + " <span class=\"hint\">" + esc(f.file) + ":" + f.line + "</span>"
                : '<a data-act="open" data-file="' + esc(f.file) + '" data-line="' + f.line + '">' + esc(f.func) + " · " + esc(base(f.file)) + ":" + f.line + "</a>";
            }).join(" → ") + " → " + esc(c.func) + "</div>");
        }
        var result = "", outcome = "";
        if (c.raised) { result = '<div class="result raise">✖ raised ' + esc(c.raised[0]) + ": " + esc(c.raised[1]) + "</div>"; outcome = "✖ " + esc(c.raised[0]); }
        else if (c.yielded && c.yielded.length) { result = '<div class="result">yielded ' + c.yielded.map(function (y) { return esc(y[1]); }).join(", ") + ' <span class="hint">' + esc(c.yielded[0][0]) + "</span></div>"; outcome = "yielded " + esc(c.yielded[0][0]); }
        else if (c.returned) { result = '<div class="result">→ returned <span class="hint">' + esc(c.returned[0]) + "</span> " + esc(c.returned[1]) + "</div>"; outcome = "→ " + esc(c.returned[0]); }
        h += sec("args", "arguments and result", Object.keys(c.args).length + " argument" + (Object.keys(c.args).length === 1 ? "" : "s") + (outcome ? " " + outcome : ""),
          vals(c.args) + result);
        h += '<details class="sec" data-sec="lines"' + (OPEN.lines ? " open" : "") + '><summary><span class="label">lines run</span> <span class="hint">' +
          c.steps.length + (c.truncated ? "+" : "") + " step" + (c.steps.length === 1 ? "" : "s") + '</span></summary><div class="steps">';
        c.steps.forEach(function (s, si) {
          var set = Object.keys(s.set).map(function (k) { return k + " = " + s.set[k][1]; }).join("   ");
          h += '<div class="step" id="s' + ti + "_" + ci + "_" + si + '" data-act="step" data-t="' + ti + '" data-c="' + ci + '" data-s="' + si + '">' +
            '<span class="ln">' + s.line + '</span><span class="src">' + esc(M.source[s.line] || "") + "</span>" +
            (set || s.raised ? '<span></span><span class="set">' + esc(set) + (s.raised ? ' <span class="raise">✖ ' + esc(s.raised[0]) + "</span>" : "") + "</span>" : "") + "</div>";
        });
        if (!c.steps.length) h += '<div class="none">no line in the range ran</div>';
        if (c.truncated) h += '<div class="hint">… more lines ran; testlens.trace.maxSteps limits how many are recorded</div>';
        h += "</div></details>";
        h += "</div>";
      });
      if (t.more_calls) h += '<div class="hint">' + t.more_calls + " more call" + (t.more_calls === 1 ? "" : "s") + " not recorded (testlens.trace.maxCalls)</div>";
      h += "</details>";
    });
    document.getElementById("app").innerHTML = h;
  }

  function choose(t, c, s) {
    var call = T.tests[t].calls[c];
    if (s === null || s === undefined) s = call.steps.length - 1;
    s = Math.max(Math.min(s, call.steps.length - 1), -1);
    sel = { t: t, c: c, s: s };
    Array.prototype.forEach.call(document.querySelectorAll(".sel"), function (e) { e.classList.remove("sel"); });
    var box = document.getElementById("c" + t + "_" + c); if (box) box.classList.add("sel");
    var row = document.getElementById("s" + t + "_" + c + "_" + s);
    if (row) {
      var holder = row.closest("details.sec");
      if (holder && !holder.open) holder.open = true;
      row.classList.add("sel");
      row.scrollIntoView({ block: "nearest" });
    }
    vscode.postMessage({ cmd: "inline", test: t, call: c, step: s });
  }

  document.addEventListener("click", function (e) {
    var el = e.target.closest("[data-act]");
    if (!el) return;
    var a = el.getAttribute("data-act");
    if (a === "call") choose(+el.dataset.t, +el.dataset.c, null);
    else if (a === "step") choose(+el.dataset.t, +el.dataset.c, +el.dataset.s);
    else if (a === "open") vscode.postMessage({ cmd: "open", file: el.dataset.file, line: +el.dataset.line });
    else { e.preventDefault(); vscode.postMessage({ cmd: a, id: el.dataset.id }); }
  });
  document.addEventListener("keydown", function (e) {
    if (!sel || (e.key !== "ArrowDown" && e.key !== "ArrowUp" && e.key !== "j" && e.key !== "k")) return;
    e.preventDefault();
    choose(sel.t, sel.c, sel.s + (e.key === "ArrowDown" || e.key === "j" ? 1 : -1));
  });
  render();
  if (M.only !== "uses") {
    for (var ti = 0; ti < T.tests.length; ti++) if (T.tests[ti].calls.length) { choose(ti, 0, null); break; }
  }
} + ")();";

module.exports = { View: View, html: html };
