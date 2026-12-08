// An Giang Market Streets layer — static stalls, umbrellas, awnings, tarps, fruit/fish/mắm baskets & crates
// around all 11 town markets (Long Xuyên, Châu Đốc, Tân Châu, Tri Tôn, Tịnh Biên, Chợ Mới, Phú Mỹ,
// Núi Sập, Cái Dầu, An Châu, An Phú). Zero people, zero vehicles. Strictly aligned to real roads3d sidewalks
// and style-6 market halls; never blocks carriageways, never clips into houses or water.
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { cloudUniforms, patchCloudShadow } from './render/atmosphere.js';
import { warm, applyShadowFlags } from './render/warmup.js';
import { queueTextureUploads, queueCpuJob, fetchBuffer } from './render/prepare.js';
import { hash12 } from './surface.js';
import { treeExcluded } from './tree-exclusions.js';

const SHOW_R = 190;
const BRIDGE_BIT = 1;

// Real market centres surveyed from GPS + bld_*.bin style-6 market halls
export const MARKET_ZONES = [
  { id: 'lx-my-long',  name: 'Chợ Long Xuyên (Mỹ Long)',  x: 28959, y: -20329, r: 300, mamFocus: false, fishFocus: true },
  { id: 'lx-centre',   name: 'Chợ Long Xuyên (Trung tâm)', x: 28370, y: -19850, r: 230, mamFocus: false, fishFocus: false },
  { id: 'cd-cho',      name: 'Chợ Châu Đốc (Bạch Đằng)',   x: -6110, y:  15520, r: 340, mamFocus: true,  fishFocus: true },
  { id: 'cd-south',    name: 'Chợ Châu Đốc (Quang Trung)', x: -5820, y:  15180, r: 260, mamFocus: true,  fishFocus: false },
  { id: 'tan-chau',    name: 'Chợ Tân Châu',               x:  7290, y:  25480, r: 250, mamFocus: false, fishFocus: true },
  { id: 'tri-ton',     name: 'Chợ Tri Tôn',                x: -19090, y: -16550, r: 240, mamFocus: false, fishFocus: false },
  { id: 'tinh-bien',   name: 'Chợ Tịnh Biên / Nhà Bàng',   x: -24810, y:   4100, r: 240, mamFocus: false, fishFocus: false },
  { id: 'cho-moi',     name: 'Chợ Mới',                    x:  24530, y:  -2185, r: 240, mamFocus: false, fishFocus: true },
  { id: 'phu-my',      name: 'Chợ Phú Mỹ (Phú Tân)',       x:  19820, y:   1710, r: 240, mamFocus: false, fishFocus: false },
  { id: 'nui-sap',     name: 'Chợ Núi Sập (Thoại Sơn)',    x:  10010, y: -33770, r: 240, mamFocus: false, fishFocus: false },
  { id: 'cai-dau',     name: 'Chợ Cái Dầu (Châu Phú)',     x:   7290, y:     60, r: 240, mamFocus: false, fishFocus: false },
  { id: 'an-chau',     name: 'Chợ An Châu',                x:  23460, y: -13960, r: 240, mamFocus: false, fishFocus: true },
  { id: 'an-phu',      name: 'Chợ An Phú',                 x:  -9310, y:  27140, r: 240, mamFocus: false, fishFocus: true },
];

export class MarketStreetsLayer {
  constructor(meta, terrain, buildings, roads3d, trees, { mobile = false } = {}) {
    this.meta = meta;
    this.terrain = terrain;
    this.buildings = buildings;
    this.roads3d = roads3d;
    this.trees = trees;
    this.enabled = !mobile;
    this.ready = false;
    this.group = new THREE.Group();
    this.group.name = 'market-streets';
    this.group.matrixAutoUpdate = false;
    this.models = new Map();
    this.builtZones = new Map();
    this._m = new THREE.Matrix4();
    this._q = new THREE.Quaternion();
    this._p = new THREE.Vector3();
    this._s = new THREE.Vector3();
    this._up = new THREE.Vector3(0, 1, 0);
    this.stats = { zones: 0, stalls: 0, draws: 0, triangles: 0 };
  }

