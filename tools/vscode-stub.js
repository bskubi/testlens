/* Enough of the VS Code API to run the extension in plain node against sample/, recording what it does: commands,
   messages, quick picks, decorations, breakpoints, debug sessions, terminals, webview panels. A call to anything
   missing fails loudly, since a missing stub must not pass for working code. */
"use strict";
var fs = require("fs"), path = require("path");

function make(opts) {
  var rec = { commands: {}, context: {}, messages: [], picks: [], panels: [], terminals: [], debug: [], lenses: [], hovers: [], progress: [],
    sessions: [], trackerFactories: [], stoppedSessions: [], viewProviders: {}, focused: [], saveDialogs: [], saveAnswer: null,
    opened: [], external: [], statusMessages: [] };
  var defs = opts.definitions || {};                     /* word -> {file, line (1-based)}: what "go to definition" finds */
  var answers = opts.answers || {};

  function Uri(p, scheme) { this.fsPath = p; this.path = p; this.scheme = scheme || "file"; }
  Uri.prototype.toString = function () { return this.scheme === "file" ? "file://" + this.fsPath : this.fsPath; };
  function Position(line, ch) { this.line = line; this.character = ch; }
  function Range(a, b, c, d) {
    if (a instanceof Position) { this.start = a; this.end = b; } else { this.start = new Position(a, b); this.end = new Position(c, d); }
  }
  function Location(uri, pos) { this.uri = uri; this.range = new Range(pos, pos); }
  function SourceBreakpoint(location, enabled) { this.location = location; this.enabled = enabled; }
  function InlayHint(position, label, kind) { this.position = position; this.label = label; this.kind = kind; }
  var TextEdit = {
    replace: function (range, text) { return { range: range, newText: text }; },
    insert: function (pos, text) { return { range: new Range(pos, pos), newText: text }; }
  };
  function WorkspaceEdit() { this.entries = []; }
  WorkspaceEdit.prototype.replace = function (uri, range, text, meta) { this.entries.push({ uri: uri, range: range, newText: text, meta: meta }); };
  WorkspaceEdit.prototype.insert = function (uri, pos, text, meta) { this.entries.push({ uri: uri, range: new Range(pos, pos), newText: text, meta: meta }); };
  function CodeLens(range, command) { this.range = range; this.command = command; }
  function Hover(contents) { this.contents = contents; }
  function MarkdownString(v) { this.value = v || ""; this.isTrusted = false; }
  function ThemeColor(id) { this.id = id; }
  function ThemeIcon(id) { this.id = id; }
  function EventEmitter() {
    var subs = [];
    this.event = function (fn) { subs.push(fn); return { dispose: function () {} }; };
    this.fire = function (v) { subs.forEach(function (f) { f(v); }); };
    this.dispose = function () {};
  }
  function disposable() { return { dispose: function () {} }; }
  function listener(list) { return function (fn) { list.push(fn); return { dispose: function () { list.splice(list.indexOf(fn), 1); } }; }; }

  var docs = {};
  function doc(p) {
    p = path.resolve(p);
    if (docs[p]) return docs[p];
    var text = fs.readFileSync(p, "utf8"), lines = text.split("\n");
    var d = {
      uri: new Uri(p), fileName: p, languageId: /\.py$/.test(p) ? "python" : "plaintext", isDirty: false, lineCount: lines.length, version: 1,
      setText: function (s) { text = s; lines = s.split("\n"); d.lineCount = lines.length; d.version++; },
      offsetAt: function (pos) { var n = 0; for (var i = 0; i < pos.line; i++) n += lines[i].length + 1; return n + pos.character; },
      getText: function (r) {
        if (!r) return text;
        return lines[r.start.line].slice(r.start.character, r.end.character);
      },
      getWordRangeAtPosition: function (p) {
        var l = lines[p.line], re = /[A-Za-z_]\w*/g, m;
        while ((m = re.exec(l))) if (m.index <= p.character && p.character <= m.index + m[0].length) return new Range(p.line, m.index, p.line, m.index + m[0].length);
        return undefined;
      },
      lineAt: function (i) { return { text: lines[i], range: new Range(i, 0, i, lines[i].length) }; },
      save: function () { return Promise.resolve(true); }
    };
    docs[p] = d;
    return d;
  }

  /* A Python file's functions, as a language server's document symbols would give them. */
  function pythonSymbols(d) {
    var lines = d.getText().split("\n"), out = [], classes = [];
    lines.forEach(function (l, i) {
      var m = /^(\s*)(?:async\s+)?(def|class)\s+(\w+)/.exec(l);
      if (!m) return;
      var indent = m[1].length, end = i;
      for (var j = i + 1; j < lines.length; j++) {
        if (!lines[j].trim()) continue;
        if (/^\s*/.exec(lines[j])[0].length <= indent) break;
        end = j;
      }
      var inClass = classes.some(function (c) { return c.indent < indent && c.start < i && i <= c.end; });
      if (m[2] === "class") classes.push({ indent: indent, start: i, end: end });
      var col = l.indexOf(m[3]);
      out.push({ name: m[3], kind: m[2] === "class" ? 4 : inClass ? 5 : 11, range: new Range(i, 0, end, lines[end].length),
        selectionRange: new Range(i, col, i, col + m[3].length), children: [], indent: indent });
    });
    /* nested as a language server gives them: a method inside its class */
    var top = [];
    out.forEach(function (s) {
      var parent = null;
      out.forEach(function (p) {
        if (p !== s && p.indent < s.indent && p.range.start.line < s.range.start.line && s.range.start.line <= p.range.end.line &&
            (!parent || p.indent > parent.indent)) parent = p;
      });
      (parent ? parent.children : top).push(s);
    });
    return top;
  }

  function editorFor(d) {
    var e = {
      document: d, decorations: {}, revealed: null,
      selection: { isEmpty: true, active: new Position(0, 0), start: new Position(0, 0), end: new Position(0, 0) },
      setDecorations: function (type, list) { e.decorations[type.key] = list; },
      revealRange: function (r) { e.revealed = r; }
    };
    return e;
  }

  var changeDoc = [], saveDoc = [], changeEditor = [], terminate = [];
  var folder = { uri: new Uri(opts.folder), name: path.basename(opts.folder), index: 0 };
  var decoN = 0;
  var pkg = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "package.json"), "utf8"));
  var defaults = {};
  Object.keys(pkg.contributes.configuration.properties).forEach(function (k) { defaults[k] = pkg.contributes.configuration.properties[k].default; });

  var vscode = {
    Uri: {
      file: function (p) { return new Uri(p); },
      parse: function (s) { var m = /^(\w+):\/\/(.*)$/.exec(s); return m && m[1] !== "file" ? new Uri(s, m[1]) : new Uri(s.replace(/^file:\/\//, "")); }
    },
    Position: Position, Range: Range, Location: Location, SourceBreakpoint: SourceBreakpoint, CodeLens: CodeLens, Hover: Hover,
    MarkdownString: MarkdownString, ThemeColor: ThemeColor, ThemeIcon: ThemeIcon, EventEmitter: EventEmitter,
    InlayHint: InlayHint, InlayHintKind: { Type: 1, Parameter: 2 }, TextEdit: TextEdit, WorkspaceEdit: WorkspaceEdit,
    SymbolKind: { Module: 1, Namespace: 2, Class: 4, Method: 5, Constructor: 8, Enum: 9, Interface: 10, Function: 11, Struct: 22 },
    env: { openExternal: function (u) { rec.external.push(u.toString()); return Promise.resolve(true); },
      clipboard: { writeText: function (t) { rec.clipboard = t; return Promise.resolve(); } } },
    ViewColumn: { One: 1, Two: 2, Beside: -2 }, ProgressLocation: { Notification: 15, Window: 10 },
    StatusBarAlignment: { Left: 1, Right: 2 }, QuickPickItemKind: { Separator: -1, Default: 0 },
    DecorationRangeBehavior: { ClosedClosed: 1 }, OverviewRulerLane: { Center: 2 }, TextEditorRevealType: { InCenterIfOutsideViewport: 2 },
    workspace: {
      workspaceFolders: [folder],
      getWorkspaceFolder: function (uri) { return uri.fsPath.indexOf(folder.uri.fsPath + path.sep) === 0 ? folder : undefined; },
      getConfiguration: function (section) {
        return { get: function (k) { var key = section + "." + k; return key in (opts.settings || {}) ? opts.settings[key] : defaults[key]; } };
      },
      openTextDocument: function (uri) { return Promise.resolve(doc(uri.fsPath)); },
      /* applied as VS Code would: every edit against the text before any, the document's version moving on */
      applyEdit: function (edit, meta) {
        rec.applied = (rec.applied || []).concat([{ entries: edit.entries, meta: meta }]);
        var byDoc = {};
        edit.entries.forEach(function (e) { (byDoc[e.uri.fsPath] = byDoc[e.uri.fsPath] || []).push(e); });
        Object.keys(byDoc).forEach(function (p) {
          var d = doc(p), s = d.getText();
          byDoc[p].map(function (e) { return { a: d.offsetAt(e.range.start), b: d.offsetAt(e.range.end), t: e.newText }; })
            .sort(function (x, y) { return y.a - x.a; })
            .forEach(function (e) { s = s.slice(0, e.a) + e.t + s.slice(e.b); });
          d.setText(s);
          changeDoc.forEach(function (f) { f({ document: d, contentChanges: [{}] }); });
        });
        return Promise.resolve(true);
      },
      onDidChangeTextDocument: listener(changeDoc), onDidSaveTextDocument: listener(saveDoc)
    },
    window: {
      activeTextEditor: undefined, visibleTextEditors: [], terminals: [],
      createOutputChannel: function () {
        var ch = { text: "", append: function (s) { ch.text += s; }, appendLine: function (s) { ch.text += s + "\n"; }, show: function () {}, dispose: function () {} };
        rec.log = ch;
        return ch;
      },
      createStatusBarItem: function () { var s = { text: "", show: function () { s.shown = true; }, hide: function () { s.shown = false; }, dispose: function () {} }; rec.status = s; return s; },
      createTextEditorDecorationType: function (o) { return { key: "deco" + (decoN++), options: o, dispose: function () {} }; },
      showTextDocument: function (d) {
        var e = vscode.window.visibleTextEditors.filter(function (x) { return x.document === d; })[0];
        if (!e) { e = editorFor(d); vscode.window.visibleTextEditors.push(e); }
        return Promise.resolve(e);
      },
      showInformationMessage: function (m) { rec.messages.push(["info", m]); return Promise.resolve(answers[m.slice(0, 40)]); },
      showWarningMessage: function (m) { rec.messages.push(["warning", m]); return Promise.resolve(undefined); },
      showErrorMessage: function (m) { rec.messages.push(["error", m]); return Promise.resolve(undefined); },
      withProgress: function (o, fn) {
        rec.progress.push(o.title);
        return fn({ report: function () {} }, { isCancellationRequested: false, onCancellationRequested: function () { return disposable(); } });
      },
      registerWebviewViewProvider: function (id, provider) { rec.viewProviders[id] = provider; return disposable(); },
      createQuickPick: function () {
        var acc = [], btn = [], hide = [], active = [];
        var qp = {
          items: [], selectedItems: [], shown: false,
          onDidAccept: listener(acc), onDidTriggerItemButton: listener(btn), onDidHide: listener(hide), onDidChangeActive: listener(active),
          activate: function (item) { qp.activeItems = [item]; active.forEach(function (f) { f([item]); }); },
          show: function () { qp.shown = true; }, hide: function () { qp.shown = false; hide.forEach(function (f) { f(); }); }, dispose: function () {},
          accept: function (item) { qp.selectedItems = [item]; acc.forEach(function (f) { f(); }); },
          button: function (item, act) { btn.forEach(function (f) { f({ item: item, button: item.buttons.filter(function (b) { return b.act === act; })[0] }); }); }
        };
        rec.picks.push(qp);
        return qp;
      },
      createWebviewPanel: function (id, title, shown, options) {
        var recv = [], disp = [];
        var p = {
          id: id, title: title, posted: [], shown: shown, options: options, revealed: 0,
          webview: { html: "", onDidReceiveMessage: listener(recv), postMessage: function (m) { p.posted.push(m); return Promise.resolve(true); },
            asWebviewUri: function (u) { return { toString: function () { return "webview:" + u.fsPath; } }; } },
          onDidDispose: listener(disp), reveal: function () { p.revealed++; }, post: function (m) { recv.forEach(function (f) { f(m); }); },
          dispose: function () { disp.forEach(function (f) { f(); }); }
        };
        rec.panels.push(p);
        return p;
      },
      createTerminal: function (o) {
        var t = { name: o.name, sent: [], show: function () {}, sendText: function (s) { t.sent.push(s); } };
        vscode.window.terminals.push(t);
        rec.terminals.push(t);
        return t;
      },
      onDidChangeActiveTextEditor: listener(changeEditor),
      setStatusBarMessage: function (m) { rec.statusMessages.push(m); return disposable(); },
      showSaveDialog: function (o) { rec.saveDialogs.push(o); return Promise.resolve(rec.saveAnswer ? new Uri(rec.saveAnswer) : undefined); }
    },
    commands: {
      registerCommand: function (name, fn) { rec.commands[name] = fn; return disposable(); },
      executeCommand: function (name) {
        var args = Array.prototype.slice.call(arguments, 1);
        if (name === "setContext") { rec.context[args[0]] = args[1]; return Promise.resolve(); }
        if (name === "vscode.executeDocumentSymbolProvider") return Promise.resolve(pythonSymbols(doc(args[0].fsPath)));
        if (name === "vscode.executeDefinitionProvider") {
          var d = doc(args[0].fsPath), w = d.getWordRangeAtPosition(args[1]), at = w && defs[d.getText(w)];
          if (!at) return Promise.resolve([]);
          var target = doc(at.file), col = target.lineAt(at.line - 1).text.indexOf(at.name || d.getText(w));
          return Promise.resolve([{ uri: new Uri(at.file), range: new Range(at.line - 1, Math.max(col, 0), at.line - 1, Math.max(col, 0) + 1) }]);
        }
        if (name === "simpleBrowser.api.open") { rec.opened.push(args[0].toString()); return Promise.resolve(); }
        if (rec.commands[name]) return Promise.resolve(rec.commands[name].apply(null, args));
        if (/\.focus$/.test(name)) { rec.focused.push(name); return Promise.resolve(); }     /* a view's focus command */
        throw new Error("stub: no command " + name);
      }
    },
    languages: {
      registerCodeLensProvider: function (sel, p) { rec.lensProvider = p; return disposable(); },
      registerHoverProvider: function (sel, p) { rec.hoverProvider = p; return disposable(); },
      registerInlayHintsProvider: function (sel, p) { rec.inlayProvider = p; return disposable(); }
    },
    debug: {
      breakpoints: [],
      addBreakpoints: function (bs) { vscode.debug.breakpoints = vscode.debug.breakpoints.concat(bs); },
      removeBreakpoints: function (bs) { vscode.debug.breakpoints = vscode.debug.breakpoints.filter(function (b) { return bs.indexOf(b) < 0; }); },
      startDebugging: function (f, config) {
        rec.debug.push(config);
        var session = { id: "s" + rec.sessions.length, name: config.name, configuration: config, requests: [],
          customRequest: function (cmd, args) { session.requests.push([cmd, args]); return Promise.resolve({}); } };
        var trackers = rec.trackerFactories.map(function (f) { return f.createDebugAdapterTracker(session); }).filter(Boolean);
        rec.sessions.push({ session: session, trackers: trackers });
        return Promise.resolve(true);
      },
      stopDebugging: function (session) {
        rec.stoppedSessions.push(session);
        rec.sessions.forEach(function (x) {
          if (x.session === session) x.trackers.forEach(function (t) { t.onDidSendMessage({ type: "event", event: "terminated" }); });
        });
        return Promise.resolve();
      },
      registerDebugAdapterTrackerFactory: function (type, f) { rec.trackerFactories.push(f); return disposable(); },
      onDidTerminateDebugSession: listener(terminate)
    },
    extensions: { getExtension: function (id) {                /* opts.extensions: {id: exports}, as installed */
      var x = (opts.extensions || {})[id];
      return x ? { isActive: true, exports: x, activate: function () { return Promise.resolve(x); } } : undefined;
    } }
  };

  return {
    vscode: vscode, rec: rec, doc: doc, folder: folder,
    open: function (p, line) {
      var d = doc(p), e = editorFor(d);
      if (line) e.selection = { isEmpty: true, active: new Position(line - 1, 4), start: new Position(line - 1, 4), end: new Position(line - 1, 4) };
      vscode.window.activeTextEditor = e;
      vscode.window.visibleTextEditors = [e];
      changeEditor.forEach(function (f) { f(e); });
      return e;
    },
    select: function (e, a, b) { e.selection = { isEmpty: false, active: new Position(b - 1, 0), start: new Position(a - 1, 0), end: new Position(b - 1, 99) }; },
    terminate: function (config) { terminate.forEach(function (f) { f({ name: config.name }); }); },
    /* the debug adapter sends a message to the trackers of the latest session */
    dap: function (msg) { var x = rec.sessions[rec.sessions.length - 1]; x.trackers.forEach(function (t) { t.onDidSendMessage(msg); }); },
    /* VS Code shows a webview view: resolve it, recording what it is sent */
    showView: function (id) {
      var recv = [];
      var v = { posted: [], webview: { options: {}, html: "", postMessage: function (m) { v.posted.push(m); return Promise.resolve(true); },
        onDidReceiveMessage: listener(recv) }, send: function (m) { recv.forEach(function (f) { f(m); }); } };
      rec.viewProviders[id].resolveWebviewView(v);
      return v;
    },
    edit: function (d) { changeDoc.forEach(function (f) { f({ document: d, contentChanges: [{}] }); }); }
  };
}

/* Load the extension with `vscode` resolving to a stub. */
function load(opts) {
  var s = make(opts);
  var Module = require("module"), orig = Module._load;
  Module._load = function (request) { return request === "vscode" ? s.vscode : orig.apply(this, arguments); };
  Object.keys(require.cache).forEach(function (k) { if (k.indexOf(path.join(__dirname, "..", "src")) === 0) delete require.cache[k]; });
  s.ext = require("../src/extension");
  return s;
}

module.exports = { load: load };
