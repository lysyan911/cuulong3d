// Round 4B — Urban Riverbanks & Canal Embankments (Kè) across An Giang's 3 cities and 23 towns.
// Speed Pass: merges continuous mitered ribbons + all 3D furniture in each 512 m cell into ONE single
// BufferGeometry draw call per LOD (near / far, 1 shared material, zero shadow-map passes on small railings/lamps),
// cutting 30-50 draws + ~40 shadow draws down to 2-4 draws total while preserving full Ref 1 & Ref 2 fidelity!
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { RIVERSIDE_FRONTS } from './riverside-fronts.js';
import { cloudUniforms, patchCloudShadow } from './render/atmosphere.js';
import { warm, applyShadowFlags } from './render/warmup.js';
import { queueTextureUploads, queueCpuJob, fetchBuffer } from './render/prepare.js';

const CELL = 512;
const NEAR_R = 260;
const FAR_R = 620;
const MAX_CACHE = 16;
const BRIDGE_BIT = 1;
const SUPPRESS_GRID = 64;

const UV = {
  ke_wall:    [0.008, 0.008, 0.242, 0.242],
  revetment:  [0.258, 0.008, 0.492, 0.242],
  brick_walk: [0.508, 0.008, 0.742, 0.242],
  parapet:    [0.758, 0.008, 0.992, 0.242],
  coping:     [0.008, 0.258, 0.242, 0.492],
  grass:      [0.258, 0.508, 0.492, 0.742],
};

const FAR_KEEP = new Set([
  'ke_railing_4m', 'shrub_bed', 'lamp_multi_globe', 'lamp_double_globe', 'parapet_planter', 'river_young_tree',
]);

function distSegSq(px, py, ax, ay, bx, by) {
  const dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy;
  let t = l2 > 1e-6 ? ((px - ax) * dx + (py - ay) * dy) / l2 : 0;
  if (t < 0) t = 0; else if (t > 1) t = 1;
  const ex = px - (ax + dx * t), ey = py - (ay + dy * t);
  return ex * ex + ey * ey;
}

function hash01(n) {
  let x = (n | 0) ^ 0x9e3779b9;
  x = Math.imul(x ^ (x >>> 16), 0x85ebca6b);
  x = Math.imul(x ^ (x >>> 13), 0xc2b2ae35);
  return ((x ^ (x >>> 16)) >>> 0) / 4294967296;
}

function normalizeGeo(raw) {
  const g = raw.index ? raw.toNonIndexed() : raw.clone();
  for (const k of Object.keys(g.attributes)) {
    if (k !== 'position' && k !== 'normal' && k !== 'uv') g.deleteAttribute(k);
  }
  if (!g.attributes.normal) g.computeVertexNormals();
  return g;
}

class RibbonBuilder {
  constructor() {
    this.pos = [];
    this.uv = [];
  }
  quad(p0, p1, p2, p3, cell) {
    const [u0, v0, u1, v1] = UV[cell];
    // Two non-indexed triangles (p0, p2, p1) & (p0, p3, p2) matching normalizeGeo()
    this.pos.push(
      p0[0], p0[1], p0[2], p2[0], p2[1], p2[2], p1[0], p1[1], p1[2],
      p0[0], p0[1], p0[2], p3[0], p3[1], p3[2], p2[0], p2[1], p2[2],
    );
    this.uv.push(
      u0, v0, u1, v1, u1, v0,
      u0, v0, u0, v1, u1, v1,
    );
  }
  tiledQuad(p0, p1, p2, p3, cell, nw = 1) {
    if (nw <= 1) { this.quad(p0, p1, p2, p3, cell); return; }
    const lerp3 = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
    for (let i = 0; i < nw; i++) {
      const t0 = i / nw, t1 = (i + 1) / nw;
      this.quad(lerp3(p0, p3, t0), lerp3(p1, p2, t0), lerp3(p1, p2, t1), lerp3(p0, p3, t1), cell);
    }
  }
  toGeometry() {
    if (!this.pos.length) return null;
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(this.pos, 3));
    g.setAttribute('uv', new THREE.Float32BufferAttribute(this.uv, 2));
    g.computeVertexNormals();
    return g;
  }
}

