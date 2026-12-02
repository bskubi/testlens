/* The indexes (which tests run which lines), one per workspace folder and adapter, as the adapters write them:

     {"version": 1, "adapter", "root", "rundir", "created": unix seconds, "exit", "branches": true if it has arcs,
      "tests": [{"id", "outcome": "passed" | "failed" | "skipped", "duration", "example"?: true, "doctest"?: true, "tour"?: true}],
      "files": {absolute real path: {"sha1": of the file when indexed, "lines": {"12": [test index, ...]},
                                     "arcs": {"12>14": [test index, ...]}}}}

   "arcs" are the ways out of lines with more than one (branches) that each test took; a negative "to" leaves the
   function.

   Nothing here knows a language. */
"use strict";
var fs = require("fs"), path = require("path"), crypto = require("crypto");

/* The indexes live in one folder shared by every VS Code of the user on this machine (the desktop's, and the server's
   a browser reaches through a Remote Tunnel), named by the project folder's real path: indexing in one updates
   them all. legacy: the folder an index was kept in before (this VS Code's own storage for the workspace); an index
   found only there is moved over, so it need not be made again. */
function Store(dir, legacy) {
  this.dir = dir;
  this.legacy = legacy || null;
  this.cache = {};
  try { fs.mkdirSync(dir, { recursive: true }); } catch (e) { /* the first write says why */ }
}

function name(folderPath, adapterId) {
  return "index-" + adapterId + "-" + crypto.createHash("sha1").update(folderPath).digest("hex").slice(0, 12) + ".json";
}

Store.prototype.path = function (folderPath, adapterId) {
  return path.join(this.dir, name(real(folderPath), adapterId));
};

/* The index, or null if there is none yet; re-read when the file changes (another VS Code may have written it). */
Store.prototype.get = function (folderPath, adapterId) {
  var p = this.path(folderPath, adapterId), st;
  try { st = fs.statSync(p); } catch (e) {
    if (!this.adopt(folderPath, adapterId, p)) return null;
    try { st = fs.statSync(p); } catch (e2) { return null; }
  }
  var c = this.cache[p];
  var stamp = st.mtimeMs + ":" + st.ino + ":" + st.size;      /* each write is a rename: a new inode, even within the
  if (c && c.stamp === stamp) return c.index;                   same tick of the file system's clock */
  var index = JSON.parse(fs.readFileSync(p, "utf8"));
  this.cache[p] = { stamp: stamp, index: index };
  return index;
};

/* An index from before indexes were shared (in this VS Code's own storage, named by the folder path as given),
   copied to the shared folder. */
Store.prototype.adopt = function (folderPath, adapterId, to) {
  if (!this.legacy) return false;
  var from = path.join(this.legacy, name(folderPath, adapterId));
  try {
    fs.copyFileSync(from, to + ".tmp");
    fs.renameSync(to + ".tmp", to);
    return true;
  } catch (e) { return false; }
};

/* Where indexes are kept: the setting, else the user's cache folder ($XDG_CACHE_HOME, or ~/.cache), testlens/indexes. */
function indexDir(setting, env, home) {
  if (setting) return setting.replace(/^~(?=$|[\\/])/, home);
  return path.join(env.XDG_CACHE_HOME || path.join(home, ".cache"), "testlens", "indexes");
}

function real(p) {
  try { return fs.realpathSync(p); } catch (e) { return p; }
}

function sha1(text) {
  return crypto.createHash("sha1").update(text, "utf8").digest("hex");
}

/* Replace the stored index (after a merge). */
Store.prototype.save = function (folderPath, adapterId, index) {
  var p = this.path(folderPath, adapterId), tmp = p + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(index));
  fs.renameSync(tmp, p);
  delete this.cache[p];
  return this.get(folderPath, adapterId);
};

/* A partial index (some tests run again: "ran", out of all those "collected") merged into the full one.
   - A test that ran has its lines replaced everywhere, and its outcome; a new test is added.
   - A test no longer collected is gone, unless it is in a file whose collection failed ("broken").
   - Every other test keeps the lines it had.
   - A file takes the partial index's sha1 only if every test running any of its lines ran again; otherwise some of
     its lines still belong to the text indexed before, and it stays marked as changed since. */
