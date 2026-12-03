// In-browser simulator core: the HitW depth policy (fine-tuned on physics) on the physics capture in MuJoCo WASM.
// A JavaScript port of rough_terrain_src/mujoco_sim2sim (sim2sim/policy.py, sim2sim/route.py, teleop.py); runs in a
// Web Worker (onnxruntime-web) and in Node (parity tests against the Python simulator). Plain ASCII only.
//
// Terrain: the whole-mesh convex decomposition (decompose_planar.py), compiled in windows around the robot from
// per-cell tiles (export_web.py): contact physics on the hulls, depth camera / ground probe on the original collider
// triangles, exactly as the Python benchmark port. The window XML is built here; MuJoCo recomputes each hull.

export const G_ROBOT = 0, G_HULL = 1, G_VIS = 2, G_RAY = 3;
const RAY_GROUPS = [0, 0, 0, 1, 0, 0];
export const DT_CTRL = 0.02;                 // policy period (50 Hz)
const SPAWN_HEIGHT = 0.8, SPAWN_CLEARANCE = 0.03;
const FEET = ["left_ankle_roll_link", "right_ankle_roll_link"];

// ------------------------------------------------------------------ small math (row-major 3x3, quats w x y z)
function quatToMat(q) {
  const [w, x, y, z] = q;
  return [1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w),
    2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w),
    2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)];
}
const matMul = (A, B) => {
  const C = new Array(9).fill(0);
  for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) for (let k = 0; k < 3; k++) C[3 * i + j] += A[3 * i + k] * B[3 * k + j];
  return C;
};
const matVec = (A, v) => [A[0] * v[0] + A[1] * v[1] + A[2] * v[2], A[3] * v[0] + A[4] * v[1] + A[5] * v[2], A[6] * v[0] + A[7] * v[1] + A[8] * v[2]];
const matTVec = (A, v) => [A[0] * v[0] + A[3] * v[1] + A[6] * v[2], A[1] * v[0] + A[4] * v[1] + A[7] * v[2], A[2] * v[0] + A[5] * v[1] + A[8] * v[2]];
function invert3(K) {
  const [a, b, c, d, e, f, g, h, i] = K;
  const A = e * i - f * h, B = -(d * i - f * g), C = d * h - e * g, det = a * A + b * B + c * C;
  return [A / det, -(b * i - c * h) / det, (b * f - c * e) / det, B / det, (a * i - c * g) / det, -(a * f - c * d) / det,
    C / det, -(a * h - b * g) / det, (a * e - b * d) / det];
}

// ------------------------------------------------------------------ tiles + window XML
export function parseTile(buf, nmat) {
  const dv = new DataView(buf);
  const magic = String.fromCharCode(dv.getUint8(0), dv.getUint8(1), dv.getUint8(2), dv.getUint8(3));
  if (magic !== "SST1" || dv.getUint32(4, true) !== nmat) throw new Error("bad tile");
  let o = 8;
  const mats = [];
  for (let k = 0; k < nmat; k++) {
    const nhull = dv.getUint32(o, true), nhv = dv.getUint32(o + 4, true), nrv = dv.getUint32(o + 8, true), nrt = dv.getUint32(o + 12, true);
    o += 16;
    const hullV = new Float32Array(buf, o, nhv * 3); o += nhv * 12;
    const hullOff = new Uint32Array(buf, o, nhull + 1); o += (nhull + 1) * 4;
    const rayV = new Float32Array(buf, o, nrv * 3); o += nrv * 12;
    const rayF = new Uint32Array(buf, o, nrt * 3); o += nrt * 12;
    mats.push({ nhull, hullV, hullOff, rayV, rayF });
  }
  return mats;
}

const f6 = (x) => String(Math.round(x * 1e6) / 1e6);   // 1e-6 m, as the Python export (%.6f)