export class UrbanBanksLayer {
  constructor(meta, terrain, roads3d, { mobile = false, dataUrl = 'data/', modelsUrl = 'models/urban-banks/', mekongPlaces = null, grass = null } = {}) {
    this.meta = meta;
    this.terrain = terrain;
    this.roads3d = roads3d;
    this.mekongPlaces = mekongPlaces;
    this.grass = grass;
    this.enabled = !mobile;
    this.dataUrl = dataUrl;
    this.modelsUrl = modelsUrl;
    this.ready = false;
    this.dead = false;

    this.group = new THREE.Group();
    this.group.name = 'urban-banks';
    this.group.matrixAutoUpdate = false;

    this.modelsNear = new Map();
    this.modelsFar = new Map();
    this.material = null;
    this.runs = [];
    this.cellIndex = new Map();
    this.builtCells = new Map();
    this.pendingCells = new Set();
    this.suppressGrid = new Map();
    this.tick = 0;

    this._m = new THREE.Matrix4();
    this._q = new THREE.Quaternion();
    this._p = new THREE.Vector3();
    this._s = new THREE.Vector3();
    this._up = new THREE.Vector3(0, 1, 0);
    this._frustum = new THREE.Frustum();
    this._vp = new THREE.Matrix4();
    this._lastCam = new THREE.Vector3(Infinity, Infinity, Infinity);
    this._lastDir = new THREE.Vector3();
    this._dir = new THREE.Vector3();
    this.stats = { cells: 0, builtCells: 0, draws: 0, triangles: 0, runs: 0 };

    // Wider exclusion around Round 3 riverside-fronts so Long Xuyên / Châu Đốc / Tân Châu have ZERO double railings
    this._r3Segs = [];
    this._r3Pts = [];
    for (const F of RIVERSIDE_FRONTS) {
      for (const r of F.runs || []) {
        for (let i = 0; i < r.pts.length - 1; i++) {
          this._r3Segs.push([r.pts[i][0], r.pts[i][1], r.pts[i + 1][0], r.pts[i + 1][1]]);
        }
      }
      for (const m of F.monuments || []) this._r3Pts.push([m.x, m.y, 44]);
    }
    this._r3Pts.push([7297, 25623, 44]); // Tân Châu ferry boat + bow ramp
  }

  _overlapsR3(x, north) {
    for (let i = 0; i < this._r3Pts.length; i++) {
      const p = this._r3Pts[i];
      const dx = x - p[0], dy = north - p[1];
      if (dx * dx + dy * dy < p[2] * p[2]) return true;
    }
    for (let i = 0; i < this._r3Segs.length; i++) {
      const s = this._r3Segs[i];
      if (distSegSq(x, north, s[0], s[1], s[2], s[3]) < 52 * 52) return true;
    }
    return false;
  }

  suppressesBank(x, north) {
    if (!this.suppressGrid.size) return false;
    const gx = Math.floor(x / SUPPRESS_GRID), gn = Math.floor(north / SUPPRESS_GRID);
    const lim2 = 28 * 28;
    for (let dx = -1; dx <= 1; dx++) {
      for (let dn = -1; dn <= 1; dn++) {
        const list = this.suppressGrid.get(`${gx + dx}_${gn + dn}`);
        if (!list) continue;
        for (let i = 0; i < list.length; i++) {
          const px = x - list[i][0], pn = north - list[i][1];
          if (px * px + pn * pn < lim2) return true;
        }
      }
    }
    return false;
  }

