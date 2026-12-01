/* A recorded call's values written into the editor, after the lines they belong to, as a debugger's inline values
   are: the arguments on the def line, what each line set (up to the step being looked at), and what the call
   returned or raised. The step being looked at is highlighted as a debugger's current line is. */
"use strict";
var vscode = require("vscode");

var VALUE = 70, LINE = 160;

function cut(s, n) {
  s = String(s).replace(/\s+/g, " ");
  return s.length > n ? s.slice(0, n - 1) + "…" : s;
}

function pairs(values) {
  return Object.keys(values).map(function (k) { return k + " = " + cut(values[k][1], VALUE); }).join(", ");
}

function table(values) {
  var rows = Object.keys(values).map(function (k) {
    return "| `" + k + "` | `" + values[k][0].replace(/\|/g, "\\|") + "` | `" + cut(values[k][1], 300).replace(/\|/g, "\\|") + "` |";
  });
  return rows.length ? "| name | type | value |\n|---|---|---|\n" + rows.join("\n") : "";
}

/* The text after each line for call `call` looked at up to step k (k = steps.length - 1: the whole call):
   [{line, text, hover}] — pure, so it can be checked without an editor. */
function annotations(call, k) {
  var out = {}, order = [];
  function at(line) {
    if (!out[line]) { out[line] = { line: line, set: {}, runs: 0, end: "" }; order.push(line); }
    return out[line];
  }
  var args = at(call.line);
  args.args = call.args;
  var steps = call.steps.slice(0, k + 1);
  steps.forEach(function (s) {
    var a = at(s.line);
    a.runs++;
    Object.keys(s.set).forEach(function (n) { a.set[n] = s.set[n]; });
    if (s.raised) a.end = "  ✖ raises " + cut(s.raised[1], VALUE) + " (" + s.raised[0] + ")";
  });
  var whole = k >= call.steps.length - 1;
  var last = steps.length ? at(steps[steps.length - 1].line) : args;
  if (whole && call.returned && !call.raised) last.end = "  → returns " + cut(call.returned[1], VALUE);
  if (whole && call.raised && !last.end) last.end = "  ✖ raises " + cut(call.raised[1], VALUE) + " (" + call.raised[0] + ")";
  return order.map(function (line) {
    var a = out[line], parts = [], hover = [];
    if (a.args) {
      parts.push("called with " + (pairs(a.args) || "no arguments"));
      hover.push("**Arguments**\n\n" + table(a.args));
    }
    var set = pairs(a.set);
    if (set) {
      parts.push(set);
      hover.push("**Set by this line**" + (a.runs > 1 ? " (the last of its " + a.runs + " runs)" : "") + "\n\n" + table(a.set));
    }
    if (a.runs > 1) parts.push("×" + a.runs);
    var text = parts.join("   ") + a.end;
    if (a.end && call.returned && a.end.indexOf("returns") >= 0) hover.push("**Returns** `" + call.returned[0] + "`\n\n`" + cut(call.returned[1], 600) + "`");
    if (a.end && a.end.indexOf("raises") >= 0) {
      var r = call.raised || call.steps.filter(function (s) { return s.raised; }).slice(-1)[0].raised;
      hover.push("**Raises** `" + r[0] + "`\n\n`" + cut(r[1], 600) + "`");
    }
    return { line: line, text: cut(text, LINE), hover: hover.join("\n\n") };
  }).filter(function (a) { return a.text; });
}

function Inline() {
  this.after = vscode.window.createTextEditorDecorationType({
    after: { color: new vscode.ThemeColor("editorCodeLens.foreground"), fontStyle: "italic", margin: "0 0 0 2.5em" },
    rangeBehavior: vscode.DecorationRangeBehavior.ClosedClosed
  });
  this.current = vscode.window.createTextEditorDecorationType({
    isWholeLine: true,
    backgroundColor: new vscode.ThemeColor("editor.stackFrameHighlightBackground"),
    overviewRulerColor: new vscode.ThemeColor("editorOverviewRuler.infoForeground"),
    overviewRulerLane: vscode.OverviewRulerLane.Center
  });
  this.shown = null;
}

/* Show call `call` (of a trace of file `file`) up to step k in an editor, beside the panel. */
Inline.prototype.show = async function (file, call, k) {
  var doc = await vscode.workspace.openTextDocument(vscode.Uri.file(file));
  var editor = await vscode.window.showTextDocument(doc, { viewColumn: vscode.ViewColumn.One, preserveFocus: true });
  this.clear();
  var last = doc.lineCount;
  var deco = annotations(call, k).filter(function (a) { return a.line >= 1 && a.line <= last; }).map(function (a) {
    var end = doc.lineAt(a.line - 1).range.end;
    var md = new vscode.MarkdownString(a.hover);
    return { range: new vscode.Range(end, end), hoverMessage: md, renderOptions: { after: { contentText: a.text } } };
  });
  editor.setDecorations(this.after, deco);
  var step = call.steps[Math.min(k, call.steps.length - 1)];
  var line = step ? step.line : call.line;
  if (line >= 1 && line <= last) {
    var r = doc.lineAt(line - 1).range;
    editor.setDecorations(this.current, [{ range: r }]);
    editor.revealRange(r, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
  }
  this.shown = { uri: doc.uri.toString(), editor: editor };
  vscode.commands.executeCommand("setContext", "testlens.inlineShown", true);
};

Inline.prototype.clear = function () {
  var self = this;
  vscode.window.visibleTextEditors.forEach(function (e) {
    e.setDecorations(self.after, []);
    e.setDecorations(self.current, []);
  });
  if (this.shown) vscode.commands.executeCommand("setContext", "testlens.inlineShown", false);
  this.shown = null;
};

Inline.prototype.dispose = function () {
  this.after.dispose();
  this.current.dispose();
};

module.exports = { Inline: Inline, annotations: annotations };
