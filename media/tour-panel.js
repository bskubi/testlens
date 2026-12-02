/* The tour panel's page: the step's narration and values, and its visuals (a Mermaid diagram with the step's node lit
   up, a Vega-Lite chart of the program's values, played frame by frame for a recording, or a matplotlib figure). It
   gets the tour's state from the extension ("show" messages, several a second while the test runs); the visuals are
   drawn again only when the step changes. */
"use strict";
(function () {
  const vscode = acquireVsCodeApi();
  const text = document.getElementById("text"), visual = document.getElementById("visual");
  const dark = () => document.body.classList.contains("vscode-dark") || document.body.classList.contains("vscode-high-contrast");
  let shownKey = null, player = null, mermaidReady = false, renders = 0;

  function esc(s) { return String(s == null ? "" : s).replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c])); }
  function base(f) { return String(f || "").split(/[\\/]/).pop(); }
  function link(w) { return w ? `<a data-file="${esc(w.file)}" data-line="${w.line}">${esc(base(w.file))}:${w.line}</a>` : ""; }
  function values(vs) {
    return vs && vs.length ? "<table>" + vs.map(v => `<tr><td class="n">${esc(v[0])}</td><td class="t">${esc(v[1])}</td><td class="v">${esc(v[2])}</td></tr>`).join("") + "</table>" : "";
  }

  function status(d, cur) {
    const total = d.steps.length;
    if (d.status === "starting") return "Starting the test under the debugger.";
    if (d.status === "failed") return "The debugger did not start. The TestLens log may say why.";
    if (d.status === "running") return "Running" + (d.next ? ` to step ${d.next}.` : ".");
    if (d.status === "paused" && cur) return `Step ${cur.n} of ${total}`;
    if (d.status === "paused") return `Paused at your breakpoint or step${d.pausedAt ? " in " + link(d.pausedAt) : ""}. ` + (d.next ? `Step ${d.next} is next.` : "No steps are left.");
    if (d.status === "finished") {
      const m = d.missed || [];
      if (!d.done) return "The test ended before the tour did. The test may have failed: its output is in the Debug Console.";
      return m.length ? `The test ended. ${m.length === 1 ? "Step " + m[0] + " never happened" : "Steps " + m.join(", ") + " never happened"}: the tour is out of date.`
        : `The tour is over: all ${total} steps happened.`;
    }
    return "";
  }

  function render(d) {
    const cur = d.at ? d.steps.find(s => s.n === d.at) : null;
    let h = `<h2>${esc(d.test.split("::").pop())}</h2>`;
    if (d.intro) h += `<p class="intro">${esc(d.intro)}</p>`;
    h += `<div class="status">${status(d, cur)}`;
    if (cur && cur.reached) {
      h += `<div class="say">${esc(cur.reached.say || cur.describe)}</div>` + values(cur.reached.values) +
        `<div class="muted">${esc(cur.describe)}${cur.reached.where ? " · " + (cur.reached.where.raised ? "raised in " : "") + link(cur.reached.where) : ""}</div>`;
    }
    h += "</div>";
    if (d.status === "paused" || d.status === "running") {
      h += `<button id="next" ${d.status !== "paused" ? "disabled" : ""}>${d.next ? "Next: step " + d.next : "Continue to the end"}</button>` +
        `<button id="stop" class="secondary">Stop the tour</button>`;
    }
    (d.problems || []).forEach(p => { h += `<p class="problem">${esc(p)}</p>`; });
    if (d.steps.length) {
      h += "<h2>Steps</h2><ol>" + d.steps.map(s => {
        const c = s.n === d.at ? "cur" : (d.missed || []).includes(s.n) ? "missed" : s.reached ? "done" : "";
        return `<li class="${c}">${esc(s.reached && s.reached.say ? s.reached.say : s.describe)}</li>`;
      }).join("") + "</ol>";
    }
    text.innerHTML = h;
    const n = document.getElementById("next"); if (n) n.onclick = () => vscode.postMessage({ cmd: "next" });
    const st = document.getElementById("stop"); if (st) st.onclick = () => vscode.postMessage({ cmd: "stop" });
    text.querySelectorAll("a[data-file]").forEach(a => a.onclick = () => vscode.postMessage({ cmd: "open", file: a.dataset.file, line: +a.dataset.line }));

    const key = cur && cur.reached ? d.test + "#" + cur.n : null;
    if (key !== shownKey) { shownKey = key; drawVisuals(d, cur); }
  }

  /* ---- the visuals of the current step ---- */

  async function drawVisuals(d, cur) {
    if (player) { clearInterval(player); player = null; }
    visual.innerHTML = "";
    if (!cur || !cur.reached) return;
    const r = cur.reached;
    const at = r.at || cur.at;
    if (at) {
      const [name, node] = at.split(":");
      const src = (d.diagrams || {})[name];
      if (src) await drawDiagram(src, node);
    }
    if (r.chart) await drawChart(r.chart, r.frames || 1);
    if (r.plot) {
      const box = document.createElement("div");
      box.className = "plot";
      box.innerHTML = r.plot;                    /* SVG drawn by the test's own matplotlib code */
      visual.appendChild(box);
    }
  }

  async function drawDiagram(src, node) {
    const box = document.createElement("div");
    box.className = "diagram";
    visual.appendChild(box);
    if (typeof mermaid === "undefined") { box.textContent = "(Mermaid did not load)"; return; }
    if (!mermaidReady) {
      mermaid.initialize({ startOnLoad: false, theme: dark() ? "dark" : "default", securityLevel: "strict", flowchart: { useMaxWidth: false } });
      mermaidReady = true;
    }
    let text = src;
    if (node && /^\s*(graph|flowchart)\b/.test(src)) {
      text += `\nclassDef tourAt fill:#f2b705,stroke:#a36b00,stroke-width:3px,color:#111;\nclass ${node} tourAt;`;
    }
    try {
      const out = await mermaid.render("tour-diagram-" + (++renders), text);
      box.innerHTML = out.svg;                   /* at its own size (readable), scrolled to the step's node */
      const lit = box.querySelector(".tourAt");
      if (lit) {
        const b = box.getBoundingClientRect(), n = lit.getBoundingClientRect();
        box.scrollLeft += (n.left + n.width / 2) - (b.left + b.width / 2);
      }
    } catch (e) {
      box.innerHTML = `<p class="problem">The diagram could not be drawn: ${esc(e.message || e)}</p><pre>${esc(src)}</pre>`;
    }
  }

  async function drawChart(spec, frames) {
    const box = document.createElement("div");
    box.className = "chart";
    visual.appendChild(box);
    if (typeof vegaEmbed === "undefined") { box.textContent = "(Vega-Lite did not load)"; return; }
    try {
      const res = await vegaEmbed(box, spec, { actions: false, renderer: "svg", theme: dark() ? "dark" : undefined });
      if (frames > 1) {
        const view = res.view;
        const controls = document.createElement("div");
        controls.className = "frames";
        controls.innerHTML = `<button id="play" class="secondary">Play</button> <span class="muted">${frames} changes, in order</span>`;
        visual.insertBefore(controls, box);
        let i = 0;
        const play = controls.querySelector("#play");
        play.onclick = () => {
          if (player) { clearInterval(player); player = null; play.textContent = "Play"; return; }
          play.textContent = "Pause";
          i = (view.signal("frame") + 1) % frames;
          player = setInterval(() => {
            view.signal("frame", i).runAsync();
            if (i === frames - 1) { clearInterval(player); player = null; play.textContent = "Play"; }
            i += 1;
          }, 700);
        };
      }
    } catch (e) {
      box.innerHTML = `<p class="problem">The chart could not be drawn: ${esc(e.message || e)}</p>`;
    }
  }

  window.addEventListener("message", e => { if (e.data.cmd === "show") render(e.data); });
  vscode.postMessage({ cmd: "ready" });
})();