  async load(priority = 0) {
    if (!this.enabled || this.dead) return;
    const [data, nearBuf, farBuf] = await Promise.all([
      fetch(this.dataUrl + 'urban-banks.json').then((r) => { if (!r.ok) throw Error('urban-banks.json missing'); return r.json(); }),
      fetchBuffer(this.modelsUrl + 'urban-banks-near.glb', priority),
      fetchBuffer(this.modelsUrl + 'urban-banks-far.glb', priority),
    ]);
    if (this.dead) return;

    const loader = new GLTFLoader();
    const parseGlb = (buf) => queueCpuJob(
      () => new Promise((res, rej) => loader.parse(buf, this.modelsUrl, res, rej)),
      priority, { heavy: true },
    );
    const [nearGltf, farGltf] = await Promise.all([parseGlb(nearBuf), parseGlb(farBuf)]);
    if (this.dead) return;

    let sharedMat = null;
    const collect = (scene, targetMap) => {
      scene.traverse((o) => {
        if (!o.isMesh) return;
        if (!sharedMat) sharedMat = o.material;
        const g = normalizeGeo(o.geometry);
        targetMap.set(o.name, { geometry: g, triangles: g.attributes.position.count / 3 });
      });
    };
    collect(nearGltf.scene, this.modelsNear);
    collect(farGltf.scene, this.modelsFar);
    if (!sharedMat || !this.modelsNear.size) throw Error('urban-banks GLB empty');

    sharedMat.side = THREE.DoubleSide;
    sharedMat.roughness = 0.80;
    sharedMat.metalness = 0.08;
    sharedMat.onBeforeCompile = (sh) => patchCloudShadow(sh, cloudUniforms());
    sharedMat.customProgramCacheKey = () => 'cuulong-cloud-std-v1';
    this.material = sharedMat;

    const texs = [sharedMat.map, sharedMat.normalMap].filter(Boolean);
    for (const t of texs) t.anisotropy = 2;
    if (texs.length) await queueTextureUploads(texs, Math.max(1, priority));

    const first = this.modelsNear.values().next().value;
    if (first) {
      const probe = new THREE.Mesh(first.geometry, this.material);
      probe.userData.noShadow = true;
      await warm(probe, { batchSize: 1, priority });
    }

    this.runs = data.runs || [];
    this.stats.runs = this.runs.length;
    for (let ri = 0; ri < this.runs.length; ri++) {
      const run = this.runs[ri];
      const pts = run.points;
      if (!pts || pts.length < 2) continue;
      let curKey = null, i0 = 0;
      const flush = (key, a, b) => {
        if (!key || b - a < 1) return;
        let cell = this.cellIndex.get(key);
        if (!cell) {
          const [cx, cn] = key.split('_').map(Number);
          cell = { key, cx, cn, box: new THREE.Box3(), slices: [] };
          this.cellIndex.set(key, cell);
        }
        cell.slices.push({ run, runIdx: ri, i0: a, i1: b });
        for (let k = a; k <= b; k++) {
          const p = pts[k];
          cell.box.expandByPoint(new THREE.Vector3(p[0], p[2] * this.meta.vert_exag, -p[1]));
        }
      };
      for (let i = 0; i < pts.length; i++) {
        const p = pts[i];
        if (p[4] >= 2.5 && i % 2 === 0) {
          const sk = `${Math.floor(p[0] / SUPPRESS_GRID)}_${Math.floor(p[1] / SUPPRESS_GRID)}`;
          let arr = this.suppressGrid.get(sk);
          if (!arr) { arr = []; this.suppressGrid.set(sk, arr); }
          arr.push([p[0], p[1]]);
        }
        const key = `${Math.floor(p[0] / CELL)}_${Math.floor(p[1] / CELL)}`;
        if (key !== curKey) {
          if (curKey !== null) flush(curKey, i0, i);
          curKey = key;
          i0 = Math.max(0, i - 1);
        }
      }
      if (curKey !== null) flush(curKey, i0, pts.length - 1);
    }
    for (const c of this.cellIndex.values()) {
      c.box.expandByScalar(24);
      c.box.min.y -= 6;
      c.box.max.y += 10;
    }

    if (this.mekongPlaces) this.mekongPlaces.setBankSuppressor((x, n) => this.suppressesBank(x, n));
    if (this.grass) this.grass.setBankSuppressor((x, n) => this.suppressesBank(x, n));
    if (!this.dead) this.ready = true;
  }

  _snapStation(x, north, wnx, wnn, waterShift) {
    const surf = this.terrain.surface;
    if (!surf) return { x, north };
    let edgeT = null;
    let prevW = surf.waterAt(x - wnx * 18, north - wnn * 18);
    for (let t = -16.5; t <= 18; t += 1.5) {
      const w = surf.waterAt(x + wnx * t, north + wnn * t);
      if (prevW < 0.50 && w >= 0.50) { edgeT = t - 0.75; break; }
      prevW = w;
    }
    if (edgeT === null) return { x, north };
    const shift = THREE.MathUtils.clamp(edgeT + waterShift, -14, 15);
    return { x: x + wnx * shift, north: north + wnn * shift };
  }

  _collectBridgeSegs(cx, cn) {
    const segs = [];
    if (!this.roads3d?.tiles) return segs;
    const midX = (cx + 0.5) * CELL, midN = (cn + 0.5) * CELL;
    for (const T of this.roads3d.tiles) {
      if (Math.abs(T.cx - midX) > 2200 || Math.abs(-T.cz - midN) > 2200) continue;
      const D = T.data;
      for (let c = T.first; c < T.first + T.count; c++) {
        if (!(D.flags[c] & BRIDGE_BIT)) continue;
        const np = D.npts[c], s0 = D.starts[c], hw = Math.max(4, D.width[c] / 8);
        for (let i = 0; i < np - 1; i++) {
          const ax = D.cx + D.xy[(s0 + i) * 2] * 0.5, ay = D.cy + D.xy[(s0 + i) * 2 + 1] * 0.5;
          const bx = D.cx + D.xy[(s0 + i + 1) * 2] * 0.5, by = D.cy + D.xy[(s0 + i + 1) * 2 + 1] * 0.5;
          if (Math.abs(ax - midX) > CELL + 80 && Math.abs(bx - midX) > CELL + 80) continue;
          if (Math.abs(ay - midN) > CELL + 80 && Math.abs(by - midN) > CELL + 80) continue;
          segs.push([ax, ay, bx, by, hw + 6]);
        }
      }
    }
    return segs;
  }