// robotXml: static/sim/common/robot.xml; tiles: array of parseTile results; meta: tiles.json; opt: {timeconst}
// (the robot contact margin is set on the compiled model: Sim opt.margin). Returns two models' XML:
//   phys: robot + hull geoms (contacts); rays: robot + original triangles (depth camera, ground probe). Rays are cast
//   on a separate model because MuJoCo tests every geom per ray (27k hulls: 25 ms per depth frame instead of ~1 ms).
export function windowXml(robotXml, tiles, meta, opt = {}) {
  const tc = opt.timeconst ?? 0.005;
  const defs = [], assets = [], geoms = [], rassets = [], rgeoms = [];
  // rays: one mesh for all materials (rays do not need the material; a material with a single triangle in the window
  // would otherwise be a 3-vertex mesh, which MuJoCo rejects)
  const rv = [], rf = [];
  let base = 0;
  meta.materials.forEach((mat, k) => {
    defs.push(`<default class="hull_${mat.name}"><geom type="mesh" group="${G_HULL}" friction="${mat.mu} 0.005 0.0001" ` +
      `priority="1" condim="3" solref="${tc} 1"/></default>`);
    let nh = 0;
    for (const t of tiles) {
      const m = t[k];
      for (let h = 0; h < m.nhull; h++) {
        const a = m.hullOff[h] * 3, b = m.hullOff[h + 1] * 3, vs = new Array(b - a);
        for (let i = a; i < b; i++) vs[i - a] = f6(m.hullV[i]);
        assets.push(`<mesh name="h_${mat.name}_${nh}" vertex="${vs.join(" ")}"/>`);
        geoms.push(`<geom class="hull_${mat.name}" mesh="h_${mat.name}_${nh}"/>`);
        nh++;
      }
      for (let i = 0; i < m.rayV.length; i++) rv.push(f6(m.rayV[i]));
      for (let i = 0; i < m.rayF.length; i++) rf.push(m.rayF[i] + base);
      base += m.rayV.length / 3;
    }
  });
  if (rf.length) {
    rassets.push(`<mesh name="ray_terrain" inertia="shell" vertex="${rv.join(" ")}" face="${rf.join(" ")}"/>`);
    rgeoms.push(`<geom name="ray_terrain" type="mesh" mesh="ray_terrain" group="${G_RAY}" contype="0" conaffinity="0"/>`);
  }
  const build = (dfs, as, gs) => {
    let xml = robotXml;
    if (dfs.length) xml = /<default>/.test(xml) ? xml.replace("<default>", "<default>" + dfs.join("")) :
      xml.replace(/<asset>/, `<default>${dfs.join("")}</default>\n  <asset>`);
    xml = xml.replace("</asset>", as.join("\n") + "\n  </asset>");
    return xml.replace(/<worldbody>/, "<worldbody>\n" + gs.join("\n"));
  };
  return { phys: build(defs, assets, geoms), rays: build([], rassets, rgeoms) };
}

// tiles (i, j) of the window centred on cell (ci, cj): (2r+1)^2 cells
export function windowCells(meta, ci, cj, r = 1) {
  const have = new Set(meta.tiles.map((t) => t.i + "," + t.j));
  const out = [];
  for (let di = -r; di <= r; di++) for (let dj = -r; dj <= r; dj++) if (have.has(ci + di + "," + (cj + dj))) out.push([ci + di, cj + dj]);
  return out;
}
export const cellOf = (meta, x, y) => [Math.floor((x - meta.origin[0]) / meta.cell), Math.floor((y - meta.origin[1]) / meta.cell)];

// ------------------------------------------------------------------ policy (sim2sim/policy.py)
class History {
  constructor(n) { this.n = n; this.buf = null; }
  push(x) {
    if (!this.buf) this.buf = Array.from({ length: this.n }, () => Float32Array.from(x));
    else { this.buf.shift(); this.buf.push(Float32Array.from(x)); }
    return this.buf;
  }
}

