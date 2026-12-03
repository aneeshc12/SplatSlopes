// "Interactive demo" section: page controls for the in-browser simulator (static/sim/teleop_app.js).
// One simulator session at a time: changing the environment unloads the current one and starts the other;
// "Unload simulator" frees everything (workers, WebGL context, splat) and returns to the start poster.
import { startSession, ENVS, POLICIES } from "../sim/teleop_app.js";

const host = document.getElementById("teleop");
if (host) {
  const $ = (s) => host.querySelector(s);
  const poster = $(".poster"), msg = $(".ss-tele-msg"), startBtn = $(".ss-load"), load = $(".ss-tele-load");
  const fall = $(".ss-tele-fall"), focusNote = $(".ss-tele-focus"), tagCmd = $(".tag.cmd"), tagVel = $(".tag.vel");
  const dcan = $(".ss-tele-depth"), dctx = dcan.getContext("2d");
  const rcan = $(".ss-tele-rgb"), rctx = rcan.getContext("2d"), rgbBtn = document.getElementById("tele-rgb");
  let showRgb = true, rimg = null;
  const placeDepth = () => { dcan.style.top = rcan.style.display === "block" ? "140px" : "10px"; };   // depth sits under the RGB inset
  rgbBtn.addEventListener("click", () => {
    showRgb = !showRgb; rgbBtn.classList.toggle("on", showRgb); rcan.style.display = showRgb && running && rimg ? "block" : "none";
    placeDepth();
    if (running) host.focus();
  });
  const hud = $(".hud"), unloadBtn = document.getElementById("tele-unload");
  const depthBtn = document.getElementById("tele-depth");
  const vSplat = document.getElementById("tele-view-splat"), vMesh = document.getElementById("tele-view-mesh");
  const legend = document.getElementById("tele-legend");
  const choice = { env: "physics1", policy: "hitw_ft_physics1", view: "splat" };
  let showDepth = true, running = false, session = null, img = null;

  function pills(rowId, items, key, onPick) {
    const row = document.getElementById(rowId), btns = {};
    Object.entries(items).forEach(([k, label]) => {
      const b = document.createElement("button");
      b.type = "button"; b.className = "ss-pill"; b.innerHTML = label;
      b.addEventListener("click", () => { if (choice[key] !== k) { choice[key] = k; mark(); onPick(k); } if (running) host.focus(); });
      row.appendChild(b); btns[k] = b;
    });
    const mark = () => Object.entries(btns).forEach(([k, b]) => b.classList.toggle("on", k === choice[key]));
    mark();
  }
  const envLabels = Object.fromEntries(Object.entries(ENVS).map(([k, v]) => [k, "<i>" + v + "</i>"]));
  if (Object.keys(ENVS).length > 1) pills("tele-env", envLabels, "env", () => { if (session) { unload(); start(); } });
  else document.getElementById("tele-env").remove();
  pills("tele-policy", POLICIES, "policy", (k) => { if (session) session.setPolicy(k); });
  const markViewPills = () => { vSplat.classList.toggle("on", choice.view === "splat"); vMesh.classList.toggle("on", choice.view === "mesh"); };
  markViewPills();
  vSplat.addEventListener("click", () => { choice.view = "splat"; markViewPills(); if (session) { session.setView("splat"); host.focus(); } });
  vMesh.addEventListener("click", () => { choice.view = "mesh"; markViewPills(); if (session) { session.setView("mesh"); host.focus(); } });
  depthBtn.addEventListener("click", () => {
    showDepth = !showDepth; depthBtn.classList.toggle("on", showDepth); dcan.style.display = showDepth && running ? "block" : "none";
    if (running) host.focus();
  });
  const showFocus = () => { focusNote.style.display = running && document.activeElement !== host ? "flex" : "none"; };
  host.addEventListener("focus", showFocus);
  host.addEventListener("blur", showFocus);
  focusNote.addEventListener("mousedown", (e) => { e.preventDefault(); host.focus(); });

  function resetOverlay() {
    running = false;
    poster.style.display = "flex"; startBtn.style.display = ""; msg.textContent = "";
    [load, fall, dcan, rcan, focusNote, unloadBtn].forEach((e) => { e.style.display = "none"; });
    rimg = null; placeDepth();
    legend.style.display = "none";
    tagCmd.textContent = ""; tagVel.textContent = ""; hud.textContent = "drag to orbit, scroll to zoom";
    vSplat.textContent = "Splat"; vSplat.disabled = false;
  }
  function unload() {
    if (session) { session.dispose(); session = null; }
    resetOverlay();
  }
  unloadBtn.addEventListener("click", unload);

  const ui = {
    host,
    message(t) { msg.textContent = t; },
    fail(err) {
      if (err && err.message === "unloaded") return;
      console.error(err);
      if (session) { session.dispose(); session = null; }
      resetOverlay();
      startBtn.style.display = "none";
      msg.textContent = "The simulator could not start in this browser: " + (err && err.message ? err.message : err);
    },
    loading(t) { load.style.display = t ? "flex" : "none"; if (t) load.firstElementChild.textContent = t; },
    info(t) { hud.textContent = "drag to orbit, scroll to zoom | " + t; },
    status(st, cmd, msTick, vx, wz) {
      tagCmd.textContent = "Command " + cmd[0].toFixed(2) + " m/s, " + cmd[2].toFixed(2) + " rad/s  (keys: " + vx + " m/s, " + wz + " rad/s)";
      tagVel.textContent = "Robot " + Math.max(0, st.vbx).toFixed(2) + " m/s" + (msTick ? "  (" + msTick.toFixed(1) + " ms / 20 ms step)" : "");
      fall.style.display = st.fallen ? "flex" : "none";
    },
    depth(d, h, w) {
      if (!showDepth) return;
      if (!img || img.width !== w) { dcan.width = w; dcan.height = h; img = dctx.createImageData(w, h); }
      for (let i = 0; i < h * w; i++) {
        const v = 255 * (1 - Math.min(Math.max(d[i] / 2.5, 0), 1));
        img.data[4 * i] = img.data[4 * i + 1] = img.data[4 * i + 2] = v; img.data[4 * i + 3] = 255;
      }
      dctx.putImageData(img, 0, 0);
    },
    wantRgb() { return showRgb; },
    rgb(px, w, h) {                         // top-down RGBA, already cropped as the policy's pipeline
      if (!showRgb || !running) return;
      if (!rimg || rimg.width !== w) { rcan.width = w; rcan.height = h; rimg = rctx.createImageData(w, h); }
      rimg.data.set(px);
      for (let i = 3; i < rimg.data.length; i += 4) rimg.data[i] = 255;
      rctx.putImageData(rimg, 0, 0);
      if (rcan.style.display !== "block") { rcan.style.display = "block"; placeDepth(); }
    },
    markView(want, shown, materials) {
      legend.style.display = shown === "mesh" ? "flex" : "none";
      legend.innerHTML = "";
      materials.forEach((m) => {
        const b = document.createElement("button");
        b.type = "button"; b.disabled = true; b.style.cursor = "default";
        const name = m.name === "default" || m.name === "unassigned" ? "untagged" : m.name.replace("_", " ");
        b.innerHTML = '<span class="sw" style="background:' + m.color + '"></span>' + name + ' <span class="mu">&mu; ' + m.mu.toFixed(1) + "</span>";
        legend.appendChild(b);
      });
    },
    splatLoading(on) {
      vSplat.disabled = on === true || on === null;
      vSplat.textContent = on === true ? "Splat (loading...)" : on === null ? "Splat (failed to load)" : "Splat";
    },
    started() {
      running = true; poster.style.display = "none"; unloadBtn.style.display = "block";
      dcan.style.display = showDepth ? "block" : "none"; showFocus();
    },
  };

  function start() {
    startBtn.style.display = "none";
    startSession(ui, { ...choice, onSession: (s) => { session = s; unloadBtn.style.display = "block"; } })
      .catch((e) => ui.fail(e));
  }
  startBtn.addEventListener("click", () => { if (!session) start(); });
  resetOverlay();
}
