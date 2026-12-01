/* The Python adapter: pytest, coverage for the index, sys.settrace for traces, debugpy for debugging. The helpers it
   runs are the .py files beside this one. See ../README.md for what an adapter provides. */
"use strict";
var vscode = require("vscode");
var fs = require("fs"), path = require("path");
var proc = require("../../core/proc");

var HERE = __dirname;

function cfg(folder) {
  return vscode.workspace.getConfiguration("testlens", folder.uri);
}

function pytestArgs(folder) {
  return (cfg(folder).get("python.pytestArgs") || []).map(String);
}

/* The interpreter: the setting, else the Python extension's selection, else a .venv in the folder, else python3. */
async function interpreter(folder) {
  var set = cfg(folder).get("python.interpreter");
  if (set) return set;
  var ext = vscode.extensions.getExtension("ms-python.python");
  if (ext) {
    try {
      if (!ext.isActive) await ext.activate();
      var api = ext.exports;
      if (api && api.environments && api.environments.getActiveEnvironmentPath) {
        var env = api.environments.getActiveEnvironmentPath(folder.uri);
        if (env && env.path && fs.existsSync(env.path) && fs.statSync(env.path).isFile()) return env.path;
      }
      if (api && api.settings && api.settings.getExecutionDetails) {
        var d = api.settings.getExecutionDetails(folder.uri);
        if (d && d.execCommand && d.execCommand[0]) return d.execCommand[0];
      }
    } catch (e) { /* fall through to the guesses */ }
  }
  var guesses = [".venv/bin/python", "venv/bin/python", ".venv/Scripts/python.exe", "venv/Scripts/python.exe"];
  for (var i = 0; i < guesses.length; i++) {
    var p = path.join(folder.uri.fsPath, guesses[i]);
    if (fs.existsSync(p)) return p;
  }
  return process.platform === "win32" ? "python" : "python3";
}

function startDir(folder) {
  var sub = cfg(folder).get("python.cwd") || "";
  return path.resolve(folder.uri.fsPath, sub);
}

function helper(name) {
  return path.join(HERE, name);
}

/* The folders the full run's pytest put on sys.path while collecting (src/ when a doctest of it was collected
   first): running some tests needs them as running all of them had them. */
function pathEnv(idx) {
  var extra = (idx && idx.sysPath) || [];
  return extra.length ? { TESTLENS_PATH: extra.join(path.delimiter) } : {};
}

async function index(ctx) {
  var py = await interpreter(ctx.folder);
  var select = [];
  if (ctx.select) {                                          /* a partial index: these tests, and new or changed ones */
    fs.writeFileSync(ctx.out + ".select.json", JSON.stringify(ctx.select));
    select = ["--select", ctx.out + ".select.json"];
  }
  var code = await proc.run(py, [helper("index_tests.py"), ctx.out, ctx.folder.uri.fsPath].concat(select, pytestArgs(ctx.folder)),
    { cwd: startDir(ctx.folder), log: ctx.log, token: ctx.token, env: ctx.select ? pathEnv(ctx.index) : {} });
  if (ctx.select) { try { fs.unlinkSync(ctx.out + ".select.json"); } catch (e) { /* gone already */ } }
  if (code !== 0 || !fs.existsSync(ctx.out)) throw new Error("indexing failed (exit " + code + "); the log has pytest's output");
}

async function trace(ctx) {
  var py = await interpreter(ctx.folder);
  var spec = ctx.out + ".spec.json";
  fs.writeFileSync(spec, JSON.stringify({
    mode: ctx.mode || "trace", file: ctx.file, start: ctx.start, end: ctx.end, root: ctx.index.root, tests: ctx.tests,
    pytestArgs: pytestArgs(ctx.folder), maxCalls: ctx.limits.maxCalls, maxSteps: ctx.limits.maxSteps
  }));
  var code = await proc.run(py, [helper("trace_tests.py"), spec, ctx.out],
    { cwd: ctx.index.rundir || startDir(ctx.folder), log: ctx.log, token: ctx.token, env: pathEnv(ctx.index) });
  if (code !== 0 || !fs.existsSync(ctx.out)) throw new Error("tracing failed (exit " + code + "); the log has pytest's output");
}