export class HitwPolicy {
  // ort: onnxruntime module (web or node); enc / act: ONNX bytes; simJoints: hinge joint names in sim order
  static async create(ort, encBytes, actBytes, schema, simJoints, opts = {}) {
    const p = new HitwPolicy();
    p.ort = ort;
    p.enc = await ort.InferenceSession.create(encBytes, opts);
    p.act = await ort.InferenceSession.create(actBytes, opts);
    p.encIn = p.enc.inputNames[0]; p.actIn = p.act.inputNames[0];
    const a = schema.action;
    p.train = a.joint_names;
    p.s2t = p.train.map((n) => simJoints.indexOf(n));
    if (p.s2t.some((i) => i < 0)) throw new Error("joint name mismatch");
    p.t2s = new Array(p.train.length);
    p.s2t.forEach((s, t) => { p.t2s[s] = t; });
    const scale = a.scale[0], offset = a.offset[0];
    p.scaleSim = Float64Array.from(p.t2s.map((t) => scale[t]));
    p.qDefSim = Float64Array.from(p.t2s.map((t) => offset[t]));
    const terms = Object.keys(schema.obs_format.policy);
    const want = ["base_ang_vel", "projected_gravity", "velocity_commands", "joint_pos", "joint_vel", "actions", "depth_image"];
    if (terms.join() !== want.join()) throw new Error("unexpected obs terms " + terms);
    // depth pipeline
    const cam = schema.sensors.camera.cfg, pipe = cam.noise_pipeline;
    p.crop = pipe.crop_and_resize.crop_region;                       // t, b, l, r
    p.lo = pipe.depth_normalization.depth_range[0]; p.hi = pipe.depth_normalization.depth_range[1];
    p.out = pipe.depth_normalization.output_range;
    const ks = pipe.gaussian_blur.kernel_size, sg = pipe.gaussian_blur.sigma;
    const k1 = [];
    for (let i = 0; i < ks; i++) { const x = i - (ks - 1) / 2; k1.push(Math.exp(-0.5 * (x / sg) * (x / sg))); }
    const ksum = k1.reduce((s, v) => s + v, 0);
    p.k1 = k1.map((v) => v / ksum);
    let dp = schema.policy_terms.depth_image.params;
    if (schema.policy_terms.depth_image.func.endsWith("modality_dropout:dropout_obs")) dp = dp.func_params;
    p.histLen = Object.values(cam.data_histories)[0];
    p.skip = dp.history_skip_frames; p.nout = dp.num_output_frames;
    p.W = cam.pattern_cfg.width; p.H = cam.pattern_cfg.height;
    p.ch = p.H - p.crop[0] - p.crop[1]; p.cw = p.W - p.crop[2] - p.crop[3];
    p.reset();
    return p;
  }

  reset() {
    this.h = Array.from({ length: 6 }, () => new History(8));
    this.lastAction = new Float32Array(this.train.length);
    this.depthBuf = null;
    this.lastDepth = null;
  }

  // depthCrop: Float32Array [ch * cw] (distance to image plane, cropped) -> [nout, ch, cw] (torchvision blur, reflect)
  depthObs(depthCrop) {
    const h = this.ch, w = this.cw, k = this.k1, r = (k.length - 1) / 2;
    const refl = (i, n) => (i < 0 ? -i : i >= n ? 2 * n - 2 - i : i);
    const tmp = new Float32Array(h * w), x = new Float32Array(h * w);
    for (let i = 0; i < h; i++) for (let j = 0; j < w; j++) {
      let s = 0;
      for (let t = -r; t <= r; t++) s += k[t + r] * depthCrop[i * w + refl(j + t, w)];
      tmp[i * w + j] = s;
    }
    for (let i = 0; i < h; i++) for (let j = 0; j < w; j++) {
      let s = 0;
      for (let t = -r; t <= r; t++) s += k[t + r] * tmp[refl(i + t, h) * w + j];
      const c = Math.min(Math.max(s, this.lo), this.hi);
      x[i * w + j] = ((c - this.lo) / (this.hi - this.lo)) * (this.out[1] - this.out[0]) + this.out[0];
    }
    if (!this.depthBuf) this.depthBuf = Array.from({ length: this.histLen }, () => Float32Array.from(x));
    else { this.depthBuf.shift(); this.depthBuf.push(x); }
    const out = new Float32Array(this.nout * h * w);
    for (let i = 0; i < this.nout; i++) {
      const idx = this.histLen - 1 - this.skip * (this.nout - 1 - i);          // [1, 6, ..., 36], newest last
      out.set(this.depthBuf[idx], i * h * w);
    }
    this.lastDepth = x;
    return out;
  }

