// Digital-twin viewer: Gaussian splat (Spark) and terrain-tagged mesh in one three.js scene, sharing a camera.
// Mesh binary format: tools/mesh_to_web.py. Splats: tools/ckpt_to_splat.py + tools/transcode.mjs. Plain ASCII only.
//
// Resource policy (the splats are 1.2M Gaussians each, so the viewer is by far the heaviest part of the page):
// - nothing is downloaded and no WebGL context exists until the user clicks "Load"; a static preview is shown instead
// - frames are rendered only while the camera moves (plus a short tail so Spark can finish sorting), never when idle
// - only the current scene is kept in memory; switching scenes disposes the previous splat / mesh
// - scrolling far away (or the Unload button) disposes everything, including the WebGL context; if the viewer had
//   been loaded it reloads by itself when scrolled back into view
import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { computeBoundsTree, disposeBoundsTree, acceleratedRaycast } from "three-mesh-bvh";
import { SparkRenderer, SplatMesh } from "@sparkjsdev/spark";

THREE.BufferGeometry.prototype.computeBoundsTree = computeBoundsTree;
THREE.BufferGeometry.prototype.disposeBoundsTree = disposeBoundsTree;
THREE.Mesh.prototype.raycast = acceleratedRaycast;

// Paper Table 3 friction (static = dynamic); colours are the tagging-GUI colours. Untagged faces are not shown.
const MATS = {
  1: { name: "pavement", mu: 1.0, color: [230, 25, 75] },
  2: { name: "grass", mu: 0.5, color: [60, 180, 75] },
  3: { name: "dirt", mu: 0.5, color: [255, 225, 25] },
  4: { name: "mulch", mu: 0.3, color: [0, 130, 200] },
  5: { name: "packed earth", mu: 0.8, color: [245, 130, 48] },
};
// bounds of the tagged terrain (z-up), precomputed from static/meshes/*.bin; used to frame the camera
const SCENES = [
  { label: "<i>physics</i>", file: "physics", min: [-6.86, -4.94, -0.62], max: [6.46, 8.16, 3.04] },
  { label: "<i>hayley</i>", file: "hayley", min: [-8.93, -6.38, -0.82], max: [13.92, 5.0, 3.87] },
  { label: "<i>commerce</i>", file: "commerce", min: [-7.58, -5.4, -0.68], max: [6.26, 5.44, 2.58] },
];
const MODES = [
  { label: "Splat (RGB)", key: "splat" },
  { label: "Tagged mesh (depth, contact)", key: "mesh" },
];
const SPLAT_MB = 19;

const host = document.getElementById("twin");
const tip = host.querySelector(".tip");
const loading = host.querySelector(".loading");
const hud = host.querySelector(".hud");
const legendEl = document.getElementById("twin-legend");
const captionEl = document.getElementById("twin-caption");

// ---------- static preview + load / unload controls ----------
const poster = document.createElement("div");
poster.className = "poster";
poster.innerHTML = '<img alt="">' +
  '<button class="ss-load"><i class="fas fa-cube"></i>&nbsp; Load interactive 3D viewer <span>(about ' + SPLAT_MB + ' MB)</span></button>';
host.appendChild(poster);
const posterImg = poster.querySelector("img");
poster.querySelector("button").addEventListener("click", () => activate());
const unloadBtn = document.createElement("button");
unloadBtn.className = "ss-unload";
unloadBtn.title = "Free memory and GPU";
unloadBtn.innerHTML = '<i class="fas fa-power-off"></i>&nbsp; Unload';
unloadBtn.addEventListener("click", () => { wanted = false; teardown(); });
host.appendChild(unloadBtn);

let file = SCENES[0].file, mode = "splat";
let wanted = false;          // user asked for the viewer (survives auto-unload while scrolled away)
let ctx = null;              // live WebGL state, or null when unloaded
let onScreen = false;
const hidden = new Set();

function sceneOf(f) { return SCENES.find((s) => s.file === f); }
function showPoster() {
  posterImg.src = "./static/images/twin_" + file + ".jpg";
  posterImg.alt = "Preview of the " + file + " splat";
  poster.style.display = "flex";
  unloadBtn.style.display = "none";
  hud.style.display = "none";
  loading.style.display = "none";
  legendEl.style.display = "none";
  tip.style.display = "none";
}