/* A terminal running the tests, left open to read. */
async function runInTerminal(ctx) {
  var py = await interpreter(ctx.folder);
  var cwd = ctx.index.rundir || startDir(ctx.folder);
  var words = [py, helper("run_tests.py")].concat(ctx.tests, pytestArgs(ctx.folder));
  var term = vscode.window.terminals.filter(function (t) { return t.name === "TestLens"; })[0];
  if (!term) term = vscode.window.createTerminal({ name: "TestLens", cwd: cwd });
  term.show(true);
  var env = pathEnv(ctx.index).TESTLENS_PATH;
  term.sendText("cd " + proc.quote(cwd) + " && " + (env ? "TESTLENS_PATH=" + proc.quote(env) + " " : "") + words.map(proc.quote).join(" "));
}

/* A launch configuration debugging the tests (the core sets the breakpoint and starts it). */
async function debugConfig(ctx) {
  var py = await interpreter(ctx.folder);
  var type = vscode.extensions.getExtension("ms-python.debugpy") ? "debugpy" : "python";
  return {
    type: type, request: "launch", name: "TestLens: " + ctx.tests.join(", "),
    program: helper("run_tests.py"), args: ctx.tests.concat(["-p", "no:cacheprovider"], pytestArgs(ctx.folder)),
    cwd: ctx.index.rundir || startDir(ctx.folder), python: py, console: "integratedTerminal",
    justMyCode: cfg(ctx.folder).get("debug.justMyCode") !== false,
    env: pathEnv(ctx.index)
  };
}

/* The first statement of the function whose header is at line `start` (1-based; decorators, a signature over
   several lines and a docstring skipped), or null if no def or class starts there. Every call runs it, so a
   breakpoint on it stops each call; the def line itself runs when the module is imported, not when it is called. */