  _buildCell(cell) {
    const ex = this.meta.vert_exag;
    const surf = this.terrain.surface;
    const bridges = this._collectBridgeSegs(cell.cx, cell.cn);
    const nearBridge = (x, n) => {
      for (let i = 0; i < bridges.length; i++) {
        const b = bridges[i];
        if (distSegSq(x, n, b[0], b[1], b[2], b[3]) < b[4] * b[4]) return true;
      }
      return false;
    };

    const ribbon = new RibbonBuilder();
    const nearParts = [];
    const farParts = [];
    const push = (name, x, y, z, rotY, sx = 1, sy = 1, sz = 1) => {
      const mn = this.modelsNear.get(name);
      if (!mn) return;
      this._p.set(x, y, z);
      this._q.setFromAxisAngle(this._up, rotY);
      this._s.set(sx, sy, sz);
      this._m.compose(this._p, this._q, this._s);
      const gn = mn.geometry.clone();
      gn.applyMatrix4(this._m);
      nearParts.push(gn);
      if (FAR_KEEP.has(name)) {
        const mf = this.modelsFar.get(name) || mn;
        const gf = mf.geometry.clone();
        gf.applyMatrix4(this._m);
        farParts.push(gf);
      }
    };

    for (const slice of cell.slices) {
      const { run, runIdx, i0, i1 } = slice;
      const pts = run.points;
      const style = run.style || 'canal-promenade';
      const isRiver = style === 'river-road' || style === 'river-promenade';
      const isProm = style === 'canal-promenade' || style === 'river-promenade';
      const maxPush = Math.min(2.6, Math.max(1.0, (run.water_width_m || 24) * 0.12));
      const waterShift = isRiver ? 0.8 : maxPush;
      const roadDist = Number.isFinite(run.road_distance_m) ? run.road_distance_m : 30;

      const nPts = i1 - i0 + 1;
      const st = new Array(nPts);
      for (let k = 0; k < nPts; k++) {
        const p = pts[i0 + k];
        const room = p[4];
        const wnx = p[5], wnn = p[6];
        const active = room >= 2.5 && !this._overlapsR3(p[0], p[1]) && !nearBridge(p[0], p[1]);
        const sn = active ? this._snapStation(p[0], p[1], wnx, wnn, waterShift) : { x: p[0], north: p[1] };
        const waterY = surf ? surf.waterHeight(sn.x + wnx * 4.5, sn.north + wnn * 4.5) : p[3] * ex;
        const g1 = this.terrain.heightAt(sn.x - wnx * 3.5, sn.north - wnn * 3.5) * ex;
        const g2 = this.terrain.heightAt(sn.x - wnx * 5.5, sn.north - wnn * 5.5) * ex;
        const bankAbove = this.terrain.bankAbove ? this.terrain.bankAbove(sn.x - wnx * 3.5, sn.north - wnn * 3.5) * ex : 1.55 * ex;
        const crestY = Math.max(g1, g2 - 0.15, waterY + Math.max(bankAbove + 0.12, (isRiver ? 1.85 : 1.60) * ex)) + 0.14;
        const walkW = isProm
          ? THREE.MathUtils.clamp(Math.min(room - 0.8, roadDist - 2.2) + (isRiver ? 0 : waterShift * 0.65), 3.2, isRiver ? 6.2 : 8.2)
          : (isRiver ? THREE.MathUtils.clamp(Math.min(room - 0.8, roadDist < 45 ? roadDist - 2.5 : 8.0), 3.6, 18.0) : Math.max(2.8, waterShift + 1.0));
        const gBack = this.terrain.heightAt(sn.x - wnx * walkW, sn.north - wnn * walkW) * ex;
        const backY = Math.max(crestY - 0.18, gBack + 0.18);
        st[k] = { x: sn.x, n: sn.north, y: crestY, backY, walkW, waterY, room, wnx, wnn, active, idx: i0 + k, mx: wnx, mn: wnn };
      }

      for (let pass = 0; pass < 2; pass++) {
        const nx = new Float64Array(nPts), nn = new Float64Array(nPts), ny = new Float64Array(nPts), nby = new Float64Array(nPts);
        for (let k = 0; k < nPts; k++) {
          if (k > 0 && k < nPts - 1 && st[k].active && st[k - 1].active && st[k + 1].active) {
            nx[k] = 0.25 * st[k - 1].x + 0.5 * st[k].x + 0.25 * st[k + 1].x;
            nn[k] = 0.25 * st[k - 1].n + 0.5 * st[k].n + 0.25 * st[k + 1].n;
            ny[k] = 0.25 * st[k - 1].y + 0.5 * st[k].y + 0.25 * st[k + 1].y;
            nby[k] = 0.25 * st[k - 1].backY + 0.5 * st[k].backY + 0.25 * st[k + 1].backY;
          } else {
            nx[k] = st[k].x; nn[k] = st[k].n; ny[k] = st[k].y; nby[k] = st[k].backY;
          }
        }
        for (let k = 0; k < nPts; k++) { st[k].x = nx[k]; st[k].n = nn[k]; st[k].y = ny[k]; st[k].backY = nby[k]; }
      }

      for (let k = 0; k < nPts; k++) {
        const prev = k > 0 && st[k - 1].active ? st[k - 1] : st[k];
        const next = k < nPts - 1 && st[k + 1].active ? st[k + 1] : st[k];
        const tx = next.x - prev.x, tn = next.n - prev.n;
        const L = Math.hypot(tx, tn);
        if (L > 0.2) {
          let mx = -tn / L, mn = tx / L;
          if (mx * st[k].wnx + mn * st[k].wnn < 0) { mx = -mx; mn = -mn; }
          st[k].mx = mx; st[k].mn = mn;
        }
      }

      for (let k = 0; k < nPts - 1; k++) {
        const a = st[k], b = st[k + 1];
        if (!a.active || !b.active) continue;
        const dx = b.x - a.x, dn = b.n - a.n;
        const segLen = Math.hypot(dx, dn);
        if (segLen < 0.8 || segLen > 14.0) continue;

        const midX = 0.5 * (a.x + b.x), midN = 0.5 * (a.n + b.n);
        const midY = 0.5 * (a.y + b.y), waterY = 0.5 * (a.waterY + b.waterY);
        const room = Math.min(a.room, b.room);

        let nx = -dn / segLen, nn = dx / segLen;
        if (nx * (a.wnx + b.wnx) + nn * (a.wnn + b.wnn) < 0) { nx = -nx; nn = -nn; }
        const rotY = Math.atan2(nx, -nn);
        const sx = (segLen / 4.0) * 1.02;
        const gi = a.idx;

        const isStepSlot = (gi % 46 === 18) && (gi > 4) && (gi < pts.length - 5);
        const isPierSlot = (gi % 68 === 44) && (gi > 6) && (gi < pts.length - 7) && (run.water_width_m >= 28);

        const ptA = (d, dy) => [a.x + a.mx * d, a.y + dy, -(a.n + a.mn * d)];
        const ptB = (d, dy) => [b.x + b.mx * d, b.y + dy, -(b.n + b.mn * d)];

        if (isRiver) {
          const toeY_a = a.waterY - 1.8, toeY_b = b.waterY - 1.8;
          ribbon.quad(ptA(0.0, 0.04), ptB(0.0, 0.04), [b.x + b.mx * 6.4, toeY_b, -(b.n + b.mn * 6.4)], [a.x + a.mx * 6.4, toeY_a, -(a.n + a.mn * 6.4)], 'revetment');
          ribbon.quad(ptA(0.0, 0.04), ptB(0.0, 0.04), ptB(-0.75, 0.04), ptA(-0.75, 0.04), 'coping');

          if (!isStepSlot) {
            ribbon.quad(ptA(-0.12, 0.92), ptB(-0.12, 0.92), ptB(-0.12, 0.0), ptA(-0.12, 0.0), 'parapet');
            ribbon.quad(ptB(-0.46, 0.92), ptA(-0.46, 0.92), ptA(-0.46, 0.0), ptB(-0.46, 0.0), 'parapet');
            ribbon.quad(ptA(-0.08, 0.94), ptB(-0.08, 0.94), ptB(-0.50, 0.94), ptA(-0.50, 0.94), 'parapet');
          } else {
            push('water_steps', midX, midY, -midN, rotY);
          }
          if (isPierSlot) push('boat_landing', midX + nx * 5.0, waterY + 0.65, -(midN + nn * 5.0), rotY);

          if (isProm) {
            const wA = Math.min(a.walkW, 5.2), wB = Math.min(b.walkW, 5.2);
            const pA0 = ptA(-0.46, 0.06), pB0 = ptB(-0.46, 0.06);
            const pA1 = [a.x - a.mx * (0.46 + wA), a.backY, -(a.n - a.mn * (0.46 + wA))];
            const pB1 = [b.x - b.mx * (0.46 + wB), b.backY, -(b.n - b.mn * (0.46 + wB))];
            ribbon.tiledQuad(pA0, pB0, pB1, pA1, 'brick_walk', Math.max(1, Math.round(wA / 2.2)));
            const gA1 = [a.x - a.mx * (2.6 + wA), a.backY - 0.04, -(a.n - a.mn * (2.6 + wA))];
            const gB1 = [b.x - b.mx * (2.6 + wB), b.backY - 0.04, -(b.n - b.mn * (2.6 + wB))];
            ribbon.quad(pA1, pB1, gB1, gA1, 'grass');
            ribbon.quad(gA1, gB1, [gB1[0], gB1[1] - 0.85, gB1[2]], [gA1[0], gA1[1] - 0.85, gA1[2]], 'grass');
          } else {
            const pA0 = ptA(-0.46, 0.06), pB0 = ptB(-0.46, 0.06);
            const pA1 = [a.x - a.mx * (0.46 + a.walkW), a.backY, -(a.n - a.mn * (0.46 + a.walkW))];
            const pB1 = [b.x - b.mx * (0.46 + b.walkW), b.backY, -(b.n - b.mn * (0.46 + b.walkW))];
            ribbon.quad(pA0, pB0, pB1, pA1, 'grass');
            ribbon.quad(pA1, pB1, [pB1[0], pB1[1] - 0.85, pB1[2]], [pA1[0], pA1[1] - 0.85, pA1[2]], 'grass');
          }

          if (gi % 6 === 2 && !isStepSlot) push('lamp_double_globe', midX - nx * 0.28, midY + 0.04, -(midN - nn * 0.28), rotY);
          else if (gi % 4 === 0 && !isStepSlot) push('parapet_planter', midX, midY, -midN, rotY);

          // Owner Ref 2: Grass verge with neat young shade trees between parapet & riverside road (where road_distance_m < 45)
          if (roadDist < 45 && gi % 5 === 1) {
            const avgW = 0.5 * (a.walkW + b.walkW);
            const treeOff = isProm ? (Math.min(avgW, 5.2) + 1.45) : Math.min(avgW * 0.55 + 0.6, 4.8);
            const ty = 0.5 * (midY + 0.5 * (a.backY + b.backY));
            const sc = 0.86 + hash01(runIdx * 421 + gi * 19) * 0.28;
            push('river_young_tree', midX - nx * treeOff, ty + 0.02, -(midN - nn * treeOff), rotY + gi * 0.7, sc, sc, sc);
          }

          if (isProm && gi % 9 === 5) {
            const by = 0.5 * (a.y + a.backY);
            push('park_bench', midX - nx * 2.5, by + 0.04, -(midN - nn * 2.5), rotY);
          }
          if (isProm && room >= 6.0 && gi % 11 === 8) {
            const by = 0.5 * (a.y + a.backY);
            push('shrub_bed', midX - nx * 3.8, by + 0.04, -(midN - nn * 3.8), rotY);
          }
        } else {
          const botY_a = a.waterY - 2.2, botY_b = b.waterY - 2.2;
          ribbon.quad(ptA(0.0, 0.06), ptB(0.0, 0.06), [b.x, botY_b, -b.n], [a.x, botY_a, -a.n], 'ke_wall');
          ribbon.quad(ptA(0.08, 0.14), ptB(0.08, 0.14), ptB(0.08, -0.14), ptA(0.08, -0.14), 'coping');
          ribbon.quad(ptA(0.08, 0.14), ptB(0.08, 0.14), ptB(-0.56, 0.14), ptA(-0.56, 0.14), 'coping');

          if (!isStepSlot) push('ke_railing_4m', midX, midY, -midN, rotY, sx, 1, 1);
          else push('water_steps', midX, midY, -midN, rotY);

          if ((k === 0 && a.idx > 0 && pts[a.idx - 1][4] < 2.5) || (k > 0 && !st[k - 1].active)) {
            push('ke_end_cap', a.x, a.y, -a.n, rotY);
          }
          if ((k === nPts - 2 && b.idx < pts.length - 1 && pts[b.idx + 1][4] < 2.5) || (k + 2 < nPts && !st[k + 2].active)) {
            push('ke_end_cap', b.x, b.y, -b.n, rotY);
          }
          if (isPierSlot) push('boat_landing', midX, waterY + 0.65, -midN, rotY);
          if (gi % 24 === 11 && !isStepSlot) push('drain_outfall', midX, midY, -midN, rotY);

          const pA0 = ptA(-0.56, 0.12), pB0 = ptB(-0.56, 0.12);
          const pA1 = [a.x - a.mx * (0.56 + a.walkW), a.backY, -(a.n - a.mn * (0.56 + a.walkW))];
          const pB1 = [b.x - b.mx * (0.56 + b.walkW), b.backY, -(b.n - b.mn * (0.56 + b.walkW))];
          if (isProm) {
            ribbon.tiledQuad(pA0, pB0, pB1, pA1, 'brick_walk', Math.max(1, Math.round(a.walkW / 2.4)));
            ribbon.quad(pA1, pB1, [pB1[0], pB1[1] - 0.85, pB1[2]], [pA1[0], pA1[1] - 0.85, pA1[2]], 'coping');

            const avgWalk = 0.5 * (a.walkW + b.walkW);
            const lerpY = (off) => {
              const t = THREE.MathUtils.clamp((off - 0.56) / Math.max(1, avgWalk), 0, 1);
              return midY * (1 - t) + 0.5 * (a.backY + b.backY) * t;
            };
            if (avgWalk >= 4.0 && gi % 6 === 3) {
              const shrubOff = 0.56 + Math.min(avgWalk - 1.25, 2.65);
              push('shrub_bed', midX - nx * shrubOff, lerpY(shrubOff) + 0.02, -(midN - nn * shrubOff), rotY);
            }
            if (avgWalk >= 3.4 && gi % 9 === 7) {
              const benchOff = 0.56 + Math.min(avgWalk - 0.9, 1.55);
              push('park_bench', midX - nx * benchOff, lerpY(benchOff) + 0.02, -(midN - nn * benchOff), rotY);
            }
            if (gi % 6 === 0 && !isStepSlot) {
              const lampOff = avgWalk >= 4.0 ? 0.56 + Math.min(avgWalk - 0.8, 2.65) : 0.92;
              push('lamp_multi_globe', midX - nx * lampOff, lerpY(lampOff) + 0.02, -(midN - nn * lampOff), rotY);
            }
          } else {
            ribbon.quad(pA0, pB0, pB1, pA1, 'coping');
            ribbon.quad(pA1, pB1, [pB1[0], pB1[1] - 0.85, pB1[2]], [pA1[0], pA1[1] - 0.85, pA1[2]], 'coping');
            if (gi % 6 === 0 && !isStepSlot) push('lamp_multi_globe', midX - nx * 0.45, midY + 0.08, -(midN - nn * 0.45), rotY);
          }

          const h = hash01(runIdx * 1009 + gi * 37);
          if (h < 0.14 && !isPierSlot) {
            const offW = 1.6 + hash01(runIdx * 577 + gi * 91) * 3.4;
            const sc = 0.72 + hash01(runIdx * 311 + gi * 17) * 0.75;
            push('luc_binh_clump', midX + nx * offW, waterY + 0.03, -(midN + nn * offW), h * Math.PI * 2, sc, 1, sc);
          }
        }
      }
    }

    // Merge ribbon + furniture into ONE single draw call per LOD per cell!
    const ribGeo = ribbon.toGeometry();
    if (ribGeo) {
      nearParts.push(ribGeo);
      farParts.push(ribGeo.clone());
    }

    const group = new THREE.Group();
    group.name = 'ub-' + cell.key;
    group.matrixAutoUpdate = false;
    let nearMesh = null, farMesh = null, trisNear = 0, trisFar = 0;

    if (nearParts.length) {
      const geo = mergeGeometries(nearParts, false);
      nearParts.forEach((g) => g.dispose());
      if (geo) {
        geo.computeBoundingBox(); geo.computeBoundingSphere();
        nearMesh = new THREE.Mesh(geo, this.material);
        nearMesh.matrixAutoUpdate = false;
        nearMesh.frustumCulled = false;
        nearMesh.userData.noShadow = true;
        applyShadowFlags(nearMesh);
        nearMesh.visible = false;
        group.add(nearMesh);
        trisNear = geo.attributes.position.count / 3;
      }
    }
    if (farParts.length) {
      const geo = mergeGeometries(farParts, false);
      farParts.forEach((g) => g.dispose());
      if (geo) {
        geo.computeBoundingBox(); geo.computeBoundingSphere();
        farMesh = new THREE.Mesh(geo, this.material);
        farMesh.matrixAutoUpdate = false;
        farMesh.frustumCulled = false;
        farMesh.userData.noShadow = true;
        applyShadowFlags(farMesh);
        farMesh.visible = false;
        group.add(farMesh);
        trisFar = geo.attributes.position.count / 3;
      }
    }

    group.visible = false;
    this.group.add(group);
    return { key: cell.key, group, nearMesh, farMesh, trisNear, trisFar, last: this.tick };
  }