  async step(depthCrop, angVelB, gravB, cmd, qSim, dqSim) {
    const n = this.train.length, s2t = this.s2t;
    const qt = new Float32Array(n), dqt = new Float32Array(n);
    for (let t = 0; t < n; t++) { qt[t] = qSim[s2t[t]] - this.qDefSim[s2t[t]]; dqt[t] = dqSim[s2t[t]] * 0.05; }
    const parts = [this.h[0].push(angVelB.map((v) => v * 0.25)), this.h[1].push(gravB), this.h[2].push(cmd),
      this.h[3].push(qt), this.h[4].push(dqt), this.h[5].push(this.lastAction)];
    const o = new Float32Array(768);
    let off = 0;
    for (const hist of parts) for (const fr of hist) { o.set(fr, off); off += fr.length; }
    if (off !== 768) throw new Error("proprio size " + off);
    const img = this.depthObs(depthCrop);
    const T = this.ort.Tensor;
    const lat = (await this.enc.run({ [this.encIn]: new T("float32", img, [1, this.nout, this.ch, this.cw]) }))[this.enc.outputNames[0]].data;
    const inp = new Float32Array(768 + lat.length);
    inp.set(o); inp.set(lat, 768);
    const act = (await this.act.run({ [this.actIn]: new T("float32", inp, [1, inp.length]) }))[this.act.outputNames[0]].data;
    this.lastAction = Float32Array.from(act);
    const tgt = new Float64Array(n);
    for (let s = 0; s < n; s++) tgt[s] = act[this.t2s[s]] * this.scaleSim[s] + this.qDefSim[s];
    return tgt;
  }

  getState() {
    return { h: this.h.map((x) => x.buf && x.buf.map((f) => Array.from(f))), last: Array.from(this.lastAction),
      depth: this.depthBuf && this.depthBuf.map((f) => Array.from(f)) };
  }
  setState(s) {
    this.h.forEach((x, i) => { x.buf = s.h[i] && s.h[i].map((f) => Float32Array.from(f)); });
    this.lastAction = Float32Array.from(s.last);
    this.depthBuf = s.depth && s.depth.map((f) => Float32Array.from(f));
  }
}

