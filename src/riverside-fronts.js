// An Giang Riverside Fronts layer:
//   1. Long Xuyên (Tôn Đức Thắng / Nguyễn Huệ / bờ kè Sông Hậu & Rạch Long Xuyên)
//   2. Châu Đốc (Bờ kè Châu Đốc, Công viên 30/4 & Tượng đài Cá Basa — built 2004, authentic for 2020-2024)
//   3. Tân Châu (Bến phà Tân Châu – Hồng Ngự & bờ kè Sông Tiền)
// Snaps embankment promenades directly onto the real runtime SurfaceMap shoreline (waterAt/shoreAt),
// avoiding roads, houses, and existing hero landmarks. Strictly static (zero people or vehicles).
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { cloudUniforms, patchCloudShadow } from './render/atmosphere.js';
import { warm, applyShadowFlags } from './render/warmup.js';
import { queueTextureUploads, queueCpuJob, fetchBuffer } from './render/prepare.js';

const SHOW_R = 160;
const BRIDGE_BIT = 1;

// Approximate shoreline polylines + approximate riverward normal direction (nx, ny) for shoreline snapping.
// Each station snaps onto the exact runtime waterAt ~= 0.42 edge, then steps inland onto solid dry embankment.
export const RIVERSIDE_FRONTS = [
  {
    id: 'long-xuyen',
    name: 'Bờ kè Long Xuyên (Tôn Đức Thắng / Nguyễn Huệ)',
    cx: 29250, cy: -20350, r: 620,
    treeSpecies: ['phuong', 'sao', 'bang'],
    // Keep clear of Cầu Hoàng Diệu (28794, -20618), Đảo Nguyễn Huệ (28996, -20868), and canal courtyard (28675, -20510)
    avoid: [
      [28794, -20618, 42],
      [28996, -20868, 28],
    ],
    runs: [
      // Sông Hậu bank north of Rạch Long Xuyên (Tôn Đức Thắng / Mỹ Bình công viên bờ kè)
      { pts: [[28895, -19865], [29015, -20005], [29145, -20125], [29285, -20240], [29370, -20355]], waterDir: [0.72, 0.69], inland: 4.0, treeStep: 3 },
      // Sông Hậu bank south of Rạch Long Xuyên (Mỹ Long / Nguyễn Huệ bờ kè — stops well west of Chợ nổi)
      { pts: [[29530, -20530], [29705, -20570], [29865, -20635]], waterDir: [0.42, 0.91], inland: 5.5, treeStep: 3 },
      // Rạch Long Xuyên south embankment (east of Cầu Hoàng Diệu)
      { pts: [[28910, -20575], [29050, -20525], [29210, -20495], [29320, -20475]], waterDir: [-0.28, 0.96], inland: 3.5, treeStep: 4 },
    ],
    monuments: [],
  },
  {
    id: 'chau-doc',
    name: 'Bờ kè Châu Đốc & Công viên 30/4 (Tượng đài Cá Basa)',
    cx: -5820, cy: 15480, r: 340,
    treeSpecies: ['sao', 'bang', 'phuong'],
    avoid: [],
    runs: [
      // Bờ kè Châu Đốc running NW -> SE along Sông Châu Đốc / Sông Hậu confluence through Công viên 30/4
      { pts: [[-6280, 16020], [-6140, 15830], [-6000, 15640], [-5860, 15455], [-5710, 15340], [-5540, 15255]], waterDir: [0.68, 0.73] },
    ],
    monuments: [
      // Tượng đài Cá Basa at Công viên 30/4 (wide open waterfront lawn facing Châu Đốc – Hậu confluence)
      { kind: 'basa-monument', x: -5785, y: 15385, waterDir: [0.66, 0.75], inland: 5.0 },
    ],
  },
  {
    id: 'tan-chau',
    name: 'Bến phà Tân Châu & Bờ kè Sông Tiền',
    cx: 7260, cy: 25575, r: 520,
    treeSpecies: ['banglang', 'phuong', 'bang'],
    avoid: [],
    runs: [
      // West bờ kè approaching Bến phà Tân Châu
      { pts: [[6840, 25625], [7040, 25615], [7235, 25602]], waterDir: [0.10, 0.995] },
      // East bờ kè along Nguyễn Tri Phương / Chợ Tân Châu
      { pts: [[7355, 25590], [7520, 25565], [7700, 25535]], waterDir: [0.16, 0.987] },
    ],
    monuments: [
      // Bến phà Tân Châu – Hồng Ngự concrete ramp, ticket booth & waiting shelter (zero vehicles/people)
      { kind: 'ferry-landing', x: 7295, y: 25608, waterDir: [0.13, 0.991], inland: 1.0 },
    ],
  },
];

