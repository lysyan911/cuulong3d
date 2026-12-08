// Round 5B — Smallest An Giang Street & Yard Details (22 static props across towns & villages).
// Placed strictly from real buildings.tiles house fronts, rooftops & yards — NEVER on carriageways, NEVER on
// medians/verges without a house behind, NEVER in water (except tied_canal_boat moored at stilt-house waterlines).
// Speed Pass: merges all props in each 140 m cell into ONE single BufferGeometry draw call (near / far LOD,
// 1 shared material, zero shadow-map passes on small props), cutting 60-88 draws down to 2-4 draws total!
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { cloudUniforms, patchCloudShadow } from './render/atmosphere.js';
import { warm, applyShadowFlags } from './render/warmup.js';
import { queueTextureUploads, queueCpuJob, fetchBuffer } from './render/prepare.js';
import { hash12 } from './surface.js';

const CELL = 140;
const NEAR_R = 82;
const FAR_R = 145;
const MAX_CACHE = 16;
const BRIDGE_BIT = 1;
const STYLE = { tube: 0, block: 1, gable: 2, hip: 3, stilt: 4, khmer: 5, hall: 6 };

const FAR_KEEP = new Set([
  'rooftop_inox_tank', 'rooftop_solar_heater', 'bougainvillea_gate',
  'rural_haystack', 'drying_rice_mat', 'tied_canal_boat', 'shop_signboard', 'sugarcane_cart',
]);

function distSegSq(px, py, ax, ay, bx, by) {
  const dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy;
  let t = l2 > 1e-6 ? ((px - ax) * dx + (py - ay) * dy) / l2 : 0;
  if (t < 0) t = 0; else if (t > 1) t = 1;
  const ex = px - (ax + dx * t), ey = py - (ay + dy * t);
  return ex * ex + ey * ey;
}

function normalizeGeo(raw) {
  const g = raw.index ? raw.toNonIndexed() : raw.clone();
  for (const k of Object.keys(g.attributes)) {
    if (k !== 'position' && k !== 'normal' && k !== 'uv') g.deleteAttribute(k);
  }
  if (!g.attributes.normal) g.computeVertexNormals();
  return g;
}

export class StreetDetailsLayer {
  constructor(meta, terrain, buildings, roads3d, { mobile = false, modelsUrl = 'models/round5/', heroes = [] } = {}) {
    this.meta = meta;
    this.terrain = terrain;
    this.buildings = buildings;
    this.roads3d = roads3d;
    this.enabled = !mobile;
    this.modelsUrl = modelsUrl;
    this.ready = false;
    this.dead = false;

    this.heroClear = (heroes || []).filter((h) => h.asset?.tourist || h.postcard).map((h) => [
      h.x, h.y, Math.min(180, Math.max(h.width || 36, h.depth || 36) * 0.6 + 42),
    ]);

    this.group = new THREE.Group();
    this.group.name = 'street-details';
    this.group.matrixAutoUpdate = false;

    this.modelsNear = new Map();
    this.modelsFar = new Map();
    this.material = null;
    this.cells = new Map();
    this.pendingCells = new Set();
    this.tick = 0;

    this._m = new THREE.Matrix4();
    this._q = new THREE.Quaternion();
    this._p = new THREE.Vector3();
    this._s = new THREE.Vector3();
    this._up = new THREE.Vector3(0, 1, 0);
    this._frustum = new THREE.Frustum();
    this._vp = new THREE.Matrix4();
    this._box = new THREE.Box3();
    this._lastCam = new THREE.Vector3(Infinity, Infinity, Infinity);
    this._lastDir = new THREE.Vector3();
    this._dir = new THREE.Vector3();
    this.stats = { cells: 0, draws: 0, triangles: 0, props: 0 };
  }

