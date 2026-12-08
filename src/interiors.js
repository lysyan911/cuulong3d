// Round 5A — Enterable An Giang House & Shop Interiors (19 distinct variants across 5 house families).
// Attaches furnished open-door interiors to the nearest kit houses within ~60 m of the camera (<= 12 active at once),
// hiding the closed kit shell while inside range and restoring it seamlessly when leaving.
// Stable spatial hash ensures adjacent neighbours differ (tạp hóa, nhà thuốc, quán cà phê, tiệm may/tóc, tiệm vàng,
// sửa máy, living room; clay/tin/garden rural 3-gian; fisher/net/family canal stilt; Bảy Núi Khmer & Châu Phong/Đa Phước Chăm;
// market café, quán ăn & dry-goods shop). Core 5 templates warm at boot; extra 14 variants stream lazily on demand (0 frames >100 ms).
import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { loadImageBitmapTexture, queueTextureUploads, queueCpuJob, fetchBuffer } from './render/prepare.js';
import { warm, applyShadowFlags } from './render/warmup.js';
import { hash12 } from './surface.js';

const BASE = 'models/kit/interiors/';
const STYLE = { tube: 0, block: 1, gable: 2, hip: 3, stilt: 4, khmer: 5, hall: 6 };

const CORE_IDS = [
  'interior-shophouse',
  'interior-rural-3gian',
  'interior-canal-stilt',
  'interior-khmer',
  'interior-market-cafe',
];

const SHOP_VARIANTS = [
  'interior-shophouse',
  'interior-shophouse-pharmacy',
  'interior-shophouse-cafe',
  'interior-shophouse-tailor',
  'interior-shophouse-gold',
  'interior-shophouse-repair',
  'interior-shophouse-living',
];
const MARKET_VARIANTS = ['interior-market-cafe', 'interior-market-eatery', 'interior-market-produce'];
const RURAL_VARIANTS  = ['interior-rural-3gian', 'interior-rural-tin', 'interior-rural-garden'];
const STILT_VARIANTS  = ['interior-canal-stilt', 'interior-canal-stilt-net', 'interior-canal-stilt-family'];
const KHMER_VARIANTS  = ['interior-khmer', 'interior-khmer-farm'];

function parseInteriorGlb(buf) {
  const dv = new DataView(buf), jsonLen = dv.getUint32(12, true);
  const g = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 20, jsonLen)));
  const binStart = 20 + jsonLen + 8;
  const acc = (i) => {
    const a = g.accessors[i], bv = g.bufferViews[a.bufferView];
    const off = binStart + (bv.byteOffset || 0) + (a.byteOffset || 0);
    const comps = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 }[a.type];
    if (a.componentType === 5126) return { arr: new Float32Array(buf.slice(off, off + a.count * comps * 4)), comps, norm: false };
    if (a.componentType === 5123) return { arr: new Uint16Array(buf.slice(off, off + a.count * comps * 2)), comps, norm: !!a.normalized };
    if (a.componentType === 5121) return { arr: new Uint8Array(buf.slice(off, off + a.count * comps)), comps, norm: !!a.normalized };
    return { arr: new Uint32Array(buf.slice(off, off + a.count * comps * 4)), comps, norm: false };
  };
  const meshes = [];
  for (const nd of g.nodes) {
    if (nd.mesh === undefined) continue;
    for (const p of g.meshes[nd.mesh].primitives) {
      const geo = new THREE.BufferGeometry();
      const pos = acc(p.attributes.POSITION);
      geo.setAttribute('position', new THREE.BufferAttribute(pos.arr, pos.comps));
      if (p.attributes.NORMAL !== undefined) {
        const nrm = acc(p.attributes.NORMAL);
        geo.setAttribute('normal', new THREE.BufferAttribute(nrm.arr, nrm.comps));
      }
      if (p.attributes.TEXCOORD_0 !== undefined) {
        const uv = acc(p.attributes.TEXCOORD_0);
        geo.setAttribute('uv', new THREE.BufferAttribute(uv.arr, uv.comps));
      }
      if (p.attributes.COLOR_0 !== undefined) {
        const col = acc(p.attributes.COLOR_0);
        geo.setAttribute('color', new THREE.BufferAttribute(col.arr, col.comps, col.norm || !(col.arr instanceof Float32Array)));
      }
      if (p.indices !== undefined) {
        const ix = acc(p.indices);
        geo.setIndex(new THREE.BufferAttribute(ix.arr, 1));
      }
      if (!geo.attributes.normal) geo.computeVertexNormals();
      geo.computeBoundingSphere();
      const matName = g.materials[p.material]?.name || '';
      const kind = /lamp/.test(matName) ? 'lamp' : /glass/.test(matName) ? 'glass' : 'opaque';
      meshes.push({ geo, kind });
    }
  }
  return meshes;
}

