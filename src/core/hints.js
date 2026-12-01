/* Proposed type annotations, shown as inlay hints (double-click one to insert it) and offered all at once through
   VS Code's refactor preview, where each can be kept or dropped.

   The observed types of a file's functions come from a "types" trace and are kept per file; the proposals (where
   each annotation goes) are made by the adapter from the document's current text, again after every edit, so
   inserting one hint moves the others rather than losing them. Nothing here knows a language. */
"use strict";
var vscode = require("vscode");

function Hints(log) {
  this.log = log;
  this.files = {};                 /* uri -> {ctx, functions: {name: observed}, runtime, version, result, timer} */
  this.changed = new vscode.EventEmitter();
  this.onDidChange = this.changed.event;
}

/* Keep a types trace's functions for a file (replacing those observed again), and propose for its current text. */
Hints.prototype.observe = async function (ctx, doc, trace) {
  var key = doc.uri.toString();
  var f = this.files[key] = this.files[key] || { functions: {} };
  f.ctx = ctx;
  f.runtime = trace.runtime;
  trace.functions.forEach(function (fn) { f.functions[fn.func || fn.name] = fn; });
  return this.propose(doc);
};

Hints.prototype.propose = async function (doc) {
  var f = this.files[doc.uri.toString()];
  if (!f) return null;
  var version = doc.version;
  var functions = Object.keys(f.functions).map(function (k) { return f.functions[k]; });
  var result = await f.ctx.adapter.proposeTypes({ folder: f.ctx.folder, index: f.ctx.index, file: doc.uri.fsPath, text: doc.getText(),
    functions: functions, runtime: f.runtime, log: this.log });
  if (doc.version !== version) return null;                  /* edited meanwhile: the next round will do */
  f.version = version;
  f.result = result;
  this.changed.fire();
  return result;
};

/* After an edit: propose again shortly (the hints of the old text would sit in the wrong places). */
Hints.prototype.edited = function (doc) {
  var self = this, f = this.files[doc.uri.toString()];
  if (!f || !f.result) return;
  clearTimeout(f.timer);
  f.timer = setTimeout(function () {
    self.propose(doc).catch(function (e) { self.log.appendLine("types: " + e.message); });
  }, 400);
};

Hints.prototype.clear = function (uri) {
  if (uri) delete this.files[uri.toString()];
  else this.files = {};
  this.changed.fire();
};

Hints.prototype.current = function (doc) {
  var f = this.files[doc.uri.toString()];
  return f && f.result && f.version === doc.version ? f.result : null;
};

function edits(result, p) {
  var e = p.edit, out = [vscode.TextEdit.replace(new vscode.Range(e.line, e.col, e.endLine, e.endCol), e.text)];
  if (p.imports) out.push(vscode.TextEdit.insert(new vscode.Position(result.importLine, 0), p.imports));
  return out;
}

Hints.prototype.provideInlayHints = function (doc, range) {
  var result = this.current(doc);
  if (!result) return [];
  return result.proposals.filter(function (p) { return p.hint.line >= range.start.line && p.hint.line <= range.end.line; }).map(function (p) {
    var label = p.kind === "return" ? "-> " + p.annotation : ": " + p.annotation;
    var h = new vscode.InlayHint(new vscode.Position(p.hint.line, p.hint.col), label, vscode.InlayHintKind.Type);
    h.paddingLeft = p.kind === "return";
    h.textEdits = edits(result, p);
    var md = new vscode.MarkdownString("**TestLens** proposes `" + (p.kind === "return" ? "-> " : p.name + ": ") + p.annotation + "`, " +
      p.seen + ": " + p.observed.replace(/`/g, "") + (p.imports ? "\n\nAdds `" + p.imports.trim() + "`" : "") + "\n\nDouble-click to insert it.");
    h.tooltip = md;
    return h;
  });
};

/* Everything proposed for a document (or for one function of it), as one edit each to keep or drop. */
Hints.prototype.review = async function (doc, only) {
  var result = this.current(doc) || await this.propose(doc);
  if (!result) return false;
  var ps = result.proposals.filter(function (p) { return !only || only(p); });
  if (!ps.length) return false;
  var edit = new vscode.WorkspaceEdit();
  ps.forEach(function (p) {
    var e = p.edit;
    edit.replace(doc.uri, new vscode.Range(e.line, e.col, e.endLine, e.endCol), e.text, {
      needsConfirmation: true, label: p.func, description: (p.kind === "return" ? "returns " : p.name + ": ") + p.annotation + " (" + p.seen + ")"
    });
  });
  var imports = [];
  ps.forEach(function (p) {
    p.imports.split("\n").forEach(function (l) { if (l && imports.indexOf(l + "\n") < 0) imports.push(l + "\n"); });
  });
  if (imports.length) {
    edit.insert(doc.uri, new vscode.Position(result.importLine, 0), imports.join(""),
      { needsConfirmation: true, label: "imports", description: "the names the annotations use" });
  }
  return vscode.workspace.applyEdit(edit, { isRefactoring: true });
};

module.exports = { Hints: Hints };