export class RiversideFrontsLayer {
  constructor(meta, terrain, buildings, roads3d, trees, { mobile = false } = {}) {
    this.meta = meta;
    this.terrain = terrain;
    this.buildings = buildings;
    this.roads3d = roads3d;
    this.trees = trees;
    this.enabled = !mobile;
    this.ready = false;
    this.group = new THREE.Group();
    this.group.name = 'riverside-fronts';
    this.group.matrixAutoUpdate = false;
    this.models = new Map();
    this.builtFronts = new Map();
    this._m = new THREE.Matrix4();
    this._q = new THREE.Quaternion();
    this._p = new THREE.Vector3();
    this._s = new THREE.Vector3();
    this._up = new THREE.Vector3(0, 1, 0);
    this.stats = { fronts: 0, draws: 0, triangles: 0 };
  }

  async load(priority = 0) {
    if (!this.enabled) return;
    const [manifest, buf] = await Promise.all([
      fetch('models/round3/riverside.json').then((r) => { if (!r.ok) throw Error('Riverside manifest missing'); return r.json(); }),
      fetchBuffer('models/round3/riverside.glb', priority),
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
    if (!sharedMat || !this.models.size) throw Error('Riverside GLB empty');
    sharedMat.side = THREE.DoubleSide;
    sharedMat.roughness = 0.72;
    sharedMat.metalness = 0.12;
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

  // Find the exact dry embankment edge along normal (wx, wy) pointing toward the river
  _snapToShore(x, y, wx, wy, inlandM = 3.5) {
    const surf = this.terrain.surface;
    if (!surf) return { x, y, ok: true };
    // Scan from -110 m (inland) to +110 m (riverward) to locate the land->water transition (waterAt crossing 0.50)
    let edgeT = null;
    let prevW = surf.waterAt(x - wx * 110, y - wy * 110);
    for (let t = -108; t <= 110; t += 2) {
      const w = surf.waterAt(x + wx * t, y + wy * t);
      if (prevW < 0.50 && w >= 0.50) { edgeT = t - 1; break; }
      prevW = w;
    }
    if (edgeT === null) return { x, y, ok: false };
    const sx = x + wx * (edgeT - inlandM), sy = y + wy * (edgeT - inlandM);
    // SurfaceMap is 20 m bilinearly interpolated: 3.5-6 m inland from 0.50 is the dry embankment crest (~0.20-0.42)
    if (surf.waterAt(sx, sy) > 0.46) return { x: sx, y: sy, ok: false };
    return { x: sx, y: sy, ok: true };
  }

  _buildFront(F) {
    const ex = this.meta.vert_exag;

    // Collect roads and buildings near F for strict collision avoidance
    const segs = [];
    for (const T of this.roads3d.tiles) {
      if (Math.abs(T.cx - F.cx) > 2600 || Math.abs(-T.cz - F.cy) > 2600) continue;
      const D = T.data;
      for (let c = T.first; c < T.first + T.count; c++) {
        if (D.flags[c] & BRIDGE_BIT) continue;
        const np = D.npts[c], s0 = D.starts[c], hw = D.width[c] / 8;
        let near = false;
        for (let i = 0; i < np; i++) {
          const px = D.cx + D.xy[(s0 + i) * 2] * 0.5, py = D.cy + D.xy[(s0 + i) * 2 + 1] * 0.5;
          if (Math.hypot(px - F.cx, py - F.cy) < F.r + 80) { near = true; break; }
        }
        if (!near) continue;
        for (let i = 0; i < np - 1; i++) {
          segs.push([D.cx + D.xy[(s0 + i) * 2] * 0.5, D.cy + D.xy[(s0 + i) * 2 + 1] * 0.5,
                     D.cx + D.xy[(s0 + i + 1) * 2] * 0.5, D.cy + D.xy[(s0 + i + 1) * 2 + 1] * 0.5, hw]);
        }
      }
    }
    const houses = [];
    const tileHalf = this.buildings.tileM * 0.5 + 80;
    for (const T of this.buildings.tiles) {
      if (Math.abs(T.cx - F.cx) > tileHalf + F.r || Math.abs(-T.cz - F.cy) > tileHalf + F.r) continue;
      const D = T.data;
      if (!D) continue;
      for (const [, start, count] of T.ranges) {
        for (let i = start; i < start + count; i++) {
          if (D.iC[i * 4 + 3] === 3) continue;
          const hx = D.iA[i * 4], hy = -D.iA[i * 4 + 2];
          if (Math.hypot(hx - F.cx, hy - F.cy) > F.r + 80) continue;
          const W = D.iB[i * 3], Dep = D.iB[i * 3 + 1], th = D.iA[i * 4 + 3];
          houses.push({ x: hx, y: hy, W, D: Dep, c: Math.cos(th), s: Math.sin(th) });
        }
      }
    }

    const onRoad = (x, y, margin = 1.2) => {
      for (let i = 0; i < segs.length; i++) {
        const s = segs[i], dx = s[2] - s[0], dy = s[3] - s[1], l2 = dx * dx + dy * dy;
        let t = l2 > 0 ? ((x - s[0]) * dx + (y - s[1]) * dy) / l2 : 0;
        if (t < 0) t = 0; else if (t > 1) t = 1;
        const ex_ = x - s[0] - dx * t, ey_ = y - s[1] - dy * t, lim = s[4] + margin;
        if (ex_ * ex_ + ey_ * ey_ < lim * lim) return true;
      }
      return false;
    };
    const inHouse = (x, y, margin = 0.8) => {
      for (let i = 0; i < houses.length; i++) {
        const h = houses[i], dx = x - h.x, dy = y - h.y;
        const lim = (h.W + h.D) * 0.5 + margin;
        if (Math.abs(dx) > lim || Math.abs(dy) > lim) continue;
        const lx = dx * h.c + dy * h.s, ly = -dx * h.s + dy * h.c;
        if (Math.abs(lx) < h.D * 0.5 + margin && Math.abs(ly) < h.W * 0.5 + margin) return true;
      }
      return false;
    };
    const avoided = (x, y) => F.avoid.some(([ax, ay, r]) => Math.hypot(x - ax, y - ay) < r);

    const byModel = new Map();
    const addProp = (id, x, y, yaw, lift = 0.14, sc = 1.0, absY = null) => {
      if (!this.models.has(id)) return;
      const h = absY !== null ? absY : this.terrain.heightAt(x, y) * ex + lift;
      let arr = byModel.get(id);
      if (!arr) { arr = []; byModel.set(id, arr); }
      arr.push([x, h, -y, yaw, sc]);
    };

    const parkTrees = [];

    // 1. Embankment promenade runs: pavers, railings, benches, double-globe lamps, planters, kiosks & shade trees
    for (const run of F.runs) {
      const [wx, wy] = run.waterDir;
      const wLen = Math.hypot(wx, wy) || 1;
      const wnx = wx / wLen, wny = wy / wLen;
      const inlandM = run.inland ?? 3.5;
      const treeStep = run.treeStep ?? 4;

      // Sample polyline every 6 m and snap each station cleanly to the real river shoreline
      const snapped = [];
      for (let i = 0; i < run.pts.length - 1; i++) {
        const [ax, ay] = run.pts[i], [bx, by] = run.pts[i + 1];
        const segL = Math.hypot(bx - ax, by - ay);
        const steps = Math.max(1, Math.round(segL / 6));
        for (let k = 0; k < steps; k++) {
          const t = k / steps;
          const rawX = ax + (bx - ax) * t, rawY = ay + (by - ay) * t;
          const sp = this._snapToShore(rawX, rawY, wnx, wny, inlandM);
          if (sp.ok && !avoided(sp.x, sp.y)) snapped.push([sp.x, sp.y]);
        }
      }
      if (snapped.length < 2) continue;

      // Smooth snapped stations gently (3-point moving average) so the railing & promenade run gracefully
      const smooth = snapped.map((pt, i) => {
        if (i === 0 || i === snapped.length - 1) return pt;
        return [
          (snapped[i - 1][0] + pt[0] * 2 + snapped[i + 1][0]) * 0.25,
          (snapped[i - 1][1] + pt[1] * 2 + snapped[i + 1][1]) * 0.25,
        ];
      });

      let distAcc = 0;
      for (let i = 0; i < smooth.length - 1; i++) {
        const [ax, ay] = smooth[i], [bx, by] = smooth[i + 1];
        const dx = bx - ax, dy = by - ay, L = Math.hypot(dx, dy);
        if (L < 2.5 || L > 28) continue;
        const ux = dx / L, uy = dy / L;
        let nx = -uy, ny = ux;
        if (nx * wnx + ny * wny < 0) { nx = -nx; ny = -ny; }
        const yaw = Math.atan2(-nx, ny);
        const mx = (ax + bx) * 0.5, my = (ay + by) * 0.5;
        const idx = Math.round(distAcc / 6);

        // Level embankment terrace to the HIGHEST edge across the 5 m deck so sloped grass never buries the pavers!
        const hMid = this.terrain.heightAt(mx, my);
        const hIn = this.terrain.heightAt(mx - nx * 2.4, my - ny * 2.4);
        const hOut = this.terrain.heightAt(mx + nx * 2.2, my + ny * 2.2);
        const deckY = Math.max(hMid, hIn, hOut) * ex + 0.16;

        // Waterside railing & promenade lamps always run along the outer seawall coping (+2.45 m riverward)
        const rx = mx + nx * 2.45, ry = my + ny * 2.45;
        if (!inHouse(rx, ry, 0.4) && !onRoad(rx, ry, 0.35)) {
          addProp('river-railing', rx, ry, yaw, 0, Math.max(0.95, Math.min(1.50, L / 4.0)), deckY + 0.22);
          if (idx % 3 === 0) addProp('park-lamp', mx + nx * 1.85, my + ny * 1.85, yaw, 0, 1.0, deckY + 0.14);
        }

        if (!inHouse(mx, my, 0.5) && !onRoad(mx, my, 0.55)) {
          // Raised concrete embankment terrace paver deck (5.2 m wide w/ deep seawall retaining skirt)
          addProp('promenade-tile', mx, my, yaw, 0, Math.max(0.95, Math.min(1.35, L / 6.0)), deckY);
          // Curved granite park bench (ghế đá) facing the river every ~12 m
          if (idx % 2 === 1) {
            const bx_ = mx - nx * 1.15, by_ = my - ny * 1.15;
            if (!onRoad(bx_, by_, 0.5)) addProp('park-bench', bx_, by_, yaw, 0, 1.0, deckY + 0.16);
          }
          // Ornamental flowering planter bed every ~24 m along the inland kerb
          if (idx % 4 === 2) {
            const px = mx - nx * 2.35, py = my - ny * 2.35;
            if (!inHouse(px, py, 0.6) && !onRoad(px, py, 0.65)) addProp('park-planter', px, py, yaw, 0, 1.0, deckY + 0.12);
          }
          // Shade kiosk / riverside drink pavilion every ~78 m where inland park lawn is clear
          if (idx % 13 === 4) {
            const kx = mx - nx * 5.2, ky = my - ny * 5.2;
            if (!inHouse(kx, ky, 2.2) && !onRoad(kx, ky, 2.0) && !avoided(kx, ky)) {
              addProp('river-kiosk', kx, ky, yaw, 0.12);
            }
          }
          // Riverside park shade trees (phượng vĩ, dầu/sao, bằng lăng, bàng) along the inland embankment strip
          if (idx % treeStep === 1 && F.treeSpecies?.length) {
            const tx = mx - nx * 3.6, ty = my - ny * 3.6;
            if (!inHouse(tx, ty, 1.6) && !onRoad(tx, ty, 1.1)) {
              const sp = F.treeSpecies[(idx >> 1) % F.treeSpecies.length];
              parkTrees.push({ x: tx, y: ty, species: sp, height_m: sp === 'sao' ? 14.5 : 9.8 });
            }
          }
        }
        distAcc += L;
      }
    }

    // 2. Signature landmarks (Châu Đốc Tượng đài Cá Basa; Tân Châu Ferry Landing ramp, booth & shelter)
    for (const M of F.monuments) {
      const [wx, wy] = M.waterDir;
      const wl = Math.hypot(wx, wy) || 1;
      const nx = wx / wl, ny = wy / wl;
      const yaw = Math.atan2(-nx, ny);
      const sp = this._snapToShore(M.x, M.y, nx, ny, M.inland);
      const mx = sp.x, my = sp.y;
      if (M.kind === 'basa-monument') {
        // Place Tượng đài Cá Basa prominently on the Công viên 30/4 waterfront plaza facing the river confluence
        addProp('basa-monument', mx, my, yaw, 0.14);
        // Ring the monument plaza with 4 lamps, 4 granite benches & 2 flowering planters
        const tx = -ny, ty = nx;
        for (const [a, b] of [[-6.5, 2.5], [6.5, 2.5], [-6.5, -5.5], [6.5, -5.5]]) {
          addProp('park-lamp', mx + tx * a + nx * b, my + ty * a + ny * b, yaw, 0.14);
        }
        for (const a of [-5.5, 5.5]) {
          addProp('park-bench', mx + tx * a - nx * 3.5, my + ty * a - ny * 3.5, yaw, 0.14);
          addProp('park-planter', mx + tx * a + nx * 1.5, my + ty * a + ny * 1.5, yaw, 0.12);
        }
        // Riverside park kiosk beside Công viên 30/4
        const kx = mx + tx * 15 - nx * 4, ky = my + ty * 15 - ny * 4;
        if (!inHouse(kx, ky, 2.2) && !onRoad(kx, ky, 2.0)) addProp('river-kiosk', kx, ky, yaw, 0.12);
      } else if (M.kind === 'ferry-landing') {
        // Bến phà Tân Châu: sloped concrete ferry ramp down to Sông Tiền, ticket booth, waiting shelter & lamps (0 vehicles/people)
        const tx = -ny, ty = nx;
        addProp('ferry-ramp', mx + nx * 1.5, my + ny * 1.5, yaw, 0.22);
        // Ticket booth flanking the west side of the ramp approach
        const bx = mx - tx * 8.2 - nx * 8.5, by = my - ty * 8.2 - ny * 8.5;
        if (!inHouse(bx, by, 1.6)) addProp('ferry-booth', bx, by, yaw, 0.10);
        // Waiting shelter (nhà chờ bến phà) on the east approach terrace
        const sx = mx + tx * 11.5 - nx * 10.5, sy = my + ty * 11.5 - ny * 10.5;
        if (!inHouse(sx, sy, 2.0)) addProp('ferry-shelter', sx, sy, yaw, 0.10);
        // Approach promenade lamps & benches
        for (const side of [-10, 10]) {
          addProp('park-lamp', mx + tx * side - nx * 4.5, my + ty * side - ny * 4.5, yaw, 0.14);
        }
      }
    }

    const group = new THREE.Group();
    group.name = `riverside-${F.id}`;
    group.matrixAutoUpdate = false;
    const box = new THREE.Box3();
    const _p = this._p, _q = this._q, _s = this._s, _up = this._up, _m = this._m;
    let tris = 0, draws = 0;

    for (const [id, list] of byModel) {
      if (!list.length) continue;
      const mod = this.models.get(id);
      const mesh = new THREE.InstancedMesh(mod.geometry, this.material, list.length);
      mesh.name = `riv-${F.id}-${id}`;
      mesh.matrixAutoUpdate = false;
      mesh.raycast = () => {};
      for (let i = 0; i < list.length; i++) {
        const [x, y, z, yaw, sc] = list[i];
        _p.set(x, y, z); _q.setFromAxisAngle(_up, yaw); _s.set(sc, 1.0, 1.0);
        if (id === 'basa-monument' || id === 'river-kiosk' || id === 'ferry-shelter' || id === 'ferry-booth' || id === 'ferry-ramp') {
          _s.set(1, 1, 1);
        }
        _m.compose(_p, _q, _s);
        mesh.setMatrixAt(i, _m);
        box.expandByPoint(_p);
      }
      mesh.instanceMatrix.needsUpdate = true;
      const heroSh = id === 'basa-monument' || id === 'river-kiosk' || id === 'ferry-shelter' || id === 'ferry-booth';
      if (!heroSh) mesh.userData.noShadow = true;
      else mesh.userData.dynamicShadow = true;
      applyShadowFlags(mesh);
      mesh.boundingSphere = new THREE.Sphere(new THREE.Vector3(F.cx, this.terrain.heightAt(F.cx, F.cy) * ex, -F.cy), F.r + 60);
      mesh.computeBoundingSphere = () => {};
      group.add(mesh);
      tris += list.length * mod.triangles;
      draws++;
    }

    if (parkTrees.length && this.trees) {
      const tg = this.trees.placed(parkTrees);
      tg.name = `riverside-trees-${F.id}`;
      group.add(tg);
    }

    if (!box.isEmpty()) {
      box.expandByScalar(10);
      group.userData.occBox = box;
    }
    this.group.add(group);
    return { front: F, group, tris, draws, castShadow: null };
  }

  update(camera, fastMoving = false) {
    if (!this.ready || !this.enabled || !this.group.visible) return;
    const p = camera.position;
    const camAlt = p.y - this.terrain.heightAt(p.x, -p.z) * this.meta.vert_exag;
    if (camAlt > 600) {
      for (const rec of this.builtFronts.values()) rec.group.visible = false;
      this.stats = { fronts: 0, draws: 0, triangles: 0 };
      return;
    }
    let visFronts = 0, visDraws = 0, visTris = 0, builtNow = 0;
    for (const F of RIVERSIDE_FRONTS) {
      const dist = Math.hypot(p.x - F.cx, -p.z - F.cy) - F.r;
      let rec = this.builtFronts.get(F.id);
      if (dist < SHOW_R) {
        if (!rec && !fastMoving && builtNow < 1) {
          rec = this._buildFront(F);
          this.builtFronts.set(F.id, rec);
          builtNow++;
        }
        if (rec) {
          rec.group.visible = true;
          const cast = dist < 120;
          if (rec.castShadow !== cast) {
            rec.castShadow = cast;
            rec.group.traverse((o) => { if (o.isMesh && o.userData.dynamicShadow) o.castShadow = cast; });
          }
          visFronts++;
          visDraws += rec.draws;
          visTris += rec.tris;
        }
      } else if (rec) {
        rec.group.visible = false;
      }
    }
    this.stats = { fronts: visFronts, draws: visDraws, triangles: visTris };
  }

  dispose() {
    for (const rec of this.builtFronts.values()) {
      this.group.remove(rec.group);
      rec.group.traverse((o) => { if (o.isInstancedMesh) o.dispose(); });
    }
    this.builtFronts.clear();
    for (const m of this.models.values()) m.geometry.dispose();
    this.material?.map?.dispose();
    this.material?.dispose();
  }
}