function toMergedGeo(rawList) {
  if (!rawList.length) return null;
  const parts = [];
  for (const { geo, isLamp } of rawList) {
    const g = geo.index ? geo.toNonIndexed() : geo.clone();
    for (const k of Object.keys(g.attributes)) {
      if (k !== 'position' && k !== 'normal' && k !== 'uv' && k !== 'color') g.deleteAttribute(k);
    }
    if (!g.attributes.normal) g.computeVertexNormals();
    const n = g.attributes.position.count;
    if (!g.attributes.uv) g.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(n * 2), 2));
    const colArr = new Float32Array(n * 3);
    const src = g.attributes.color;
    for (let i = 0; i < n; i++) {
      let r = src ? src.getX(i) : 1, gr = src ? src.getY(i) : 1, b = src ? src.getZ(i) : 1;
      if (isLamp) { r = Math.min(2.0, r * 1.65); gr = Math.min(2.0, gr * 1.58); b = Math.min(2.0, b * 1.32); }
      colArr[i * 3] = r; colArr[i * 3 + 1] = gr; colArr[i * 3 + 2] = b;
    }
    g.setAttribute('color', new THREE.BufferAttribute(colArr, 3));
    parts.push(g);
    geo.dispose();
  }
  const merged = mergeGeometries(parts, false);
  for (const p of parts) p.dispose();
  if (merged) merged.computeBoundingSphere();
  return merged;
}

export class InteriorsLayer {
  constructor(buildings, { maxActive = 4, attachR = 32, releaseR = 40 } = {}) {
    this.buildings = buildings;
    this.maxActive = maxActive;
    this.attachR = attachR;
    this.releaseR = releaseR;
    this.group = new THREE.Group();
    this.group.name = 'interiors';
    this.group.matrixAutoUpdate = false;
    this.manifest = null;
    this.templates = {};
    this.loadingIds = new Set();
    this.active = new Map();          // `${tileIdx}:${houseIdx}` -> { T, i, obj, type, x, y, z, w, d }
    this.pinned = [];                 // [{ x, z, type }] forced interior type for specific postcard houses
    this.ready = false;
    this.loading = false;
    this.frame = 0;
    this.lastScanPos = new THREE.Vector3(Infinity, Infinity, Infinity);
    this.mats = null;
  }

  pinHouse(x, yNorth, type) {
    this.pinned.push({ x, z: -yNorth, type });
  }