  update(camera, fastFly = false) {
    if (!this.ready || this.dead) return;
    this.tick++;
    const cp = camera.position;
    if (cp.y > 900) {
      if (this.group.visible) {
        this.group.visible = false;
        this.stats.cells = 0; this.stats.draws = 0; this.stats.triangles = 0;
      }
      return;
    }
    this.group.visible = true;
    camera.getWorldDirection(this._dir);
    if (this.builtCells.size && cp.distanceToSquared(this._lastCam) < 4 && this._dir.dot(this._lastDir) > 0.998 && this.tick % 12 !== 0) return;
    this._lastCam.copy(cp);
    this._lastDir.copy(this._dir);

    this._vp.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    this._frustum.setFromProjectionMatrix(this._vp);

    const wanted = [];
    for (const cell of this.cellIndex.values()) {
      const b = cell.box;
      if (cp.x < b.min.x - FAR_R || cp.x > b.max.x + FAR_R || cp.z < b.min.z - FAR_R || cp.z > b.max.z + FAR_R) continue;
      const d = b.distanceToPoint(cp);
      if (d <= FAR_R && this._frustum.intersectsBox(b)) wanted.push({ cell, d });
    }
    wanted.sort((a, b) => a.d - b.d);

    if (!fastFly && this.pendingCells.size === 0) {
      for (let i = 0; i < wanted.length; i++) {
        const cell = wanted[i].cell;
        const key = cell.key;
        if (!this.builtCells.has(key) && !this.pendingCells.has(key)) {
          this.pendingCells.add(key);
          queueCpuJob(() => {
            this.pendingCells.delete(key);
            if (this.dead || this.builtCells.has(key)) return;
            this.builtCells.set(key, this._buildCell(cell));
            this._lastCam.set(Infinity, Infinity, Infinity);
          }, 1, { heavy: true });
          break;
        }
      }
    }

    for (const bc of this.builtCells.values()) {
      bc.group.visible = false;
      if (bc.nearMesh) bc.nearMesh.visible = false;
      if (bc.farMesh) bc.farMesh.visible = false;
    }

    let cells = 0, draws = 0, tris = 0;
    for (let i = 0; i < wanted.length; i++) {
      const { cell, d } = wanted[i];
      const bc = this.builtCells.get(cell.key);
      if (!bc) continue;
      bc.last = this.tick;
      const useNear = d <= NEAR_R;
      const mesh = useNear ? bc.nearMesh : bc.farMesh;
      if (!mesh) continue;
      bc.group.visible = true;
      mesh.visible = true;
      cells++;
      draws++;
      tris += useNear ? bc.trisNear : bc.trisFar;
    }

    if (this.builtCells.size > MAX_CACHE) {
      const stale = [...this.builtCells.values()].filter((c) => !c.group.visible).sort((a, b) => a.last - b.last);
      for (const c of stale) {
        if (this.builtCells.size <= MAX_CACHE) break;
        c.group.removeFromParent();
        c.nearMesh?.geometry.dispose();
        c.farMesh?.geometry.dispose();
        this.builtCells.delete(c.key);
      }
    }

    this.stats.cells = cells;
    this.stats.builtCells = this.builtCells.size;
    this.stats.draws = draws;
    this.stats.triangles = tris;
  }

  dispose() {
    this.dead = true;
    this.ready = false;
    for (const c of this.builtCells.values()) {
      c.group.removeFromParent();
      c.nearMesh?.geometry.dispose();
      c.farMesh?.geometry.dispose();
    }
    this.builtCells.clear();
    for (const m of this.modelsNear.values()) m.geometry.dispose();
    for (const m of this.modelsFar.values()) m.geometry.dispose();
    this.material?.dispose();
    this.group.clear();
    this.group.removeFromParent();
  }
}