  async load(priority = 0) {
    if (!this.enabled) return;
    const [manifest, buf] = await Promise.all([
      fetch('models/round3/markets.json').then((r) => { if (!r.ok) throw Error('Markets manifest missing'); return r.json(); }),
      fetchBuffer('models/round3/markets.glb', priority),
    ]);
    void manifest;
    const loader = new GLTFLoader();
    const gltf = await queueCpuJob(
      () => new Promise((res, rej) => loader.parse(buf, 'models/round3/', res, rej)),
      priority, { heavy: true },
    );
    let sharedMat = null;
    gltf.scene.traverse((o) => {
      if (!o.isMesh) return;
      o.geometry.computeVertexNormals();
      o.geometry.computeBoundingBox();
      if (!sharedMat) sharedMat = o.material;
      const tris = o.geometry.index ? o.geometry.index.count / 3 : o.geometry.attributes.position.count / 3;
      this.models.set(o.name, { id: o.name, geometry: o.geometry, triangles: tris });
    });
    if (!sharedMat || !this.models.size) throw Error('Markets GLB empty');
    sharedMat.side = THREE.DoubleSide;
    sharedMat.roughness = 0.80;
    sharedMat.metalness = 0.05;
    sharedMat.onBeforeCompile = (sh) => patchCloudShadow(sh, cloudUniforms());
    sharedMat.customProgramCacheKey = () => 'cuulong-cloud-std-v1';
    this.material = sharedMat;
    if (sharedMat.map) {
      sharedMat.map.anisotropy = 2;
      await queueTextureUploads([sharedMat.map], Math.max(1, priority));
    }
    const first = this.models.values().next().value;
    if (first) await warm(new THREE.InstancedMesh(first.geometry, this.material, 1), { batchSize: 1, priority });
    this.ready = true;
  }

