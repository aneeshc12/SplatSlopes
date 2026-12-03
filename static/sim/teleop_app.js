// Interactive demo, fully in the browser: HitW depth policies on the captured environments.
// Physics + policy run in two Web Workers (sim_worker.js: MuJoCo WASM + onnxruntime-web, sim_core.js) that take turns:
// one simulates while the other compiles the next terrain window (convex hulls within one 4 m cell around the
// robot's cell); the state moves across at a tick boundary. If the robot nears the edge of the loaded hulls before the
// next window is ready, the simulation pauses ("Loading terrain"). Rendering: three.js (robot from the exported
// URDF visual meshes; terrain = the Gaussian splat (Spark, placed in the simulator frame by <env>/splat.json) or the
// original collider triangles coloured by material).
// startSession() returns a session that owns everything (workers, WebGL context, splat, listeners); dispose() frees it
// all, so switching environment = dispose + start. Plain ASCII only.
import * as THREE from "three";
import { SparkRenderer, SplatMesh } from "@sparkjsdev/spark";
import { cellOf, parseTile } from "./sim_core.js";

const SIM = new URL("./", import.meta.url).href;
const COMMON = SIM + "common/";
export const ENVS = { physics1: "physics" };   // hayley1 exported too, but left out: the policy struggles on its slopes
export const POLICIES = { hitw_ft_physics1: "Fine-tuned HitW (ours)", hitw_base: "Base HitW" };
export const VX_LEVELS = [0.5, 0.75, 1.0, 1.5, 2.0], WZ_LEVELS = [0.25, 0.5, 1.0];
const WINDOW_R = 1;            // window = (2r+1)^2 cells around the robot's cell
const EDGE_PAUSE = 1.0;        // m from the window edge: pause until the next window is ready
const VIEW_R = 2;              // terrain display: (2r+1)^2 cells around the robot