  async _loadTemplate(id, priority = 0) {
    if (this.templates[id] || this.loadingIds.has(id)) return;
    const info = this.manifest?.models?.[id];
    if (!info) return;
    this.loadingIds.add(id);
    try {
      const buf = await fetchBuffer(BASE + info.file, priority);
      await queueCpuJob(() => {
        const parts = parseInteriorGlb(buf);
        const root = new THREE.Group();
        root.name = id;
        // Bake ALL opaque walls, floors, shelves, 3D goods & glowing lamps into ONE single merged mesh (1 draw call!)
        const opaqueList = parts.filter((p) => p.kind !== 'glass').map((p) => ({ geo: p.geo, isLamp: p.kind === 'lamp' }));
        const glassList = parts.filter((p) => p.kind === 'glass').map((p) => ({ geo: p.geo, isLamp: false }));
        const mainGeo = toMergedGeo(opaqueList);
        if (mainGeo) {
          const m = new THREE.Mesh(mainGeo, this.mats.opaque);
          m.name = 'main';
          m.matrixAutoUpdate = false;
          m.raycast = () => {};
          m.userData.noShadow = true;
          root.add(m);
        }
        const glassGeo = toMergedGeo(glassList);
        if (glassGeo) {
          const gm = new THREE.Mesh(glassGeo, this.mats.glass);
          gm.name = 'glass';
          gm.matrixAutoUpdate = false;
          gm.raycast = () => {};
          gm.userData.noShadow = true;
          gm.visible = false; // enabled ONLY on the single closest interior (< 16 m)!
          root.add(gm);
        }
        this.templates[id] = { root, info };
        this.lastScanPos.set(Infinity, Infinity, Infinity);
      }, priority);
    } catch (e) {
      console.warn('Interior variant unavailable:', id, e.message);
    } finally {
      this.loadingIds.delete(id);
    }
  }

  async load(priority = 0) {
    if (this.ready || this.loading) return;
    this.loading = true;
    try {
      const manifest = await fetch(BASE + 'interiors.json').then((r) => r.json());
      this.manifest = manifest;
      const atlas = await loadImageBitmapTexture(BASE + manifest.atlas, {
        flipY: false, colorSpace: THREE.SRGBColorSpace, anisotropy: 4,
      });
      await queueTextureUploads([atlas], priority);
      // Responsive day/dusk/night interior bounce (zero dynamic PointLights; warm tungsten glow at dusk/night)
      const matOpaque = new THREE.MeshStandardMaterial({
        map: atlas, vertexColors: true, roughness: 0.78, metalness: 0.0,
        emissive: new THREE.Color(0xfff4e0), emissiveMap: atlas, emissiveIntensity: 0.56,
      });
      const matGlass = new THREE.MeshStandardMaterial({
        map: atlas, roughness: 0.22, metalness: 0.08, transparent: true, opacity: 0.42, depthWrite: false,
      });
      const matLamp = new THREE.MeshBasicMaterial({ map: atlas, color: 0xfff4d0 });
      this.mats = { opaque: matOpaque, glass: matGlass, lamp: matLamp };

      const probe = new THREE.Group();
      for (const id of CORE_IDS) {
        if (!manifest.models[id]) continue;
        await this._loadTemplate(id, priority);
        if (this.templates[id]) probe.add(this.templates[id].root.clone());
      }
      applyShadowFlags(probe);
      await warm(probe, { batchSize: 1, priority: Math.max(1, priority) });
      this.ready = true;
      this.lastScanPos.set(Infinity, Infinity, Infinity);
    } catch (e) {
      console.warn('Interiors unavailable:', e);
    } finally {
      this.loading = false;
    }
  }