  async load(priority = 0) {
    if (!this.enabled || this.dead) return;
    const [nearBuf, farBuf] = await Promise.all([
      fetchBuffer(this.modelsUrl + 'street-details-near.glb', priority),
      fetchBuffer(this.modelsUrl + 'street-details-far.glb', priority),
    ]);
    if (this.dead) return;

    const loader = new GLTFLoader();
    const parse = (buf) => queueCpuJob(
      () => new Promise((res, rej) => loader.parse(buf, this.modelsUrl, res, rej)),
      priority, { heavy: true },
    );
    const [nearGltf, farGltf] = await Promise.all([parse(nearBuf), parse(farBuf)]);
    if (this.dead) return;

    let sharedMat = null;
    const collect = (scene, map) => {
      scene.traverse((o) => {
        if (!o.isMesh) return;
        if (!sharedMat) sharedMat = o.material;
        const g = normalizeGeo(o.geometry);
        map.set(o.name, { geometry: g, triangles: g.attributes.position.count / 3 });
      });
    };
    collect(nearGltf.scene, this.modelsNear);
    collect(farGltf.scene, this.modelsFar);
    if (!sharedMat || !this.modelsNear.size) throw Error('street-details GLB empty');

    sharedMat.side = THREE.DoubleSide;
    sharedMat.roughness = 0.72;
    sharedMat.metalness = 0.14;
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
    if (!this.dead) this.ready = true;
  }

