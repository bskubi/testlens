/* Documentation on the web, found by name: the exact page and anchor documenting a function or class, in the docs
   for the installed version.

   Sphinx sites (and MkDocs ones using mkdocstrings) publish objects.inv, an inventory of every documented name with
   its page and anchor; it is what intersphinx links projects' docs with. Here: the inventory of a package's docs
   site (candidate sites from the adapter and the testlens.docs.sites setting, versioned first), fetched once and
   cached, and a name looked up in it. A runtime name (pandas.core.frame.DataFrame.groupby) is often not the
   documented one (pandas.DataFrame.groupby): the lookup matches the qualified name's tail, preferring the entry
   sharing the most leading modules, then the shortest; failing that, the class of a method, then the module.

   Nothing here knows a language beyond the Sphinx domain prefix the adapter gives. */
"use strict";
var https = require("https"), http = require("http"), zlib = require("zlib");
var fs = require("fs"), path = require("path"), crypto = require("crypto");
var UA = "Mozilla/5.0 (compatible; TestLens; documentation lookup)";
var DAY = 86400 * 1000;

/* GET (or HEAD) with redirects followed: {status, headers, body: Buffer, url}. */
function get(url, opts) {
  opts = opts || {};
  return new Promise(function (resolve, reject) {
    var hops = 0;
    (function go(u) {
      var lib = /^https:/.test(u) ? https : http;
      var req = lib.request(u, { method: opts.method || "GET", headers: { "User-Agent": UA }, timeout: opts.timeout || 15000 }, function (res) {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && hops++ < 6) {
          res.resume();
          go(new URL(res.headers.location, u).toString());
          return;
        }
        var chunks = [];
        res.on("data", function (c) { chunks.push(c); });
        res.on("end", function () { resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks), url: u }); });
        res.on("error", reject);
      });
      req.on("timeout", function () { req.destroy(new Error("timed out: " + u)); });
      req.on("error", reject);
      req.end();
    })(url);
  });
}

