// Simulation worker: MuJoCo WASM + onnxruntime-web running sim_core.js. The page runs two of these and alternates:
// one simulates while the other compiles the next terrain window around the robot; the robot state (MuJoCo state +
// policy histories) then moves to the new worker at a tick boundary. Plain ASCII only.
import loadMujoco from "https://cdn.jsdelivr.net/npm/@mujoco/mujoco@4.1.0/mujoco.js";
import * as ort from "https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.1/dist/ort.wasm.bundle.min.mjs";
import * as core from "./sim_core.js";

ort.env.wasm.numThreads = 1;
ort.env.wasm.wasmPaths = "https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.1/dist/";

let mj = null, A = null;                 // MuJoCo module, assets
let vfs = null, policy = null;
const tileCache = new Map();
let pending = null, active = null;       // Sim objects
let running = false, paused = false, stopReq = null;
let cmd = [0, 0, 0];
let tickCount = 0;

const post = (m, tr) => self.postMessage(m, tr || []);
const fetchBuf = async (u) => { const r = await fetch(u); if (!r.ok) throw new Error(u + " " + r.status); return r.arrayBuffer(); };
const fetchJson = async (u) => { const r = await fetch(u); if (!r.ok) throw new Error(u + " " + r.status); return r.json(); };
const fetchText = async (u) => { const r = await fetch(u); if (!r.ok) throw new Error(u + " " + r.status); return r.text(); };

// common: robot (common/), env: terrain tiles (<env>/), pol: policy folder (policies/<name>/)
async function init(common, env, pol) {
  const [mod, robotXml, meta] = await Promise.all([loadMujoco(), fetchText(common + "robot.xml"), fetchJson(env + "tiles.json")]);
  mj = mod;
  vfs = new mj.MjVFS();
  const files = [...new Set([...robotXml.matchAll(/file="([^"]+)"/g)].map((x) => x[1]))];
  const bufs = await Promise.all(files.map((f) => fetchBuf(common + "meshes/" + f)));
  files.forEach((f, i) => vfs.addBuffer(f, new Uint8Array(bufs[i])));
  A = { base: env, robotXml, meta };
  await loadPolicyFiles(pol);
}

async function loadPolicyFiles(dir) {
  const [schema, enc, act] = await Promise.all([fetchJson(dir + "schema.json"), fetchBuf(dir + "depth_encoder.onnx"), fetchBuf(dir + "actor.onnx")]);
  A.schema = schema; A.enc = new Uint8Array(enc); A.act = new Uint8Array(act);
}

async function makePolicy(sim) {
  const p = await core.HitwPolicy.create(ort, A.enc, A.act, A.schema, sim.jnames, { executionProviders: ["wasm"] });
  const old = policy;
  policy = p;
  if (old) setTimeout(() => { old.enc.release(); old.act.release(); }, 1000);   // a tick may still be using it
}

async function tile(i, j) {
  const k = i + "," + j;
  if (!tileCache.has(k)) tileCache.set(k, core.parseTile(await fetchBuf(A.base + `tiles/t_${i}_${j}.bin`), A.meta.materials.length));
  return tileCache.get(k);
}

async function build(ci, cj, r) {
  const t0 = performance.now();
  const cells = core.windowCells(A.meta, ci, cj, r);
  const tiles = await Promise.all(cells.map(([i, j]) => tile(i, j)));
  const t1 = performance.now();
  const xml = core.windowXml(A.robotXml, tiles, A.meta, { timeconst: 0.005 });
  const m = mj.MjModel.from_xml_string(xml.phys, vfs);
  const mr = mj.MjModel.from_xml_string(xml.rays, vfs);
  if (pending) pending.dispose();
  pending = new core.Sim(mj, m, mr, A.schema);
  if (!policy) await makePolicy(pending);
  let nh = 0;
  for (let g = 0; g < m.ngeom; g++) if (m.geom_group[g] === core.G_HULL) nh++;
  return { hulls: nh, fetchMs: t1 - t0, buildMs: performance.now() - t1 };
}

function poseMsg(sim, depth) {
  const d = sim.d, st = sim.status();
  const xpos = Float64Array.from(d.xpos), xquat = Float64Array.from(d.xquat);
  const m = { t: "pose", xpos, xquat, st, cmd, tick: tickCount };
  const tr = [xpos.buffer, xquat.buffer];
  if (depth) { m.depth = depth; m.dh = policy.ch; m.dw = policy.cw; tr.push(depth.buffer); }
  return [m, tr];
}

async function loop() {
  const DT = core.DT_CTRL * 1000;
  let next = performance.now();
  let busy = 0, nb = 0;
  while (running) {
    if (stopReq) {
      running = false;
      const s = { sim: active.getState(), pol: policy.getState() };
      stopReq(s);
      stopReq = null;
      break;
    }
    if (!paused) {
      const a = performance.now();
      const depth = await active.tick(policy, cmd);
      busy += performance.now() - a; nb++;
      tickCount++;
      const [m, tr] = poseMsg(active, tickCount % 3 === 0 ? depth : null);
      if (nb === 50) { m.msTick = busy / nb; busy = 0; nb = 0; }
      post(m, tr);
    }
    next += DT;
    const wait = next - performance.now();
    if (wait < -250) next = performance.now();           // far behind: drop the debt rather than fast-forward
    await new Promise((res) => setTimeout(res, Math.max(0, wait)));
  }
}

self.onmessage = async (e) => {
  const msg = e.data;
  try {
    if (msg.t === "init") {
      await init(msg.common, msg.env, msg.policy);
      post({ t: "ready" });
    } else if (msg.t === "build") {
      const info = await build(msg.ci, msg.cj, msg.r ?? 1);
      post({ t: "built", id: msg.id, ci: msg.ci, cj: msg.cj, ...info });
    } else if (msg.t === "start") {
      if (!pending) throw new Error("start before build");
      if (active) active.dispose();
      active = pending; pending = null;
      if (msg.spawn) {
        const [x, y, yaw] = msg.spawn;
        if (!active.spawn(x, y, yaw, policy.qDefSim)) throw new Error("no ground at spawn");
        policy.reset();
      } else {
        active.setState(msg.state.sim);
        policy.setState(msg.state.pol);
      }
      if (msg.cmd) cmd = msg.cmd;
      paused = false;
      running = true;
      const [m, tr] = poseMsg(active, null);
      post(m, tr);
      post({ t: "started", id: msg.id });
      loop();
    } else if (msg.t === "stop") {
      if (!running) { post({ t: "state", id: msg.id, state: null }); return; }
      const s = await new Promise((res) => { stopReq = res; });
      post({ t: "state", id: msg.id, state: s });
    } else if (msg.t === "respawn") {               // reset inside the active window (no rebuild needed)
      const [x, y, yaw] = msg.spawn;
      if (active && active.spawn(x, y, yaw, policy.qDefSim)) policy.reset();
    } else if (msg.t === "policy") {               // switch policy; the active worker respawns the robot
      await loadPolicyFiles(msg.dir);
      const sim = active || pending;
      if (sim) await makePolicy(sim); else policy = null;
      if (active && msg.spawn) {
        const [x, y, yaw] = msg.spawn;
        if (active.spawn(x, y, yaw, policy.qDefSim)) policy.reset();
      }
      post({ t: "policyDone", id: msg.id });
    } else if (msg.t === "cmd") {
      cmd = msg.cmd;
    } else if (msg.t === "pause") {
      paused = !!msg.on;
    }
  } catch (err) {
    post({ t: "error", msg: String(err && err.message || err), stack: String(err && err.stack || "") });
  }
};
