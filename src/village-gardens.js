// Mekong Delta village home gardens (vườn) & Bảy Núi Khmer garden plots.
// Streams 120 m cells within 240 m around rural & village houses (buildings.tiles), filling the open land
// around and between village houses with banana, coconut, areca, mango, jackfruit, papaya, water spinach ponds
// (ao rau muống), hedges (green, hibiscus, bougainvillea), taro groundcover, vegetable beds, and in Bảy Núi
// (Tri Tôn / Tịnh Biên / Thới Sơn / Ba Chúc) thốt nốt palms and Khmer split-palm garden fences.
// Strictly avoids roads (roads3d), water (surface.waterAt), rice fields (surface.cropAt), houses, and site clearings.
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { cloudUniforms, patchCloudShadow } from './render/atmosphere.js';
import { warm, applyShadowFlags } from './render/warmup.js';
import { queueTextureUploads, queueCpuJob, fetchBuffer } from './render/prepare.js';
import { hash12 } from './surface.js';
import { treeExcluded } from './tree-exclusions.js';

const CELL = 120;
const RANGE = 195;
const MAX_CELLS = 20;
const MAX_DRAWS = 26;
const MAX_TRIS = 110000;
const inBayNui = (x, yN) => x < -12500 && yN < 11500 && yN > -28000;

// Dense paved urban town centres (skip rural home-garden scatter inside urban cores so town FPS stays >= 55)
const URBAN_CORES = [
  [28700, -20350, 1650], // Long Xuyên downtown
  [-6100,  15450, 1300], // Châu Đốc downtown
  [ 7150,  25380,  850], // Tân Châu centre
  [-19070, -16545, 650], // Tri Tôn town centre
  [-24800,   4105, 550], // Tịnh Biên centre
  [-29143,  -8383, 550], // Ba Chúc centre
];
const inUrbanCore = (x, yN) => URBAN_CORES.some(([cx, cy, r]) => (x - cx) * (x - cx) + (yN - cy) * (yN - cy) < r * r);

export class VillageGardensLayer {
  constructor(meta, terrain, buildings, trees, grass, { mobile = false, heroes = [] } = {}) {
    this.meta = meta;
    this.terrain = terrain;
    this.buildings = buildings;
    this.trees = trees;
    this.grass = grass;
    this.enabled = !mobile;
    this.ready = false;
    // Keep tourist landmark plazas & postcard courtyards clear of procedural village gardens
    this.heroClear = (heroes || []).filter((h) => h.asset?.tourist || h.postcard).map((h) => [
      h.x, h.y, Math.min(220, Math.max(h.width || 40, h.depth || 40) * 0.65 + 55),
    ]);
    this.group = new THREE.Group();
    this.group.name = 'village-gardens';
    this.group.matrixAutoUpdate = false;
    this.models = new Map();
    this.cells = new Map();
    this.tick = 0;
    this.frustum = new THREE.Frustum();
    this.vp = new THREE.Matrix4();
    this._lastCam = new THREE.Vector3(Infinity, Infinity, Infinity);
    this._lastDir = new THREE.Vector3();
    this._dir = new THREE.Vector3();
    this._dirty = true;
    this._m = new THREE.Matrix4();
    this._q = new THREE.Quaternion();
    this._p = new THREE.Vector3();
    this._s = new THREE.Vector3();
    this._up = new THREE.Vector3(0, 1, 0);
    this.stats = { cells: 0, draws: 0, triangles: 0, trees: 0 };
  }