// ---------- WebGL lifetime ----------
function setup() {
  let renderer;
  try {
    renderer = new THREE.WebGLRenderer({ antialias: false, alpha: true, powerPreference: "high-performance" });
  } catch (err) {
    loading.style.display = "flex";
    loading.textContent = "The 3D viewer needs WebGL, which is not available in this browser.";
    return null;
  }
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 1.5));
  host.prepend(renderer.domElement);
  const scene = new THREE.Scene();
  const spark = new SparkRenderer({ renderer });
  scene.add(spark);
  const camera = new THREE.PerspectiveCamera(45, 1, 0.05, 400);
  camera.up.set(0, 0, 1);
  const controls = new OrbitControls(camera, renderer.domElement);
  controls.enableDamping = true;
  controls.maxPolarAngle = Math.PI * 0.495;
  scene.add(new THREE.HemisphereLight(0xffffff, 0x8a8f96, 1.6));
  const sun = new THREE.DirectionalLight(0xffffff, 1.6);
  sun.position.set(-0.6, -0.4, 1.0);
  scene.add(sun);
  const mats = [];
  for (let i = 0; i <= 5; i++) {
    const col = MATS[i] ? MATS[i].color : [150, 150, 150];
    mats.push(new THREE.MeshLambertMaterial({ color: new THREE.Color(col[0] / 255, col[1] / 255, col[2] / 255).convertSRGBToLinear(), side: THREE.DoubleSide }));
  }
  const c = { renderer, scene, spark, camera, controls, mats, splat: null, mesh: null, labels: null, area: null,
              file: null, kind: null, framed: null, raf: 0, until: 0, lastMove: null, token: 0 };
  controls.addEventListener("change", () => kick(c, 400));
  renderer.domElement.addEventListener("pointermove", (ev) => { c.lastMove = ev; if (mode === "mesh") kick(c, 0); });
  renderer.domElement.addEventListener("pointerleave", () => { c.lastMove = null; tip.style.display = "none"; });
  renderer.domElement.addEventListener("pointerdown", () => kick(c, 400));
  renderer.domElement.addEventListener("wheel", () => kick(c, 400), { passive: true });
  return c;
}

function dropContent(c) {
  if (c.splat) { c.splat.removeFromParent(); c.splat.dispose(); c.splat = null; }
  if (c.mesh) { c.mesh.removeFromParent(); c.mesh.geometry.disposeBoundsTree(); c.mesh.geometry.dispose(); c.mesh = null; }
  c.labels = null; c.area = null; c.file = null; c.kind = null;
}

function teardown() {
  if (!ctx) { showPoster(); return; }
  const c = ctx; ctx = null;
  c.token++;
  cancelAnimationFrame(c.raf);
  dropContent(c);
  c.controls.dispose();
  c.mats.forEach((m) => m.dispose());
  c.spark.removeFromParent();
  if (c.spark.dispose) c.spark.dispose();
  c.renderer.dispose();
  c.renderer.forceContextLoss();
  c.renderer.domElement.remove();
  showPoster();
}

// ---------- render on demand ----------
// Exactly one render loop may exist. c.raf is nonzero while a frame is scheduled OR running, so a kick() fired
// from inside frame() (controls.update() emits "change") only extends the deadline instead of starting a second loop.
function kick(c, ms) {
  c.until = Math.max(c.until, performance.now() + ms);
  if (!c.raf && onScreen && ctx === c) c.raf = requestAnimationFrame(() => frame(c));
}
function frame(c) {
  if (ctx !== c || !onScreen) { c.raf = 0; return; }
  c.raf = -1;
  const moving = c.controls.update();
  pick(c);
  c.renderer.render(c.scene, c.camera);
  c.frames = (c.frames || 0) + 1;
  // keep going while damping moves the camera, and for a short tail afterwards so Spark can apply its sort
  if (moving) c.until = Math.max(c.until, performance.now() + 400);
  c.raf = performance.now() < c.until ? requestAnimationFrame(() => frame(c)) : 0;
}

function resize(c) {
  const w = host.clientWidth, h = host.clientHeight;
  c.renderer.setSize(w, h, false);
  c.camera.aspect = w / h;
  c.camera.updateProjectionMatrix();
}
window.addEventListener("resize", () => { if (ctx) { resize(ctx); kick(ctx, 100); } });