  /** Choose matching enterable interior template for a house using stable spatial hash so neighbours differ. */
  pickType(style, W, D, H, seed, x, z) {
    for (const p of this.pinned) {
      if (Math.abs(p.x - x) < 2.0 && Math.abs(p.z - z) < 2.0) return p.type;
    }
    const yN = -z;
    const h = hash12(Math.round(x * 0.5) + 19.3, Math.round(z * 0.5) - 7.1);
    const pick = (arr) => arr[Math.min(arr.length - 1, Math.floor(h * arr.length))];

    const inOldMarket = (x + 5650) ** 2 + (yN - 15250) ** 2 < 1100 * 1100
                     || (x - 7140) ** 2 + (yN - 25380) ** 2 < 950 * 950
                     || (x - 28959) ** 2 + (yN + 20329) ** 2 < 420 * 420;
    const inBayNui = (x + 19072) ** 2 + (yN + 16545) ** 2 < 7000 * 7000
                  || (x + 24801) ** 2 + (yN - 4105) ** 2 < 4600 * 4600
                  || (x + 29143) ** 2 + (yN + 8383) ** 2 < 3500 * 3500;
    // Châu Phong, Đa Phước, Khánh Hòa & Búng Bình Thiên historic Chăm river villages
    const inChamZone = (x + 4100) ** 2 + (yN - 15450) ** 2 < 2400 * 2400
                    || (x + 1700) ** 2 + (yN - 22000) ** 2 < 3800 * 3800
                    || (x + 7600) ** 2 + (yN - 35900) ** 2 < 2800 * 2800;

    if (style === STYLE.tube) {
      if (W < 3.4 || W > 7.6 || D < 7.5 || D > 18.0 || H < 5.5 || H > 8.6) return null;
      const h2 = hash12(Math.round(x * 0.25) - 41.7, Math.round(z * 0.25) + 13.9);
      if (h2 < (inOldMarket ? 0.58 : 0.22)) return pick(MARKET_VARIANTS);
      return pick(SHOP_VARIANTS);
    }
    if (style === STYLE.gable || style === STYLE.hip) {
      if (W < 5.2 || W > 13.0 || D < 7.0 || D > 17.0 || H > 5.0) return null;
      if (inBayNui && ((seed * 11.7) % 1) < 0.35) return pick(KHMER_VARIANTS);
      return pick(RURAL_VARIANTS);
    }
    if (style === STYLE.stilt) {
      if (W < 4.0 || W > 10.0 || D < 7.0 || D > 17.0) return null;
      if (inChamZone && h < 0.68) return 'interior-cham-stilt';
      return pick(STILT_VARIANTS);
    }
    if (style === STYLE.khmer) {
      if (W < 4.2 || W > 10.5 || D < 7.0 || D > 17.0) return null;
      if (inChamZone) return 'interior-cham-stilt';
      return pick(KHMER_VARIANTS);
    }
    return null;
  }

  /** True when camera is right outside or inside an active enterable house (enables tight near-plane & eye height). */
  isNearInterior(pos) {
    for (const a of this.active.values()) {
      const dx = pos.x - a.x, dz = pos.z - a.z, dy = pos.y - a.y;
      if (dx * dx + dz * dz < 22 * 22 && dy > -1 && dy < 12) return true;
    }
    return false;
  }

  _liveGroundY(x, z, gy, theta, dep, isStilt = false) {
    const t = this.buildings.terrain;
    if (!t) return gy + (isStilt ? 0.30 : 0.62);
    const ex = t.ex || 1;
    const c = Math.cos(theta), s = Math.sin(theta), hd = dep * 0.48;
    const h0 = t.heightAt(x, -z) * ex;
    const hF = t.heightAt(x + c * hd, -(z - s * hd)) * ex;
    const hB = t.heightAt(x - c * hd, -(z + s * hd)) * ex;
    const hL = t.heightAt(x + s * 3.0, -(z + c * 3.0)) * ex;
    const hR = t.heightAt(x - s * 3.0, -(z - c * 3.0)) * ex;
    // Ground-floor interiors sit +0.62 m above live terrain max so adjacent road/yard slabs never cut through stools/tiles
    return Math.max(gy, h0, hF, hB, hL, hR) + (isStilt ? 0.30 : 0.62);
  }