  _buildCell(gx, gz) {
    const key = `${gx}_${gz}`;
    const minX = gx * CELL, maxX = minX + CELL;
    const minZ = gz * CELL, maxZ = minZ + CELL;
    const midX = minX + CELL * 0.5, midN = -(minZ + CELL * 0.5);
    const ex = this.meta.vert_exag;
    const surf = this.terrain.surface;

    const roadSegs = [];
    if (this.roads3d?.tiles) {
      for (const T of this.roads3d.tiles) {
        if (Math.abs(T.cx - midX) > 2200 || Math.abs(-T.cz - midN) > 2200) continue;
        const D = T.data;
        for (let c = T.first; c < T.first + T.count; c++) {
          if (D.flags[c] & BRIDGE_BIT) continue;
          const np = D.npts[c], s0 = D.starts[c], hw = D.width[c] / 8;
          for (let i = 0; i < np - 1; i++) {
            const ax = D.cx + D.xy[(s0 + i) * 2] * 0.5, ay = D.cy + D.xy[(s0 + i) * 2 + 1] * 0.5;
            const bx = D.cx + D.xy[(s0 + i + 1) * 2] * 0.5, by = D.cy + D.xy[(s0 + i + 1) * 2 + 1] * 0.5;
            if (Math.max(ax, bx) < minX - 24 || Math.min(ax, bx) > maxX + 24) continue;
            if (Math.max(ay, by) < -maxZ - 24 || Math.min(ay, by) > -minZ + 24) continue;
            roadSegs.push([ax, ay, bx, by, hw]);
          }
        }
      }
    }

    const houses = [];
    const tileHalf = this.buildings.tileM * 0.5 + CELL;
    for (const T of this.buildings.tiles) {
      if (Math.abs(T.cx - midX) > tileHalf || Math.abs(-T.cz - midN) > tileHalf) continue;
      const D = T.data;
      if (!D) continue;
      for (const [, start, count] of T.ranges) {
        for (let i = start; i < start + count; i++) {
          const flg = D.iC[i * 4 + 3];
          if (flg === 3) continue;
          const hx = D.iA[i * 4], hy = D.iA[i * 4 + 1], hz = D.iA[i * 4 + 2], th = D.iA[i * 4 + 3];
          if (hx < minX - 16 || hx > maxX + 16 || hz < minZ - 16 || hz > maxZ + 16) continue;
          const W = D.iB[i * 3], Dep = D.iB[i * 3 + 1], H = D.iB[i * 3 + 2];
          const style = D.iC[i * 4];
          const inCell = hx >= minX && hx < maxX && hz >= minZ && hz < maxZ;
          houses.push({ x: hx, gy: hy, z: hz, th, W, D: Dep, H, style, inCell, c: Math.cos(th), s: Math.sin(th) });
        }
      }
    }

    const onRoad = (x, yN, pad = 1.6) => {
      for (let i = 0; i < roadSegs.length; i++) {
        const r = roadSegs[i], lim = r[4] + pad;
        if (distSegSq(x, yN, r[0], r[1], r[2], r[3]) < lim * lim) return true;
      }
      return false;
    };
    const inAnyHouse = (px, pz, selfIdx, pad = 0.35) => {
      for (let i = 0; i < houses.length; i++) {
        if (i === selfIdx) continue;
        const h = houses[i];
        const dx = px - h.x, dz = pz - h.z;
        if (dx * dx + dz * dz > 400) continue;
        const f = dx * h.c - dz * h.s;
        const r = dx * h.s + dz * h.c;
        if (Math.abs(f) < h.D * 0.5 + pad && Math.abs(r) < h.W * 0.5 + pad) return true;
      }
      return false;
    };
    const inHero = (x, yN) => {
      for (let i = 0; i < this.heroClear.length; i++) {
        const c = this.heroClear[i];
        const dx = x - c[0], dy = yN - c[1];
        if (dx * dx + dy * dy < c[2] * c[2]) return true;
      }
      return false;
    };

    const nearParts = [];
    const farParts = [];
    let propCount = 0;
    const push = (name, x, y, z, rotY, sc = 1.0) => {
      const mn = this.modelsNear.get(name);
      if (!mn) return;
      this._p.set(x, y, z);
      this._q.setFromAxisAngle(this._up, rotY);
      this._s.set(sc, sc, sc);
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
      propCount++;
    };
    const canGround = (px, pz, hi, roadPad = 1.6, housePad = 0.35) => {
      const yN = -pz;
      if (surf && surf.waterAt(px, yN) >= 0.44) return false;
      if (onRoad(px, yN, roadPad)) return false;
      if (inAnyHouse(px, pz, hi, housePad)) return false;
      return true;
    };

    for (let hi = 0; hi < houses.length; hi++) {
      const h = houses[hi];
      if (!h.inCell) continue;
      const yN = -h.z;
      if (inHero(h.x, yN)) continue;

      const fx = h.c, fz = -h.s;
      const rx = h.s, rz =  h.c;
      const rotFront = Math.atan2(fx, fz);
      const r1 = hash12(Math.round(h.x * 2) + 3.1, Math.round(h.z * 2) - 5.7);
      const r2 = hash12(Math.round(h.x * 2) - 11.4, Math.round(h.z * 2) + 19.2);
      const r3 = hash12(Math.round(h.x * 2) + 27.8, Math.round(h.z * 2) + 7.3);
      const r4 = hash12(Math.round(h.x * 2) - 31.1, Math.round(h.z * 2) - 17.6);
      const sideSgn = r4 < 0.5 ? 1 : -1;
      const pt = (df, dr) => [h.x + fx * df + rx * dr, h.z + fz * df + rz * dr];

      if (h.style === STYLE.tube || h.style === STYLE.block) {
        const dStep = h.D * 0.5 + 0.58;
        if (r1 < 0.50) {
          const [px, pz] = pt(dStep, sideSgn * Math.max(0.9, h.W * 0.38));
          if (canGround(px, pz, hi, 1.4)) {
            const kind = r1 < 0.24 ? 'bonsai_pot' : r1 < 0.40 ? 'flower_pot_pair' : 'lotus_jar';
            push(kind, px, this.terrain.heightAt(px, -pz) * ex, pz, rotFront + r3 * 1.2, 0.85 + r2 * 0.25);
          }
        }
        if (r2 < 0.24) {
          const [px, pz] = pt(h.D * 0.5 + 0.30, -sideSgn * Math.max(0.7, h.W * 0.36));
          if (canGround(px, pz, hi, 1.3, 0.15)) {
            push('altar_ong_dia', px, this.terrain.heightAt(px, -pz) * ex, pz, rotFront);
          }
        }
        if (r3 < 0.30) {
          const [px, pz] = pt(h.D * 0.5 + 0.12, sideSgn * (h.W * 0.45));
          push('electric_meter', px, h.gy, pz, rotFront);
        }
        if (h.style === STYLE.tube && r2 > 0.65 && h.H >= 5.5) {
          const [px, pz] = pt(h.D * 0.5 + 0.62, sideSgn * (h.W * 0.44));
          if (!onRoad(px, -pz, 0.8)) push('shop_signboard', px, h.gy + 0.35, pz, rotFront + Math.PI * 0.5);
        }
        if (h.style === STYLE.tube && r1 > 0.76) {
          const [px, pz] = pt(h.D * 0.5 + 1.45, -sideSgn * 0.35);
          if (canGround(px, pz, hi, 2.5, 0.6)) {
            push(r1 > 0.91 ? 'sugarcane_cart' : 'cafe_stools_set', px, this.terrain.heightAt(px, -pz) * ex, pz, rotFront + (r3 - 0.5) * 0.3);
          }
        }
        if (h.H >= 5.5 && h.W >= 3.6 && h.D >= 7.0) {
          const roofY = h.gy + h.H + 0.15;
          if (r1 < 0.44) {
            const [tx, tz] = pt(-h.D * 0.22, -sideSgn * Math.min(1.0, h.W * 0.20));
            push('rooftop_inox_tank', tx, roofY, tz, rotFront + (r4 < 0.5 ? 0 : Math.PI * 0.5), 0.92);
          }
          if (r2 < 0.26) {
            const [sx, sz] = pt(h.D * 0.14, sideSgn * Math.min(0.9, h.W * 0.18));
            push('rooftop_solar_heater', sx, roofY, sz, Math.PI * 0.15, 0.90);
          }
          if (r3 < 0.28) {
            const [ax, az] = pt(h.D * 0.35, -sideSgn * Math.min(1.2, h.W * 0.32));
            push('rooftop_tv_antenna', ax, roofY, az, r4 * Math.PI);
          }
        }
      } else if (h.style === STYLE.gable || h.style === STYLE.hip || h.style === STYLE.khmer) {
        if (r1 < 0.44) {
          const [px, pz] = pt(h.D * 0.5 + 2.4, sideSgn * Math.min(2.2, h.W * 0.32));
          if (canGround(px, pz, hi, 2.0, 0.8)) {
            const gy = this.terrain.heightAt(px, -pz) * ex;
            if (r1 < 0.13 && !onRoad(px, -pz, 3.0)) push('bougainvillea_gate', px, gy, pz, rotFront);
            else push('altar_thien', px, gy, pz, rotFront);
          }
        }
        if (r2 < 0.54) {
          const [px, pz] = pt(h.D * 0.5 + 0.95, -sideSgn * Math.min(2.0, h.W * 0.34));
          if (canGround(px, pz, hi, 1.6, 0.4)) {
            const kind = r2 < 0.18 ? 'porch_hammock' : r2 < 0.36 ? 'bonsai_pot' : r2 < 0.46 ? 'flower_pot_pair' : 'lotus_jar';
            push(kind, px, this.terrain.heightAt(px, -pz) * ex, pz, rotFront + (kind === 'porch_hammock' ? Math.PI * 0.5 : r3));
          }
        }
        if (r3 < 0.48) {
          const [px, pz] = pt(0.2, sideSgn * (h.W * 0.5 + 1.05));
          if (canGround(px, pz, hi, 1.5, 0.45)) {
            push('lu_jar_pair', px, this.terrain.heightAt(px, -pz) * ex, pz, rotFront + r1);
          }
        }
        if (r4 < 0.68) {
          const [px, pz] = pt(-0.6 + (r1 - 0.5) * 3.0, -sideSgn * (h.W * 0.5 + 2.5));
          if (canGround(px, pz, hi, 2.4, 1.1)) {
            const gy = this.terrain.heightAt(px, -pz) * ex;
            const kind = r4 < 0.17 ? 'clothesline'
              : r4 < 0.28 ? 'rural_haystack'
              : r4 < 0.38 ? 'drying_rice_mat'
              : r4 < 0.50 ? 'firewood_stack'
              : r4 < 0.60 ? 'chicken_coop' : 'fishing_traps';
            push(kind, px, gy, pz, rotFront + r2 * Math.PI);
          }
        }
        if (r1 > 0.78 && h.H > 2.4) {
          push('rooftop_tv_antenna', h.x, h.gy + h.H + 0.5, h.z, r3 * Math.PI);
        }
      } else if (h.style === STYLE.stilt) {
        if (r1 < 0.52) {
          const [px, pz] = pt(h.D * 0.5 + 1.0, sideSgn * 1.2);
          if (canGround(px, pz, hi, 1.5, 0.4)) {
            push(r1 < 0.26 ? 'lu_jar_pair' : 'fishing_traps', px, this.terrain.heightAt(px, -pz) * ex, pz, rotFront + r2);
          }
        }
        if (r2 < 0.50 && surf) {
          for (const [df, dr] of [[-h.D * 0.5 - 2.8, 0], [h.D * 0.5 + 2.8, 0], [0, sideSgn * (h.W * 0.5 + 2.8)]]) {
            const [bx, bz] = pt(df, dr);
            if (surf.waterAt(bx, -bz) >= 0.54) {
              const wy = surf.waterHeight(bx, -bz);
              push('tied_canal_boat', bx, wy + 0.04, bz, rotFront + Math.PI * 0.5 + (r3 - 0.5) * 0.45);
              break;
            }
          }
        }
      }
    }

    // Merge into 1 single draw call per LOD per cell (zero shadow-map overhead for tiny props!)
    const group = new THREE.Group();
    group.name = 'sd-' + key;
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
    return { key, gx, gz, group, nearMesh, farMesh, trisNear, trisFar, props: propCount, last: this.tick };
  }