// ------------------------------------------------------------------ simulator (one compiled window)
export class Sim {
  // model: phys XML compiled; rayModel: rays XML compiled (same robot, so the same qpos layout)
  constructor(mj, model, rayModel, schema, opt = {}) {
    this.mj = mj; this.m = model; this.d = new mj.MjData(model);
    this.mr = rayModel; this.dr = new mj.MjData(rayModel);
    if (rayModel.nq !== model.nq) throw new Error("ray model qpos layout differs");
    const m = model;
    this.dec = Math.round(DT_CTRL / m.opt.timestep);
    const HINGE = 3;
    this.jnames = []; this.qadr = []; this.vadr = [];
    for (let j = 0; j < m.njnt; j++) if (m.jnt_type[j] === HINGE) {
      this.jnames.push(m.jnt(j).name); this.qadr.push(m.jnt_qposadr[j]); this.vadr.push(m.jnt_dofadr[j]);
    }
    for (let a = 0; a < m.nu; a++) if (m.actuator(a).name !== this.jnames[a]) throw new Error("actuators must follow the hinge-joint order");
    this.torso = m.body("torso_link").id;
    this.soles = FEET.map((bn) => {
      const b = m.body(bn).id, pts = [], rad = [];
      for (let g = 0; g < m.ngeom; g++) if (m.geom_bodyid[g] === b && m.geom_type[g] === 2 && m.geom_group[g] === G_ROBOT) {
        pts.push([m.geom_pos[3 * g], m.geom_pos[3 * g + 1], m.geom_pos[3 * g + 2]]); rad.push(m.geom_size[3 * g]);
      }
      if (pts.length !== 4) throw new Error("expected 4 sole spheres on " + bn);
      return { b, pts, rad };
    });
    if (opt.margin) for (let g = 0; g < m.ngeom; g++) if (m.geom_group[g] === G_ROBOT) m.geom_margin[g] = opt.margin;
    // depth camera (route.DepthCamera): pinhole pattern, ray_alignment base, distance to image plane; cropped pixels only
    const cam = schema.sensors.camera.cfg, pat = cam.pattern_cfg;
    const W = pat.width, H = pat.height;
    const fx = W * pat.focal_length / pat.horizontal_aperture, fy = H * pat.focal_length / pat.vertical_aperture;
    const cx = pat.horizontal_aperture_offset * fx + W / 2, cy = pat.vertical_aperture_offset * fy + H / 2;
    const Ki = invert3([fx, 0, cx, 0, fy, cy, 0, 0, 1]);
    const [t, b, l, r] = cam.noise_pipeline.crop_and_resize.crop_region;
    this.dcam = [];
    for (let v = t; v < H - b; v++) for (let u = l; u < W - r; u++) {
      const pc = matVec(Ki, [u + 0.5, v + 0.5, 1]);
      const dx = pc[2], dy = -pc[0], dz = -pc[1], nrm = Math.hypot(dx, dy, dz);
      this.dcam.push([dx / nrm, dy / nrm, dz / nrm]);
    }
    this.nray = this.dcam.length;
    this.maxDist = cam.max_distance;
    this.offPos = cam.offset.pos;
    const [qx, qy, qz, qw] = cam.offset.rot;                                    // IsaacLab 3: (x, y, z, w)
    this.Roff = quatToMat([qw, qx, qy, qz]);
    this.rayGid = new mj.IntBuffer(this.nray);
    this.rayDist = new mj.DoubleBuffer(this.nray);
    this.gid1 = new mj.IntBuffer(1);
    this.time = 0;
  }

  dispose() {
    this.rayGid.delete(); this.rayDist.delete(); this.gid1.delete();
    this.d.delete(); this.m.delete(); this.dr.delete(); this.mr.delete();
  }

  // ray model follows the physics state (kinematics only)
  syncRays() {
    this.dr.qpos.set(this.d.qpos);
    this.mj.mj_kinematics(this.mr, this.dr);
  }

  below(x, y, zFrom) {
    const dist = this.mj.mj_ray(this.mr, this.dr, [x, y, zFrom], [0, 0, -1], RAY_GROUPS, true, -1, this.gid1, null);
    return dist >= 0 && dist < 200 ? zFrom - dist : NaN;
  }
  lowest(x, y, iters = 30) {
    let zFrom = 100, best = NaN;
    for (let i = 0; i < iters; i++) {
      const z = this.below(x, y, zFrom);
      if (!Number.isFinite(z)) break;
      best = z; zFrom = z - 0.005;
    }
    return best;
  }

  depthFrame() {
    this.syncRays();
    const d = this.dr, b = this.torso;
    const Rb = Array.from(d.xmat.subarray(9 * b, 9 * b + 9));
    const xp = d.xpos.subarray(3 * b, 3 * b + 3);
    const o = matVec(Rb, this.offPos);
    const p = [xp[0] + o[0], xp[1] + o[1], xp[2] + o[2]];
    const Rw = matMul(Rb, this.Roff);
    const vec = new Array(3 * this.nray);
    for (let i = 0; i < this.nray; i++) { const w = matVec(Rw, this.dcam[i]); vec[3 * i] = w[0]; vec[3 * i + 1] = w[1]; vec[3 * i + 2] = w[2]; }
    this.mj.mj_multiRay(this.mr, d, p, vec, RAY_GROUPS, true, -1, this.rayGid, this.rayDist, null, this.nray, 1000.0);
    const dist = this.rayDist.GetView(), out = new Float32Array(this.nray);
    for (let i = 0; i < this.nray; i++) {
      const dep = dist[i] >= 0 ? dist[i] * this.dcam[i][0] : this.maxDist;
      out[i] = dep > this.maxDist ? this.maxDist : dep;
    }
    return out;
  }