// ---------- content ----------
async function loadMesh(f, c) {
  const buf = await (await fetch("./static/meshes/" + f + ".bin")).arrayBuffer();
  const dv = new DataView(buf), hl = dv.getUint32(0, true);
  const hdr = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 4, hl)));
  let off = 4 + hl;
  const q = new Uint16Array(buf, off, hdr.nv * 3);
  off += hdr.nv * 6; off += (4 - (off % 4)) % 4;
  const idx = new Uint32Array(buf, off, hdr.nf * 3); off += hdr.nf * 12;
  const lab = new Uint8Array(buf, off, hdr.nf);
  // untagged faces (walls, trees, canopy) are dropped: only tagged terrain is shown
  let nf = 0;
  for (let i = 0; i < hdr.nf; i++) if (lab[i] !== 0) nf++;
  const order = new Uint32Array(nf);
  for (let i = 0, k = 0; i < hdr.nf; i++) if (lab[i] !== 0) order[k++] = i;
  order.sort((a, b) => lab[a] - lab[b]);
  const s = hdr.scale / 65535, mn = hdr.min, pos = new Float32Array(nf * 9), labels = new Uint8Array(nf), area = {};
  const a = new THREE.Vector3(), b = new THREE.Vector3(), cc = new THREE.Vector3();
  for (let k = 0; k < nf; k++) {
    const fi = order[k];
    labels[k] = lab[fi];
    for (let j = 0; j < 3; j++) {
      const v = idx[fi * 3 + j];
      pos[k * 9 + j * 3] = mn[0] + q[v * 3] * s;
      pos[k * 9 + j * 3 + 1] = mn[1] + q[v * 3 + 1] * s;
      pos[k * 9 + j * 3 + 2] = mn[2] + q[v * 3 + 2] * s;
    }
    a.fromArray(pos, k * 9); b.fromArray(pos, k * 9 + 3); cc.fromArray(pos, k * 9 + 6);
    area[lab[fi]] = (area[lab[fi]] || 0) + b.sub(a).cross(cc.sub(a)).length() / 2;
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.BufferAttribute(pos, 3));
  geo.computeVertexNormals();
  let start = 0;
  for (let k = 1; k <= nf; k++) {
    if (k === nf || labels[k] !== labels[k - 1]) { geo.addGroup(start * 3, (k - start) * 3, labels[start]); start = k; }
  }
  geo.computeBoundsTree();
  return { mesh: new THREE.Mesh(geo, c.mats), labels, area };
}

function frameCamera(c, sc) {
  const bb = new THREE.Box3(new THREE.Vector3().fromArray(sc.min), new THREE.Vector3().fromArray(sc.max));
  const ctr = bb.getCenter(new THREE.Vector3()), size = bb.getSize(new THREE.Vector3());
  const r = Math.max(size.x, size.y) * 0.95;
  c.camera.position.set(ctr.x - r * 0.55, ctr.y - r * 0.85, ctr.z + r * 0.8);
  c.controls.target.set(ctr.x, ctr.y, ctr.z - size.z * 0.15);
  c.controls.update();
}

function applyVisibility(c) {
  for (let i = 1; i <= 5; i++) c.mats[i].visible = !hidden.has(i);
  legendEl.querySelectorAll("button").forEach((b) => b.classList.toggle("off", hidden.has(+b.dataset.l)));
  kick(c, 50);
}

function buildLegend(c) {
  legendEl.innerHTML = "";
  if (mode !== "mesh" || !c.area) { legendEl.style.display = "none"; return; }
  legendEl.style.display = "flex";
  Object.keys(c.area).map(Number).sort((x, y) => x - y).forEach((l) => {
    const m = MATS[l], b = document.createElement("button");
    b.dataset.l = l;
    b.innerHTML = '<span class="sw" style="background:rgb(' + m.color.join(",") + ')"></span>' + m.name +
      ' <span class="mu">&mu; ' + m.mu.toFixed(1) + "</span>";
    b.addEventListener("click", () => { if (hidden.has(l)) hidden.delete(l); else hidden.add(l); applyVisibility(c); });
    legendEl.appendChild(b);
  });
  applyVisibility(c);
}