export async function startSession(ui, opt) {
  const ENV = SIM + opt.env + "/";
  const ac = new AbortController(), sig = { signal: ac.signal };
  let alive = true, raf = 0, ro = null, renderer = null, splat = null, sparkCam = null, W = [];
  const check = () => { if (!alive) throw new Error("unloaded"); };
  const session = {
    env: opt.env, policy: opt.policy,
    dispose() {
      if (!alive) return;
      alive = false;
      ac.abort();
      cancelAnimationFrame(raf);
      if (ro) ro.disconnect();
      W.forEach((w) => w.terminate());
      if (sparkCam) sparkCam.dispose();
      if (splat) splat.dispose();
      if (renderer) {
        renderer.dispose(); renderer.forceContextLoss();
        renderer.domElement.remove();
      }
    },
    setPolicy: () => {}, setView: () => {},
  };
  if (opt.onSession) opt.onSession(session);        // so the page can unload while it is still loading

  ui.message("Loading the simulator...");
  const [meta, starts, splatInfo, rv, rvBin, schema] = await Promise.all([
    fetch(ENV + "tiles.json").then((r) => r.json()), fetch(ENV + "starts.json").then((r) => r.json()),
    fetch(ENV + "splat.json").then((r) => r.json()),
    fetch(COMMON + "robot_visual.json").then((r) => r.json()), fetch(COMMON + "robot_visual.bin").then((r) => r.arrayBuffer()),
    fetch(SIM + "policies/" + opt.policy + "/schema.json").then((r) => r.json())]);
  check();
  const startKeys = Object.keys(starts);
  const origin = starts[startKeys[0]];
  let lastTarget = origin;

  // ---------------------------------------------------------------- three.js scene
  const host = ui.host;
  renderer = new THREE.WebGLRenderer({ antialias: true });
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  renderer.domElement.className = "frame";
  host.insertBefore(renderer.domElement, host.firstChild);
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0xeef1f5);
  const fog = new THREE.Fog(0xeef1f5, 18, 40);
  scene.fog = fog;
  const spark = new SparkRenderer({ renderer });
  scene.add(spark);
  const camera = new THREE.PerspectiveCamera(55, 16 / 9, 0.05, 200);
  camera.up.set(0, 0, 1);
  scene.add(new THREE.HemisphereLight(0xffffff, 0x8a8f96, 1.6));
  const sun = new THREE.DirectionalLight(0xffffff, 1.4);
  sun.position.set(-4, -6, 10);
  scene.add(sun);

  // robot: one group per body, geoms at their compiled pose (exactly MuJoCo's)
  const V = new Float32Array(rvBin, 0, rv.nvert * 3), F = new Uint32Array(rvBin, rv.nvert * 12, rv.nface * 3);
  const bodies = rv.bodies.map(() => { const g = new THREE.Group(); scene.add(g); return g; });
  const mats = new Map();
  for (const g of rv.geoms) {
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.BufferAttribute(V.slice(g.v0 * 3, (g.v0 + g.nv) * 3), 3));
    geo.setIndex(new THREE.BufferAttribute(F.slice(g.f0 * 3, (g.f0 + g.nf) * 3), 1));
    geo.computeVertexNormals();
    const key = g.rgba.join(",");
    if (!mats.has(key)) mats.set(key, new THREE.MeshStandardMaterial({ color: new THREE.Color(g.rgba[0], g.rgba[1], g.rgba[2]), roughness: 0.55, metalness: 0.1 }));
    const mesh = new THREE.Mesh(geo, mats.get(key));
    mesh.position.set(...g.pos);
    mesh.quaternion.set(g.quat[1], g.quat[2], g.quat[3], g.quat[0]);
    bodies[g.body].add(mesh);
  }

  // terrain display (original triangles coloured by material), tiles around the robot
  const terrainMats = meta.materials.map((m) => new THREE.MeshLambertMaterial({ color: new THREE.Color(m.color), flatShading: true }));
  const terrain = new THREE.Group();
  scene.add(terrain);
  const shown = new Map();
  const haveTile = new Set(meta.tiles.map((t) => t.i + "," + t.j));
  function showTiles(ci, cj) {
    const want = new Set();
    for (let di = -VIEW_R; di <= VIEW_R; di++) for (let dj = -VIEW_R; dj <= VIEW_R; dj++) {
      const k = (ci + di) + "," + (cj + dj);
      if (haveTile.has(k)) want.add(k);
    }
    for (const [k, grp] of shown) if (!want.has(k)) {
      if (grp) { terrain.remove(grp); grp.traverse((o) => o.geometry && o.geometry.dispose()); }
      shown.delete(k);
    }
    for (const k of want) if (!shown.has(k)) {
      shown.set(k, null);
      const [i, j] = k.split(",").map(Number);
      fetch(ENV + `tiles/t_${i}_${j}.bin`, sig).then((r) => r.arrayBuffer()).then((buf) => {
        if (!alive || !shown.has(k)) return;
        const t = parseTile(buf, meta.materials.length), grp = new THREE.Group();
        t.forEach((m, mi) => {
          if (!m.rayF.length) return;
          const geo = new THREE.BufferGeometry();
          geo.setAttribute("position", new THREE.BufferAttribute(new Float32Array(m.rayV), 3));
          geo.setIndex(new THREE.BufferAttribute(new Uint32Array(m.rayF), 1));
          geo.computeVertexNormals();
          grp.add(new THREE.Mesh(geo, terrainMats[mi]));
        });
        shown.set(k, grp); terrain.add(grp);
      }).catch(() => {});
    }
  }

  // splat (same frame as the tagged mesh). Splat view hides the mesh: the splat's ground lies on the mesh surface, so
  // drawing both would cut the splat with the mesh's depth.
  let view = "mesh", wantView = opt.view || "splat";
  function applyView() {
    view = wantView === "splat" && splat ? "splat" : "mesh";
    terrain.visible = view === "mesh";
    if (splat) splat.visible = view === "splat";
    scene.fog = view === "mesh" ? fog : null;
    ui.markView(wantView, view, meta.materials, !!splat);
  }
  session.setView = (v) => { wantView = v; applyView(); };
  function loadSplat() {
    ui.splatLoading(true);
    const sp = new SplatMesh({ url: new URL(splatInfo.url, ENV).href });
    sp.matrixAutoUpdate = false;
    sp.matrix.fromArray(splatInfo.matrix).transpose();          // splat.json: row-major
    sp.matrixWorldNeedsUpdate = true;
    sp.initialized.then(() => {
      if (!alive) { sp.dispose(); return; }
      splat = sp; scene.add(sp); ui.splatLoading(false); applyView();
    }).catch((err) => { if (alive) { console.error(err); ui.splatLoading(null); } });
  }
  applyView();

  // ---------------------------------------------------------------- robot camera RGB (what the RGB-D policy sees)
  // The RGB input of our RGB-D HitW (hitw_mv1_rgbd_physics1, rt_vision stream "g1_head_rgb"): camera at the depth
  // camera's pose on torso_link, 64 x 36, fov_x 89.51 deg (= the depth pattern's intrinsics), clipping 0.1-20 m;
  // deploy pipeline: to_float -> crop top 18 / left 16 / right 16 -> 18 x 32 -> clip [0, 1] (jitter / noise are
  // train-only). Rendered from the splat only (robot and tagged mesh hidden) by a second Spark renderer into an
  // offscreen 64 x 36 target, read back, cropped exactly as the pipeline and shown in the page's inset.
  const cam = schema.sensors.camera.cfg, pat = cam.pattern_cfg;
  const RW = pat.width, RH = pat.height, CROP = { top: 18, left: 16, right: 16 };
  const CW = RW - CROP.left - CROP.right, CH = RH - CROP.top;
  const rgbOut = new Uint8ClampedArray(CW * CH * 4);
  const robotCam = new THREE.PerspectiveCamera();
  {
    const W0 = pat.width, H0 = pat.height, near = 0.1, far = 20;
    const fx = W0 * pat.focal_length / pat.horizontal_aperture, fy = H0 * pat.focal_length / pat.vertical_aperture;
    const cx = pat.horizontal_aperture_offset * fx + W0 / 2, cy = pat.vertical_aperture_offset * fy + H0 / 2;
    robotCam.projectionMatrix.makePerspective(-cx / fx * near, (W0 - cx) / fx * near, cy / fy * near, -(H0 - cy) / fy * near, near, far);
    robotCam.projectionMatrixInverse.copy(robotCam.projectionMatrix).invert();
    robotCam.matrixAutoUpdate = false;
  }
  const torsoIdx = rv.bodies.indexOf("torso_link");
  const [oqx, oqy, oqz, oqw] = cam.offset.rot;                       // IsaacLab 3: (x, y, z, w)
  const camOffPos = new THREE.Vector3(...cam.offset.pos), camOffQ = new THREE.Quaternion(oqx, oqy, oqz, oqw);
  // sensor frame: x forward, y left, z up; three.js camera: x right, y up, looks along -z
  const camAxes = new THREE.Matrix4().makeBasis(new THREE.Vector3(0, -1, 0), new THREE.Vector3(0, 0, 1), new THREE.Vector3(-1, 0, 0));
  let rgbBusy = false, rgbFrame = 0;
  function renderRobotCam() {
    if (!splat || !ui.wantRgb() || rgbBusy || (rgbFrame++ % 3)) return;
    if (!sparkCam) sparkCam = new SparkRenderer({ renderer, target: { width: RW, height: RH } });
    const torso = bodies[torsoIdx];
    const q = torso.quaternion.clone().multiply(camOffQ);
    const p = camOffPos.clone().applyQuaternion(torso.quaternion).add(torso.position);
    robotCam.matrix.compose(p, q, new THREE.Vector3(1, 1, 1)).multiply(camAxes);
    robotCam.matrixWorld.copy(robotCam.matrix);
    robotCam.matrixWorldInverse.copy(robotCam.matrixWorld).invert();
    const vis = [terrain.visible, splat.visible, scene.fog];
    bodies.forEach((b) => { b.visible = false; });
    terrain.visible = false; splat.visible = true; scene.fog = null;
    sparkCam.renderTarget({ scene, camera: robotCam });
    bodies.forEach((b) => { b.visible = true; });
    [terrain.visible, splat.visible, scene.fog] = vis;
    rgbBusy = true;
    sparkCam.readTarget().then((px) => {
      rgbBusy = false;
      if (!alive) return;
      for (let y = 0; y < CH; y++) {                 // image row CROP.top + y; render-target rows are bottom-up
        const src = ((RH - 1 - (CROP.top + y)) * RW + CROP.left) * 4;
        rgbOut.set(px.subarray(src, src + CW * 4), y * CW * 4);
      }
      ui.rgb(rgbOut, CW, CH);
    }).catch(() => { rgbBusy = false; });
  }

  // ---------------------------------------------------------------- camera (follows the heading; drag / wheel)
  const camState = { az: 0, el: 0.32, dist: 3.4, target: new THREE.Vector3(origin[0], origin[1], 0), yaw: origin[2] };
  function placeCamera() {
    const a = camState.yaw + Math.PI + camState.az, c = Math.cos(camState.el);
    camera.position.set(camState.target.x + camState.dist * c * Math.cos(a), camState.target.y + camState.dist * c * Math.sin(a),
      camState.target.z + camState.dist * Math.sin(camState.el));
    camera.lookAt(camState.target);
  }
  function resize() {
    const w = host.clientWidth, h = host.clientHeight;
    renderer.setSize(w, h, false);
    camera.aspect = w / h; camera.updateProjectionMatrix();
  }
  ro = new ResizeObserver(resize);
  ro.observe(host);
  resize();

  // ---------------------------------------------------------------- teleop state
  const tel = { held: new Set(), ivx: 2, iwz: 1 };
  function command() {
    let f = 0, t = 0;
    for (const k of tel.held) {
      if (k === "KeyW" || k === "ArrowUp") f = 1;
      if (k === "KeyA" || k === "ArrowLeft") t += 1;
      if (k === "KeyD" || k === "ArrowRight") t -= 1;
    }
    if (tel.held.has("KeyS") || tel.held.has("ArrowDown")) f = 0;      // S: forward command to zero, never negative
    t = Math.max(-1, Math.min(1, t));
    return [f * VX_LEVELS[tel.ivx], 0, t * WZ_LEVELS[tel.iwz]];
  }

  // ---------------------------------------------------------------- workers
  W = [0, 1].map(() => new Worker(new URL("./sim_worker.js", import.meta.url), { type: "module" }));
  const wstate = W.map(() => ({ center: null }));
  let activeIdx = -1, building = null, swapping = false, terrainPause = false, lastPose = null, pendingReset = null;
  let reqId = 0;
  const waiters = new Map();
  const call = (i, msg) => new Promise((res) => { const id = ++reqId; waiters.set(id, res); W[i].postMessage({ ...msg, id }); });
  const policyDir = (name) => SIM + "policies/" + name + "/";

  W.forEach((w, i) => {
    w.onmessage = (e) => {
      if (!alive) return;
      const m = e.data;
      if (m.t === "error") { console.error(m.stack); ui.fail(new Error(m.msg)); session.dispose(); return; }
      if (m.id && waiters.has(m.id)) { waiters.get(m.id)(m); waiters.delete(m.id); }
      if (m.t === "pose" && i === activeIdx) onPose(m);
    };
  });
  await Promise.all(W.map((w, i) => new Promise((res) => {
    const h = (e) => { if (e.data.t === "ready") { w.removeEventListener("message", h); res(); } };
    w.addEventListener("message", h);
    w.postMessage({ t: "init", common: COMMON, env: ENV, policy: policyDir(opt.policy) });
  })));
  check();

  const windowBounds = (c) => {
    const x0 = meta.origin[0] + (c[0] - WINDOW_R) * meta.cell, y0 = meta.origin[1] + (c[1] - WINDOW_R) * meta.cell;
    const s = (2 * WINDOW_R + 1) * meta.cell;
    return [x0, y0, x0 + s, y0 + s];
  };

  // build a window on the idle worker, then move the robot there (follow) or spawn there (reset)
  async function buildAndSwitch(c, spawn) {
    const idle = activeIdx < 0 ? 0 : 1 - activeIdx;
    building = { c, idle };
    ui.loading(spawn ? "Loading terrain..." : null);
    const b = await call(idle, { t: "build", ci: c[0], cj: c[1], r: WINDOW_R });
    if (!alive) return;
    wstate[idle].center = c;
    swapping = true;
    let state = null;
    if (activeIdx >= 0) state = (await call(activeIdx, { t: "stop" })).state;
    if (!alive) return;
    const msg = spawn || !state ? { t: "start", spawn: spawn || origin, cmd: command() } : { t: "start", state, cmd: command() };
    await call(idle, msg);
    if (!alive) return;
    activeIdx = idle;
    swapping = false; building = null; terrainPause = false;
    ui.loading(null);
    ui.info(`terrain window: ${b.hulls} hulls, built in ${(b.buildMs / 1000).toFixed(1)} s`);
    if (pendingReset) { const r = pendingReset; pendingReset = null; reset(r); }
  }
  const fail = (e) => { if (alive) { ui.fail(e); session.dispose(); } };

  function reset(target) {
    lastTarget = target;
    if (building || swapping) { pendingReset = target; return; }
    const c = cellOf(meta, target[0], target[1]);
    const a = activeIdx >= 0 ? wstate[activeIdx].center : null;
    camState.yaw = target[2]; camState.az = 0;
    if (a && a[0] === c[0] && a[1] === c[1]) W[activeIdx].postMessage({ t: "respawn", spawn: target });
    else buildAndSwitch(c, target).catch(fail);
  }
  const randomStart = () => reset(starts[startKeys[Math.floor(Math.random() * startKeys.length)]]);

  // policy switch: both workers load it (the idle one takes over at the next handoff); the robot restarts from the
  // last start, since the new policy's histories begin empty
  let policyBusy = false;
  session.setPolicy = async (name) => {
    if (policyBusy || name === session.policy || !alive) return;
    policyBusy = true;
    ui.loading("Loading policy...");
    try {
      while (building || swapping) await new Promise((r) => setTimeout(r, 50));
      await Promise.all(W.map((w, i) => call(i, { t: "policy", dir: policyDir(name), spawn: i === activeIdx ? lastTarget : null })));
      if (!alive) return;
      session.policy = name;
      camState.yaw = lastTarget[2]; camState.az = 0;
      ui.loading(null);
    } finally { policyBusy = false; }
  };

  function onPose(m) {
    lastPose = m;
    const xp = m.xpos, xq = m.xquat;
    for (let b = 1; b < bodies.length; b++) {
      bodies[b].position.set(xp[3 * b], xp[3 * b + 1], xp[3 * b + 2]);
      bodies[b].quaternion.set(xq[4 * b + 1], xq[4 * b + 2], xq[4 * b + 3], xq[4 * b]);
    }
    const st = m.st;
    ui.status(st, m.cmd, m.msTick, VX_LEVELS[tel.ivx], WZ_LEVELS[tel.iwz]);
    if (m.depth) ui.depth(m.depth, m.dh, m.dw);
    const c = cellOf(meta, st.pos[0], st.pos[1]);
    showTiles(c[0], c[1]);
    const a = wstate[activeIdx].center;
    if (!building && !swapping && (c[0] !== a[0] || c[1] !== a[1]) && haveTile.has(c[0] + "," + c[1])) {
      buildAndSwitch(c, null).catch(fail);
    }
    const bnd = windowBounds(a);
    const edge = Math.min(st.pos[0] - bnd[0], bnd[2] - st.pos[0], st.pos[1] - bnd[1], bnd[3] - st.pos[1]);
    if (edge < EDGE_PAUSE && !terrainPause && building) {
      terrainPause = true;
      W[activeIdx].postMessage({ t: "pause", on: true });
      ui.loading("Loading terrain...");
    }
  }

  // ---------------------------------------------------------------- input
  const sendCmd = () => { if (activeIdx >= 0 && !swapping) W[activeIdx].postMessage({ t: "cmd", cmd: command() }); };
  const CODES = new Set(["KeyW", "KeyA", "KeyS", "KeyD", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Space", "KeyR",
    "Equal", "Minus", "NumpadAdd", "NumpadSubtract", "BracketLeft", "BracketRight", "Digit1", "Digit2", "Digit3", "Digit4", "Digit5"]);
  host.addEventListener("keydown", (e) => {
    if (!CODES.has(e.code) || e.ctrlKey || e.metaKey || e.altKey) return;
    e.preventDefault();
    if (e.repeat) return;
    const c = e.code;
    if (c === "Space") return reset(origin);
    if (c === "KeyR") return randomStart();
    if (c === "Equal" || c === "NumpadAdd") tel.ivx = Math.min(tel.ivx + 1, VX_LEVELS.length - 1);
    else if (c === "Minus" || c === "NumpadSubtract") tel.ivx = Math.max(tel.ivx - 1, 0);
    else if (c.startsWith("Digit")) tel.ivx = Math.min(+c.slice(5), VX_LEVELS.length) - 1;
    else if (c === "BracketRight") tel.iwz = Math.min(tel.iwz + 1, WZ_LEVELS.length - 1);
    else if (c === "BracketLeft") tel.iwz = Math.max(tel.iwz - 1, 0);
    else tel.held.add(c);
    sendCmd();
  }, sig);
  host.addEventListener("keyup", (e) => { if (CODES.has(e.code)) { e.preventDefault(); tel.held.delete(e.code); sendCmd(); } }, sig);
  host.addEventListener("blur", () => { tel.held.clear(); sendCmd(); }, sig);
  document.addEventListener("visibilitychange", () => { if (document.hidden) { tel.held.clear(); sendCmd(); } }, sig);
  let drag = null;
  renderer.domElement.addEventListener("mousedown", (e) => { drag = [e.clientX, e.clientY]; host.focus(); }, sig);
  addEventListener("mouseup", () => { drag = null; }, sig);
  addEventListener("mousemove", (e) => {
    if (!drag) return;
    camState.az -= 0.005 * (e.clientX - drag[0]);
    camState.el = Math.max(-0.2, Math.min(1.45, camState.el + 0.005 * (e.clientY - drag[1])));
    drag = [e.clientX, e.clientY];
  }, sig);
  renderer.domElement.addEventListener("wheel", (e) => {
    e.preventDefault();
    camState.dist = Math.max(0.8, Math.min(30, camState.dist * Math.exp(0.0015 * e.deltaY)));
  }, { passive: false, signal: ac.signal });

  // ---------------------------------------------------------------- start + render loop
  await buildAndSwitch(cellOf(meta, origin[0], origin[1]), origin);
  check();
  ui.started();
  loadSplat();
  host.focus();
  function frame() {
    if (!alive) return;
    if (lastPose) {
      const p = lastPose.st.pos;
      camState.target.lerp(new THREE.Vector3(p[0], p[1], p[2] - 0.1), 0.2);
      let dy = lastPose.st.yaw - camState.yaw;
      dy = Math.atan2(Math.sin(dy), Math.cos(dy));
      camState.yaw += 0.1 * dy;
    }
    placeCamera();
    renderRobotCam();
    renderer.render(scene, camera);
    raf = requestAnimationFrame(frame);
  }
  frame();
  return session;
}
