/* SplatSlopes page: lazy videos, layer wipe, rollout and route selectors. Plain ASCII only.
 *
 * Resource policy for video:
 * - a clip is downloaded only when it first comes near the viewport, and plays only while at least 25% is visible
 * - when a clip is more than about a screen away its source is released (decoder and buffers freed); the playback
 *   position is remembered and restored when it comes back
 * - everything pauses while the browser tab is hidden
 * - with "reduce motion" set in the OS, nothing autoplays; clips get native controls instead
 */
(function () {
  "use strict";
  var V = "./static/clips/";
  var REDUCED = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  function play(v) { if (REDUCED || document.hidden) return; var p = v.play(); if (p && p.catch) p.catch(function () {}); }

  /* pills: items [{label}], onPick(item, index); returns the buttons */
  window.ssPills = function (container, items, onPick, initial) {
    var btns = [];
    items.forEach(function (it, i) {
      var b = document.createElement("button");
      b.className = "ss-pill"; b.innerHTML = it.label;
      b.addEventListener("click", function () {
        btns.forEach(function (x) { x.classList.remove("on"); }); b.classList.add("on"); onPick(it, i);
      });
      container.appendChild(b); btns.push(b);
    });
    var k = initial || 0; btns[k].classList.add("on"); onPick(items[k], k);
    return btns;
  };

  /* ---------- managed clips ---------- */
  var clips = [];
  function attach(v) { if (v.dataset.src && v.getAttribute("src") !== v.dataset.src) { v.src = v.dataset.src; if (v.dataset.t) v.currentTime = +v.dataset.t; } }
  function release(v) {
    if (!v.getAttribute("src")) return;
    v.dataset.t = v.currentTime || 0; v.pause(); v.removeAttribute("src"); v.load();
  }
  var playIO = new IntersectionObserver(function (es) {
    es.forEach(function (e) {
      var v = e.target; v._vis = e.isIntersecting;
      if (e.isIntersecting) { attach(v); play(v); } else if (!v.paused) v.pause();
    });
  }, { threshold: 0.25 });
  var keepIO = new IntersectionObserver(function (es) {
    es.forEach(function (e) { if (!e.isIntersecting) release(e.target); });
  }, { rootMargin: "100% 0px" });
  function manage(v) {
    if (REDUCED) v.controls = true;
    playIO.observe(v); keepIO.observe(v); clips.push(v);
  }
  document.querySelectorAll("video.lazy").forEach(manage);
  document.addEventListener("visibilitychange", function () {
    clips.forEach(function (v) { if (document.hidden) v.pause(); else if (v._vis) play(v); });
  });

  function selector(tabsId, videoId, captionId, items, captionFn) {
    var v = document.getElementById(videoId), c = document.getElementById(captionId);
    ssPills(document.getElementById(tabsId), items, function (it) {
      v.poster = V + it.clip + ".jpg"; v.dataset.src = V + it.clip + ".mp4"; v.dataset.t = 0;
      if (v.getAttribute("src")) { v.src = v.dataset.src; play(v); }
      c.innerHTML = captionFn(it);
    }, 0);
    manage(v);
  }

  /* ---------- layer wipe over a 3x2 tiled loop ---------- */
  var LAYERS = [
    { label: "Structure from motion", q: [0, 0] }, { label: "Splat", q: [1, 0] }, { label: "Splat (ground)", q: [2, 0] },
    { label: "Mesh", q: [0, 1] }, { label: "Tagged mesh", q: [1, 1] } ];
  var SCENES = [ { label: "<i>physics</i>", f: "physics" }, { label: "<i>hayley</i>", f: "hayley" }, { label: "<i>commerce</i>", f: "commerce" } ];
  var wipe = document.getElementById("wipe"), cv = wipe.querySelector("canvas"), ctx = cv.getContext("2d");
  var bar = wipe.querySelector(".bar"), knob = wipe.querySelector(".knob");
  var tagL = wipe.querySelector(".tag.l"), tagR = wipe.querySelector(".tag.r"), wl = wipe.querySelector(".loading");
  var wv = document.createElement("video"); wv.muted = true; wv.loop = true; wv.playsInline = true; wv.preload = "none";
  var L = 2, R = 4, split = 0.5, visible = false, scene = null, paused = REDUCED, pending = false;
  var pauseBtn = document.createElement("button");
  pauseBtn.className = "ss-pause"; pauseBtn.type = "button";
  wipe.appendChild(pauseBtn);
  function setPauseIcon() { pauseBtn.innerHTML = paused ? '<i class="fas fa-play"></i>' : '<i class="fas fa-pause"></i>'; pauseBtn.title = paused ? "Play" : "Pause"; }
  pauseBtn.addEventListener("pointerdown", function (e) { e.stopPropagation(); });
  pauseBtn.addEventListener("click", function (e) {
    e.stopPropagation(); paused = !paused; setPauseIcon();
    if (paused) wv.pause(); else if (visible) play(wv);
  });
  setPauseIcon();

  function draw() {
    pending = false;
    if (wv.readyState < 2) return;
    var W = cv.width, H = cv.height, sw = wv.videoWidth / 3, sh = wv.videoHeight / 2, x = Math.round(split * W);
    var a = LAYERS[L].q, b = LAYERS[R].q;
    ctx.drawImage(wv, a[0] * sw, a[1] * sh, sw, sh, 0, 0, W, H);
    ctx.save(); ctx.beginPath(); ctx.rect(x, 0, W - x, H); ctx.clip();
    ctx.drawImage(wv, b[0] * sw, b[1] * sh, sw, sh, 0, 0, W, H); ctx.restore();
    wl.style.display = "none";
  }
  function redraw() { if (!pending) { pending = true; requestAnimationFrame(draw); } }
  // draw once per decoded video frame (30 fps), not once per display refresh
  if ("requestVideoFrameCallback" in HTMLVideoElement.prototype) {
    var onFrame = function () { if (visible) draw(); wv.requestVideoFrameCallback(onFrame); };
    wv.requestVideoFrameCallback(onFrame);
  } else {
    wv.addEventListener("timeupdate", redraw);
  }
  wv.addEventListener("loadeddata", redraw);
  wv.addEventListener("seeked", redraw);

  function placeBar() {
    bar.style.left = (split * 100) + "%"; knob.style.left = (split * 100) + "%";
    tagL.textContent = LAYERS[L].label; tagR.textContent = LAYERS[R].label;
    redraw();
  }
  function load(s) {
    scene = s; if (!visible) return;
    wl.style.display = "flex"; wv.src = "./static/loops_tagged/" + s.f + ".mp4";
    if (!paused) play(wv); else wv.load();
  }
  ssPills(document.getElementById("wipe-scene"), SCENES, function (s) { if (scene !== s) { wv.removeAttribute("src"); } load(s); }, 0);
  ssPills(document.getElementById("wipe-left"), LAYERS, function (it, i) { L = i; placeBar(); }, 2);
  ssPills(document.getElementById("wipe-right"), LAYERS, function (it, i) { R = i; placeBar(); }, 4);
  function setSplit(ev) { var r = wipe.getBoundingClientRect(); split = Math.min(1, Math.max(0, (ev.clientX - r.left) / r.width)); placeBar(); }
  var dragging = false;
  wipe.addEventListener("pointerdown", function (e) { dragging = true; wipe.setPointerCapture(e.pointerId); setSplit(e); });
  wipe.addEventListener("pointermove", function (e) { if (dragging) setSplit(e); });
  wipe.addEventListener("pointerup", function () { dragging = false; });
  new IntersectionObserver(function (es) {
    es.forEach(function (e) {
      visible = e.isIntersecting;
      if (visible) { if (!wv.getAttribute("src")) load(scene); else if (!paused) play(wv); redraw(); }
      else wv.pause();
    });
  }, { threshold: 0.1 }).observe(wipe);
  new IntersectionObserver(function (es) {
    es.forEach(function (e) { if (!e.isIntersecting && wv.getAttribute("src")) { wv.pause(); wv.removeAttribute("src"); wv.load(); } });
  }, { rootMargin: "100% 0px" }).observe(wipe);
  document.addEventListener("visibilitychange", function () { if (document.hidden) wv.pause(); else if (visible && !paused) play(wv); });
  placeBar();

  /* ---------- full video: captions on by default, with an on/off button kept in sync with the player's CC menu ---------- */
  (function () {
    var fv = document.getElementById("fullvideo"), btn = document.getElementById("cc-toggle");
    if (!fv || !btn || !fv.textTracks) return;
    function track() { return fv.textTracks.length ? fv.textTracks[0] : null; }
    function sync() {
      var t = track(), on = !!t && t.mode === "showing";
      btn.classList.toggle("on", on); btn.setAttribute("aria-pressed", on ? "true" : "false");
      btn.innerHTML = '<i class="fas fa-closed-captioning"></i>&nbsp; Captions ' + (on ? "on" : "off");
    }
    btn.addEventListener("click", function () { var t = track(); if (t) { t.mode = t.mode === "showing" ? "hidden" : "showing"; sync(); } });
    fv.textTracks.addEventListener("change", sync);
    if (track()) track().mode = "showing";
    sync();
  })();

  /* ---------- paired simulation rollouts ---------- */
  selector("case-tabs", "case-video", "case-caption", [
    { label: "Slip on mulch", clip: "s_h681", c: "<i>physics</i>, 1.0 m/s. On low-friction mulch the base policy slides sideways and does not recover; the fine-tuned policy reaches the goal." },
    { label: "Early slip", clip: "s_h431", c: "<i>physics</i>, 1.0 m/s. The base policy starts sliding on mulch before it is commanded to walk and falls within 3 s." },
    { label: "Slowing down", clip: "s_h637", c: "<i>physics</i>, 0.75 m/s. The base policy walks at close to full speed until it spins and falls; the fine-tuned policy slows down and crosses safely." },
    { label: "Recovery at 1.5 m/s", clip: "s_h714", c: "<i>physics</i>, 1.5 m/s, above the fine-tuning range. Both policies slip on the mulch; the fine-tuned policy recovers." },
    { label: "Unseen scene", clip: "s_h323", c: "<i>commerce</i> (unseen), 1.5 m/s. The base policy drifts on grass and falls at the edge of the pavement; the fine-tuned policy completes the path." }
  ], function (it) { return it.c; });

  /* ---------- motivation: base vs fine-tuned, simulation slip + real route 3 (both clips restart together) ---------- */
  (function () {
    var tabs = document.getElementById("gap-tabs");
    if (!tabs) return;
    var vs = [document.getElementById("gap-slip"), document.getElementById("gap-route")];
    ssPills(tabs, [{ label: "Base HitW", k: "base" }, { label: "Fine-tuned HitW (ours)", k: "ft" }], function (it) {
      ["m_slip_", "m_route3_"].forEach(function (pre, i) {
        var v = vs[i];
        v.poster = V + pre + it.k + ".jpg"; v.dataset.src = V + pre + it.k + ".mp4"; v.dataset.t = 0;
        if (v.getAttribute("src")) { v.src = v.dataset.src; play(v); }
      });
    }, 0);
    vs.forEach(manage);
  })();

  /* ---------- real-world routes ---------- */
  selector("route-tabs", "route-video", "route-caption", [
    { label: "Route 1", clip: "r_route1", c: "Cross slope." },
    { label: "Route 2", clip: "r_route2", c: "Back slope." },
    { label: "Route 3", clip: "r_route3", c: "Up ramp." },
    { label: "Route 4", clip: "r_route4", c: "Down ramp." },
    { label: "Route 5", clip: "r_route5", c: "" }
  ], function (it) {
    return (it.c ? it.c + " " : "") + "Left: base HitW. Right: HitW fine-tuned on <i>physics</i>. Red cross: fall; green check: route completed. Real time.";
  });
})();
