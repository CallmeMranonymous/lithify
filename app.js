/* Lithify replay / live app. No framework, no network: d3 (vendored) + SVG. */
(function () {
  "use strict";

  var $ = function (id) { return document.getElementById(id); };
  window.addEventListener("error", function (e) {
    var m = document.getElementById("map-meta");
    if (m) m.textContent = "Error: " + e.message + " @" + e.lineno + ":" + e.colno;
  });
  var REDUCED = !!(window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches);
  var SVG_NS = "http://www.w3.org/2000/svg";

  var DATA = null;
  var layout = null;
  var nodeEls = {}; // path -> { g, shape, r, pos }
  var labelEls = {}; // path -> { el, w } (names in the label layer above the edges)
  var edgeEls = []; // { from, to, el }
  var state = {
    mode: "replay",
    speed: 4,
    playing: false,
    time: 0,
    total: 0,
    eventIndex: 0,
    files: {}, // path -> { visual, author, attempts: [] }
    done: new Set(),
    costs: { open: 0, claude: 0 },
    learned: [],
    recipeVersion: 0,
    ruleCount: 0,
    batchRates: {},
    currentBatch: null,
    lastTest: null,
    finished: false,
    selected: null,
    timers: {},
    selectedNode: null,
  };

  // ---- Formatting ---------------------------------------------------------

  function fmtUsd(v) { return "$" + (Number(v) || 0).toFixed(4); }
  function fmtTime(ms) {
    var s = Math.max(0, Math.floor(ms / 1000));
    var m = Math.floor(s / 60);
    var r = s % 60;
    return m + ":" + (r < 10 ? "0" : "") + r;
  }
  function basename(p) { return p.split("/").pop(); }
  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined && text !== null) e.textContent = text;
    return e;
  }
  function svgEl(tag, attrs) {
    var e = document.createElementNS(SVG_NS, tag);
    if (attrs) for (var k in attrs) e.setAttribute(k, attrs[k]);
    return e;
  }
  function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }

  // ---- Layout & map -------------------------------------------------------

  function nodeRadius(lines) {
    return clamp(2.2 + Math.sqrt(Math.max(1, lines || 1)) * 0.25, 3, 10);
  }

  function computeLayout() {
    var wrap = $("map-wrap");
    var W = Math.max(300, wrap.clientWidth);
    var H = Math.max(200, wrap.clientHeight);
    var columns = DATA.columns || [];
    var nCols = Math.max(1, columns.length);
    var marginL = 4, marginR = 6;
    var colW = (W - marginL - marginR) / nCols;
    var topPad = 42;
    var availH = Math.max(120, H - topPad - 4);
    var positions = {};
    var colMeta = [];
    columns.forEach(function (col, ci) {
      var x0 = marginL + ci * colW;
      var xNode = x0 + 10;
      var groups = [];
      col.files.forEach(function (f) {
        var cl = (DATA.files[f] && DATA.files[f].cluster) || "";
        var g = groups[groups.length - 1];
        if (!g || g.cluster !== cl) { g = { cluster: cl, files: [] }; groups.push(g); }
        g.files.push(f);
      });
      var units = col.files.length + groups.length * 1.35;
      // Sparse columns spread out (up to 26px rows); the densest column sets
      // the floor. Use the vertical space instead of clustering at the top.
      var rowH = Math.min(26, Math.max(10, availH / Math.max(units, 1)));
      var y = topPad;
      var clusterLabels = [];
      groups.forEach(function (g) {
        clusterLabels.push({ label: g.cluster, x: x0 + 4, y: y + rowH * 0.62 });
        y += rowH * 1.35;
        g.files.forEach(function (f) {
          var r = nodeRadius(DATA.files[f] ? DATA.files[f].lines : 10);
          positions[f] = { x: xNode, y: y + rowH / 2, r: r, col: ci, rowH: rowH, colW: colW, x0: x0 };
          y += rowH;
        });
      });
      colMeta.push({
        index: ci, key: col.key, label: col.label, batchIndex: col.batchIndex,
        x0: x0, width: colW, nodeX: xNode, yStart: topPad, yEnd: topPad + availH,
        rowH: rowH, clusterLabels: clusterLabels, files: col.files,
      });
    });
    return { W: W, H: H, positions: positions, colMeta: colMeta };
  }

  /** Filename shown for a file: the .ts target name once it has passed, the
   *  original .js name before that. */
  function nodeLabelText(path, visual) {
    var base = DATA.files[path];
    if (visual === "passed" && base && base.target) return basename(base.target);
    return basename(path);
  }

  function circlePath(r) {
    return "M " + (-r) + " 0 a " + r + " " + r + " 0 1 0 " + (2 * r) + " 0 a " + r + " " + r + " 0 1 0 " + (-2 * r) + " 0";
  }
  function diamondPath(r) {
    var d = r * 1.28;
    return "M 0 " + (-d) + " L " + d + " 0 L 0 " + d + " L " + (-d) + " 0 Z";
  }

  function shapeClass(visual, author) {
    if (visual === "passed") return author === "closed" ? "shape-passed-closed" : "shape-passed-open";
    return "shape-" + visual;
  }

  function renderMap() {
    var svg = d3.select("#map");
    svg.selectAll("*").remove();
    layout = computeLayout();
    var W = layout.W, H = layout.H;
    svg.attr("viewBox", "0 0 " + W + " " + H).attr("width", W).attr("height", H);
    nodeEls = {};
    labelEls = {};
    edgeEls = [];

    var defs = svg.append("defs");
    [["arrow-grey", "#3a3b36"], ["arrow-open", "#4FD1B8"], ["arrow-closed", "#F0A64A"]].forEach(function (m) {
      defs.append("marker")
        .attr("id", m[0]).attr("viewBox", "0 0 8 8").attr("refX", 7).attr("refY", 4)
        .attr("markerWidth", 6).attr("markerHeight", 6).attr("orient", "auto-start-reverse")
        .append("path").attr("d", "M 0 0 L 8 4 L 0 8 z").attr("fill", m[1]);
    });

    // Layers in paint order: columns → edges → nodes → labels. Labels sit
    // above the edges with a solid background (paint-order stroke) so an edge
    // passing behind a name never makes it unreadable.
    var colLayer = svg.append("g").attr("class", "columns");
    var edgeLayer = svg.append("g").attr("class", "edges");
    var nodeLayer = svg.append("g").attr("class", "nodes");
    var labelLayer = svg.append("g").attr("class", "labels");

    // Column headers, separators, cluster labels.
    layout.colMeta.forEach(function (c, i) {
      // Two-line header ("BATCH 4" / "depth 0", "RECIPE" / "covering set") so
      // it fits the column width at both 1920 and 1440 without touching the
      // neighbouring column's header.
      var parts = String(c.label).split(" · ");
      colLayer.append("text").attr("class", "col-head")
        .attr("x", c.x0 + 6).attr("y", 12).text(parts[0]);
      if (parts[1]) {
        colLayer.append("text").attr("class", "col-head col-head-sub")
          .attr("x", c.x0 + 6).attr("y", 27).text(parts[1]);
      }
      if (i > 0) {
        colLayer.append("line").attr("class", "col-rule")
          .attr("x1", c.x0).attr("x2", c.x0).attr("y1", 0).attr("y2", H);
      }
      c.clusterLabels.forEach(function (cl) {
        colLayer.append("text").attr("class", "cluster-label")
          .attr("x", cl.x).attr("y", cl.y).text(cl.label);
        colLayer.append("line").attr("class", "cluster-rule")
          .attr("x1", cl.x).attr("x2", cl.x + Math.min(52, c.width - 10))
          .attr("y1", cl.y + 3).attr("y2", cl.y + 3);
      });
    });

    // File-name labels, drawn before the edges (their measured widths decide
    // where each edge may start and end, so arrowheads never cover the text).
    Object.keys(DATA.files).forEach(function (path) {
      var pos = layout.positions[path];
      if (!pos) return;
      var text = nodeLabelText(path, "pending");
      var label = labelLayer.append("text").attr("class", "node-label")
        .attr("x", pos.x + pos.r + 4).attr("y", pos.y + 4).text(text);
      label.on("click", function () { selectFile(path); });
      // Use empty space in the following columns where they have no node at
      // this height; ellipsize only when a name still does not fit (keeping
      // the .js/.ts extension visible).
      var avail = labelLimit(path) - (pos.x + pos.r + 4);
      var w = fitLabel(label, text, avail);
      labelEls[path] = { el: label, w: w };
      pos.labelW = w;
      label.append("title").text(path);
    });

    // Edges (importer -> imported dependency). Start after the source's label
    // when leaving to the right; end beyond the target's label when arriving
    // from the right, so the arrowhead is always clear of the text.
    var seenEdge = {};
    Object.keys(DATA.files).forEach(function (from) {
      var f = DATA.files[from];
      (f.imports || []).forEach(function (to) {
        if (!layout.positions[from] || !layout.positions[to]) return;
        var key = from + "->" + to;
        if (seenEdge[key]) return;
        seenEdge[key] = true;
        var p1 = layout.positions[from], p2 = layout.positions[to];
        var dx = p2.x - p1.x;
        // Same-column edges (cycles) route on the left side, away from labels.
        var dir = dx > 0 ? 1 : -1;
        var sx, tx;
        if (dir > 0) {
          sx = p1.x + (p1.labelW || 0) + p1.r + 7;
          tx = p2.x - p2.r - 4;
        } else {
          sx = p1.x - p1.r - 3;
          tx = p2.x + (p2.labelW || 0) + p2.r + 8;
        }
        if (Math.abs(tx - sx) < 8) { sx = p1.x + p1.r + 2; tx = p2.x + p2.r + 4; }
        var d = "M " + sx + " " + p1.y + " C " + (sx + (tx - sx) * 0.5) + " " + p1.y + ", " +
          (sx + (tx - sx) * 0.5) + " " + p2.y + ", " + tx + " " + p2.y;
        var path = edgeLayer.append("path").attr("class", "edge").attr("d", d)
          .attr("marker-end", "url(#arrow-grey)");
        edgeEls.push({ from: from, to: to, el: path });
      });
    });

    // Cycle brackets (one bracketed group per cycle).
    (DATA.cycles || []).forEach(function (cycle) {
      var pts = cycle.map(function (f) { return layout.positions[f]; }).filter(Boolean);
      if (pts.length === 0) return;
      var col = pts[0].col;
      if (!pts.every(function (p) { return p.col === col; })) return;
      var ys = pts.map(function (p) { return p.y; });
      var y1 = Math.min.apply(null, ys) - 8, y2 = Math.max.apply(null, ys) + 8;
      var x = pts[0].x - 13;
      svg.append("path").attr("class", "cycle-bracket")
        .attr("d", "M " + (x + 4) + " " + y1 + " L " + x + " " + y1 + " L " + x + " " + y2 + " L " + (x + 4) + " " + y2);
      svg.append("text").attr("class", "cycle-label").attr("x", x - 4).attr("y", (y1 + y2) / 2)
        .attr("text-anchor", "middle").attr("transform", "rotate(-90 " + (x - 4) + " " + ((y1 + y2) / 2) + ")")
        .text("cycle");
    });

    // Nodes (shapes only; names live in the label layer above the edges).
    Object.keys(DATA.files).forEach(function (path) {
      var pos = layout.positions[path];
      if (!pos) return;
      var f = DATA.files[path];
      var g = nodeLayer.append("g").attr("class", "node")
        .attr("data-file", path)
        .attr("transform", "translate(" + pos.x + "," + pos.y + ")");
      var shape = g.append("path").attr("class", "shape shape-pending").attr("d", circlePath(pos.r));
      g.append("title").text(path + "\n" + (f.lines || 0) + " lines · " + (f.cluster || "") +
        "\nimports: " + ((f.imports || []).length) + " · imported by: " + ((f.importedBy || []).length));
      g.on("click", function () { selectFile(path); });
      nodeEls[path] = { g: g, shape: shape, r: pos.r, pos: pos };
    });

    applyAllNodeVisuals(false);
    updateEdges(false);
  }

  function labelWidth(label) {
    try { return label.node().getComputedTextLength(); } catch (e) { return 0; }
  }

  /** Rightmost x a label at this node may reach: the first following column
   *  that has a node at the same height stops it; empty space is usable. */
  function labelLimit(path) {
    var pos = layout.positions[path];
    var cols = layout.colMeta;
    for (var cj = pos.col + 1; cj < cols.length; cj++) {
      var col = cols[cj];
      var blocked = false;
      for (var k = 0; k < col.files.length; k++) {
        var p = layout.positions[col.files[k]];
        if (p && Math.abs(p.y - pos.y) < 14) { blocked = true; break; }
      }
      if (blocked) return col.nodeX - 12;
    }
    return layout.W - 6;
  }

  /** Set the label text, ellipsizing only if it exceeds `avail` (keeping the
   *  file extension so ".ts" stays visible). Returns the rendered width. */
  function fitLabel(label, text, avail) {
    label.text(text);
    var w = labelWidth(label);
    if (w <= avail) return w;
    var dot = text.lastIndexOf(".");
    var ext = dot > 0 ? text.slice(dot) : "";
    var stem = dot > 0 ? text.slice(0, dot) : text;
    for (var keep = stem.length - 1; keep >= 1; keep--) {
      label.text(stem.slice(0, keep) + "…" + ext);
      w = labelWidth(label);
      if (w <= avail) return w;
    }
    label.text(stem.slice(0, 1) + "…" + ext);
    return labelWidth(label);
  }

  function setNodeVisual(path, visual, author, animate) {
    var n = nodeEls[path];
    if (!n) return;
    var prev = state.files[path] ? state.files[path].visual : "pending";
    // The name switches from .js to .ts as soon as the file passes.
    var lbl = labelEls[path];
    if (lbl) {
      var wanted = nodeLabelText(path, visual);
      if (lbl.el.text() !== wanted) {
        var pos = n.pos;
        var avail = labelLimit(path) - (pos.x + pos.r + 4);
        var w = fitLabel(lbl.el, wanted, avail);
        lbl.w = w;
        pos.labelW = w;
      }
    }
    if (state.timers[path]) { clearTimeout(state.timers[path]); delete state.timers[path]; }
    var shape = n.shape;
    shape.interrupt();
    var target = shapeClass(visual, author);
    if (animate && !REDUCED && visual === "passed" && prev !== "passed") {
      // Dashed circle closes, then becomes a diamond (~400ms).
      shape.attr("d", circlePath(n.r)).attr("class", "shape shape-converting")
        .style("stroke", author === "closed" ? "var(--amber)" : "var(--teal)")
        .style("stroke-width", "1.4").attr("transform", "scale(1)");
      state.timers[path] = setTimeout(function () {
        shape.attr("d", diamondPath(n.r)).attr("class", "shape " + target)
          .style("stroke", null).style("stroke-width", null).attr("transform", "scale(0.2)");
        shape.transition().duration(210).ease(d3.easeCubicOut).attr("transform", "scale(1)");
        delete state.timers[path];
      }, 180);
      return;
    }
    shape.style("stroke", null).style("stroke-width", null).attr("transform", null);
    if (visual === "passed") shape.attr("d", diamondPath(n.r));
    else shape.attr("d", circlePath(n.r));
    shape.attr("class", "shape " + target);
    if (animate && !REDUCED && visual === "repairing" && prev !== "repairing") {
      shape.attr("transform", "scale(1.15)").transition().duration(220).attr("transform", "scale(1)");
    }
  }

  function applyAllNodeVisuals(animate) {
    Object.keys(state.files).forEach(function (path) {
      var rt = state.files[path];
      setNodeVisual(path, rt.visual, rt.author, animate);
    });
    Object.keys(nodeEls).forEach(function (path) {
      if (!state.files[path]) setNodeVisual(path, "pending", null, false);
    });
  }

  function updateEdges(animate) {
    edgeEls.forEach(function (e) {
      var a = state.files[e.from], b = state.files[e.to];
      var lit = a && b && a.visual === "passed" && b.visual === "passed";
      var baseAuthor = DATA.files[e.to] && DATA.files[e.to].author;
      var cls = "edge" + (lit ? (baseAuthor === "closed" ? " lit-closed" : " lit-open") : "");
      var marker = lit ? (baseAuthor === "closed" ? "url(#arrow-closed)" : "url(#arrow-open)") : "url(#arrow-grey)";
      var sel = e.el;
      if (animate && !REDUCED) {
        sel.attr("marker-end", marker).transition().duration(320).attr("class", cls);
      } else {
        sel.interrupt().attr("class", cls).attr("marker-end", marker);
      }
    });
  }

  // ---- State machine ------------------------------------------------------

  function resetState() {
    Object.keys(state.timers).forEach(function (k) { clearTimeout(state.timers[k]); });
    state.timers = {};
    state.files = {};
    Object.keys(DATA.files).forEach(function (path) {
      state.files[path] = { visual: "pending", author: null, attempts: [] };
    });
    state.done = new Set();
    state.costs = { open: 0, claude: 0 };
    state.learned = [];
    state.recipeVersion = 0;
    state.ruleCount = 0;
    state.batchRates = {};
    state.currentBatch = null;
    state.lastTest = null;
    state.finished = false;
    state.eventIndex = 0;
    applyAllNodeVisuals(false);
    updateEdges(false);
    renderLearned();
    renderRecipeText();
    updateRecipeMeta();
    updateVerification();
    updateTop();
  }

  function applyEvent(ev, animate) {
    var rt = ev.file ? state.files[ev.file] : null;
    var prevVisual = rt ? rt.visual : null;
    switch (ev.type) {
      case "covering_pass":
      case "covering_repair": {
        if (!rt) break;
        rt.visual = "passed";
        rt.author = "closed";
        rt.attempts.push({
          role: "teacher", model: ev.model, result: "passed", round: 1,
          costUsd: ev.costUsd, reasons: [], label: ev.type === "covering_repair" ? "covering repair" : "covering set",
        });
        addCost("claude", ev.costDeltaUsd);
        markDone(ev.file);
        setNodeVisual(ev.file, "passed", "closed", animate);
        break;
      }
      case "recipe_version": {
        state.recipeVersion = ev.version || 1;
        var v = (DATA.recipe.versions || []).find(function (x) { return x.version === state.recipeVersion; });
        state.ruleCount = v ? v.ruleCount : state.ruleCount;
        addCost("claude", ev.costDeltaUsd);
        renderRecipeText();
        updateRecipeMeta();
        updateVerification();
        break;
      }
      case "student_start": {
        if (!rt) break;
        rt.visual = "converting";
        rt.author = ev.modelClass === "closed" ? "closed" : "open";
        setNodeVisual(ev.file, "converting", rt.author, animate);
        break;
      }
      case "student_result": {
        if (!rt) break;
        rt.attempts.push({
          role: "student", model: ev.model, result: ev.result, attempt: ev.attempt,
          costUsd: ev.costUsd, reasons: ev.reasons || [], firstTry: !!ev.firstTry,
        });
        addCost("open", ev.costDeltaUsd);
        if (ev.result === "passed") {
          rt.visual = "passed";
          rt.author = ev.modelClass === "closed" ? "closed" : "open";
          rt.firstTry = !!ev.firstTry;
          markDone(ev.file);
        } else if (ev.result === "failed" || ev.result === "error") {
          rt.visual = "repairing";
        }
        setNodeVisual(ev.file, rt.visual, rt.author, animate);
        break;
      }
      case "recheck": {
        if (!rt) break;
        rt.attempts.push({ role: "recheck", model: null, result: ev.result, reasons: ev.reasons || [], firstTry: !!ev.firstTry });
        if (ev.result === "passed" || ev.result === "repaired") {
          rt.visual = "passed";
          rt.author = "open";
          markDone(ev.file);
        }
        setNodeVisual(ev.file, rt.visual, rt.author, animate);
        break;
      }
      case "teacher_start": {
        if (!rt) break;
        rt.visual = "repairing";
        setNodeVisual(ev.file, "repairing", null, animate);
        break;
      }
      case "teacher_result": {
        if (!rt) break;
        rt.attempts.push({
          role: "teacher", model: ev.model, result: ev.result, round: ev.round,
          costUsd: ev.costUsd, reasons: ev.reasons || [],
        });
        addCost("claude", ev.costDeltaUsd);
        if (ev.result === "repaired") {
          rt.visual = "passed";
          rt.author = "closed";
          markDone(ev.file);
        } else if (ev.result === "needs-human") {
          rt.visual = "needs-human";
          rt.author = null;
          markDone(ev.file);
        } else {
          rt.visual = "repairing";
        }
        setNodeVisual(ev.file, rt.visual, rt.author, animate);
        break;
      }
      case "rule_learned": {
        state.learned.push({
          version: ev.version, taughtBy: ev.taughtBy || [], rule: ev.rule, file: ev.file,
        });
        if (ev.version && ev.version > state.recipeVersion) {
          state.recipeVersion = ev.version;
          state.ruleCount = Math.max(state.ruleCount + 1, state.ruleCount);
        } else {
          state.ruleCount += 1;
        }
        renderLearned(animate, ev.file);
        renderRecipeText();
        updateRecipeMeta();
        break;
      }
      case "batch_check": {
        var batchFiles = ev.files || [];
        var firstTry = 0;
        batchFiles.forEach(function (f) {
          var r = state.files[f];
          if (r && r.visual === "passed" && r.author === "open" && r.firstTry) firstTry += 1;
        });
        state.batchRates[ev.batch] = batchFiles.length > 0 ? firstTry / batchFiles.length : 0;
        state.currentBatch = ev;
        state.lastTest = ev.test || null;
        if (animate) animateSweep(ev.batch, batchFiles);
        updateVerification();
        updateSparkline();
        break;
      }
      case "run_done": {
        state.finished = true;
        updateVerification();
        break;
      }
    }
    if (ev.file && state.selected === ev.file) renderFileView(false);
    if (prevVisual !== (rt ? rt.visual : null)) updateEdges(animate);
    updateTop();
  }

  function addCost(kind, delta) {
    if (!delta) return;
    state.costs[kind] += delta;
  }

  function markDone(file) {
    state.done.add(file);
  }

  function animateSweep(batchIndex, files) {
    if (REDUCED || !layout) return;
    var col = layout.colMeta.find(function (c) { return c.batchIndex === batchIndex; });
    if (!col) return;
    var svg = d3.select("#map");
    var line = svg.append("line").attr("class", "sweep-line")
      .attr("x1", col.x0 + 2).attr("x2", col.x0 + col.width - 2)
      .attr("y1", col.yStart).attr("y2", col.yStart);
    var duration = 640;
    line.transition().duration(duration).ease(d3.easeCubicInOut)
      .attr("y1", col.yEnd).attr("y2", col.yEnd).on("end", function () { line.remove(); });
    var span = Math.max(1, col.yEnd - col.yStart);
    files.forEach(function (f) {
      var pos = layout.positions[f];
      if (!pos) return;
      var delay = clamp(((pos.y - col.yStart) / span) * duration, 0, duration);
      setTimeout(function () {
        var n = nodeEls[f];
        if (!n) return;
        var shape = n.shape;
        shape.interrupt();
        shape.transition().duration(90).attr("transform", "scale(1.25)")
          .transition().duration(130).attr("transform", "scale(1)");
      }, delay);
    });
  }

  // ---- Top strip / sparkline ----------------------------------------------

  function updateTop() {
    $("cost-open").textContent = fmtUsd(state.costs.open);
    $("cost-claude").textContent = fmtUsd(state.costs.claude);
    var lo = DATA.summary.allTeacherLowUsd;
    var hi = DATA.summary.allTeacherHighUsd;
    $("cost-estimate").textContent =
      typeof lo === "number" && typeof hi === "number"
        ? "$" + lo.toFixed(2) + "–$" + hi.toFixed(2)
        : fmtUsd(DATA.summary.allTeacherHighUsd);
    $("files-done").textContent = String(state.done.size);
    $("files-total").textContent = String(DATA.meta.totalFiles);
    $("escape-count").textContent = String(DATA.summary.escapeHatches);
  }

  function updateSparkline() {
    var svg = d3.select("#spark");
    svg.selectAll("*").remove();
    var batches = (DATA.columns || []).filter(function (c) { return c.batchIndex >= 0; })
      .sort(function (a, b) { return a.batchIndex - b.batchIndex; });
    if (batches.length === 0) return;
    var W = 132, H = 24, gap = 4;
    var bw = (W - gap * (batches.length - 1)) / batches.length;
    batches.forEach(function (col, i) {
      var idx = col.batchIndex;
      var rate = state.batchRates[idx];
      var x = i * (bw + gap);
      svg.append("rect").attr("x", x).attr("y", 4).attr("width", bw).attr("height", H - 6)
        .attr("fill", "none").attr("stroke", "#262723").attr("stroke-width", 1);
      if (rate !== undefined) {
        var h = Math.max(1, Math.round((H - 8) * rate));
        svg.append("rect").attr("x", x).attr("y", H - 2 - h).attr("width", bw).attr("height", h)
          .attr("fill", "#ECE8DF");
      }
    });
  }

  // ---- Recipe & verification ----------------------------------------------

  function updateRecipeMeta() {
    var ver = (DATA.recipe.versions || []).find(function (v) { return v.version === state.recipeVersion; });
    var toks = state.recipeVersion === 0 ? 0 : (ver ? ver.tokenEstimate : DATA.recipe.tokenEstimate);
    $("recipe-meta").textContent = "v" + state.recipeVersion + " · " + state.ruleCount + " rules · ~" + toks + " tok";
    $("learned-count").textContent = String(state.learned.length);
  }

  function renderRecipeText() {
    var box = $("recipe-text");
    box.textContent = "";
    if (!DATA.recipe.text) {
      box.style.display = "none";
      return;
    }
    box.style.display = "block";
    var version = (DATA.recipe.versions || []).find(function (v) { return v.version === state.recipeVersion; });
    var text = version && version.text ? version.text : "";
    if (!text) {
      box.appendChild(el("div", "md-p", "Recipe not written yet."));
      return;
    }
    renderMarkdown(box, text, state.recipeVersion);
  }

  /** Render inline markdown (`code`, **bold**, _italic_) into a DOM node. */
  function renderInline(target, text) {
    var re = /(`[^`]+`)|(\*\*[^*]+\*\*)|(__[^_]+__)|(\*[^*\s][^*]*\*)|(_[^_\s][^_]*_)/g;
    var last = 0, m;
    while ((m = re.exec(text)) !== null) {
      if (m.index > last) target.appendChild(document.createTextNode(text.slice(last, m.index)));
      var token = m[0];
      if (token.charAt(0) === "`") {
        target.appendChild(el("code", "md-code-inline", token.slice(1, -1)));
      } else if (token.slice(0, 2) === "**" || token.slice(0, 2) === "__") {
        target.appendChild(el("strong", "md-strong", token.slice(2, -2)));
      } else {
        target.appendChild(el("em", "md-em", token.slice(1, -1)));
      }
      last = m.index + token.length;
    }
    if (last < text.length) target.appendChild(document.createTextNode(text.slice(last)));
  }

  /** Small markdown renderer for the recipe: headings, ordered/unordered
   *  lists, fenced code blocks, paragraphs, inline code/bold/italic. The last
   *  `newestCount` bullet items are the rules learned in the newest version. */
  function renderMarkdown(box, text, recipeVersion) {
    var newestCount = state.learned.filter(function (r) { return r.version === recipeVersion; }).length;
    var bulletIndexes = [];
    var lines = text.split(/\r?\n/);
    lines.forEach(function (line, i) { if (/^\s*[-*]\s+\S/.test(line)) bulletIndexes.push(i); });
    var markFrom = bulletIndexes.length - newestCount;

    var i = 0;
    while (i < lines.length) {
      var line = lines[i];
      if (/^```/.test(line)) {
        var codeLines = [];
        i++;
        while (i < lines.length && !/^```/.test(lines[i])) { codeLines.push(lines[i]); i++; }
        i++;
        var pre = el("pre", "md-code");
        pre.appendChild(document.createTextNode(codeLines.join("\n")));
        box.appendChild(pre);
        continue;
      }
      var h = /^(#{1,4})\s+(.*)$/.exec(line);
      if (h !== null) {
        var head = el("div", "md-h md-h" + h[1].length);
        renderInline(head, h[2]);
        box.appendChild(head);
        i++;
        continue;
      }
      if (/^\s*(?:\d+[.)]|[-*])\s+/.test(line)) {
        var ordered = /^\s*\d+[.)]\s+/.test(line);
        var list = el(ordered ? "ol" : "ul", "md-list" + (ordered ? " md-list-ordered" : ""));
        while (i < lines.length && /^\s*(?:\d+[.)]|[-*])\s+/.test(lines[i]) &&
               /^\s*\d+[.)]\s+/.test(lines[i]) === ordered) {
          var newest = !ordered && newestCount > 0 && bulletIndexes.indexOf(i) >= markFrom;
          var li = el("li", "md-li" + (newest ? " newest" : ""));
          renderInline(li, lines[i].replace(/^\s*(?:\d+[.)]|[-*])\s+/, ""));
          list.appendChild(li);
          i++;
        }
        box.appendChild(list);
        continue;
      }
      if (line.trim() === "") { i++; continue; }
      var p = el("div", "md-p");
      renderInline(p, line);
      box.appendChild(p);
      i++;
    }
  }

  function renderLearned(animate, linkFile) {
    var list = $("learned-rules");
    list.textContent = "";
    var isPublic = DATA.meta.public;
    // Newest rule first so the newest rule is always visible at the top.
    for (var i = state.learned.length - 1; i >= 0; i--) {
      var rule = state.learned[i];
      var newest = i === state.learned.length - 1;
      var li = el("li", "learned-rule" + (newest ? " newest" : ""));
      if (newest) li.appendChild(el("span", "amber-mark"));
      var text = rule.rule || (isPublic ? "Rule added (rule text omitted in the public build)" : "Rule added");
      li.appendChild(el("span", "rule-text", text));
      var meta = "v" + (rule.version !== undefined && rule.version !== null ? rule.version : "?") +
        " · from " + ((rule.taughtBy || []).join(", ") || "—");
      li.appendChild(el("span", "rule-meta", meta));
      list.appendChild(li);
      if (animate && !REDUCED && newest) {
        li.classList.add("flash", "slide-in");
        setTimeout(function () { li.classList.remove("slide-in"); }, 360);
      }
    }
    if (animate && !REDUCED && linkFile) drawRuleLink(linkFile);
  }

  function drawRuleLink(file) {
    var node = nodeEls[file];
    var ruleEl = $("learned-rules").firstElementChild;
    var panel = $("map-panel");
    if (!node || !ruleEl || !panel) return;
    var overlay = $("rule-link-overlay");
    var pRect = panel.getBoundingClientRect();
    var svgRect = d3.select("#map").node().getBoundingClientRect();
    var nRect = node.g.node().getBoundingClientRect();
    var rRect = ruleEl.getBoundingClientRect();
    var x1 = nRect.left + nRect.width / 2 - pRect.left;
    var y1 = nRect.top + nRect.height / 2 - pRect.top;
    var x2 = Math.min(pRect.width, rRect.left - pRect.left + 2);
    var y2 = rRect.top + 8 - pRect.top;
    var line = svgEl("line", {
      x1: x1, y1: y1, x2: x2, y2: y2,
      stroke: "#F0A64A", "stroke-width": "1", "stroke-opacity": "0.75",
    });
    overlay.appendChild(line);
    line.animate(
      [{ opacity: 0.9 }, { opacity: 0.9, offset: 0.7 }, { opacity: 0 }],
      { duration: 1300, easing: "ease-out" },
    ).onfinish = function () { line.remove(); };
    void svgRect;
  }

  function updateVerification() {
    var cur = $("verify-current");
    cur.textContent = "";
    var batches = (DATA.columns || []).filter(function (c) { return c.batchIndex >= 0; });
    if (state.currentBatch) {
      var b = state.currentBatch;
      cur.appendChild(document.createTextNode("Batch " + (b.batch + 1) + "/" + batches.length + " · depth " + b.depth + " · "));
      cur.appendChild(el("span", b.ok ? "ok" : "bad", b.ok ? "project check ok" : "project check FAILED (" + b.errorCount + ")"));
    } else {
      cur.textContent = "Waiting for the first batch check.";
    }
    var tests = $("verify-tests");
    tests.textContent = "";
    if (state.lastTest) {
      tests.textContent = "Tests after batch: " + state.lastTest.verdict + " · " +
        state.lastTest.passed + " passing, " + state.lastTest.failed + " failing";
    } else if (DATA.summary.testsBaselinePassed !== null) {
      tests.textContent = "Test baseline: " + DATA.summary.testsBaselinePassed + " passing";
    } else {
      tests.textContent = "";
    }
    var fin = $("verify-final");
    fin.textContent = "";
    if (state.finished) {
      fin.textContent = "Final: " + DATA.summary.totalFiles + " files · " +
        DATA.summary.passedFirstTry + " first-try, " + DATA.summary.passedOnRetry + " on retry, " +
        DATA.summary.repaired + " repaired, " + DATA.summary.needsHuman + " needs-human · " +
        DATA.summary.escapeHatches + " escape hatches · " +
        (DATA.summary.testsFinalPassed !== null ? DATA.summary.testsFinalPassed + " tests passing · " : "") +
        DATA.summary.typeWorkarounds + " as never (" + DATA.summary.typeWorkaroundFiles + " files)";
      var s = DATA.summary;
      if (s.sessionKnownUsd > 0) {
        fin.textContent += " · API-equivalent total " + fmtUsd(s.lithifyApiEquivalentUsd) +
          " · known interactive Claude session costs " + fmtUsd(s.sessionKnownUsd) +
          (s.sessionComplete ? "" : " (incomplete)") +
          (s.sessionKnownUsd > s.teacherEstimateUsd ? ", higher than the " + fmtUsd(s.teacherEstimateUsd) + " teacher estimate" : "");
      }
    } else {
      fin.textContent = "Final check pending.";
    }
  }

  // ---- File detail --------------------------------------------------------

  function markSelected(path, on) {
    if (nodeEls[path]) nodeEls[path].g.classed("selected", on);
    if (labelEls[path]) labelEls[path].el.classed("selected", on);
  }

  function selectFile(path) {
    state.selected = path;
    if (state.selectedNode) markSelected(state.selectedNode, false);
    state.selectedNode = path;
    markSelected(path, true);
    $("recipe-view").hidden = true;
    $("file-view").hidden = false;
    renderFileView(true);
  }

  function closeFile() {
    state.selected = null;
    if (state.selectedNode) markSelected(state.selectedNode, false);
    state.selectedNode = null;
    $("file-view").hidden = true;
    $("recipe-view").hidden = false;
  }

  function statusLabel(visual, author) {
    if (visual === "passed") return author === "closed" ? "PASSED · CLAUDE" : "PASSED · OPEN MODEL";
    if (visual === "repairing") return "REPAIRING";
    if (visual === "needs-human") return "NEEDS HUMAN";
    if (visual === "converting") return "CONVERTING";
    return "PENDING (LOOSE JS)";
  }

  // ---- Runtime diff rendering (local replay only) --------------------------

  /** Character-level diff of one aligned line pair: arrays of
   *  { text, hl } parts for the original and the student line. Highlighted
   *  parts are the exact characters that differ. */
  function diffChars(a, b) {
    var split = function (s) { return Array.from ? Array.from(s) : s.split(""); };
    var A = split(a), B = split(b);
    var s = 0;
    while (s < A.length && s < B.length && A[s] === B[s]) s++;
    var eA = A.length, eB = B.length;
    while (eA > s && eB > s && A[eA - 1] === B[eB - 1]) { eA--; eB--; }
    var midA = A.slice(s, eA), midB = B.slice(s, eB);
    var hlA = midA.map(function () { return true; });
    var hlB = midB.map(function () { return true; });
    if (midA.length > 0 && midB.length > 0 && midA.length * midB.length <= 60000) {
      // LCS over the changed middle: characters in the LCS are unchanged.
      var n = midA.length, m = midB.length;
      var dp = [];
      for (var i = 0; i <= n; i++) dp.push(new Uint16Array(m + 1));
      for (var x = n - 1; x >= 0; x--) {
        for (var y = m - 1; y >= 0; y--) {
          dp[x][y] = midA[x] === midB[y] ? dp[x + 1][y + 1] + 1 : Math.max(dp[x + 1][y], dp[x][y + 1]);
        }
      }
      var ii = 0, jj = 0;
      while (ii < n && jj < m) {
        if (midA[ii] === midB[jj]) { hlA[ii] = false; hlB[jj] = false; ii++; jj++; }
        else if (dp[ii + 1][jj] >= dp[ii][jj + 1]) ii++;
        else jj++;
      }
    }
    var partsOf = function (full, from, mid, hl) {
      var parts = [];
      if (from > 0) parts.push({ text: full.slice(0, from), hl: false });
      var run = null, runHl = false;
      for (var k = 0; k < mid.length; k++) {
        if (run === null || hl[k] !== runHl) {
          if (run !== null) parts.push({ text: run, hl: runHl });
          run = mid[k]; runHl = hl[k];
        } else run += mid[k];
      }
      if (run !== null) parts.push({ text: run, hl: runHl });
      if (from + mid.length < full.length) parts.push({ text: full.slice(from + mid.length), hl: false });
      return parts;
    };
    return { a: partsOf(a, s, midA, hlA), b: partsOf(b, s, midB, hlB) };
  }

  function appendParts(target, parts) {
    parts.forEach(function (p) {
      if (p.hl) {
        var mark = el("span", "rd-hl", p.text);
        target.appendChild(mark);
      } else {
        target.appendChild(document.createTextNode(p.text === "" ? " " : p.text));
      }
    });
  }

  /** Render a saved runtime diff: del/add runs are paired line by line and
   *  the exact differing characters are highlighted on both sides. */
  function renderRuntimeDiff(lines, animate) {
    var box = el("div", "rd-box");
    var groups = [];
    var cur = null;
    var mode = null;
    lines.forEach(function (line) {
      if (line.type !== "del" && line.type !== "add") return;
      var thisMode = line.type === "del" ? "del" : "add";
      // A group is a run of deletions optionally followed by its additions;
      // additions followed by deletions start a new group.
      if (!cur || (mode === "add" && thisMode === "del")) {
        cur = { dels: [], adds: [] };
        groups.push(cur);
      }
      mode = thisMode;
      if (thisMode === "del") cur.dels.push(line.text); else cur.adds.push(line.text);
    });
    var pairIndex = 0;
    groups.forEach(function (g) {
      var paired = g.dels.length === g.adds.length;
      for (var i = 0; i < Math.max(g.dels.length, g.adds.length); i++) {
        var delText = g.dels[i], addText = g.adds[i];
        if (paired && delText !== undefined && addText !== undefined) {
          var parts = diffChars(delText, addText);
          var dRow = el("div", "rd-line rd-del");
          dRow.appendChild(el("span", "sign", "−"));
          appendParts(dRow, parts.a);
          box.appendChild(dRow);
          var aRow = el("div", "rd-line rd-add");
          aRow.appendChild(el("span", "sign", "+"));
          appendParts(aRow, parts.b);
          if (animate && !REDUCED) {
            aRow.classList.add("reveal");
            (function (row, d) { setTimeout(function () { row.classList.add("in"); }, d); })(aRow, 40 + pairIndex * 30);
          }
          box.appendChild(aRow);
          pairIndex += 1;
        } else {
          if (delText !== undefined) {
            var row = el("div", "rd-line rd-del");
            row.appendChild(el("span", "sign", "−"));
            row.appendChild(document.createTextNode(delText === "" ? " " : delText));
            box.appendChild(row);
          }
          if (addText !== undefined) {
            var row2 = el("div", "rd-line rd-add");
            row2.appendChild(el("span", "sign", "+"));
            row2.appendChild(document.createTextNode(addText === "" ? " " : addText));
            box.appendChild(row2);
          }
        }
      }
    });
    return box;
  }

  function renderFileView(animate) {
    var path = state.selected;
    if (!path) return;
    var base = DATA.files[path];
    var rt = state.files[path];
    var host = $("file-content");
    host.textContent = "";
    host.appendChild(el("div", "file-title", base.path));
    host.appendChild(el("div", "file-target", "→ " + base.target));
    var facts = el("div", "file-facts");
    var statusText = rt ? statusLabel(rt.visual, rt.author) : statusLabel("pending", null);
    var statusSpan = el("span", rt && rt.visual === "passed" ? (rt.author === "closed" ? "amber" : "teal") : (rt && rt.visual === "needs-human" ? "red" : ""), statusText);
    facts.appendChild(statusSpan);
    facts.appendChild(el("span", "", (base.lines || 0) + " lines"));
    facts.appendChild(el("span", "", base.cluster || ""));
    facts.appendChild(el("span", "", "imports " + (base.imports || []).length));
    if (base.models && base.models.length > 0) facts.appendChild(el("span", "", "models: " + base.models.join(", ")));
    host.appendChild(facts);

    // What the open model changed (runtime behaviour change caught by the
    // equivalence check, from the saved teacher request). Local replay only;
    // the public build says only that a change was caught.
    if (base.behaviourChanged && rt && rt.attempts.length > 0) {
      var rHead = el("div", "file-section-head");
      rHead.appendChild(el("span", "label", "WHAT THE OPEN MODEL CHANGED"));
      rHead.appendChild(el("span", "label", "runtime check"));
      host.appendChild(rHead);
      if (base.runtimeDiff && base.runtimeDiff.length > 0) {
        host.appendChild(el("div", "rd-note",
          "With types stripped, the student’s output differed from the original (\"−\" original, \"+\" student). " +
          "The highlighted characters are the exact changes; the teacher had to undo them."));
        host.appendChild(renderRuntimeDiff(base.runtimeDiff, animate));
      } else {
        host.appendChild(el("div", "file-empty",
          "A runtime behaviour change was caught here and undone by the teacher. " +
          "The diff is omitted in the public build."));
      }
    }

    // The before/after diff: the main thing to read for a file.
    var dHead = el("div", "file-section-head");
    dHead.appendChild(el("span", "label", "BEFORE → AFTER"));
    dHead.appendChild(el("span", "label", "+" + base.diffStats.added + " −" + base.diffStats.removed + " lines"));
    host.appendChild(dHead);
    if (base.diff && base.diff.length > 0) {
      var box = el("div", "diff-box");
      var addIndex = 0;
      base.diff.forEach(function (line) {
        var row = el("div", "diff-line diff-" + line.type);
        row.appendChild(el("span", "sign", line.type === "add" ? "+" : line.type === "del" ? "−" : " "));
        row.appendChild(document.createTextNode(line.text === "" ? " " : line.text));
        box.appendChild(row);
        if (line.type === "add") {
          if (animate && !REDUCED) {
            row.classList.add("reveal");
            var delay = 20 + addIndex * 16;
            setTimeout(function () { row.classList.add("in"); }, delay);
          }
          addIndex += 1;
        } else if (line.type === "del") {
          if (animate && !REDUCED) {
            setTimeout(function () { row.classList.add("fading"); }, 60);
          } else {
            row.classList.add("fading");
          }
        }
      });
      host.appendChild(box);
    } else {
      host.appendChild(el("div", "file-empty",
        "Code omitted in the public build · +" + base.diffStats.added + " −" + base.diffStats.removed + " lines"));
    }

    // Attempts / diagnostics history (which model did each attempt).
    var head = el("div", "file-section-head");
    head.appendChild(el("span", "label", "ATTEMPTS & DIAGNOSTICS"));
    head.appendChild(el("span", "label", String((rt ? rt.attempts.length : 0)) + " so far"));
    host.appendChild(head);
    if (!rt || rt.attempts.length === 0) {
      host.appendChild(el("div", "file-empty", "No attempts yet at this point in the replay."));
    } else {
      rt.attempts.forEach(function (a, i) {
        var abox = el("div", "file-attempt");
        var cost = typeof a.costUsd === "number" ? " · $" + a.costUsd.toFixed(4) : "";
        var headText = "#" + (i + 1) + " " + a.role.toUpperCase() +
          (a.attempt ? " att " + a.attempt : "") + (a.round ? " round " + a.round : "") +
          " · " + (a.model || "no model") + " · " + a.result + cost;
        abox.appendChild(el("div", "file-attempt-head", headText));
        (a.reasons || []).forEach(function (r) {
          abox.appendChild(el("div", "file-attempt-reason", r));
        });
        host.appendChild(abox);
      });
    }
  }

  // ---- Timeline & playback ------------------------------------------------

  function redrawTicks() {
    var scrub = $("scrubber");
    var svg = $("ticks");
    var W = Math.max(100, scrub.clientWidth);
    svg.setAttribute("viewBox", "0 0 " + W + " 34");
    svg.setAttribute("width", W);
    svg.setAttribute("height", 34);
    while (svg.firstChild) svg.removeChild(svg.firstChild);
    svg.appendChild(svgEl("line", { x1: 0, x2: W, y1: 30, y2: 30, class: "tick-base" }));
    if (state.total <= 0) return;
    state.timeline.forEach(function (ev) {
      var x = clamp((ev.t / state.total) * W, 0, W);
      var amber = ev.type === "teacher_result" || ev.type === "covering_repair" || ev.type === "rule_learned";
      svg.appendChild(svgEl("line", {
        x1: x, x2: x, y1: amber ? 12 : 23, y2: 30,
        class: amber ? "tick-amber" : "tick",
      }));
    });
  }

  function updatePlayhead() {
    var scrub = $("scrubber");
    var W = Math.max(100, scrub.clientWidth);
    var frac = state.total > 0 ? clamp(state.time / state.total, 0, 1) : 0;
    $("playhead").style.left = Math.round(frac * W) + "px";
    $("clock").textContent = fmtTime(state.time) + " / " + fmtTime(state.total);
  }

  function applyEventsUpTo(time, animate) {
    while (state.eventIndex < state.timeline.length && state.timeline[state.eventIndex].t <= time) {
      var ev = state.timeline[state.eventIndex];
      state.eventIndex += 1;
      applyEvent(ev, animate);
    }
  }

  function seek(time, animate) {
    if (state.total <= 0) return;
    var t = clamp(time, 0, state.total);
    state.time = t;
    // Deterministic: rebuild the state from the start, then apply instantly.
    resetState();
    state.eventIndex = 0;
    applyEventsUpTo(t, false);
    state.time = t;
    if (state.selected) renderFileView(false);
    updatePlayhead();
  }

  function setPlaying(playing) {
    if (state.total <= 0) return;
    if (playing && state.time >= state.total - 1) {
      seek(0, false);
    }
    state.playing = playing;
    $("play-button").textContent = playing ? "PAUSE" : "PLAY";
  }

  var lastFrame = null;
  function frame(now) {
    if (lastFrame === null) lastFrame = now;
    var dt = Math.min(100, now - lastFrame);
    lastFrame = now;
    if (state.playing) {
      state.time = Math.min(state.total, state.time + dt * state.speed);
      applyEventsUpTo(state.time, true);
      if (state.time >= state.total) setPlaying(false);
      updatePlayhead();
    }
    requestAnimationFrame(frame);
  }

  function setSpeed(speed) {
    state.speed = speed;
    document.querySelectorAll(".speed-button").forEach(function (b) {
      b.classList.toggle("active", Number(b.getAttribute("data-speed")) === speed);
    });
  }

  /** Step one event forward (dir = 1) or backward (dir = -1), pausing playback. */
  function stepEvent(dir) {
    if (state.total <= 0) return;
    setPlaying(false);
    var target;
    if (dir > 0) {
      // Apply the next unapplied event (or jump to the end when done).
      target = state.eventIndex < state.timeline.length
        ? state.timeline[state.eventIndex].t
        : state.total;
    } else {
      // Un-apply the most recently applied event.
      var prev = state.eventIndex - 2;
      target = prev >= 0 ? state.timeline[prev].t : 0;
    }
    seek(target, false);
  }

  // ---- Boot ---------------------------------------------------------------

  function init(data, mode, speed) {
    DATA = data;
    state.mode = mode;
    state.timeline = (data.timeline || []).slice();
    state.total = state.timeline.reduce(function (m, e) { return Math.max(m, e.t + e.dur); }, 0);
    var sub = data.meta.repo + " · " + data.meta.branch + (data.meta.public ? " · public replay" : "");
    $("brand-sub").textContent = sub;
    $("map-meta").textContent = data.meta.totalFiles + " files · " + (data.columns.length) + " columns · edges = local imports";
    $("cost-estimate").title =
      "All-Claude estimate range (list prices, estimate only): low = one-pass run with output counted once " +
      "(final .ts files) plus the teacher's covering-set and recipe work; high = every logged call's tokens " +
      "at the teacher's list price, including retries and repairs.";
    renderMap();
    resetState();
    setSpeed(speed || (mode === "replay" ? 4 : 1));
    redrawTicks();
    updatePlayhead();
    if (mode === "replay") {
      // Optional deep link for screenshots/demos: ?t=end or ?t=<ms>, ?speed=<n>.
      var params = new URLSearchParams(window.location.search);
      var speedParam = params.get("speed");
      if (speedParam) setSpeed(Number(speedParam) || 1);
      var tParam = params.get("t");
      if (tParam !== null) {
        var target = tParam === "end" ? state.total : Number(tParam);
        seek(isFinite(target) ? target : 0, false);
        setPlaying(false);
      } else {
        state.eventIndex = 0;
        applyEventsUpTo(0, false);
        if (!REDUCED) setPlaying(true);
      }
      var fileParam = params.get("file");
      if (fileParam && state.files[fileParam]) selectFile(fileParam);
    } else {
      state.eventIndex = 0;
      applyEventsUpTo(state.total, false);
      state.time = state.total;
      updatePlayhead();
    }
  }

  function startLive(meta) {
    var pending = [];
    var baseLoaded = false;
    var es = new EventSource("/api/events");
    es.onmessage = function (msg) {
      var ev;
      try { ev = JSON.parse(msg.data); } catch (e) { return; }
      if (!baseLoaded) { pending.push(ev); return; }
      appendLiveEvent(ev);
    };
    function tryLoad() {
      fetch("/api/replay").then(function (r) { return r.ok ? r.json() : Promise.reject(new Error("no run yet")); })
        .then(function (data) {
          if (baseLoaded) return;
          baseLoaded = true;
          data.timeline = [];
          init(data, "live", meta.speed || 1);
          pending.forEach(function (ev) { appendLiveEvent(ev); });
          pending = [];
        })
        .catch(function () { setTimeout(tryLoad, 600); });
    }
    tryLoad();
  }

  function appendLiveEvent(ev) {
    state.timeline.push(ev);
    state.total = Math.max(state.total, ev.t + ev.dur);
    state.eventIndex = state.timeline.length;
    state.time = state.total;
    redrawTicks();
    applyEvent(ev, true);
    updatePlayhead();
  }

  function bindUi() {
    $("play-button").addEventListener("click", function () {
      if (state.mode === "live") return;
      setPlaying(!state.playing);
    });
    document.querySelectorAll(".speed-button").forEach(function (b) {
      b.addEventListener("click", function () { setSpeed(Number(b.getAttribute("data-speed"))); });
    });
    $("file-close").addEventListener("click", closeFile);
    var scrub = $("scrubber");
    var dragging = false;
    function pointerSeek(e) {
      if (state.total <= 0) return;
      var rect = scrub.getBoundingClientRect();
      var x = clamp(e.clientX - rect.left, 0, rect.width);
      seek((x / rect.width) * state.total, false);
    }
    scrub.addEventListener("pointerdown", function (e) {
      dragging = true;
      scrub.setPointerCapture && scrub.setPointerCapture(e.pointerId);
      setPlaying(false);
      pointerSeek(e);
    });
    scrub.addEventListener("pointermove", function (e) { if (dragging) pointerSeek(e); });
    scrub.addEventListener("pointerup", function () { dragging = false; });
    scrub.addEventListener("pointercancel", function () { dragging = false; });
    window.addEventListener("keydown", function (e) {
      if (state.mode === "live") return;
      if (e.key === " ") {
        e.preventDefault();
        setPlaying(!state.playing);
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        stepEvent(1);
      } else if (e.key === "ArrowLeft") {
        e.preventDefault();
        stepEvent(-1);
      }
    });
    var resizeTimer = null;
    window.addEventListener("resize", function () {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(function () {
        if (!DATA) return;
        renderMap();
        if (state.selected) markSelected(state.selected, true);
        redrawTicks();
        updatePlayhead();
      }, 120);
    });
  }

  function boot() {
    bindUi();
    requestAnimationFrame(frame);
    if (window.__LITHIFY_REPLAY__) {
      init(window.__LITHIFY_REPLAY__, "replay", 4);
      return;
    }
    fetch("/api/meta").then(function (r) { return r.json(); }).then(function (meta) {
      if (meta.mode === "live") {
        startLive(meta);
        return;
      }
      return fetch("/api/replay").then(function (r) {
        if (!r.ok) throw new Error("No replay data");
        return r.json();
      }).then(function (data) { init(data, "replay", meta.speed || 4); });
    }).catch(function (err) {
      $("map-meta").textContent = "Could not load replay: " + err.message;
    });
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot);
  else boot();
})();
