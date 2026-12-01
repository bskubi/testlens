/* Running a helper process: its output to the log, cancellable. */
"use strict";
var cp = require("child_process");

function run(command, args, opts) {
  var log = opts.log, token = opts.token;
  return new Promise(function (resolve, reject) {
    log.appendLine("$ " + [command].concat(args).map(quote).join(" ") + "   (in " + opts.cwd + ")");
    var child;
    try {
      child = cp.spawn(command, args, { cwd: opts.cwd, env: Object.assign({}, process.env, opts.env || {}) });
    } catch (e) {
      reject(e);
      return;
    }
    var cancelled = false, sub = null;
    if (token) {
      sub = token.onCancellationRequested(function () { cancelled = true; child.kill(); });
    }
    child.stdout.on("data", function (b) { log.append(String(b)); });
    child.stderr.on("data", function (b) { log.append(String(b)); });
    child.on("error", function (e) {
      if (sub) sub.dispose();
      reject(new Error("could not start " + command + ": " + e.message));
    });
    child.on("close", function (code) {
      if (sub) sub.dispose();
      if (cancelled) reject(new Error("cancelled"));
      else resolve(code);
    });
  });
}

/* A command's standard output (its errors go to the log). */
function output(command, args, opts) {
  return new Promise(function (resolve, reject) {
    var child;
    try { child = cp.spawn(command, args, { cwd: opts.cwd }); } catch (e) { reject(e); return; }
    var out = [];
    child.stdout.on("data", function (b) { out.push(b); });
    child.stderr.on("data", function (b) { opts.log.append(String(b)); });
    child.on("error", function (e) { reject(new Error("could not start " + command + ": " + e.message)); });
    if (opts.input !== undefined) child.stdin.end(opts.input, "utf8");
    child.on("close", function (code) {
      if (code === 0) resolve(Buffer.concat(out).toString("utf8"));
      else reject(new Error(command + " " + args.join(" ") + " failed (exit " + code + ")"));
    });
  });
}

/* For a shell (the log, a terminal): a word as it would have to be typed. */
function quote(s) {
  s = String(s);
  return /^[\w@%+=:,./-]+$/.test(s) ? s : "'" + s.replace(/'/g, "'\\''") + "'";
}

module.exports = { run: run, output: output, quote: quote };