  _buildZone(Z) {
    const surf = this.terrain.surface, wet = this.terrain.wetland, ex = this.meta.vert_exag;
    const excl = this.trees?.treeExclusions || [];
    const r2 = Z.r * Z.r;

    // 1. Collect road segments inside Z from roads3d.tiles
    const segs = []; // [ax, ay, bx, by, hw, sh, cl]
    const seenWay = new Set();
    for (const T of this.roads3d.tiles) {
      if (Math.abs(T.cx - Z.x) > 2500 || Math.abs(-T.cz - Z.y) > 2500) continue;
      const D = T.data;
      for (let c = T.first; c < T.first + T.count; c++) {
        if (D.flags[c] & BRIDGE_BIT) continue;
        const cl = D.cls[c];
        if (cl > 7) continue;
        const np = D.npts[c], s0 = D.starts[c];
        const hw = D.width[c] / 8;
        const sh = Math.max(D.sidewalk[c] / 10, cl <= 4 ? 2.6 : 1.6);
        const key = `${D.cx}_${D.cy}_${c}`;
        if (seenWay.has(key)) continue;
        seenWay.add(key);
        let inZone = false;
        for (let i = 0; i < np; i++) {
          const px = D.cx + D.xy[(s0 + i) * 2] * 0.5, py = D.cy + D.xy[(s0 + i) * 2 + 1] * 0.5;
          if ((px - Z.x) * (px - Z.x) + (py - Z.y) * (py - Z.y) < (Z.r + 30) * (Z.r + 30)) { inZone = true; break; }
        }
        if (!inZone) continue;
        for (let i = 0; i < np - 1; i++) {
          const ax = D.cx + D.xy[(s0 + i) * 2] * 0.5, ay = D.cy + D.xy[(s0 + i) * 2 + 1] * 0.5;
          const bx = D.cx + D.xy[(s0 + i + 1) * 2] * 0.5, by = D.cy + D.xy[(s0 + i + 1) * 2 + 1] * 0.5;
          segs.push([ax, ay, bx, by, hw, sh, cl]);
        }
      }
    }

    // 2. Collect houses inside Z (+30 m pad) for strict non-clipping + style-6 market halls for hall aprons
    const houses = [];
    const halls = [];
    const tileHalf = this.buildings.tileM * 0.5 + 60;
    for (const T of this.buildings.tiles) {
      if (Math.abs(T.cx - Z.x) > tileHalf + Z.r || Math.abs(-T.cz - Z.y) > tileHalf + Z.r) continue;
      const D = T.data;
      if (!D) continue;
      for (const [, start, count] of T.ranges) {
        for (let i = start; i < start + count; i++) {
          if (D.iC[i * 4 + 3] === 3) continue;
          const hx = D.iA[i * 4], hy = -D.iA[i * 4 + 2];
          const dx = hx - Z.x, dy = hy - Z.y;
          if (dx * dx + dy * dy > (Z.r + 45) * (Z.r + 45)) continue;
          const W = D.iB[i * 3], Dep = D.iB[i * 3 + 1], th = D.iA[i * 4 + 3], st = D.iC[i * 4];
          const rec = { x: hx, y: hy, W, D: Dep, c: Math.cos(th), s: Math.sin(th), th, st };
          houses.push(rec);
          if (st === 6 && W * Dep >= 180 && dx * dx + dy * dy < r2) halls.push(rec);
        }
      }
    }

    const onCarriageway = (x, y, margin = 0.95) => {
      for (let i = 0; i < segs.length; i++) {
        const s = segs[i];
        const dx = s[2] - s[0], dy = s[3] - s[1], l2 = dx * dx + dy * dy;
        let t = l2 > 0 ? ((x - s[0]) * dx + (y - s[1]) * dy) / l2 : 0;
        if (t < 0) t = 0; else if (t > 1) t = 1;
        const ex_ = x - s[0] - dx * t, ey_ = y - s[1] - dy * t, lim = s[4] + margin;
        if (ex_ * ex_ + ey_ * ey_ < lim * lim) return true;
      }
      return false;
    };

    const inHouse = (x, y, margin = 0.65) => {
      for (let i = 0; i < houses.length; i++) {
        const h = houses[i], dx = x - h.x, dy = y - h.y;
        const lim = (h.W + h.D) * 0.5 + margin;
        if (Math.abs(dx) > lim || Math.abs(dy) > lim) continue;
        const lx = dx * h.c + dy * h.s, ly = -dx * h.s + dy * h.c;
        if (Math.abs(lx) < h.D * 0.5 + margin && Math.abs(ly) < h.W * 0.5 + margin) return true;
      }
      return false;
    };

    const occupied = new Set();
    const claim = (x, y, step = 3.2) => {
      const k = Math.floor(x / step) * 100003 + Math.floor(y / step);
      if (occupied.has(k)) return false;
      occupied.add(k);
      return true;
    };

    const byModel = new Map();
    const addProp = (id, x, y, yaw, sc = 1.0) => {
      if (!this.models.has(id)) return;
      const h = this.terrain.heightAt(x, y) * ex + 0.08;
      let arr = byModel.get(id);
      if (!arr) { arr = []; byModel.set(id, arr); }
      arr.push([x, h, -y, yaw, sc]);
    };

    const pickStall = (r) => {
      if (Z.mamFocus) {
        if (r < 0.34) return 'stall-mam';
        if (r < 0.54) return 'stall-fish';
        if (r < 0.72) return 'stall-fruit';
        if (r < 0.85) return 'umbrella-produce';
        if (r < 0.94) return 'market-awning';
        return 'crates-baskets';
      }
      if (Z.fishFocus) {
        if (r < 0.28) return 'stall-fruit';
        if (r < 0.50) return 'stall-fish';
        if (r < 0.64) return 'stall-mam';
        if (r < 0.80) return 'umbrella-produce';
        if (r < 0.91) return 'market-awning';
        return 'crates-baskets';
      }
      if (r < 0.32) return 'stall-fruit';
      if (r < 0.48) return 'stall-fish';
      if (r < 0.58) return 'stall-mam';
      if (r < 0.78) return 'umbrella-produce';
      if (r < 0.90) return 'market-awning';
      return 'crates-baskets';
    };

    const validSpot = (x, y) => {
      if (surf && surf.waterAt(x, y) > 0.15) return false;
      if (wet && wet.floodAt(x, y) > 0.2) return false;
      if (excl.length && treeExcluded(excl, x, y)) return false;
      return true;
    };

    let totalStalls = 0;
    const MAX_STALLS = Z.r > 280 ? 200 : 125;

    // A. Sidewalk & market-street rows along real roads3d segments inside the market radius
    for (let si = 0; si < segs.length && totalStalls < MAX_STALLS; si++) {
      const [ax, ay, bx, by, hw, sh, cl] = segs[si];
      const dx = bx - ax, dy = by - ay, L = Math.hypot(dx, dy);
      if (L < 4.5) continue;
      const ux = dx / L, uy = dy / L, nx = -uy, ny = ux;
      const step = cl <= 4 ? 5.6 : 4.8;
      for (const sd of [-1, 1]) {
        for (let s = 2.2; s < L - 2.0 && totalStalls < MAX_STALLS; s += step) {
          const r1 = hash12(ax * 0.17 + s * 1.3 + sd * 7, ay * 0.23 + si * 3.1);
          const r2 = hash12(bx * 0.19 - s * 0.9, by * 0.13 + sd * 13);
          const px = ax + ux * s, py = ay + uy * s;
          const dist = Math.hypot(px - Z.x, py - Z.y);
          if (dist > Z.r) continue;
          // Denser right near the market centre, tapering gently towards outer streets
          const dens = 0.90 - 0.40 * (dist / Z.r);
          if (r1 > dens) continue;
          // Place cleanly on the sidewalk / verge outside the carriageway (try ideal offset, fallback tighter for narrow market lanes)
          let off = hw + Math.max(1.45, Math.min(sh * 0.62, 2.5));
          let x = px + nx * off * sd, y = py + ny * off * sd;
          let tight = false;
          if (!validSpot(x, y) || onCarriageway(x, y, 0.72) || inHouse(x, y, 0.35)) {
            off = hw + 1.25;
            x = px + nx * off * sd; y = py + ny * off * sd;
            tight = true;
            if (!validSpot(x, y) || onCarriageway(x, y, 0.65) || inHouse(x, y, 0.25)) continue;
          }
          // Stalls front shops: a building must stand within 14 m behind the spot, and no other carriageway may
          // run just behind it (that is a median or a verge between roads). Claude, 2026-12-08 town audit (An Châu).
          let backed = false, median = false;
          for (let k = 2.5; k <= 14 && !backed; k += 1.5) if (inHouse(x + nx * sd * k, y + ny * sd * k, 0.2)) backed = true;
          for (let k = 2; k <= 9 && !median; k += 1.5) if (onCarriageway(x + nx * sd * k, y + ny * sd * k, 0.3)) median = true;
          if (!backed || median) continue;
          if (!claim(x, y, 3.0)) continue;
          // Blender local +Y -> Three.js -Z; yaw = atan2(-fx, fy) faces the stall directly out toward the street!
          const fx = -nx * sd, fy = -ny * sd;
          const yaw = Math.atan2(-fx, fy) + (r2 - 0.5) * 0.10;
          const kind = tight && r2 > 0.62 ? (r2 > 0.80 ? 'crates-baskets' : 'umbrella-produce') : pickStall(r2);
          addProp(kind, x, y, yaw, tight ? 0.82 : 0.88 + (r1 % 0.16));
          totalStalls++;
        }
      }
    }

    // B. Market-hall apron stalls & awnings ringing real style-6 market halls
    for (let hi = 0; hi < halls.length && totalStalls < MAX_STALLS; hi++) {
      const H = halls[hi];
      const sides = [
        { len: H.W, off: H.D * 0.5 + 2.1, dir: [H.c, H.s], tan: [-H.s, H.c] },
        { len: H.W, off: -(H.D * 0.5 + 2.1), dir: [-H.c, -H.s], tan: [H.s, -H.c] },
        { len: H.D, off: H.W * 0.5 + 2.1, dir: [-H.s, H.c], tan: [-H.c, -H.s] },
        { len: H.D, off: -(H.W * 0.5 + 2.1), dir: [H.s, -H.c], tan: [H.c, H.s] },
      ];
      for (const sd of sides) {
        for (let t = -sd.len * 0.44; t <= sd.len * 0.44 && totalStalls < MAX_STALLS; t += 4.5) {
          const x = H.x + sd.dir[0] * Math.abs(sd.off) + sd.tan[0] * t;
          const y = H.y + sd.dir[1] * Math.abs(sd.off) + sd.tan[1] * t;
          const r = hash12(x * 0.21 + hi, y * 0.17 + t);
          if (r > 0.80) continue;
          if (!validSpot(x, y) || onCarriageway(x, y, 0.75) || inHouse(x, y, 0.35) || !claim(x, y, 3.0)) continue;
          const yaw = Math.atan2(-sd.dir[0], sd.dir[1]);
          addProp(r < 0.32 ? 'market-awning' : pickStall((r * 1.3) % 1), x, y, yaw, 0.92);
          totalStalls++;
        }
      }
    }

    const group = new THREE.Group();
    group.name = `market-${Z.id}`;
    group.matrixAutoUpdate = false;
    const box = new THREE.Box3();
    const _p = this._p, _q = this._q, _s = this._s, _up = this._up, _m = this._m;
    let tris = 0, draws = 0;

    for (const [id, list] of byModel) {
      if (!list.length) continue;
      const mod = this.models.get(id);
      const mesh = new THREE.InstancedMesh(mod.geometry, this.material, list.length);
      mesh.name = `mkt-${Z.id}-${id}`;
      mesh.matrixAutoUpdate = false;
      mesh.raycast = () => {};
      for (let i = 0; i < list.length; i++) {
        const [x, y, z, yaw, sc] = list[i];
        _p.set(x, y, z); _q.setFromAxisAngle(_up, yaw); _s.set(sc, sc, sc);
        _m.compose(_p, _q, _s);
        mesh.setMatrixAt(i, _m);
        box.expandByPoint(_p);
      }
      mesh.instanceMatrix.needsUpdate = true;
      mesh.userData.noShadow = true; // market stalls/crates skip shadow pass to keep dense town centres >= 55 fps
      applyShadowFlags(mesh);
      mesh.boundingSphere = new THREE.Sphere(new THREE.Vector3(Z.x, this.terrain.heightAt(Z.x, Z.y) * ex, -Z.y), Z.r + 25);
      mesh.computeBoundingSphere = () => {};
      group.add(mesh);
      tris += list.length * mod.triangles;
      draws++;
    }

    if (!box.isEmpty()) {
      box.expandByScalar(4);
      group.userData.occBox = box;
    }
    this.group.add(group);
    return { zone: Z, group, stalls: totalStalls, tris, draws, castShadow: null };
  }