  _spawn(key, T, i, type) {
    const tpl = this.templates[type];
    if (!tpl) return;
    const D = T.data, o4 = i * 4, o3 = i * 3;
    const x = D.iA[o4], gy = D.iA[o4 + 1], z = D.iA[o4 + 2], theta = D.iA[o4 + 3];
    const W = D.iB[o3], dep = D.iB[o3 + 1];
    const sx = Math.min(1.32, Math.max(0.75, W / tpl.info.width));
    const sz = Math.min(1.32, Math.max(0.75, dep / tpl.info.depth));
    const baseY = this._liveGroundY(x, z, gy, theta, dep, !!tpl.info.floor_y);
    const obj = tpl.root.clone();
    obj.position.set(x, baseY, z);
    obj.rotation.set(0, Math.PI * 0.5 + theta, 0);
    obj.scale.set(sx, 1.0, sz);
    obj.matrixAutoUpdate = false;
    obj.updateMatrix();
    obj.updateMatrixWorld(true);
    applyShadowFlags(obj);
    obj.userData.noReflect = true;
    this.buildings.setHidden(T, i, 2);
    this.group.add(obj);
    const glassMesh = obj.getObjectByName('glass') || null;
    this.active.set(key, { T, i, obj, glassMesh, type, x, y: baseY, z, w: W, d: dep });
    if (this.props) this.props.lastPick = null;
  }

  /** Find a real live non-hidden house near (nearX, nearYN) of wantStyle, pin it, and build an eye-level doorway view. */
  buildPostcardView(nearX, nearYN, wantStyle, pinType, wRange, dRange, hRange, zCamFrac, hCam, zTgtFrac, hTgt, fallback) {
    let best = null, bd = 1e12;
    for (const T of this.buildings.tiles) {
      if (Math.abs(T.cx - nearX) > 4500 || Math.abs(T.cz + nearYN) > 4500) continue;
      const D = T.data;
      for (const [, start, count] of T.ranges) {
        for (let i = start; i < start + count; i++) {
          if (D.iC[i * 4] !== wantStyle) continue;
          const flg = D.iC[i * 4 + 3];
          if (flg !== 0 && flg !== 4) continue;
          const W = D.iB[i * 3], dep = D.iB[i * 3 + 1], H = D.iB[i * 3 + 2];
          if (W < wRange[0] || W > wRange[1] || dep < dRange[0] || dep > dRange[1] || H < hRange[0] || H > hRange[1]) continue;
          const x = D.iA[i * 4], z = D.iA[i * 4 + 2];
          const d2 = (x - nearX) ** 2 + (-z - nearYN) ** 2;
          if (d2 < bd) {
            bd = d2;
            const th = D.iA[i * 4 + 3];
            best = { x, gy: this._liveGroundY(x, z, D.iA[i * 4 + 1], th, dep), z, theta: th, W, dep };
          }
        }
      }
    }
    if (!best) return fallback;
    this.pinHouse(best.x, -best.z, pinType);
    const c = Math.cos(best.theta), s = Math.sin(best.theta);
    const zCam = best.dep * zCamFrac, zTgt = best.dep * zTgtFrac;
    return {
      pos: new THREE.Vector3(best.x + c * zCam, best.gy + hCam, best.z - s * zCam),
      target: new THREE.Vector3(best.x + c * zTgt, best.gy + hTgt, best.z - s * zTgt),
      eyeLevel: true, closeUp: true, eyeHeight: hCam, fov: 58, interior: true,
    };
  }

  _release(key) {
    const a = this.active.get(key);
    if (!a) return;
    this.group.remove(a.obj);
    this.buildings.setHidden(a.T, a.i, 0);
    this.active.delete(key);
  }

