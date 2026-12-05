// Shared behaviour for the in-browser Python demos (recon-playground, cron-playground): the Pyodide loader,
// the boot-progress state machine and the theme toggle. No styling lives here: each page has its own stylesheet
// and styles the boot panel (li.active / li.done / li.failed, .bar > i, .detail) in its own way.
(function () {
  "use strict";

  // Pinned Pyodide release (Python 3.13, pandas 2.3). Verified on cdn.jsdelivr.net.
  var PYODIDE_VERSION = "0.29.5";
  var PYODIDE_BASE = "https://cdn.jsdelivr.net/pyodide/v" + PYODIDE_VERSION + "/full/";

  // Theme: honours prefers-color-scheme, with the same localStorage override as the main site.
  var root = document.documentElement;
  try { var saved = localStorage.getItem("theme"); if (saved === "light" || saved === "dark") root.setAttribute("data-theme", saved); } catch (e) { /* ignore */ }
  function initThemeButton() {
    var btn = document.getElementById("theme");
    if (!btn) return;
    function sync() {
      var dark = root.getAttribute("data-theme") === "dark" ||
        (!root.getAttribute("data-theme") && matchMedia("(prefers-color-scheme: dark)").matches);
      btn.setAttribute("aria-pressed", String(dark));
    }
    sync();
    try { matchMedia("(prefers-color-scheme: dark)").addEventListener("change", sync); } catch (e) { /* old browsers */ }
    btn.addEventListener("click", function () {
      var dark = root.getAttribute("data-theme") === "dark" ||
        (!root.getAttribute("data-theme") && matchMedia("(prefers-color-scheme: dark)").matches);
      var next = dark ? "light" : "dark";
      root.setAttribute("data-theme", next);
      try { localStorage.setItem("theme", next); } catch (e) { /* ignore */ }
      sync();
    });
  }

  // Boot progress panel: <div class="boot"> with .bar>i, ol>li[data-step], .detail
  function Boot(el) {
    this.el = el;
    this.steps = Array.prototype.slice.call(el.querySelectorAll("li[data-step]"));
    this.bar = el.querySelector(".bar > i");
    this.detailEl = el.querySelector(".detail");
    this.t0 = performance.now();
  }
  Boot.prototype.step = function (name) {
    var reached = false, idx = 0;
    this.steps.forEach(function (li, i) {
      li.classList.remove("active");
      if (li.dataset.step === name) { li.classList.add("active"); reached = true; idx = i; }
      else if (!reached) { li.classList.add("done"); }
    });
    this.progress((idx + 0.15) / this.steps.length);
  };
  Boot.prototype.progress = function (f) { if (this.bar) this.bar.style.width = Math.round(Math.min(1, f) * 100) + "%"; };
  Boot.prototype.detail = function (text) { if (this.detailEl) this.detailEl.textContent = text || ""; };
  Boot.prototype.done = function () {
    this.steps.forEach(function (li) { li.classList.remove("active"); li.classList.add("done"); });
    this.progress(1);
    return ((performance.now() - this.t0) / 1000).toFixed(1);
  };
  Boot.prototype.fail = function (err) {
    this.steps.forEach(function (li) { if (li.classList.contains("active")) { li.classList.remove("active"); li.classList.add("failed"); } });
    this.detail("");
    var box = document.createElement("div");
    box.className = "alert bad";
    box.textContent = "Could not start Python in this browser: " + (err && err.message ? err.message : err);
    this.el.appendChild(box);
  };

  function loadScript(src) {
    return new Promise(function (resolve, reject) {
      var s = document.createElement("script");
      s.src = src; s.crossOrigin = "anonymous";
      s.onload = resolve;
      s.onerror = function () { reject(new Error("failed to load " + src)); };
      document.head.appendChild(s);
    });
  }

  async function bootPyodide(boot) {
    boot.step("runtime");
    boot.detail("pyodide " + PYODIDE_VERSION + " from cdn.jsdelivr.net");
    await loadScript(PYODIDE_BASE + "pyodide.js");
    var pyodide = await window.loadPyodide({ indexURL: PYODIDE_BASE });
    return pyodide;
  }

  function escapeHtml(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }

  window.Playground = {
    PYODIDE_VERSION: PYODIDE_VERSION,
    Boot: Boot,
    bootPyodide: bootPyodide,
    escapeHtml: escapeHtml,
  };

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", initThemeButton);
  else initThemeButton();
})();