  update(camera, fastFly = false) {
    if (!this.ready || this.dead) return;
    this.tick++;
    const cp = camera.position;
    if (cp.y > 190) {
      if (this.group.visible) {
        this.group.visible = false;
        this.stats.cells = 0; this.stats.draws = 0; this.stats.triangles = 0; this.stats.props = 0;
      }
      return;
    }
    this.group.visible = true;
    camera.getWorldDirection(this._dir);
    if (this.cells.size && cp.distanceToSquared(this._lastCam) < 4 && this._dir.dot(this._lastDir) > 0.998 && this.tick % 12 !== 0) return;
    this._lastCam.copy(cp);
    this._lastDir.copy(this._dir);

    this._vp.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    this._frustum.setFromProjectionMatrix(this._vp);

    const cgx = Math.floor(cp.x / CELL), cgz = Math.floor(cp.z / CELL);
    const wanted = [];
    for (let dz = -1; dz <= 1; dz++) {
      for (let dx = -1; dx <= 1; dx++) {
        const gx = cgx + dx, gz = cgz + dz;
        const x0 = gx * CELL, z0 = gz * CELL;
        this._box.min.set(x0 - 8, -4, z0 - 8);
        this._box.max.set(x0 + CELL + 8, 45, z0 + CELL + 8);
        const d = this._box.distanceToPoint(cp);
        if (d <= FAR_R && this._frustum.intersectsBox(this._box)) wanted.push({ gx, gz, key: `${gx}_${gz}`, d });
      }
    }
    wanted.sort((a, b) => a.d - b.d);

    if (!fastFly && this.pendingCells.size === 0) {
      for (let i = 0; i < wanted.length; i++) {
        const w = wanted[i];
        if (!this.cells.has(w.key) && !this.pendingCells.has(w.key)) {
          this.pendingCells.add(w.key);
          queueCpuJob(() => {
            this.pendingCells.delete(w.key);
            if (this.dead || this.cells.has(w.key)) return;
            this.cells.set(w.key, this._buildCell(w.gx, w.gz));
            this._lastCam.set(Infinity, Infinity, Infinity);
          }, 1, { heavy: true });
          break;
        }
      }
    }

    for (const c of this.cells.values()) {
      c.group.visible = false;
      if (c.nearMesh) c.nearMesh.visible = false;
      if (c.farMesh) c.farMesh.visible = false;
    }

    let cells = 0, draws = 0, tris = 0, props = 0;
    for (let i = 0; i < wanted.length; i++) {
      const w = wanted[i];
      const c = this.cells.get(w.key);
      if (!c) continue;
      c.last = this.tick;
      const useNear = w.d <= NEAR_R;
      const mesh = useNear ? c.nearMesh : c.farMesh;
      if (!mesh) continue;
      c.group.visible = true;
      mesh.visible = true;
      cells++;
      draws++;
      tris += useNear ? c.trisNear : c.trisFar;
      props += c.props;
    }

    if (this.cells.size > MAX_CACHE) {
      const stale = [...this.cells.values()].filter((c) => !c.group.visible).sort((a, b) => a.last - b.last);
      for (const c of stale) {
        if (this.cells.size <= MAX_CACHE) break;
        c.group.removeFromParent();
        c.nearMesh?.geometry.dispose();
        c.farMesh?.geometry.dispose();
        this.cells.delete(c.key);
      }
    }

    this.stats.cells = cells;
    this.stats.draws = draws;
    this.stats.triangles = tris;
    this.stats.props = props;
  }

  dispose() {
    this.dead = true;
    this.ready = false;
    for (const c of this.cells.values()) {
      c.group.removeFromParent();
      c.nearMesh?.geometry.dispose();
      c.farMesh?.geometry.dispose();
    }
    this.cells.clear();
    for (const m of this.modelsNear.values()) m.geometry.dispose();
    for (const m of this.modelsFar.values()) m.geometry.dispose();
    this.material?.dispose();
    this.group.clear();
    this.group.removeFromParent();
  }
}
