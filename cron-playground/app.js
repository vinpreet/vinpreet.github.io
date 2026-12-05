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
      refreshRuler();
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
      state.className = "status bad"; state.textContent = "invalid";
      $("#msg").innerHTML = '<div class="alert bad"><strong>CronError:</strong> ' + esc(data.error) + "</div>";
      $("#results").classList.add("stale");
      return;
    }
    input.classList.remove("invalid"); input.classList.add("valid");
    input.removeAttribute("aria-invalid");
    state.className = "status ok"; state.textContent = "valid";
    $("#results").classList.remove("stale");
    lastData = data;
    $("#msg").innerHTML = '<p class="describe">' + esc(data.description) + "</p>" +
      (data.alias_of ? '<div class="alias"><code>' + esc(data.expression) + "</code> is an alias for <code>" + esc(data.alias_of) + "</code></div>" : "");

    $("#breakdown").innerHTML = data.fields.map(function (f) {
      return '<div><span class="f">' + esc(f.field) + "</span><code>" + esc(f.text) + '</code><span class="v">' + esc(f.values) + "</span></div>";
    }).join("");
    syncCaret();

    var from = start ? new Date(data.after).getTime() : Date.now();
    var dstCount = data.fires.filter(function (f) { return f.dst; }).length;
    $("#fires-meta").textContent = tz + (dstCount ? " · " + dstCount + " DST-affected" : "");
    $("#fires").innerHTML = data.fires.map(function (f) {
      return '<li class="' + (f.dst ? "dst" : "") + '"><div class="when"><span class="d">' + esc(f.date) + '</span> <strong>' + esc(f.time) + "</strong>" +
        ' <span class="sub">' + esc(f.offset) + " · " + esc(f.utc) + "</span>" +
        (f.dst ? ' <span class="badge warn">' + esc(f.dst.label) + "</span>" : "") +
        (f.dst ? '<div class="dst-text"># ' + esc(f.dst.text) + "</div>" : "") +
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
    var html = "";
    for (var i = 0; i < h.first_weekday; i++) html += '<span class="day blank"></span>';
    h.counts.forEach(function (c, idx) {
      var day = idx + 1;
      var key = h.year + "-" + String(h.month).padStart(2, "0") + "-" + String(day).padStart(2, "0");
      var lvl = c === 0 ? "h0" : c === 1 ? "h2" : c <= 24 ? "h3" : "h4";
      var cls = ["day", lvl, nextDays[key] ? "next" : "", key === todayKey ? "today" : ""].join(" ");
      html += '<span class="' + cls + '" title="' + key + ": " + c + " fire" + (c === 1 ? "" : "s") + '">' + day + "</span>";
    });
    $("#cal").innerHTML = html;
    $("#cal").setAttribute("aria-label", h.title + ": fires per day");
  }

  // ------------------------------------------------------------------ ruler + active field
  // A mirror of the input sits behind it with one span per whitespace-separated field, so we can underline
  // each field, label it underneath like a ruler, and highlight whichever field the caret is in.
  var FIELD_LABELS = ["min", "hour", "dom", "month", "dow"];
  var activeIdx = -1;
  function tokens(text) {
    var out = [], re = /\S+/g, m;
    while ((m = re.exec(text))) out.push({ text: m[0], start: m.index, end: m.index + m[0].length });
    return out;
  }
  function labelFor(i, n, toks) {
    if (n === 1 && toks[0] && toks[0].text.charAt(0) === "@") return "alias";
    return i < FIELD_LABELS.length ? FIELD_LABELS[i] : "extra";
  }
  function renderRuler() {
    var input = $("#expr"), mirror = $("#mirror"), ruler = $("#ruler"), stage = $("#stage");
    var text = input.value, toks = tokens(text), html = "", pos = 0;
    toks.forEach(function (t, i) {
      html += esc(text.slice(pos, t.start)) + '<span class="tok" data-i="' + i + '">' + esc(t.text) + "</span>";
      pos = t.end;
    });
    mirror.innerHTML = html + esc(text.slice(pos)) + "\u200b";
    var overflow = input.scrollWidth > input.clientWidth + 1;
    stage.classList.toggle("overflow", overflow);
    var n = toks.length, alias = n === 1 && toks[0].text.charAt(0) === "@";
    var count = alias ? 1 : Math.max(n, FIELD_LABELS.length);
    var labels = [];
    for (var i = 0; i < count; i++) labels.push({ i: i, text: i < n ? labelFor(i, n, toks) : FIELD_LABELS[i], missing: i >= n });
    ruler.innerHTML = labels.map(function (l) {
      return '<span class="mark' + (l.missing ? " missing" : "") + '" data-i="' + l.i + '">' + esc(l.text) + "</span>";
    }).join("");
    ruler.classList.toggle("grid", overflow);
    if (overflow) return;
    // Place each label under the centre of its field, then sweep left-to-right so labels never overlap.
    var W = ruler.clientWidth, base = stage.getBoundingClientRect().left, prevRight = -Infinity, gap = 6;
    var spans = $$("#mirror .tok"), marks = $$("#ruler .mark"), lastRight = 0;
    var placed = marks.map(function (mk, i) {
      var w = mk.offsetWidth, c;
      if (spans[i]) { var r = spans[i].getBoundingClientRect(); c = r.left - base + r.width / 2; lastRight = r.right - base; }
      else c = lastRight + gap + w / 2 + 6, lastRight = c + w / 2;
      var left = Math.max(c - w / 2, prevRight + gap, 0);
      prevRight = left + w;
      return { mk: mk, left: left, w: w, c: c };
    });
    var over = prevRight - W;  // pull everything back in if the sweep ran off the right edge
    for (var k = placed.length - 1; k >= 0 && over > 0; k--) {
      var room = k ? placed[k].left - (placed[k - 1].left + placed[k - 1].w + gap) : placed[k].left;
      placed[k].left -= over;
      over = Math.max(0, over - Math.max(0, room));
    }
    placed.forEach(function (p) {
      p.mk.style.left = p.left + "px";
      p.mk.style.setProperty("--tick", Math.min(Math.max(p.c - p.left, 4), p.w - 4) + "px");
    });
  }
  function syncCaret() {
    var input = $("#expr"), toks = tokens(input.value), idx = -1;
    if (document.activeElement === input && toks.length) {
      var p = input.selectionStart == null ? 0 : input.selectionStart;
      for (var i = 0; i < toks.length; i++) {
        if (p >= toks[i].start && p <= toks[i].end) { idx = i; break; }
        if (toks[i].start > p) { idx = i; break; }
      }
      if (idx < 0) idx = toks.length - 1;
    }
    activeIdx = idx;
    $$("#mirror .tok, #ruler .mark, #breakdown > div").forEach(function (el) { el.classList.remove("on"); });
    if (idx < 0) return;
    $$('#mirror .tok[data-i="' + idx + '"], #ruler .mark[data-i="' + idx + '"]').forEach(function (el) { el.classList.add("on"); });
    var alias = toks.length === 1 && toks[0].text.charAt(0) === "@";
    var cell = $$("#breakdown > div")[idx];
    if (cell && !alias) cell.classList.add("on");
  }
  function refreshRuler() { renderRuler(); syncCaret(); }
  $("#expr").addEventListener("input", refreshRuler);
  ["focus", "blur", "keyup", "click", "select"].forEach(function (t) { $("#expr").addEventListener(t, syncCaret); });
  document.addEventListener("selectionchange", function () { if (document.activeElement === $("#expr")) syncCaret(); });
  window.addEventListener("resize", refreshRuler);
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(refreshRuler);
  refreshRuler();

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
      refreshRuler();
      schedule(true);
    });
  });
  // Keep "in 3 h 12 min" fresh when following the clock.
  setInterval(function () { if (api && !$("#start").value && document.visibilityState === "visible") update(); }, 60000);

  boot();
})();