function merge(old, part) {
  var ran = Object.create(null), collected = Object.create(null);
  part.ran.forEach(function (id) { ran[id] = true; });
  part.collected.forEach(function (id) { collected[id] = true; });
  var broken = part.broken || [];
  function gone(id) {
    if (collected[id] || ran[id]) return false;
    return !broken.some(function (b) { return b === "" || b === "." || id === b || id.indexOf(b + "::") === 0; });
  }
  var tests = [], at = Object.create(null);
  function flags(to, t) {
    if (t.example) to.example = true; else delete to.example;
    if (t.doctest) to.doctest = true; else delete to.doctest;
    if (t.tour) to.tour = true; else delete to.tour;
    return to;
  }
  function add(t) { at[t.id] = tests.length; tests.push(flags({ id: t.id, outcome: t.outcome, duration: t.duration }, t)); }
  old.tests.forEach(function (t) { if (!gone(t.id)) add(t); });
  part.tests.forEach(function (t) {
    if (t.id in at) { var o = tests[at[t.id]]; o.outcome = t.outcome; o.duration = t.duration; flags(o, t); } else add(t);
  });
  var branches = !!(old.branches && part.branches);
  var keys = branches ? ["lines", "arcs"] : ["lines"];
  var files = {};
  Object.keys(old.files).forEach(function (f) {
    var entry = {}, kept = false, olds = {};
    keys.forEach(function (k) {
      var map = entry[k] = {}, from = old.files[f][k] || {};
      Object.keys(from).forEach(function (l) {
        var ids = from[l].map(function (i) { return old.tests[i].id; }).filter(function (id) { return !gone(id); });
        ids.forEach(function (id) { olds[id] = true; });
        var keep = ids.filter(function (id) { return !ran[id]; }).map(function (id) { return at[id]; });
        if (keep.length) { map[l] = keep; kept = true; }
      });
    });
    var p = part.files[f];
    var fresh = p && Object.keys(olds).every(function (id) { return ran[id]; });
    entry.sha1 = fresh ? p.sha1 : old.files[f].sha1;
    if (kept || p) files[f] = entry;
  });
  Object.keys(part.files).forEach(function (f) {
    var entry = files[f] = files[f] || { sha1: part.files[f].sha1, lines: {} };
    keys.forEach(function (k) {
      var map = entry[k] = entry[k] || {}, from = part.files[f][k] || {};
      Object.keys(from).forEach(function (l) {
        var ids = from[l].map(function (i) { return at[part.tests[i].id]; });
        map[l] = (map[l] || []).concat(ids).filter(function (x, i, a) { return a.indexOf(x) === i; }).sort(function (a, b) { return a - b; });
      });
    });
  });
  return {
    version: old.version, adapter: old.adapter, python: part.python || old.python, sysPath: (old.sysPath || []).concat((part.sysPath || []).filter(function (p) { return (old.sysPath || []).indexOf(p) < 0; })), root: part.root || old.root, rundir: part.rundir || old.rundir,
    created: old.created, updated: Date.now() / 1000, exit: part.exit, branches: branches, tests: tests, files: files
  };
}

/* The tests running any of lines start..end (1-based, inclusive) of a file: [{index, test, lines: the lines in the
   range it runs}], those running more of them first, then failing ones first, then by id. */
function testsFor(index, file, start, end) {
  var entry = index && index.files[real(file)];
  if (!entry) return [];
  var by = {};
  Object.keys(entry.lines).map(Number).sort(function (a, b) { return a - b; }).forEach(function (line) {
    if (line < start || line > end) return;                  /* the index's lines, not every number of a wide range */
    entry.lines[String(line)].forEach(function (i) { (by[i] = by[i] || []).push(line); });
  });
  return Object.keys(by).map(function (i) {
    return { index: +i, test: index.tests[+i], lines: by[i] };
  }).sort(function (a, b) {
    return (b.lines.length - a.lines.length) ||
      ((b.test.outcome === "failed") - (a.test.outcome === "failed")) ||
      (a.test.id < b.test.id ? -1 : a.test.id > b.test.id ? 1 : 0);
  });
}

/* The lines of a range that some test runs (how much of it the tests reach). */
function linesRun(index, file, start, end) {
  var entry = index && index.files[real(file)];
  if (!entry) return 0;
  return Object.keys(entry.lines).filter(function (l) { return +l >= start && +l <= end; }).length;
}

/* Has the file changed since it was indexed (so the index's line numbers may be off)? Unknown files are not stale. */
function stale(index, file, text) {
  var entry = index && index.files[real(file)];
  return !!entry && entry.sha1 !== sha1(text);
}

/* Is a test an example: marked as one, or a doctest when doctests count (a doctest is written to show the code). */
function isExample(test, doctests) {
  return !!(test.example || (doctests && test.doctest));
}

/* The same list with the examples first, each part in its order. */
function examplesFirst(list, doctests, testOf) {
  testOf = testOf || function (x) { return x.test; };
  return list.filter(function (x) { return isExample(testOf(x), doctests); })
    .concat(list.filter(function (x) { return !isExample(testOf(x), doctests); }));
}

/* The tests (indices) reaching an outcome of a function: one that took a branch's arc, or that ran an exit's or a
   handler's line. null if the index cannot tell (it has no arcs: made before it recorded them). */
function reaching(index, file, outcome) {
  var entry = index && index.files[real(file)];
  if (!entry) return [];
  if (outcome.kind === "branch") {
    if (!index.branches || !entry.arcs) return null;
    return entry.arcs[outcome.line + ">" + outcome.to] || [];
  }
  return entry.lines[String(outcome.line)] || [];
}

module.exports = { Store: Store, indexDir: indexDir, merge: merge, testsFor: testsFor, linesRun: linesRun, stale: stale, real: real, sha1: sha1,
  isExample: isExample, examplesFirst: examplesFirst, reaching: reaching };
