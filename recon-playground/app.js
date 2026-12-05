// Recon playground: boots Pyodide, installs the recon-kit wheel and drives it from the page.
(function () {
  "use strict";
  var P = window.Playground, esc = P.escapeHtml;
  var WHEELS = [
    "wheels/recon_kit-0.1.0-py3-none-any.whl",
    "wheels/et_xmlfile-2.0.0-py3-none-any.whl",
    "wheels/openpyxl-3.1.5-py2.py3-none-any.whl",
  ];
  var $ = function (sel, el) { return (el || document).querySelector(sel); };
  var $$ = function (sel, el) { return Array.prototype.slice.call((el || document).querySelectorAll(sel)); };
  var py = null, api = null, last = null, lastMode = "sample";
  var files = { left: null, right: null };

  $$(".pv").forEach(function (el) { el.textContent = P.PYODIDE_VERSION; });

  // ------------------------------------------------------------------ boot
  async function boot() {
    var b = new P.Boot($("#boot"));
    try {
      py = await P.bootPyodide(b);
      b.step("packages");
      await py.loadPackage(["micropip", "pandas"], {
        messageCallback: function (msg) { b.detail(msg); },
        errorCallback: function (msg) { console.warn(msg); },
      });
      b.step("wheels");
      var micropip = py.pyimport("micropip");
      var urls = WHEELS.map(function (w) { return new URL(w, location.href).href; });
      b.detail(WHEELS.map(function (w) { return w.split("/").pop(); }).join(", "));
      await micropip.install(urls, { deps: false });
      micropip.destroy();
      b.step("import");
      var src = await (await fetch("py/playground.py")).text();
      py.FS.writeFile("/home/pyodide/playground.py", src);
      py.runPython("import sys\nif '/home/pyodide' not in sys.path: sys.path.insert(0, '/home/pyodide')");
      api = py.pyimport("playground");
      $("#rk-version").textContent = api.VERSION;
      var secs = b.done();
      b.detail("Ready in " + secs + " s");
      setTimeout(function () { $("#boot-card").hidden = true; }, 500);
      $("#app").hidden = false;
      runSample();
    } catch (err) {
      console.error(err);
      b.fail(err);
    }
  }

  // ------------------------------------------------------------------ formatting
  function money(n) {
    if (n == null || n === "") return "";
    return Number(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }
  function cents(c) { return money(c / 100); }
  function int(n) { return Number(n).toLocaleString("en-US"); }
  function pct(x) { return (x * 100).toFixed(1) + "%"; }

  // ------------------------------------------------------------------ mode tabs
  function selectMode(mode) {
    lastMode = mode;
    $("#tab-sample").setAttribute("aria-selected", String(mode === "sample"));
    $("#tab-files").setAttribute("aria-selected", String(mode === "files"));
    $("#panel-sample").hidden = mode !== "sample";
    $("#panel-files").hidden = mode !== "files";
  }
  $("#tab-sample").addEventListener("click", function () { selectMode("sample"); });
  $("#tab-files").addEventListener("click", function () { selectMode("files"); });

  // ------------------------------------------------------------------ sample run
  function busy(btn, on) {
    btn.disabled = on;
    if (on) { btn.dataset.label = btn.innerHTML; btn.textContent = "Running…"; }
    else if (btn.dataset.label) { btn.innerHTML = btn.dataset.label; }
  }

  function runSample() {
    var btn = $("#run-sample");
    var seed = parseInt($("#seed").value, 10);
    if (!Number.isFinite(seed) || seed < 0) { seed = 7; $("#seed").value = "7"; }
    busy(btn, true);
    setTimeout(function () {  // let the button repaint before Python blocks the thread
      try {
        var data = JSON.parse(api.run_sample(seed));
        data.seed = seed;
        render(data, "sample");
      } catch (err) {
        console.error(err);
      } finally { busy(btn, false); }
    }, 30);
  }
  $("#run-sample").addEventListener("click", runSample);
  $("#seed").addEventListener("keydown", function (e) { if (e.key === "Enter") runSample(); });
  $("#shuffle").addEventListener("click", function () {
    $("#seed").value = String(Math.floor(Math.random() * 100000));
    runSample();
  });

  // ------------------------------------------------------------------ own files
  var ROLES = [
    { role: "key", label: "Reference / key", required: true },
    { role: "amount", label: "Amount", required: true },
    { role: "date", label: "Date", required: false },
    { role: "name", label: "Name", required: false },
  ];

  function sideEl(side) { return $('.side[data-side="' + side + '"]'); }

  function setupSide(side, info, path, displayName) {
    var el = sideEl(side);
    files[side] = { path: path, info: info };
    $(".file", el).textContent = displayName + " · " + int(info.rows) + " rows";
    var opts = function (selected, optional) {
      var html = optional ? '<option value="">(none)</option>' : "";
      return html + info.columns.map(function (c) {
        return '<option value="' + esc(c) + '"' + (c === selected ? " selected" : "") + ">" + esc(c) + "</option>";
      }).join("");
    };
    var pick = $(".pickers", el);
    pick.innerHTML = ROLES.map(function (r) {
      return '<label class="field">' + r.label + (r.required ? "" : ' <span class="muted">(optional)</span>') +
        '<select data-role="' + r.role + '">' + opts(info.guess[r.role], !r.required) + "</select></label>";
    }).join("") +
      '<label class="field wide">Key pattern <span class="muted">(optional regex to pull the key out of free text, e.g. <code>\\bC\\d{5}\\b</code>)</span>' +
      '<input type="text" data-role="key_pattern" placeholder="use the whole cell" spellcheck="false" autocomplete="off"></label>';
    pick.hidden = false;
    var prev = $(".preview", el);
    prev.innerHTML = tableHtml(info.preview, { compact: true });
    prev.hidden = false;
    $("#run-files").disabled = !(files.left && files.right);
  }

  async function readUpload(side, file) {
    var err = $("#files-error"); err.hidden = true;
    var safe = file.name.replace(/[^\w.\-]+/g, "_");
    var dir = "/uploads/" + side;
    try { py.FS.mkdirTree(dir); } catch (e) { /* exists */ }
    var path = dir + "/" + safe;
    py.FS.writeFile(path, new Uint8Array(await file.arrayBuffer()));
    var info = JSON.parse(api.inspect_file(path));
    if (!info.ok) { err.textContent = info.error; err.hidden = false; return; }
    setupSide(side, info, path, file.name);
  }

  ["left", "right"].forEach(function (side) {
    var el = sideEl(side), drop = $(".drop", el), input = $("input[type=file]", el);
    input.addEventListener("change", function () { if (input.files[0]) readUpload(side, input.files[0]); });
    ["dragenter", "dragover"].forEach(function (t) {
      drop.addEventListener(t, function (e) { e.preventDefault(); drop.classList.add("over"); });
    });
    ["dragleave", "drop"].forEach(function (t) {
      drop.addEventListener(t, function () { drop.classList.remove("over"); });
    });
    drop.addEventListener("drop", function (e) {
      e.preventDefault();
      var f = e.dataTransfer && e.dataTransfer.files[0];
      if (f) readUpload(side, f);
    });
  });

  $("#use-sample-files").addEventListener("click", function (e) {
    e.preventDefault();
    var seed = parseInt($("#seed").value, 10) || 7;
    var paths = JSON.parse(api.write_sample_files(seed));
    var demo = {
      left: { label: "Ledger", key: "Customer ID", amount: "Amount", date: "Payment Date", name: "Customer Name", key_pattern: "" },
      right: { label: "Bank", key: "Description", amount: "Amount", date: "Posted Date", name: "Description", key_pattern: "\\bC\\d{5}\\b" },
    };
    ["left", "right"].forEach(function (side) {
      var info = JSON.parse(api.inspect_file(paths[side]));
      var d = demo[side];
      info.guess = { key: d.key, amount: d.amount, date: d.date, name: d.name };
      setupSide(side, info, paths[side], paths[side].split("/").pop());
      var el = sideEl(side);
      $(".side-label", el).value = d.label;
      $('[data-role="key_pattern"]', el).value = d.key_pattern;
    });
    $("#tolerance").value = "0.02"; $("#window").value = "5";
  });

  $("#run-files").addEventListener("click", function () {
    var btn = $("#run-files"), err = $("#files-error");
    err.hidden = true;
    var opts = { tolerance: $("#tolerance").value, date_window_days: $("#window").value };
    ["left", "right"].forEach(function (side) {
      var el = sideEl(side), o = { path: files[side].path, label: $(".side-label", el).value };
      $$("[data-role]", el).forEach(function (s) { o[s.dataset.role] = s.value; });
      opts[side] = o;
    });
    busy(btn, true);
    setTimeout(function () {
      try {
        var data = JSON.parse(api.run_files(JSON.stringify(opts)));
        if (!data.ok) { err.textContent = data.error; err.hidden = false; return; }
        render(data, "files");
      } catch (e) {
        console.error(e); err.textContent = String(e); err.hidden = false;
      } finally { busy(btn, false); }
    }, 30);
  });

  // ------------------------------------------------------------------ results
  function render(d, mode) {
    last = d;
    var s = d.summary, L = s.left_label, R = s.right_label;
    $("#results").hidden = false;

    var pill = $("#status-pill");
    pill.textContent = d.fully_reconciled ? "FULLY RECONCILED" : "EXCEPTIONS TO REVIEW";
    pill.className = "status-pill " + (d.fully_reconciled ? "good" : "warn");
    $("#status-meta").textContent = (mode === "sample" ? "Sample scenario, seed " + d.seed : L + " vs " + R) +
      " · reconciled in " + Math.round(d.elapsed_ms) + " ms by recon-kit " + d.version + " in your browser";
    $("#sample-downloads").hidden = mode !== "sample";

    // Summary: a stamped match-rate figure beside a small ledger of the two sources.
    var skipped = s.skipped_left + s.skipped_right;
    var rowsHtml = [
      ["Records", int(s.left_records), int(s.right_records)],
      skipped ? ["Skipped (unreadable)", int(s.skipped_left), int(s.skipped_right)] : null,
      ["Unmatched records", int(s.unmatched_left), int(s.unmatched_right), "exc"],
      ["Unmatched amount", cents(s.unmatched_left_cents), cents(s.unmatched_right_cents), "exc"],
    ].filter(Boolean).map(function (r) {
      return '<tr' + (r[3] ? ' class="' + r[3] + '"' : "") + '><th scope="row">' + r[0] + '</th><td class="num">' + r[1] +
        '</td><td class="num">' + r[2] + "</td></tr>";
    }).join("");
    var diff = s.left_total_cents - s.right_total_cents;
    $("#stats").innerHTML =
      '<div class="stamp' + (d.fully_reconciled ? "" : " partial") + '" role="group" aria-label="Match rate">' +
        '<svg class="tick" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 12.5l5 5L20 6.5"/></svg>' +
        '<span class="k">Match rate</span><span class="v">' + pct(s.match_rate) + "</span>" +
        '<span class="sub">' + int(s.matched_left_records) + " " + esc(L) + " records matched</span></div>" +
      '<table class="ledger totals"><caption class="sr-only">Summary of both sources</caption><thead><tr><th></th><th class="num">' + esc(L) +
        '</th><th class="num">' + esc(R) + "</th></tr></thead><tbody>" + rowsHtml + "</tbody>" +
        '<tfoot><tr class="total"><th scope="row">Total</th><td class="num">' + cents(s.left_total_cents) + '</td><td class="num">' +
        cents(s.right_total_cents) + '</td></tr><tr class="diff' + (diff ? " exc" : "") + '"><th scope="row">Difference</th><td class="num">' +
        cents(diff) + "</td><td></td></tr></tfoot></table>";

    var max = Math.max.apply(null, d.by_type.map(function (t) { return t.count; }).concat([1]));
    $("#match-total").textContent = int(s.matches) + " matches";
    $("#bars").innerHTML = d.by_type.map(function (t) {
      var w = t.count ? Math.max(1.5, (t.count / max) * 100) : 0;
      return '<div class="bar-row' + (t.count ? "" : " zero") + '"><span>' + esc(t.label) + '</span>' +
        '<div class="track" role="img" aria-label="' + esc(t.label) + ": " + t.count + '"><div class="fill" style="width:' + w + '%"></div></div>' +
        '<span class="n">' + int(t.count) + "</span></div>";
    }).join("") +
      (s.reversal_pairs ? '<p class="muted small" style="margin:4px 0 0">Plus ' + s.reversal_pairs + " reversal pair(s) netted out before matching.</p>" : "");

    var planted = $("#planted-card"), rulesCard = $("#rules-card");
    if (d.planted) {
      planted.hidden = false; rulesCard.hidden = true;
      // The generator counts only the deliberate 9-day late posting as "outside the date window". With
      // some seeds a re-presented cheque also clears more than 5 days after its ledger date, which the engine
      // (correctly) flags too. Show that as an explained extra rather than a miss.
      var extraWindow = 0;
      var allOk = true;
      $("#planted").innerHTML = d.planted.map(function (p) {
        var ok = p.planted === p.found, extra = !ok && p.key === "outside_window" && p.found > p.planted;
        if (extra) extraWindow = p.found - p.planted; else if (!ok) allOk = false;
        var mark = ok ? '<span class="ok" role="img" aria-label="matches">✓</span>'
          : extra ? '<span class="tag review" title="See note below">+' + (p.found - p.planted) + "</span>"
          : '<span class="no" role="img" aria-label="differs">✗</span>';
        return "<tr><td><strong>" + esc(p.label) + '</strong><div class="what">' + esc(p.what) + "</div></td>" +
          '<td class="num">' + int(p.planted) + '</td><td class="num">' + int(p.found) + "</td>" +
          '<td class="check">' + mark + "</td></tr>";
      }).join("") + '<tr class="total"><td><strong>Total</strong></td><td class="num">' +
        int(d.planted.reduce(function (a, p) { return a + p.planted; }, 0)) + '</td><td class="num">' +
        int(d.planted.reduce(function (a, p) { return a + p.found; }, 0)) + "</td><td></td></tr>";
      var badge = $("#planted-badge"), note = $("#planted-note");
      badge.textContent = !allOk ? "differences" : extraWindow ? "every planted issue found" : "found exactly what was planted";
      badge.className = "tag " + (allOk ? "good" : "bad");
      note.hidden = !extraWindow;
      note.textContent = extraWindow ? "+" + extraWindow + ": with this seed, " + extraWindow +
        " re-presented cheque(s) cleared more than 5 days after the ledger date, so the engine also flags them as outside the 5-day window. " +
        "The generator only counts the deliberate late posting. Seed 7 has none of these." : "";
    } else {
      planted.hidden = true; rulesCard.hidden = false;
      var c = d.config;
      $("#rules-used").innerHTML = "<p>Amounts within <strong>" + money(c.tolerance) + "</strong> count as a match" +
        (c.date_window_days != null ? "; matches more than <strong>" + c.date_window_days + " days</strong> apart are flagged." : "; no date window.") +
        "</p><p>Passes run in order: reversals, one-to-one on the key, many-to-one / one-to-many groups, then reference mismatches by amount and similar name.</p>";
    }

    renderDetails(d);
    if (mode === "files") $("#results").scrollIntoView({ behavior: "smooth", block: "start" });
  }

  var currentDetail = "unmatched_left";
  function renderDetails(d) {
    var s = d.summary;
    var tabs = [
      { id: "unmatched_left", label: "Unmatched " + s.left_label },
      { id: "unmatched_right", label: "Unmatched " + s.right_label },
      { id: "matched", label: "Matched" },
      { id: "reversals", label: "Reversals" },
    ];
    $("#detail-tabs").innerHTML = tabs.map(function (t) {
      return '<button class="tab" role="tab" data-id="' + t.id + '" aria-selected="' + (t.id === currentDetail) + '">' +
        esc(t.label) + ' <span class="count">' + d.tables[t.id].rows.length + "</span></button>";
    }).join("");
    $$("#detail-tabs .tab").forEach(function (b) {
      b.addEventListener("click", function () { currentDetail = b.dataset.id; renderDetails(d); });
    });
    var t = d.tables[currentDetail];
    $("#detail-body").innerHTML = t.rows.length
      ? '<div class="table-wrap">' + tableHtml(t) + "</div>"
      : '<div class="alert good">Nothing here.</div>';
  }

  function tableHtml(t, opt) {
    opt = opt || {};
    var kinds = t.columns.map(function (c, i) {
      var lc = c.toLowerCase();
      var numeric = t.rows.some(function (r) { return typeof r[i] === "number"; });
      if (opt.compact) return "";
      if (c === "Hint" || c === "Note") return "hint";
      if (numeric && (lc.indexOf("amount") >= 0 || lc === "difference")) return "money";
      if (numeric) return "num";
      if (lc === "key" || lc.indexOf("date") >= 0) return "mono";
      return "";
    });
    var head = "<tr>" + t.columns.map(function (c, i) {
      return '<th class="' + (kinds[i] === "money" || kinds[i] === "num" ? "num" : "") + '">' + esc(c) + "</th>";
    }).join("") + "</tr>";
    var body = t.rows.map(function (r) {
      return "<tr>" + r.map(function (v, i) {
        var k = kinds[i];
        var text = v == null ? "" : k === "money" ? money(v) : String(v);
        return '<td class="' + (k === "money" ? "num" : k) + '">' + esc(text) + "</td>";
      }).join("") + "</tr>";
    }).join("");
    // Ledger-style footing: sum the money columns under a double rule.
    var foot = "";
    if (!opt.compact && t.rows.length && kinds.indexOf("money") >= 0) {
      var labelled = false;
      foot = '<tfoot><tr class="total">' + t.columns.map(function (c, i) {
        if (kinds[i] === "money") {
          var sum = t.rows.reduce(function (a, r) { return a + (typeof r[i] === "number" ? Math.round(r[i] * 100) : 0); }, 0);
          return '<td class="num">' + esc(cents(sum)) + "</td>";
        }
        if (!labelled) { labelled = true; return "<td><strong>Total</strong> <span class=\"note\">" + int(t.rows.length) + " rows</span></td>"; }
        return "<td></td>";
      }).join("") + "</tr></tfoot>";
    }
    return '<table class="ledger"><thead>' + head + "</thead><tbody>" + body + "</tbody>" + foot + "</table>";
  }

  // ------------------------------------------------------------------ downloads
  function download(bytesOrText, name, type) {
    var blob = new Blob([bytesOrText], { type: type });
    var url = URL.createObjectURL(blob);
    var a = document.createElement("a");
    a.href = url; a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 4000);
    window.__lastDownload = { name: name, size: blob.size, type: type };  // used by the automated page check
  }

  $("#download-xlsx").addEventListener("click", function () {
    var proxy = api.excel_report();
    var bytes = proxy.toJs();
    proxy.destroy();
    var name = last && last.seed != null ? "recon-sample-seed-" + last.seed + ".xlsx" : "reconciliation-report.xlsx";
    download(bytes, name, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  });
  $$("[data-csv]").forEach(function (b) {
    b.addEventListener("click", function () {
      var which = b.dataset.csv;
      download(api.sample_csv(which), (which === "ledger" ? "ledger" : "bank_statement") + "-seed-" + last.seed + ".csv", "text/csv");
    });
  });

  boot();
})();
