// Cron playground: boots Pyodide, loads job-runner's cron.py and evaluates the expression as you type.
(function () {
  "use strict";
  var P = window.Playground, esc = P.escapeHtml;
  var $ = function (sel) { return document.querySelector(sel); };
  var $$ = function (sel) { return Array.prototype.slice.call(document.querySelectorAll(sel)); };
  var MODULES = ["cron.py", "describe.py", "playground.py"];
  var COMMON = ["UTC", "America/New_York", "America/Chicago", "America/Denver", "America/Los_Angeles", "America/Sao_Paulo",
    "Europe/London", "Europe/Berlin", "Europe/Paris", "Asia/Kolkata", "Asia/Dubai", "Asia/Singapore", "Asia/Tokyo",
    "Australia/Sydney", "Pacific/Auckland"];
  var api = null, lastData = null, viewMonth = "", timer = null;
  var browserTz = (Intl.DateTimeFormat().resolvedOptions().timeZone) || "UTC";

  $$(".pv").forEach(function (el) { el.textContent = P.PYODIDE_VERSION; });

  async function boot() {
    var b = new P.Boot($("#boot"));
    try {
      var py = await P.bootPyodide(b);
      b.step("packages");
      await py.loadPackage(["tzdata"], { messageCallback: function (m) { b.detail(m); } });
      b.step("modules");
      py.FS.mkdirTree("/home/pyodide/cronpg");
      for (var i = 0; i < MODULES.length; i++) {
        b.detail("py/" + MODULES[i]);
        var src = await (await fetch("py/" + MODULES[i])).text();
        py.FS.writeFile("/home/pyodide/cronpg/" + MODULES[i], src);
      }
      py.runPython("import sys\nsys.path.insert(0, '/home/pyodide/cronpg')");
      api = py.pyimport("playground");
      fillTimezones(JSON.parse(api.timezones()));
      var secs = b.done();
      b.detail("Ready in " + secs + " s");
      setTimeout(function () { $("#boot-card").hidden = true; }, 500);
      ["#expr", "#tz", "#start", "#now"].forEach(function (s) { $(s).disabled = false; });
      readHash();
      update();
      $("#expr").focus();
    } catch (err) {
      console.error(err);
      b.fail(err);
    }
  }

  function fillTimezones(all) {
    var sel = $("#tz"), have = {};
    all.forEach(function (z) { have[z] = true; });
    var common = [browserTz].concat(COMMON).filter(function (z, i, a) { return have[z] && a.indexOf(z) === i; });
    var html = '<optgroup label="Common">' + common.map(function (z) {
      return '<option value="' + esc(z) + '">' + esc(z) + (z === browserTz ? " (your time zone)" : "") + "</option>";
    }).join("") + '</optgroup><optgroup label="All time zones">' + all.map(function (z) {
      return '<option value="' + esc(z) + '">' + esc(z) + "</option>";
    }).join("") + "</optgroup>";
    sel.innerHTML = html;
    sel.value = have[browserTz] ? browserTz : "UTC";
  }

  // Shareable state in the URL hash: #expr=...&tz=...&start=...
  function readHash() {
    var h = new URLSearchParams(location.hash.slice(1));
    if (h.get("expr")) $("#expr").value = h.get("expr");
    if (h.get("tz")) { $("#tz").value = h.get("tz"); if (!$("#tz").value) $("#tz").value = "UTC"; }
    if (h.get("start")) $("#start").value = h.get("start");
  }
  function writeHash() {
    var h = new URLSearchParams();
    h.set("expr", $("#expr").value);
    h.set("tz", $("#tz").value);
    if ($("#start").value) h.set("start", $("#start").value);
    history.replaceState(null, "", "#" + h.toString());
  }

  function relative(ms, from) {
    var diff = Math.round((ms - from) / 60000);
    if (diff < 1) return "in under a minute";
    var d = Math.floor(diff / 1440), h = Math.floor((diff % 1440) / 60), m = diff % 60;
    var parts = [];
    if (d) parts.push(d + " d");
    if (h && d < 30) parts.push(h + " h");
    if (m && !d) parts.push(m + " min");
    return "in " + parts.join(" ");
  }

  function update() {
    if (!api) return;
    var expr = $("#expr").value, tz = $("#tz").value, start = $("#start").value;
    var data = JSON.parse(api.evaluate(expr, tz, start, 10, viewMonth));
    writeHash();
    var input = $("#expr"), state = $("#expr-state");
    if (!data.ok) {
      input.classList.add("invalid"); input.classList.remove("valid");
      input.setAttribute("aria-invalid", "true");
      state.className = "expr-state bad"; state.textContent = "!";
      $("#msg").innerHTML = '<div class="alert bad"><strong>CronError:</strong> ' + esc(data.error) + "</div>";
      $("#results").classList.add("stale");
      return;
    }
    input.classList.remove("invalid"); input.classList.add("valid");
    input.removeAttribute("aria-invalid");
    state.className = "expr-state ok"; state.textContent = "✓";
    $("#results").classList.remove("stale");
    lastData = data;
    $("#msg").innerHTML = '<p class="describe">' + esc(data.description) + "</p>" +
      (data.alias_of ? '<div class="alias"><code>' + esc(data.expression) + "</code> is an alias for <code>" + esc(data.alias_of) + "</code></div>" : "");

    $("#breakdown").innerHTML = data.fields.map(function (f) {
      return '<div><span class="f">' + esc(f.field) + "</span><code>" + esc(f.text) + '</code><span class="v">' + esc(f.values) + "</span></div>";
    }).join("");

    var from = start ? new Date(data.after).getTime() : Date.now();
    var dstCount = data.fires.filter(function (f) { return f.dst; }).length;
    $("#fires-meta").textContent = tz + (dstCount ? " · " + dstCount + " DST-affected" : "");
    $("#fires").innerHTML = data.fires.map(function (f) {
      return '<li class="' + (f.dst ? "dst" : "") + '"><div class="when"><strong>' + esc(f.time) + '</strong><span class="d">' + esc(f.date) + "</span>" +
        (f.dst ? ' <span class="badge warn">' + esc(f.dst.label) + "</span>" : "") +
        '<div class="sub">' + esc(f.offset) + " · " + esc(f.utc) + "</div>" +
        (f.dst ? '<div class="dst-text">' + esc(f.dst.text) + "</div>" : "") +
        '</div><span class="rel">' + esc(relative(f.epoch_ms, from)) + "</span></li>";
    }).join("");

    renderCalendar(data);
  }

  function renderCalendar(data) {
    var h = data.heat;
    $("#cal-title").textContent = h.title;
    $("#cal-meta").textContent = h.fire_days
      ? h.fire_days + " day" + (h.fire_days === 1 ? "" : "s") + " with fires · " + h.per_day + " fire" + (h.per_day === 1 ? "" : "s") + " on each"
      : "No fires this month";
    var nextDays = {};
    data.fires.forEach(function (f) { nextDays[f.day] = true; });
    var now = new Date(), todayKey = now.getFullYear() + "-" + String(now.getMonth() + 1).padStart(2, "0") + "-" + String(now.getDate()).padStart(2, "0");
    var html = ["S", "M", "T", "W", "T", "F", "S"].map(function (d) { return '<span class="wd">' + d + "</span>"; }).join("");
    for (var i = 0; i < h.first_weekday; i++) html += '<span class="day blank"></span>';
    h.counts.forEach(function (c, idx) {
      var day = idx + 1;
      var key = h.year + "-" + String(h.month).padStart(2, "0") + "-" + String(day).padStart(2, "0");
      var lvl = c === 0 ? "" : c === 1 ? "l2" : c <= 24 ? "l3" : "l4";
      var cls = ["day", lvl, nextDays[key] ? "next" : "", key === todayKey ? "today" : ""].join(" ");
      html += '<span class="' + cls + '" title="' + key + ": " + c + " fire" + (c === 1 ? "" : "s") + '">' + day + "</span>";
    });
    $("#cal").innerHTML = html;
  }

  function shiftMonth(delta) {
    if (!lastData) return;
    var y = lastData.heat.year, m = lastData.heat.month + delta;
    if (m < 1) { m = 12; y--; } else if (m > 12) { m = 1; y++; }
    viewMonth = y + "-" + m;
    update();
  }

  function schedule(resetView) {
    if (resetView) viewMonth = "";
    clearTimeout(timer);
    timer = setTimeout(update, 60);
  }

  $("#expr").addEventListener("input", function () { schedule(true); });
  $("#tz").addEventListener("change", function () { schedule(true); });
  $("#start").addEventListener("change", function () { schedule(true); });
  $("#now").addEventListener("click", function () { $("#start").value = ""; schedule(true); });
  $("#cal-prev").addEventListener("click", function () { shiftMonth(-1); });
  $("#cal-next").addEventListener("click", function () { shiftMonth(1); });
  $$("#chips .chip").forEach(function (chip) {
    chip.addEventListener("click", function () {
      if (!api) return;
      $("#expr").value = chip.dataset.expr;
      if (chip.dataset.tz) $("#tz").value = chip.dataset.tz;
      $("#start").value = chip.dataset.start || "";
      schedule(true);
    });
  });
  // Keep "in 3 h 12 min" fresh when following the clock.
  setInterval(function () { if (api && !$("#start").value && document.visibilityState === "visible") update(); }, 60000);

  boot();
})();