/* objects.inv (version 2): four header lines, then zlib-compressed lines "name domain:role priority uri dispname". */
function parseInventory(buf, domain) {
  var pos = 0;
  for (var i = 0; i < 4; i++) {
    pos = buf.indexOf(10, pos) + 1;
    if (pos === 0) return null;
  }
  var head = buf.slice(0, pos).toString("utf8").split("\n");
  if (!/^# Sphinx inventory version 2/.test(head[0])) return null;
  var text;
  try { text = zlib.inflateSync(buf.slice(pos)).toString("utf8"); } catch (e) { return null; }
  var entries = [];
  var re = /^(.+?)\s+(\S+?:\S+)\s+(-?\d+)\s+(\S*)\s+(.*)$/;
  text.split("\n").forEach(function (line) {
    var m = re.exec(line);
    if (!m || (domain && m[2].indexOf(domain + ":") !== 0)) return;
    var uri = m[4];
    if (uri.slice(-1) === "$") uri = uri.slice(0, -1) + m[1];
    entries.push([m[1], m[2], uri]);
  });
  return {
    project: (head[1] || "").replace(/^# Project:\s*/, ""),
    version: (head[2] || "").replace(/^# Version:\s*/, ""),
    entries: entries
  };
}

function Inventory(data, base) {
  this.base = base;
  this.project = data.project;
  this.version = data.version;
  this.byName = Object.create(null);                 /* no prototype: "constructor" and "toString" are names too */
  this.byLast = Object.create(null);
  var self = this;
  data.entries.forEach(function (e) {
    if (!self.byName[e[0]]) self.byName[e[0]] = e;
    var last = e[0].split(".").pop();
    (self.byLast[last] = self.byLast[last] || []).push(e);
  });
}

function shared(a, b) {
  var n = 0;
  a = a.slice(); b = b.slice();
  a[0] = String(a[0]).replace(/^_+/, ""); b[0] = String(b[0]).replace(/^_+/, "");   /* _pytest is pytest's */
  while (n < a.length && n < b.length && a[n] === b[n]) n++;
  return n;
}

/* The entry for a dotted name whose last `keep` components must match: exact, else the tails of the name (longest
   first, down to `keep` components), best by shared leading components, then shortest. */
Inventory.prototype.match = function (full, keep) {
  full = full.replace(/\.(__init__|__new__|__call__)$/, function () { keep = Math.max(keep - 1, 1); return ""; });
  if (this.byName[full]) return this.byName[full];
  if (/^builtins\./.test(full) && this.byName[full.slice(9)]) return this.byName[full.slice(9)];
  var parts = full.split(".");
  var last = parts[parts.length - 1];
  var pool = this.byLast[last] || [];
  for (var i = 1; i <= parts.length - keep; i++) {
    var tail = parts.slice(i).join(".");
    var found = pool.filter(function (e) {
      if (e[0] !== tail && e[0].slice(-tail.length - 1) !== "." + tail) return false;
      return parts[0] === "builtins" || shared(e[0].split("."), parts) > 0;      /* from the same package */
    });
    if (found.length) {
      found.sort(function (a, b) {
        return (shared(b[0].split("."), parts) - shared(a[0].split("."), parts)) || (a[0].length - b[0].length);
      });
      return found[0];
    }
  }
  return null;
};

/* {name, role, url, exact} for module + qualname (and the type a method was called on, which can name it better
   than the class defining it), or null. */
Inventory.prototype.lookup = function (module, qualname, receiver) {
  var self = this;
  if (receiver && receiver.indexOf("builtins.") === 0) receiver = receiver.slice(9);
  function hit(e, exact, note) { return e && { name: e[0], role: e[1], url: self.base + e[2], exact: exact, note: note || "" }; }
  var q = qualname.split("."), method = q[q.length - 1];
  var mod = module && module !== "builtins" ? module + "." : "";
  var r = null;
  if (receiver && q.length > 1 && !/^__/.test(method)) r = this.match(receiver + "." + method, 2);
  if (!r && qualname) r = this.match(mod + qualname, q.length);
  if (r) return hit(r, true);
  if (q.length > 1) {
    r = this.match(mod + q.slice(0, -1).join("."), q.length - 1);
    if (r) return hit(r, false, "no page of its own; its class");
  }
  for (var m = module; m; m = m.indexOf(".") > 0 ? m.slice(0, m.lastIndexOf(".")) : "") {
    if (this.byName[m]) return hit(this.byName[m], !qualname, qualname ? "no page of its own; its module" : "");
  }
  return null;
};

function Docs(dir, log) {
  this.dir = dir;
  this.log = log;
  this.inventories = {};
  this.packages = {};
  this.infos = {};
  this.framable = {};
  fs.mkdirSync(dir, { recursive: true });
}

/* The inventory at a site (cached on disk for `days`; a site without one is remembered for a day), or null. */
Docs.prototype.inventory = function (base, domain, days) {
  var self = this;
  if (this.inventories[base]) return this.inventories[base];
  var file = path.join(this.dir, "inv-" + crypto.createHash("sha1").update(base).digest("hex").slice(0, 16) + ".json");
  var cached = null;
  try { cached = JSON.parse(fs.readFileSync(file, "utf8")); } catch (e) { /* none yet */ }
  if (cached && Date.now() - cached.fetched < (cached.data ? (days || 30) * DAY : DAY)) {
    this.inventories[base] = Promise.resolve(cached.data ? new Inventory(cached.data, base) : null);
    return this.inventories[base];
  }
  this.inventories[base] = get(base + "objects.inv").then(function (res) {
    var data = res.status === 200 ? parseInventory(res.body, domain) : null;
    self.log.appendLine("docs: " + base + "objects.inv: " + (data ? data.entries.length + " names (" + data.project + " " + data.version + ")" : "none (" + res.status + ")"));
    fs.writeFileSync(file, JSON.stringify({ fetched: Date.now(), data: data }));
    return data ? new Inventory(data, base) : null;
  }, function (e) {
    self.log.appendLine("docs: " + base + "objects.inv: " + e.message);
    delete self.inventories[base];
    return null;
  });
  return this.inventories[base];
};

/* What the adapter knows of top-level packages (version, docs URLs), fetched for several at once. */
Docs.prototype.infoFor = async function (adapter, folder, tops) {
  var key = folder.uri.fsPath + "|" + adapter.id, have = this.infos[key] = this.infos[key] || {};
  var need = tops.filter(function (t) { return !(t in have); });
  if (need.length) {
    var got = await adapter.docsInfo(folder, need);
    need.forEach(function (t) { have[t] = got.modules[t] || null; have.__runtime = got.runtime; });
  }
  var out = { runtime: have.__runtime, modules: {} };
  tops.forEach(function (t) { out.modules[t] = have[t]; });
  return out;
};

function fill(template, info, runtime) {
  var v = (info && info.version) || "", p = v.split(".");
  return template.replace(/\{version\}/g, v).replace(/\{mm\}/g, p.slice(0, 2).join(".")).replace(/\{major\}/g, p[0] || "")
    .replace(/\{minor\}/g, p[1] || "").replace(/\{runtime\}/g, runtime || "");
}

/* The docs of a top-level package: {inv, base, sites, info} (inv null if no site has an inventory). */
Docs.prototype.site = function (adapter, folder, top, settings) {
  var self = this, key = folder.uri.fsPath + "|" + adapter.id + "|" + top;
  if (this.packages[key]) return this.packages[key];
  this.packages[key] = (async function () {
    var all = await self.infoFor(adapter, folder, [top]);
    var info = all.modules[top];
    var own = (settings.sites && settings.sites[top]) || [];
    var sites = (typeof own === "string" ? [own] : own).concat(adapter.docSites(top, info, all.runtime))
      .map(function (s) { s = fill(s, info, all.runtime); return /\/$/.test(s) ? s : s + "/"; })
      .filter(function (s, i, a) { return s.indexOf("{") < 0 && a.indexOf(s) === i; });
    for (var i = 0; i < sites.length; i++) {
      var inv = await self.inventory(sites[i], adapter.docsDomain, settings.cacheDays);
      if (inv) return { inv: inv, base: sites[i], sites: sites, info: info };
    }
    return { inv: null, base: null, sites: sites, info: info };
  })();
  return this.packages[key];
};

/* The documentation of a name: {url, name, exact, note, package, version}. Failing an inventory, a web search. */
Docs.prototype.find = async function (adapter, folder, target, settings) {
  if (adapter.publicModule) target = Object.assign({}, target, { module: adapter.publicModule(target.module || "builtins") });
  var top = (target.module || "builtins").split(".")[0];
  var s = await this.site(adapter, folder, top, settings);
  var label = s.inv ? s.inv.project + " " + s.inv.version : top + (s.info && s.info.version ? " " + s.info.version : "");
  if (s.inv) {
    var r = s.inv.lookup(target.module, target.qualname, target.receiver);
    if (r) return { url: r.url, name: r.name, exact: r.exact, note: r.note, label: label };
  }
  var dotted = (target.module && target.module !== "builtins" ? target.module + "." : "") + target.qualname;
  var q = (target.qualname || target.module).replace(/\.__init__$/, "");
  var where = s.base ? new URL(s.base).host : s.sites.length ? new URL(s.sites[0]).host : "";
  return {
    url: "https://duckduckgo.com/?q=" + encodeURIComponent((where ? "site:" + where + " " : top + " ") + q),
    name: dotted, exact: false, note: s.inv ? "not in " + label + "'s docs index; a web search" : "no docs index found for " + top + "; a web search",
    label: label
  };
};

/* Can the page be shown inside VS Code (no X-Frame-Options or frame-ancestors forbidding it)? Asked once a site. */
Docs.prototype.canFrame = async function (url) {
  var origin = new URL(url).origin;
  if (origin in this.framable) return this.framable[origin];
  var ok = true;
  try {
    var res = await get(url, { method: "HEAD", timeout: 8000 });
    var xfo = String(res.headers["x-frame-options"] || ""), csp = String(res.headers["content-security-policy"] || "");
    ok = !xfo && !/frame-ancestors/i.test(csp);
  } catch (e) { ok = true; }
  this.framable[origin] = ok;
  return ok;
};

module.exports = { Docs: Docs, Inventory: Inventory, parseInventory: parseInventory, get: get };