  async load(priority = 0) {
    if (!this.enabled) return;
    const [manifest, buf] = await Promise.all([
      fetch('models/round3/gardens.json').then((r) => { if (!r.ok) throw Error('Gardens manifest missing'); return r.json(); }),
      fetchBuffer('models/round3/gardens.glb', priority),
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
    if (!sharedMat || !this.models.size) throw Error('Gardens GLB empty');
    sharedMat.alphaTest = 0.42;
    sharedMat.transparent = false;
    sharedMat.side = THREE.DoubleSide;
    sharedMat.roughness = 0.86;
    sharedMat.metalness = 0;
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
    this._dirty = true;
  }

  _buildCell(ci, cj) {
    const x0 = ci * CELL, y0 = cj * CELL, x1 = x0 + CELL, y1 = y0 + CELL;
    const cx = x0 + CELL * 0.5, cy = y0 + CELL * 0.5;
    const group = new THREE.Group();
    group.matrixAutoUpdate = false;

    if (inUrbanCore(cx, cy)) {
      return { key: `${ci}_${cj}`, group, empty: true, used: this.tick, tris: 0, draws: 0, treeCount: 0 };
    }

    const surf = this.terrain.surface, wet = this.terrain.wetland, ex = this.meta.vert_exag;
    const hasLakes = !!this.terrain.lakeGrid;
    const excl = this.trees?.treeExclusions || [];

    // Gather houses in or near this 120 m cell (extended +/-45 m so village open-land gaps know nearby houses)
    const allHouses = [];
    const ruralHouses = [];
    let tubeCount = 0;
    const pad = 45;
    const tileHalf = this.buildings.tileM * 0.5 + 50;
    for (const T of this.buildings.tiles) {
      if (Math.abs(T.cx - cx) > tileHalf + CELL || Math.abs(-T.cz - cy) > tileHalf + CELL) continue;
      const D = T.data;
      if (!D) continue;
      for (const [, start, count] of T.ranges) {
        for (let i = start; i < start + count; i++) {
          if (D.iC[i * 4 + 3] === 3) continue; // hidden
          const hx = D.iA[i * 4], hy = -D.iA[i * 4 + 2];
          if (hx < x0 - pad || hx > x1 + pad || hy < y0 - pad || hy > y1 + pad) continue;
          const W = D.iB[i * 3], Dep = D.iB[i * 3 + 1], th = D.iA[i * 4 + 3], st = D.iC[i * 4];
          allHouses.push({ x: hx, y: hy, W, D: Dep, c: Math.cos(th), s: Math.sin(th), th, st });
          if (hx >= x0 && hx < x1 && hy >= y0 && hy < y1) {
            if (st === 0) tubeCount++;
            else if ((st === 2 || st === 3 || st === 4 || st === 5) && W * Dep < 320) {
              ruralHouses.push({ x: hx, y: hy, W, D: Dep, th, st });
            }
          }
        }
      }
    }

    // Skip cells with zero houses nearby (open rice fields / rivers) or dense town shophouse blocks
    if (!allHouses.length || (tubeCount >= 22 && tubeCount > ruralHouses.length * 1.1)) {
      return { key: `${ci}_${cj}`, group, empty: true, used: this.tick, tris: 0, draws: 0, treeCount: 0 };
    }

    const roads = this.grass ? this.grass.roadsNear(x0, y0, x1, y1) : [];

    const clearOfRoads = (x, y, extra) => {
      for (let k = 0; k < roads.length; k += 5) {
        const ax = roads[k], ay = roads[k + 1], dx = roads[k + 2] - ax, dy = roads[k + 3] - ay;
        const l2 = dx * dx + dy * dy;
        let t = l2 > 0 ? ((x - ax) * dx + (y - ay) * dy) / l2 : 0;
        if (t < 0) t = 0; else if (t > 1) t = 1;
        const rx = x - ax - dx * t, ry = y - ay - dy * t, cl = roads[k + 4] + extra;
        if (rx * rx + ry * ry < cl * cl) return false;
      }
      return true;
    };

    const clearOfHouses = (x, y, margin) => {
      for (let i = 0; i < allHouses.length; i++) {
        const h = allHouses[i];
        const dx = x - h.x, dy = y - h.y;
        const lim = (h.W + h.D) * 0.5 + margin;
        if (Math.abs(dx) > lim || Math.abs(dy) > lim) continue;
        const lx = dx * h.c + dy * h.s, ly = -dx * h.s + dy * h.c;
        if (Math.abs(lx) < h.D * 0.5 + margin && Math.abs(ly) < h.W * 0.5 + margin) return false;
      }
      return true;
    };

    const nearestHouse = (x, y, maxR) => {
      let best = null, bestD2 = maxR * maxR;
      for (let i = 0; i < allHouses.length; i++) {
        const h = allHouses[i], dx = x - h.x, dy = y - h.y, d2 = dx * dx + dy * dy;
        if (d2 < bestD2) { bestD2 = d2; best = h; }
      }
      return best;
    };

    const occupied = new Set();
    const claimSlot = (x, y, step = 3.2) => {
      const gx = Math.floor(x / step), gy = Math.floor(y / step);
      const k = gx * 100003 + gy;
      if (occupied.has(k)) return false;
      occupied.add(k);
      return true;
    };

    const byModel = new Map();
    const pushModel = (id, x, y, yaw, sx, sy, sz, sink = 0.04) => {
      if (!this.models.has(id)) return;
      const h = this.terrain.heightAt(x, y) * ex - sink;
      let arr = byModel.get(id);
      if (!arr) { arr = []; byModel.set(id, arr); }
      arr.push([x, h, -y, yaw, sx, sy, sz]);
    };

    const treeRecs = [];
    const spIdx = this.trees?.speciesIndex || {};
    const pushTree = (spName, x, y, sc, seed) => {
      const sp = spIdx[spName];
      if (sp === undefined) return;
      const h = this.terrain.heightAt(x, y) * ex - 0.18;
      treeRecs.push([x, h, -y, seed * 6.283, sc, 0.86 + ((seed * 7.3) % 1) * 0.28, seed, sp]);
    };

    const satGreen = (x, y) => {
      if (!this.grass) return 0.55;
      const sat = this.grass.pixel('sat', x, y);
      if (!sat) return 0.55;
      const R = sat[0] / 255, G = sat[1] / 255, B = sat[2] / 255;
      return Math.min(1, Math.max(0, (G - Math.max(R, B) * 0.94) * 12 + 0.30));
    };

    const landValid = (x, y) => {
      if (surf && (surf.waterAt(x, y) > 0.12 || surf.cropAt(x, y) > 0.22)) return false;
      if (wet && wet.floodAt(x, y) > 0.20) return false;
      if (hasLakes && this.terrain.inLake(x, y, 4)) return false;
      if (excl.length && treeExcluded(excl, x, y)) return false;
      for (let i = 0; i < this.heroClear.length; i++) {
        const hc = this.heroClear[i], dx = x - hc[0], dy = y - hc[1];
        if (dx * dx + dy * dy < hc[2] * hc[2]) return false;
      }
      if (this.grass) {
        const lu = this.grass.pixel('crop', x, y);
        if (lu && lu[1] > 165) return false; // hard-paved urban surface only
      }
      return true;
    };

    const bayNui = inBayNui(cx, cy);
    let pondCount = 0;

    // Pass 1: Immediate house-border gardens (hedges, Khmer fences, papaya, banana, taro right beside rural yards)
    const maxHouses = Math.min(ruralHouses.length, 32);
    for (let hi = 0; hi < maxHouses; hi++) {
      const H = ruralHouses[hi];
      const baseSeed = H.x * 0.13 + H.y * 0.29;
      const baseR = Math.max(H.W, H.D) * 0.5 + 2.2;
      for (let k = 0; k < 5; k++) {
        const r1 = hash12(baseSeed + k * 13.7, hi * 7.3 + 1.1);
        const r2 = hash12(hi * 11.1 + k * 5.9, baseSeed + 3.7);
        const r3 = hash12(k * 19.3 + hi, baseSeed * 1.7 + 9.2);
        const ang = r1 * Math.PI * 2;
        const rad = baseR + r2 * 9.5;
        const x = H.x + Math.cos(ang) * rad;
        const y = H.y + Math.sin(ang) * rad;
        if (x < x0 || x >= x1 || y < y0 || y >= y1) continue;
        if (!landValid(x, y) || !clearOfRoads(x, y, 1.5) || !clearOfHouses(x, y, 1.4) || !claimSlot(x, y, 2.8)) continue;
        if (bayNui && k === 0 && r3 < 0.72) {
          pushModel('khmer-garden-fence', x, y, H.th + (r2 > 0.5 ? 0 : Math.PI * 0.5), 1.0 + r1 * 0.35, 1.0 + r2 * 0.15, 1.0, 0.05);
        } else if (r3 < 0.28) {
          const hKind = r1 < 0.42 ? 'garden-hedge' : (r1 < 0.76 ? 'hibiscus-hedge' : 'boug-hedge');
          pushModel(hKind, x, y, H.th + (r2 > 0.5 ? 0 : Math.PI * 0.5), 1.0 + r1 * 0.45, 0.95 + r2 * 0.35, 1.0 + r1 * 0.3);
        } else if (r3 < 0.54) {
          pushModel('taro-clump', x, y, r1 * 6.283, 1.15 + r2 * 0.55, 1.0 + r1 * 0.35, 1.15 + r2 * 0.55);
        } else if (r3 < 0.74) {
          pushModel(r1 < 0.6 ? 'papaya' : 'jackfruit', x, y, r2 * 6.283, 0.95 + r1 * 0.3, 0.95 + r1 * 0.3, 0.95 + r1 * 0.3);
        } else if (r3 < 0.88) {
          pushTree('banana', x, y, 0.82 + r2 * 0.35, r1);
        } else {
          pushModel('veg-bed', x, y, H.th, 1.05 + r2 * 0.35, 1.05, 1.05 + r1 * 0.35);
        }
      }
    }

    // Pass 2: Open-land village home-garden clusters (vườn) filling the 10–52 m bare-dirt gaps between rural houses!
    // Uses an 8.5 m jittered grid across the 120 m cell, gated by proximity to village houses + satellite greenness.
    const STEP = 8.5;
    for (let gy = y0 + 4.25; gy < y1; gy += STEP) {
      for (let gx = x0 + 4.25; gx < x1; gx += STEP) {
        const r1 = hash12(gx * 0.17 + 3.1, gy * 0.23 - 7.4);
        const r2 = hash12(gy * 0.19 + 11.7, gx * 0.13 + 5.2);
        const r3 = hash12(gx * 0.31 + gy * 0.07, 19.3);
        const x = gx + (r1 - 0.5) * (STEP * 0.80);
        const y = gy + (r2 - 0.5) * (STEP * 0.80);
        if (x < x0 || x >= x1 || y < y0 || y >= y1) continue;

        const nh = nearestHouse(x, y, 52);
        if (!nh) continue; // only on open land within the village settlement belt, never out in empty fields!
        if (!landValid(x, y)) continue;

        const green = satGreen(x, y);
        const keepProb = 0.62 + 0.36 * green; // satellite-greenness weighted, with rural vườn floor over dry-season soil
        if (r3 > keepProb) continue;

        const r4 = hash12(gx * 0.41 - gy * 0.29, r3 * 31.7);
        // Water spinach pond (ao rau muống) on flat open gaps between village houses
        if (pondCount < 4 && r4 < (bayNui ? 0.06 : 0.14)) {
          if (clearOfRoads(x, y, 3.8) && clearOfHouses(x, y, 3.6) && claimSlot(x, y, 7.5)) {
            const h0 = this.terrain.heightAt(x, y), h1 = this.terrain.heightAt(x + 2.8, y), h2 = this.terrain.heightAt(x, y + 2.8);
            if (Math.abs(h1 - h0) < 0.38 && Math.abs(h2 - h0) < 0.38) {
              pushModel('water-spinach-pond', x, y, nh.th + (r1 > 0.5 ? 0 : Math.PI * 0.5), 1.05 + r2 * 0.38, 1.0, 1.05 + r1 * 0.35, 0.02);
              // Tuck a banana clump or taro right beside the pond bund
              const bx = x + Math.cos(r1 * 6.28) * 3.2, by = y + Math.sin(r1 * 6.28) * 3.2;
              if (bx >= x0 && bx < x1 && by >= y0 && by < y1 && landValid(bx, by) && clearOfRoads(bx, by, 1.5) && clearOfHouses(bx, by, 1.5)) {
                pushTree('banana', bx, by, 0.85 + r2 * 0.3, r2);
              }
              pondCount++;
              continue;
            }
          }
        }

        if (!clearOfRoads(x, y, 1.6) || !clearOfHouses(x, y, 1.5) || !claimSlot(x, y, 3.2)) continue;

        if (bayNui) {
          if (r4 < 0.20) pushTree('thotnot', x, y, 0.72 + r2 * 0.28, r1);
          else if (r4 < 0.36) pushTree('banana', x, y, 0.80 + r2 * 0.34, r1);
          else if (r4 < 0.48) pushTree('fruit', x, y, 0.75 + r2 * 0.28, r1);
          else if (r4 < 0.62) pushModel(r1 < 0.52 ? 'papaya' : 'jackfruit', x, y, r2 * 6.283, 0.95 + r1 * 0.3, 0.95 + r1 * 0.3, 0.95 + r1 * 0.3);
          else if (r4 < 0.74) pushModel('khmer-garden-fence', x, y, nh.th + (r2 > 0.5 ? 0 : Math.PI * 0.5), 1.05 + r1 * 0.3, 1.0, 1.0, 0.05);
          else if (r4 < 0.88) pushModel('taro-clump', x, y, r1 * 6.283, 1.2 + r2 * 0.6, 1.0 + r1 * 0.35, 1.2 + r2 * 0.6);
          else pushModel(r1 < 0.5 ? 'garden-hedge' : 'veg-bed', x, y, nh.th, 1.05 + r2 * 0.35, 1.0, 1.05 + r1 * 0.35);
        } else {
          if (r4 < 0.18) pushTree('banana', x, y, 0.82 + r2 * 0.36, r1);
          else if (r4 < 0.28) pushTree('coconut', x, y, 0.76 + r2 * 0.32, r1);
          else if (r4 < 0.36) pushTree('areca', x, y, 0.75 + r2 * 0.30, r1);
          else if (r4 < 0.45) pushTree('fruit', x, y, 0.76 + r2 * 0.30, r1);
          else if (r4 < 0.56) pushModel('papaya', x, y, r2 * 6.283, 0.95 + r1 * 0.32, 0.95 + r1 * 0.32, 0.95 + r1 * 0.32);
          else if (r4 < 0.64) pushModel('jackfruit', x, y, r2 * 6.283, 0.92 + r1 * 0.30, 0.92 + r1 * 0.30, 0.92 + r1 * 0.30);
          else if (r4 < 0.78) {
            const hKind = r1 < 0.44 ? 'garden-hedge' : (r1 < 0.78 ? 'hibiscus-hedge' : 'boug-hedge');
            pushModel(hKind, x, y, nh.th + (r2 > 0.5 ? 0 : Math.PI * 0.5), 1.05 + r1 * 0.45, 0.95 + r2 * 0.35, 1.05 + r1 * 0.35);
          } else if (r4 < 0.91) {
            pushModel('taro-clump', x, y, r1 * 6.283, 1.25 + r2 * 0.65, 1.0 + r1 * 0.40, 1.25 + r2 * 0.65);
          } else {
            pushModel('veg-bed', x, y, nh.th, 1.05 + r2 * 0.38, 1.05, 1.05 + r1 * 0.38);
          }
        }
      }
    }

    const box = new THREE.Box3();
    let tris = 0, draws = 0;
    const _p = this._p, _q = this._q, _s = this._s, _up = this._up, _m = this._m;

    for (const [id, list] of byModel) {
      if (!list.length) continue;
      const mod = this.models.get(id);
      const mesh = new THREE.InstancedMesh(mod.geometry, this.material, list.length);
      mesh.name = `garden-${id}`;
      mesh.matrixAutoUpdate = false;
      mesh.raycast = () => {};
      for (let i = 0; i < list.length; i++) {
        const [x, y, z, yaw, sx, sy, sz] = list[i];
        _p.set(x, y, z); _q.setFromAxisAngle(_up, yaw); _s.set(sx, sy, sz);
        _m.compose(_p, _q, _s);
        mesh.setMatrixAt(i, _m);
        box.expandByPoint(_p);
      }
      mesh.instanceMatrix.needsUpdate = true;
      const small = id === 'taro-clump' || id === 'veg-bed' || id === 'water-spinach-pond';
      if (small) mesh.userData.noShadow = true;
      else mesh.userData.dynamicShadow = true;
      applyShadowFlags(mesh);
      const sp = new THREE.Sphere(new THREE.Vector3(cx, this.terrain.heightAt(cx, cy) * ex, -cy), CELL * 0.85);
      mesh.boundingSphere = sp;
      mesh.computeBoundingSphere = () => {};
      group.add(mesh);
      tris += list.length * mod.triangles;
      draws++;
    }

    // Add full-LOD trees (banana, coconut, areca, mango, thốt nốt) via existing trees.js treeChunk!
    let treeGroup = null;
    if (treeRecs.length && this.trees) {
      treeGroup = new THREE.Group();
      treeGroup.matrixAutoUpdate = false;
      const ground = this.terrain.heightAt(cx, cy) * ex;
      const sp = new THREE.Sphere(new THREE.Vector3(cx, ground, -cy), CELL * 0.85 + 20);
      const T = { cx, ground, cz: -cy };
      const buckets = this.trees.models.map(() => []);
      for (const r of treeRecs) {
        buckets[r[7]].push(r);
        box.expandByPoint(_p.set(r[0], r[1] + 10, r[2]));
      }
      this.trees.treeChunk(treeGroup, buckets, T, sp);
      this.trees.closePosition.set(Infinity, Infinity, Infinity);
      group.add(treeGroup);
    }

    if (box.isEmpty()) {
      return { key: `${ci}_${cj}`, group, empty: true, used: this.tick, tris: 0, draws: 0, treeCount: 0 };
    }
    box.expandByScalar(4);
    group.userData.occBox = box;
    this.group.add(group);
    return { key: `${ci}_${cj}`, group, treeGroup, empty: false, used: this.tick, tris, draws, treeCount: treeRecs.length, cx, cz: -cy };
  }

  _disposeCell(cell) {
    if (!cell || cell.empty) return;
    if (cell.treeGroup && this.trees) this.trees.closeChunks.delete(cell.treeGroup);
    this.group.remove(cell.group);
    cell.group.traverse((o) => {
      if (o.isInstancedMesh) o.dispose();
      else if (o.isMesh && o.geometry.isInstancedBufferGeometry) {
        for (const k of ['position', 'normal', 'uv', 'aPart', 'aColor', 'aQuad']) o.geometry.deleteAttribute(k);
        o.geometry.index = null;
        o.geometry.dispose();
      }
    });
  }

  update(camera, fastMoving = false) {
    if (!this.ready || !this.enabled || !this.group.visible) return;
    const p = camera.position;
    const camAlt = p.y - this.terrain.heightAt(p.x, -p.z) * this.meta.vert_exag;
    if (camAlt > 260) {
      for (const cell of this.cells.values()) if (!cell.empty) cell.group.visible = false;
      this.stats = { cells: 0, draws: 0, triangles: 0, trees: 0 };
      return;
    }
    this.tick++;
    camera.getWorldDirection(this._dir);
    if (!this._dirty && p.distanceToSquared(this._lastCam) < 4.0 && this._dir.dot(this._lastDir) > 0.999) return;
    this._lastCam.copy(p);
    this._lastDir.copy(this._dir);
    this._dirty = false;

    this.vp.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    this.frustum.setFromProjectionMatrix(this.vp);

    const i0 = Math.floor((p.x - RANGE) / CELL), i1 = Math.floor((p.x + RANGE) / CELL);
    const j0 = Math.floor((-p.z - RANGE) / CELL), j1 = Math.floor((-p.z + RANGE) / CELL);
    const want = [];
    for (let i = i0; i <= i1; i++) for (let j = j0; j <= j1; j++) {
      const dx = Math.max(Math.abs((i + 0.5) * CELL - p.x) - CELL * 0.5, 0);
      const dz = Math.max(Math.abs((j + 0.5) * CELL + p.z) - CELL * 0.5, 0);
      const d = Math.hypot(dx, dz);
      if (d <= RANGE) want.push([i, j, d]);
    }
    want.sort((a, b) => a[2] - b[2]);

    for (const cell of this.cells.values()) if (!cell.empty) cell.group.visible = false;

    let built = 0, draws = 0, tris = 0, visibleCells = 0, treeCount = 0;
    const deadline = performance.now() + 2.5;
    for (const [i, j, dist] of want) {
      const key = `${i}_${j}`;
      let cell = this.cells.get(key);
      if (!cell) {
        if (fastMoving || built >= 2 || (built > 0 && performance.now() >= deadline)) { this._dirty = true; continue; }
        cell = this._buildCell(i, j);
        this.cells.set(key, cell);
        built++;
      }
      cell.used = this.tick;
      if (cell.empty) continue;
      if (!this.frustum.intersectsBox(cell.group.userData.occBox)) continue;
      if (draws + cell.draws > MAX_DRAWS || tris + cell.tris > MAX_TRIS) continue;
      cell.group.visible = true;
      const cast = dist < 110;
      if (cell.castShadow !== cast) {
        cell.castShadow = cast;
        cell.group.traverse((o) => { if (o.isMesh && o.userData.dynamicShadow) o.castShadow = cast; });
      }
      draws += cell.draws;
      tris += cell.tris;
      treeCount += cell.treeCount;
      visibleCells++;
    }
    this.stats = { cells: visibleCells, draws, triangles: tris, trees: treeCount };

    if (this.cells.size > MAX_CELLS) {
      for (const cell of [...this.cells.values()].sort((a, b) => a.used - b.used)) {
        if (this.cells.size <= MAX_CELLS) break;
        if (!cell.empty && cell.group.visible) continue;
        this._disposeCell(cell);
        this.cells.delete(cell.key);
      }
    }
  }

  dispose() {
    for (const cell of this.cells.values()) this._disposeCell(cell);
    this.cells.clear();
    this.group.clear();
    for (const m of this.models.values()) m.geometry.dispose();
    this.material?.map?.dispose();
    this.material?.dispose();
  }
}