  update(camera, sunDir = null, fastMoving = false) {
    if (!this.ready || !this.group.visible) return;
    // Day/dusk/night interior lighting: crisp daylight bounce by day, glowing golden lamps & warm shopfronts at dusk/night
    if (this.mats && sunDir) {
      const sunH = Math.max(0, Math.min(1, sunDir.y));
      const nightFactor = 1.0 - Math.min(1.0, sunH / 0.38);
      this.mats.opaque.emissiveIntensity = 0.56 + nightFactor * 0.58;
      this.mats.opaque.emissive.setRGB(1.0, 0.96 - nightFactor * 0.16, 0.88 - nightFactor * 0.40);
      this.mats.lamp.color.setRGB(1.0, 0.96 - nightFactor * 0.06, 0.84 - nightFactor * 0.22);
    }
    this.frame++;
    const p = camera.position;
    if (p.y > 160) {
      if (this.active.size && p.y > 190) {
        for (const k of [...this.active.keys()]) this._release(k);
      }
      return;
    }
    if (fastMoving && !this.pinned.some((q) => (p.x - q.x) ** 2 + (p.z - q.z) ** 2 < 90 * 90)) return;
    if (p.distanceToSquared(this.lastScanPos) < 4 && this.frame % 10 !== 0) return;
    this.lastScanPos.copy(p);

    const bld = this.buildings;
    const half = bld.tileM * 0.5 + this.attachR + 20;
    const att2 = this.attachR * this.attachR;
    const rel2 = this.releaseR * this.releaseR;
    const fwd = new THREE.Vector3();
    camera.getWorldDirection(fwd);

    for (const [k, a] of [...this.active]) {
      const dx = p.x - a.x, dz = p.z - a.z;
      if (dx * dx + dz * dz > rel2) this._release(k);
    }

    const cands = [];
    for (let ti = 0; ti < bld.tiles.length; ti++) {
      const T = bld.tiles[ti];
      if (Math.abs(p.x - T.cx) > half || Math.abs(p.z - T.cz) > half) continue;
      const D = T.data;
      for (const [, start, count] of T.ranges) {
        for (let i = start; i < start + count; i++) {
          const flg = D.iC[i * 4 + 3];
          const key = `${ti}:${i}`;
          const x = D.iA[i * 4], z = D.iA[i * 4 + 2];
          const isPinned = this.pinned.some((q) => Math.abs(q.x - x) < 2.0 && Math.abs(q.z - z) < 2.0);
          if (flg !== 0 && flg !== 4 && !(flg === 1 && isPinned) && !this.active.has(key)) continue;
          const dx = p.x - x, dz = p.z - z, d2 = dx * dx + dz * dz;
          if (d2 > att2) continue;
          const type = this.pickType(D.iC[i * 4], D.iB[i * 3], D.iB[i * 3 + 1], D.iB[i * 3 + 2], D.iC[i * 4 + 2] / 255, x, z);
          if (!type) continue;
          // Lazy-stream extra variant GLB asynchronously if not yet parsed; fall back cleanly only after loaded
          if (!this.templates[type]) {
            this._loadTemplate(type, 1);
            continue;
          }
          const d = Math.sqrt(d2) || 1;
          const dot = (dx * (-fwd.x) + dz * (-fwd.z)) / d;
          const weight = isPinned ? 0.01 : (dot > 0.15 ? 0.65 : 1.85);
          cands.push({ d2: d2 * weight, key, T, i, type });
        }
      }
    }
    cands.sort((a, b) => a.d2 - b.d2);
    const keep = new Set(cands.slice(0, this.maxActive).map((c) => c.key));

    for (const k of [...this.active.keys()]) {
      if (!keep.has(k)) this._release(k);
    }
    let spawned = 0;
    for (const c of cands) {
      if (this.active.size >= this.maxActive || spawned >= 1) break;
      if (!keep.has(c.key) || this.active.has(c.key)) continue;
      this._spawn(c.key, c.T, c.i, c.type);
      spawned++;
    }
    // Only the single interior the camera is inside or right next to (< 16 m) enables full-detail translucent glass/net!
    let closestKey = null, bestD2 = 16 * 16;
    for (const [k, a] of this.active) {
      const d2 = (p.x - a.x) ** 2 + (p.z - a.z) ** 2;
      if (d2 < bestD2) { bestD2 = d2; closestKey = k; }
    }
    for (const [k, a] of this.active) {
      if (a.glassMesh) a.glassMesh.visible = (k === closestKey);
    }
  }
}