  // spawn standing at the default pose, soles SPAWN_CLEARANCE above the ground under them (teleop.App.spawn)
  spawn(x, y, yaw, qDef) {
    const mj = this.mj, m = this.m, d = this.d;
    mj.mj_resetData(m, d);
    mj.mj_forward(m, d);
    this.syncRays();
    const g = this.lowest(x, y);
    if (!Number.isFinite(g)) return false;
    const write = (z) => {
      mj.mj_resetData(m, d);
      d.qpos.set([x, y, z, Math.cos(yaw / 2), 0, 0, Math.sin(yaw / 2)], 0);
      this.qadr.forEach((a, i) => { d.qpos[a] = qDef[i]; });
      d.ctrl.set(qDef);
      mj.mj_forward(m, d);
    };
    let z = g + SPAWN_HEIGHT + 0.3;
    write(z);
    let clear = Infinity;
    for (const s of this.soles) {
      const R = Array.from(d.xmat.subarray(9 * s.b, 9 * s.b + 9)), xp = d.xpos.subarray(3 * s.b, 3 * s.b + 3);
      s.pts.forEach((pt, i) => {
        const w = matVec(R, pt);
        const wx = xp[0] + w[0], wy = xp[1] + w[1], wz = xp[2] + w[2];
        clear = Math.min(clear, (wz - s.rad[i]) - this.below(wx, wy, xp[2]));
      });
    }
    write(z - (clear - SPAWN_CLEARANCE));
    this.time = 0;
    return true;
  }

  // one 50 Hz tick: depth -> policy -> PD targets -> dec physics steps
  async tick(policy, cmd) {
    const mj = this.mj, m = this.m, d = this.d;
    const q = d.qpos, R = quatToMat([q[3], q[4], q[5], q[6]]);
    const wb = [d.qvel[3], d.qvel[4], d.qvel[5]];
    const gb = matTVec(R, [0, 0, -1]);
    const qs = this.qadr.map((a) => q[a]), dqs = this.vadr.map((a) => d.qvel[a]);
    const depth = this.depthFrame();
    const tgt = await policy.step(depth, wb, gb, cmd, qs, dqs);
    d.ctrl.set(tgt);
    for (let i = 0; i < this.dec; i++) mj.mj_step(m, d);
    this.time += DT_CTRL;
    return depth;
  }

  status() {
    const d = this.d, q = d.qpos;
    const [qw, qx, qy, qz] = [q[3], q[4], q[5], q[6]];
    const R = quatToMat([qw, qx, qy, qz]);
    const vb = matTVec(R, [d.qvel[0], d.qvel[1], d.qvel[2]]);
    const roll = Math.atan2(2 * (qw * qx + qy * qz), 1 - 2 * (qx * qx + qy * qy));
    const pitch = Math.asin(Math.max(-1, Math.min(1, 2 * (qw * qy - qz * qx))));
    const yaw = Math.atan2(2 * (qw * qz + qx * qy), 1 - 2 * (qy * qy + qz * qz));
    this.syncRays();
    const gz = this.below(q[0], q[1], q[2] + 0.3);
    const zRel = Number.isFinite(gz) ? q[2] - gz : NaN;
    return { pos: [q[0], q[1], q[2]], yaw, vbx: vb[0], tilt: Math.max(Math.abs(roll), Math.abs(pitch)), zRel,
      fallen: zRel < 0.4 || Math.max(Math.abs(roll), Math.abs(pitch)) > 1.0, t: this.time };
  }

  getState() {
    const d = this.d;
    return { qpos: Array.from(d.qpos), qvel: Array.from(d.qvel), act: Array.from(d.act), ctrl: Array.from(d.ctrl),
      warm: Array.from(d.qacc_warmstart), time: d.time, t: this.time };
  }
  setState(s) {
    const d = this.d;
    d.qpos.set(s.qpos); d.qvel.set(s.qvel); if (s.act.length) d.act.set(s.act); d.ctrl.set(s.ctrl);
    d.qacc_warmstart.set(s.warm); d.time = s.time; this.time = s.t;
    this.mj.mj_forward(this.m, d);
  }
}
