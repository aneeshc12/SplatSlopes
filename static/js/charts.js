/* Success / velocity-tracking charts from static/data/results.json. Plain ASCII only. */
(function () {
  "use strict";
  var SPEEDS = ["0.5", "0.75", "1.0", "1.5", "2.0"];
  var ENVS = ["Steps", "Hills", "Slopes", "physics", "hayley", "commerce"];
  var COL = { base: "#2f6fd0", ft: "#e8692a" };
  var NS = "http://www.w3.org/2000/svg";
  var BASE = { hitw: "hitw_stock_retrain", ca: "ca_blind_walk", gaussgym: "gaussgym_source_vision" };
  var GROUPS = [ { label: "Synthetic (pooled)", envs: ["Steps", "Hills", "Slopes"] },
                 { label: "Splats (pooled)", envs: ["physics", "hayley", "commerce"] } ]
    .concat(ENVS.map(function (e, i) { return { label: i < 3 ? e : "<i>" + e + "</i>", envs: [e] }; }));

  function el(tag, attrs, parent) {
    var e = document.createElementNS(NS, tag);
    for (var k in attrs) e.setAttribute(k, attrs[k]);
    if (parent) parent.appendChild(e);
    return e;
  }
  function wilson(k, n) {
    if (!n) return [0, 0];
    var z = 1.96, p = k / n, d = 1 + z * z / n, c = (p + z * z / (2 * n)) / d, h = z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / d;
    return [100 * Math.max(0, c - h), 100 * Math.min(1, c + h)];
  }
  function pool(m, envs, sp) {
    var k = 0, n = 0, vs = 0, vn = 0;  // vs: sum of nt * rmse^2
    envs.forEach(function (e) {
      var c = m.cells[e] && m.cells[e][sp]; if (!c) return;
      k += c.k; n += c.n; if (c.vr != null && c.nt) { vs += c.vr * c.vr * c.nt; vn += c.nt; }
    });
    var ci = wilson(k, n);
    return { s: n ? 100 * k / n : null, lo: ci[0], hi: ci[1], n: n, ve: vn ? Math.sqrt(vs / vn) : null, nt: vn };
  }
  function pretty(label) {
    return label.replace("finetune", "fine-tune").replace(/\((physics|hayley)\)/, "(<i>$1</i>)");
  }

  fetch("./static/data/results.json").then(function (r) { return r.json(); }).then(function (D) {
    var models = D.models, byId = {};
    models.forEach(function (m) { byId[m.id] = m; });
    var state = { fam: "hitw", model: "hitw_mv1_rgbd_hayley1", group: 1 };
    var famEl = document.getElementById("ch-family"), modEl = document.getElementById("ch-model"), envEl = document.getElementById("ch-env");

    function ftModels() {
      return models.filter(function (m) { return m.family === state.fam && m.id !== BASE[state.fam] && m.kind !== "base"; });
    }
    function pills(container, items, isOn, onPick) {
      container.innerHTML = "";
      items.forEach(function (it) {
        var b = document.createElement("button"); b.className = "ss-pill" + (isOn(it) ? " on" : ""); b.innerHTML = it.label;
        b.addEventListener("click", function () { onPick(it); }); container.appendChild(b);
      });
    }
    function refresh() {
      pills(famEl, [{ k: "hitw", label: "HitW" }, { k: "ca", label: "Chasing Autonomy" }, { k: "gaussgym", label: "GaussGym" }],
        function (it) { return it.k === state.fam; },
        function (it) {
          state.fam = it.k;
          var hay = ftModels().filter(function (m) { return /hayley1/.test(m.id); })[0];
          state.model = (hay || ftModels()[0]).id; refresh();
        });
      pills(modEl, ftModels().map(function (m) { return { k: m.id, label: pretty(m.label.replace(/^(HitW|CA|GaussGym)\s*\+\s*/, "")) }; }),
        function (it) { return it.k === state.model; }, function (it) { state.model = it.k; refresh(); });
      pills(envEl, GROUPS.map(function (g, i) { return { k: i, label: g.label }; }),
        function (it) { return it.k === state.group; }, function (it) { state.group = it.k; refresh(); });
      var base = byId[BASE[state.fam]], ft = byId[state.model], g = GROUPS[state.group];
      var series = [
        { key: "base", name: base.label + " (pretrained)", col: COL.base, pts: SPEEDS.map(function (s) { return pool(base, g.envs, s); }) },
        { key: "ft", name: pretty(ft.label), col: COL.ft, pts: SPEEDS.map(function (s) { return pool(ft, g.envs, s); }) }
      ];
      document.getElementById("ch-legend").innerHTML = series.map(function (s) {
        return '<span><span class="sw" style="background:' + s.col + '"></span>' + s.name + "</span>";
      }).join("") + '<span><span class="oodsw"></span>above fine-tuning range</span>';
      bars(document.getElementById("chart-success"), series, "Success rate (%)", "s", true, 100);
      var vmax = 0; series.forEach(function (s) { s.pts.forEach(function (p) { if (p.ve != null) vmax = Math.max(vmax, p.ve); }); });
      bars(document.getElementById("chart-vel"), series, "RMSE velocity tracking error (m/s)", "ve", false, niceMax(vmax));
    }
    function niceMax(v) { var st = [0.25, 0.5, 0.75, 1.0, 1.25, 1.5, 2.0]; for (var i = 0; i < st.length; i++) if (v <= st[i]) return st[i]; return Math.ceil(v); }

    function bars(host, series, title, key, ci, ymax) {
      host.innerHTML = "";
      var W = 520, H = 320, m = { l: 46, r: 8, t: 30, b: 42 }, iw = W - m.l - m.r, ih = H - m.t - m.b;
      var svg = el("svg", { viewBox: "0 0 " + W + " " + H, role: "img", "aria-label": title }, host);
      var tip = document.createElement("div"); tip.className = "ss-tip"; host.appendChild(tip);
      el("text", { x: 0, y: 16, "font-size": 14, "font-weight": 700, fill: "#1f2328" }, svg).textContent = title;
      var g = el("g", { transform: "translate(" + m.l + "," + m.t + ")" }, svg);
      var band = iw / SPEEDS.length, bw = Math.min(26, band * 0.3), gap = 2;
      // out-of-range band first, then gridlines on top of it so they stay visible
      el("rect", { class: "ood", x: 3 * band, y: 0, width: 2 * band, height: ih }, g);
      el("text", { class: "oodlabel", x: 4 * band, y: 12, "text-anchor": "middle" }, g).textContent = "above fine-tuning range";
      var grid = el("g", { class: "grid" }, g), ax = el("g", { class: "axis" }, g);
      for (var i = 0; i <= 5; i++) {
        var v = ymax * i / 5, y = ih - ih * v / ymax;
        if (i > 0) el("line", { x1: 0, x2: iw, y1: y, y2: y }, grid);
        el("text", { x: -8, y: y + 4, "text-anchor": "end" }, ax).textContent = ymax >= 10 ? v.toFixed(0) : v.toFixed(2);
      }
      el("line", { x1: 0, x2: iw, y1: ih, y2: ih, stroke: "#8f98a3" }, g);
      SPEEDS.forEach(function (s, i) { el("text", { x: band * i + band / 2, y: ih + 18, "text-anchor": "middle" }, ax).textContent = s; });
      el("text", { x: iw / 2, y: ih + 36, "text-anchor": "middle" }, ax).textContent = "Commanded speed (m/s)";
      var hits = el("g", {}, g);
      SPEEDS.forEach(function (s, i) {
        var cx = band * i + band / 2;
        series.forEach(function (se, j) {
          var p = se.pts[i], v = p[key]; if (v == null) return;
          var x = cx + (j === 0 ? -bw - gap / 2 : gap / 2), h = ih * Math.min(v, ymax) / ymax, y = ih - h, r = Math.min(4, h, bw / 2);
          var d = "M" + x + "," + ih + "V" + (y + r) + "Q" + x + "," + y + " " + (x + r) + "," + y + "H" + (x + bw - r) +
                  "Q" + (x + bw) + "," + y + " " + (x + bw) + "," + (y + r) + "V" + ih + "Z";
          var barEl = el("path", { d: d, fill: se.col, class: "bar" }, g), ciEl = null;
          if (ci) {
            var y0 = ih - ih * p.lo / ymax, y1 = ih - ih * p.hi / ymax, mx = x + bw / 2;
            ciEl = el("path", { class: "ci", d: "M" + mx + "," + y0 + "V" + y1 + "M" + (mx - 4) + "," + y0 + "H" + (mx + 4) + "M" + (mx - 4) + "," + y1 + "H" + (mx + 4), fill: "none" }, g);
          }
          // hit target: this bar's half of the speed band, full plot height
          var hx = j === 0 ? band * i : cx, hit = el("rect", { x: hx, y: 0, width: band / 2, height: ih, fill: "transparent" }, hits);
          hit.addEventListener("mouseenter", function () {
            host.classList.add("hovering"); barEl.classList.add("hot"); if (ciEl) ciEl.classList.add("hot");
            var val = ci ? p.s.toFixed(1) + "% <span style=\"color:#5b6470\">[" + p.lo.toFixed(1) + ", " + p.hi.toFixed(1) + "]</span>" : p.ve.toFixed(3) + " m/s";
            tip.innerHTML = '<span class="sw" style="background:' + se.col + '"></span><b>' + (se.key === "base" ? "Pretrained" : "Fine-tuned") +
              "</b>, " + s + " m/s<br>" + val + '<br><span style="color:#5b6470;font-size:0.8rem">' +
              (ci ? "n = " + p.n + " episodes" : p.nt + " successful episodes") + "</span>";
            tip.style.display = "block";
            var hr = host.getBoundingClientRect(), br = barEl.getBoundingClientRect();
            var left = br.left - hr.left + br.width / 2 - tip.offsetWidth / 2;
            tip.style.left = Math.max(0, Math.min(hr.width - tip.offsetWidth, left)) + "px";
            tip.style.top = Math.max(0, br.top - hr.top - tip.offsetHeight - 8) + "px";
          });
          hit.addEventListener("mouseleave", function () {
            host.classList.remove("hovering"); barEl.classList.remove("hot"); if (ciEl) ciEl.classList.remove("hot"); tip.style.display = "none";
          });
        });
      });
    }
    refresh();
  });
})();