function firstStatement(lines, start) {
  var i = start - 1;
  while (i < lines.length && /^\s*@/.test(lines[i])) i++;
  if (!/^\s*(async\s+def|def|class)\b/.test(lines[i] || "")) return null;
  var depth = 0, body = -1;
  for (; i < lines.length && body < 0; i++) {
    var s = lines[i], quote = null;
    for (var k = 0; k < s.length; k++) {
      var ch = s.charAt(k);
      if (quote) { if (ch === "\\") k++; else if (ch === quote) quote = null; continue; }
      if (ch === "#") break;
      if (ch === "'" || ch === '"') quote = ch;
      else if ("([{".indexOf(ch) >= 0) depth++;
      else if (")]}".indexOf(ch) >= 0) depth--;
      else if (ch === ":" && depth === 0) {
        var rest = s.slice(k + 1).replace(/#.*$/, "").trim();
        if (rest) return i + 1;                              /* def f(): return x: the body is this line */
        body = i + 1;
        break;
      }
    }
  }
  if (body < 0) return null;
  for (i = body; i < lines.length; i++) {                    /* blank lines, comments, then a docstring */
    var t = lines[i].trim();
    if (!t || t.charAt(0) === "#") continue;
    var m = /^[rRuUbBfF]{0,2}("""|'''|"|')/.exec(t);
    if (!m) return i + 1;
    var q = m[1], from = m[0].length, end = t.indexOf(q, from);
    if (end < 0 && q.length === 3) {
      for (i = i + 1; i < lines.length && lines[i].indexOf(q) < 0; i++) { /* the docstring goes on */ }
    }
    for (i = i + 1; i < lines.length; i++) {
      var u = lines[i].trim();
      if (u && u.charAt(0) !== "#") return i + 1;
    }
    return null;
  }
  return null;
}

/* Where a test is defined: its file (node ids are relative to pytest's rootdir) and the line of its def. */
function locate(idx, id) {
  var parts = id.split("::");
  var file = path.resolve(idx.rundir || idx.root, parts[0]);
  if (!fs.existsSync(file)) return null;
  var last = parts[parts.length - 1].replace(/\[.*$/, "");
  var name = parts.length === 2 && /\.py$/.test(parts[0]) && last.indexOf(".") >= 0
    ? last.split(".").pop()                                   /* a doctest: the object whose docstring it is */
    : last;
  var lines = fs.readFileSync(file, "utf8").split("\n");
  var re = new RegExp("^\\s*(async\\s+def|def|class)\\s+" + name.replace(/[^\w]/g, "") + "\\b");
  for (var i = 0; i < lines.length; i++) if (re.test(lines[i])) return { file: file, line: i + 1 };
  return { file: file, line: 1 };
}

/* Annotations proposed from observed types (a "types" trace's functions) for a file's current text. */
async function proposeTypes(ctx) {
  var py = await interpreter(ctx.folder);
  var spec = path.join(require("os").tmpdir(), "testlens-annotate-" + process.pid + "-" + Date.now() + ".json");
  var mod = moduleOf(ctx.file, [ctx.index.rundir, ctx.index.root, ctx.folder.uri.fsPath]);
  fs.writeFileSync(spec, JSON.stringify({ functions: ctx.functions, runtime: ctx.runtime.split(".").slice(0, 2).join("."), module: mod ? mod.module : "" }));
  try {
    return JSON.parse(await proc.output(py, [helper("annotate.py"), spec], { cwd: startDir(ctx.folder), log: ctx.log, input: ctx.text }));
  } finally {
    try { fs.unlinkSync(spec); } catch (e) { /* gone already */ }
  }
}

/* The outcomes of each function of a file's text (outcomes.py says what they are): what its calls can end up doing. */
async function outcomes(ctx) {
  var py = await interpreter(ctx.folder);
  return JSON.parse(await proc.output(py, [helper("outcomes.py"), ctx.file], { cwd: startDir(ctx.folder), log: ctx.log, input: ctx.text }));
}

/* ---- documentation ---- */

/* Versioned sites first ({version}, {mm} = major.minor, filled from the installed version), then the latest. */
var SITES = {
  numpy: ["https://numpy.org/doc/{mm}/", "https://numpy.org/doc/stable/"],
  pandas: ["https://pandas.pydata.org/pandas-docs/version/{version}/", "https://pandas.pydata.org/docs/"],
  scipy: ["https://docs.scipy.org/doc/scipy-{version}/", "https://docs.scipy.org/doc/scipy/"],
  matplotlib: ["https://matplotlib.org/{version}/", "https://matplotlib.org/stable/"],
  sklearn: ["https://scikit-learn.org/{mm}/", "https://scikit-learn.org/stable/"],
  torch: ["https://docs.pytorch.org/docs/{mm}/", "https://docs.pytorch.org/docs/stable/"],
  polars: ["https://docs.pola.rs/api/python/stable/"],
  pytest: ["https://docs.pytest.org/en/{mm}.x/", "https://docs.pytest.org/en/stable/"],
  _pytest: ["https://docs.pytest.org/en/{mm}.x/", "https://docs.pytest.org/en/stable/"],
  requests: ["https://requests.readthedocs.io/en/latest/"],
  anndata: ["https://anndata.readthedocs.io/en/{version}/", "https://anndata.readthedocs.io/en/stable/"],
  scanpy: ["https://scanpy.readthedocs.io/en/{version}/", "https://scanpy.readthedocs.io/en/stable/"],
  xarray: ["https://docs.xarray.dev/en/v{version}/", "https://docs.xarray.dev/en/stable/"],
  seaborn: ["https://seaborn.pydata.org/"],
  networkx: ["https://networkx.org/documentation/networkx-{version}/", "https://networkx.org/documentation/stable/"],
  sqlalchemy: ["https://docs.sqlalchemy.org/en/{mm}/", "https://docs.sqlalchemy.org/en/latest/"],
  attr: ["https://www.attrs.org/en/stable/"], attrs: ["https://www.attrs.org/en/stable/"],
  pysam: ["https://pysam.readthedocs.io/en/latest/"],
  h5py: ["https://docs.h5py.org/en/stable/"],
  statsmodels: ["https://www.statsmodels.org/v{version}/", "https://www.statsmodels.org/stable/"]
};

/* Candidate docs sites of a top-level module: the table, then the URLs the distribution's metadata gives, then
   Read the Docs' usual addresses. The standard library's are the running Python's. */
function docSites(top, info, runtime) {
  if (info && info.stdlib) return ["https://docs.python.org/" + runtime + "/", "https://docs.python.org/3/"];
  var out = (SITES[top] || []).slice();
  if (!info || !info.dist) return out;
  (info.urls || []).forEach(function (u) {
    var label = u[0], url = u[1];
    if (!/^https?:/.test(url) || /github\.com|gitlab\.com|pypi\.org|bitbucket/.test(url)) return;
    if (/doc/i.test(label) || /readthedocs|\.github\.io|\/docs?\b/.test(url)) {
      out.push(url.replace(/[?#].*$/, "").replace(/(index|contents)\.html?$/, ""));
    }
  });
  var slug = info.dist.toLowerCase().replace(/[_.]/g, "-");
  out.push("https://" + slug + ".readthedocs.io/en/{version}/", "https://" + slug + ".readthedocs.io/en/stable/",
    "https://" + slug + ".readthedocs.io/en/latest/");
  return out;
}

/* Standard library modules documented under another name. */
var ALIASES = {
  posixpath: "os.path", ntpath: "os.path", genericpath: "os.path", _io: "io", _pyio: "io", _collections_abc: "collections.abc",
  _collections: "collections", _operator: "operator", _functools: "functools", _datetime: "datetime", _pydatetime: "datetime",
  _json: "json", _pickle: "pickle", _socket: "socket", _sqlite3: "sqlite3", _decimal: "decimal", _pydecimal: "decimal",
  _thread: "threading", _random: "random", _bisect: "bisect", _heapq: "heapq", _csv: "csv", _struct: "struct",
  _sre: "re", "re._compiler": "re", _weakref: "weakref", _abc: "abc", _string: "string", _stat: "stat"
};
function publicModule(module) {
  if (ALIASES[module]) return ALIASES[module];
  var top = module.split(".")[0];
  return ALIASES[top] ? ALIASES[top] + module.slice(top.length) : module;
}

async function docsInfo(folder, tops) {
  var py = await interpreter(folder);
  var text = await proc.output(py, [helper("docs_info.py")].concat(tops), { cwd: startDir(folder), log: logOf(folder) });
  var got = JSON.parse(text);
  return { runtime: got.python, modules: got.modules };
}

var LOG = null;
function logOf() { return LOG || { append: function () {}, appendLine: function () {} }; }

/* The module a file defines, and whether it is the project's own: site-packages, the standard library, type stubs
   (Pylance's bundled typeshed, a package's -stubs) or a folder of the project. */
function moduleOf(file, roots) {
  var f = file.replace(/\\/g, "/"), m, rel = null, project = false;
  if ((m = /\/typeshed-fallback\/stdlib\/(.+)$/.exec(f))) rel = m[1];
  else if ((m = /\/typeshed-fallback\/stubs\/[^/]+\/(.+)$/.exec(f))) rel = m[1];
  else if ((m = /\/(?:site|dist)-packages\/(.+)$/.exec(f))) rel = m[1];
  else if ((m = /\/lib\/python\d+\.\d+\/(.+)$/.exec(f))) rel = m[1];
  else {
    for (var i = 0; i < roots.length; i++) {
      var r = roots[i].replace(/\\/g, "/").replace(/\/$/, "");
      if (r && f.indexOf(r + "/") === 0) { rel = f.slice(r.length + 1); project = true; break; }
    }
  }
  if (!rel || !/\.pyi?$/.test(rel)) return null;
  var parts = rel.replace(/\.pyi?$/, "").replace(/\/__init__$/, "").split("/");
  parts[0] = parts[0].replace(/-stubs$/, "");
  return { module: parts.join("."), project: project };
}

module.exports = {
  id: "python", label: "Python (pytest)", languages: ["python"],
  index: index, trace: trace, runInTerminal: runInTerminal, debugConfig: debugConfig, locate: locate, firstStatement: firstStatement,
  interpreter: interpreter,
  keywords: ["False", "None", "True", "and", "as", "assert", "async", "await", "break", "class", "continue", "def", "del",
    "elif", "else", "except", "finally", "for", "from", "global", "if", "import", "in", "is", "lambda", "nonlocal", "not", "or",
    "pass", "raise", "return", "try", "while", "with", "yield", "self", "cls"],
  proposeTypes: proposeTypes, outcomes: outcomes,
  docsDomain: "py", docsInfo: docsInfo, docSites: docSites, moduleOf: moduleOf, publicModule: publicModule,
  setLog: function (log) { LOG = log; }
};