  update(camera, fastMoving = false) {
    if (!this.ready || !this.enabled || !this.group.visible) return;
    const p = camera.position;
    const camAlt = p.y - this.terrain.heightAt(p.x, -p.z) * this.meta.vert_exag;
    if (camAlt > 320) {
      for (const rec of this.builtZones.values()) rec.group.visible = false;
      this.stats = { zones: 0, stalls: 0, draws: 0, triangles: 0 };
      return;
    }
    let visZones = 0, visStalls = 0, visDraws = 0, visTris = 0, builtNow = 0;
    for (const Z of MARKET_ZONES) {
      const dist = Math.hypot(p.x - Z.x, -p.z - Z.y) - Z.r;
      let rec = this.builtZones.get(Z.id);
      if (dist < SHOW_R) {
        if (!rec && !fastMoving && builtNow < 1) {
          rec = this._buildZone(Z);
          this.builtZones.set(Z.id, rec);
          builtNow++;
        }
        if (rec) {
          rec.group.visible = true;
          const cast = dist < 45;
          if (rec.castShadow !== cast) {
            rec.castShadow = cast;
            rec.group.traverse((o) => { if (o.isMesh && o.userData.dynamicShadow) o.castShadow = cast; });
          }
          visZones++;
          visStalls += rec.stalls;
          visDraws += rec.draws;
          visTris += rec.tris;
        }
      } else if (rec) {
        rec.group.visible = false;
      }
    }
    this.stats = { zones: visZones, stalls: visStalls, draws: visDraws, triangles: visTris };
  }

  dispose() {
    for (const rec of this.builtZones.values()) {
      this.group.remove(rec.group);
      rec.group.traverse((o) => { if (o.isInstancedMesh) o.dispose(); });
    }
    this.builtZones.clear();
    for (const m of this.models.values()) m.geometry.dispose();
    this.material?.map?.dispose();
    this.material?.dispose();
  }
}