async function show() {
  const c = ctx;
  if (!c) return;
  const my = ++c.token;
  if (c.file !== file || c.kind !== mode) {
    // keep only what is on screen: drop the previous scene / representation before loading the next
    dropContent(c);
    loading.style.display = "flex";
    if (mode === "mesh") {
      loading.textContent = "Loading mesh...";
      const m = await loadMesh(file, c);
      if (my !== c.token || ctx !== c) { m.mesh.geometry.disposeBoundsTree(); m.mesh.geometry.dispose(); return; }
      Object.assign(c, m);
      c.scene.add(c.mesh);
    } else {
      loading.textContent = "Loading splat (about " + SPLAT_MB + " MB)...";
      const sp = new SplatMesh({ url: "./static/splats/" + file + ".spz" });
      await sp.initialized;
      if (my !== c.token || ctx !== c) { sp.dispose(); return; }
      c.splat = sp;
      c.scene.add(sp);
    }
    c.file = file; c.kind = mode;
  }
  resize(c);
  if (c.framed !== file) { frameCamera(c, sceneOf(file)); c.framed = file; }
  buildLegend(c);
  captionEl.innerHTML = mode === "mesh"
    ? "Tagged collision mesh, as used for depth rendering and contact in simulation. Only tagged terrain is shown. Hover a face for its material and friction; click a material to hide it."
    : "Gaussian splat, as used to render the policy's RGB input. 1.2M Gaussians, simplified for the web.";
  loading.style.display = "none";
  poster.style.display = "none";
  hud.style.display = "block";
  unloadBtn.style.display = "block";
  kick(c, 1500);   // let Spark sort and settle, then go idle
}

function activate() {
  wanted = true;
  if (!ctx) {
    ctx = setup();
    if (!ctx) return;
  }
  poster.style.display = "none";
  show();
}

// hover picking on the tagged mesh (only runs inside rendered frames)
const ray = new THREE.Raycaster();
const ndc = new THREE.Vector2();
function pick(c) {
  if (!c.lastMove || mode !== "mesh" || !c.mesh) { if (mode !== "mesh") tip.style.display = "none"; return; }
  const ev = c.lastMove; c.lastMove = null;
  if (ev.buttons) { tip.style.display = "none"; return; }
  const r = c.renderer.domElement.getBoundingClientRect();
  ndc.set(((ev.clientX - r.left) / r.width) * 2 - 1, -((ev.clientY - r.top) / r.height) * 2 + 1);
  ray.setFromCamera(ndc, c.camera);
  for (const h of ray.intersectObject(c.mesh, false)) {
    const l = c.labels[Math.floor(h.face.a / 3)];
    if (hidden.has(l)) continue;
    const m = MATS[l];
    tip.innerHTML = "<b>" + m.name + "</b> &nbsp; &mu; = " + m.mu.toFixed(1);
    tip.style.left = ev.clientX - r.left + "px";
    tip.style.top = ev.clientY - r.top + "px";
    tip.style.display = "block";
    return;
  }
  tip.style.display = "none";
}

// ---------- controls ----------
function pillRow(el, items, onPick) {
  items.forEach((it, i) => {
    const b = document.createElement("button");
    b.className = "ss-pill" + (i === 0 ? " on" : "");
    b.innerHTML = it.label;
    b.addEventListener("click", () => {
      el.querySelectorAll("button").forEach((x) => x.classList.remove("on"));
      b.classList.add("on");
      onPick(it);
    });
    el.appendChild(b);
  });
}
pillRow(document.getElementById("twin-scene"), SCENES, (s) => { file = s.file; if (ctx) show(); else showPoster(); });
pillRow(document.getElementById("twin-mode"), MODES, (m) => { mode = m.key; tip.style.display = "none"; if (ctx) show(); });

// on screen: render when needed. Far away (more than about a screen): free everything; come back: reload if wanted.
new IntersectionObserver((es) => {
  es.forEach((en) => { onScreen = en.isIntersecting; if (onScreen && ctx) kick(ctx, 300); });
}).observe(host);
new IntersectionObserver((es) => {
  es.forEach((en) => {
    if (!en.isIntersecting && ctx) teardown();
    else if (en.isIntersecting && wanted && !ctx) activate();
  });
}, { rootMargin: "100% 0px" }).observe(host);
document.addEventListener("visibilitychange", () => { if (!document.hidden && ctx) kick(ctx, 300); });

showPoster();
