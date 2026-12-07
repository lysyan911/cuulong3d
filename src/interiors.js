// Enterable An Giang house interiors (Stage 5): attaches furnished open-door interiors to the nearest kit houses
// within ~60 m of the camera (<= 12 active at once), hiding the closed kit shell while inside range and restoring it
// seamlessly when leaving. Loaded and compiled with Stage 7 render/prepare.js + warmup.js (zero >100 ms frames).
import * as THREE from 'three';
import { loadImageBitmapTexture, queueTextureUploads, queueCpuJob, fetchBuffer } from './render/prepare.js';
import { warm, applyShadowFlags } from './render/warmup.js';

const BASE = 'models/kit/interiors/';
const STYLE = { tube: 0, block: 1, gable: 2, hip: 3, stilt: 4, khmer: 5, hall: 6 };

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

export class InteriorsLayer {
  constructor(buildings, { maxActive = 12, attachR = 60, releaseR = 74 } = {}) {
    this.buildings = buildings;
    this.maxActive = maxActive;
    this.attachR = attachR;
    this.releaseR = releaseR;
    this.group = new THREE.Group();
    this.group.name = 'interiors';
    this.group.matrixAutoUpdate = false;
    this.templates = {};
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

  async load(priority = 0) {
    if (this.ready || this.loading) return;
    this.loading = true;
    try {
      const manifest = await fetch(BASE + 'interiors.json').then((r) => r.json());
      const atlas = await loadImageBitmapTexture(BASE + manifest.atlas, {
        flipY: false, colorSpace: THREE.SRGBColorSpace, anisotropy: 4,
      });
      await queueTextureUploads([atlas], priority);
      // Bright natural daytime bounce via emissiveMap + baked COLOR_0 daylight & lamp pools (NO black rooms!),
      // shifting smoothly to rich warm golden lamp glow at sunset/dusk/night (0 dynamic PointLights).
      const matOpaque = new THREE.MeshStandardMaterial({
        map: atlas, vertexColors: true, roughness: 0.78, metalness: 0.0,
        emissive: new THREE.Color(0xfff4e0), emissiveMap: atlas, emissiveIntensity: 0.58,
      });
      const matGlass = new THREE.MeshStandardMaterial({
        map: atlas, roughness: 0.22, metalness: 0.08, transparent: true, opacity: 0.42, depthWrite: false,
      });
      const matLamp = new THREE.MeshBasicMaterial({ map: atlas, color: 0xfff2cc });
      this.mats = { opaque: matOpaque, glass: matGlass, lamp: matLamp };

      const entries = Object.entries(manifest.models);
      const probe = new THREE.Group();
      for (const [id, info] of entries) {
        const buf = await fetchBuffer(BASE + info.file, priority);
        await queueCpuJob(() => {
          const parts = parseInteriorGlb(buf);
          const root = new THREE.Group();
          root.name = id;
          for (const p of parts) {
            const m = new THREE.Mesh(p.geo, this.mats[p.kind]);
            m.matrixAutoUpdate = false;
            m.raycast = () => {};
            if (p.kind === 'lamp' || p.kind === 'glass') m.userData.noShadow = true;
            root.add(m);
          }
          this.templates[id] = { root, info };
          probe.add(root.clone());
        }, priority);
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

  /** Choose matching enterable interior template for a house (or null if ineligible). */
  pickType(style, W, D, H, seed, x, z) {
    for (const p of this.pinned) {
      if (Math.abs(p.x - x) < 2.0 && Math.abs(p.z - z) < 2.0) return p.type;
    }
    const yN = -z;
    const inOldMarket = (x + 5650) ** 2 + (yN - 15250) ** 2 < 1100 * 1100
                     || (x - 7140) ** 2 + (yN - 25380) ** 2 < 950 * 950;
    const inBayNui = (x + 19072) ** 2 + (yN + 16545) ** 2 < 7000 * 7000
                  || (x + 24801) ** 2 + (yN - 4105) ** 2 < 4600 * 4600;
    if (style === STYLE.tube) {
      if (W < 3.4 || W > 7.6 || D < 7.5 || D > 18.0 || H < 5.5 || H > 8.6) return null;
      return ((seed * 11.7) % 1) < (inOldMarket ? 0.55 : 0.28) ? 'interior-market-cafe' : 'interior-shophouse';
    }
    if (style === STYLE.gable || style === STYLE.hip) {
      if (W < 5.2 || W > 13.0 || D < 7.0 || D > 17.0 || H > 5.0) return null;
      return (inBayNui && ((seed * 11.7) % 1) < 0.35) ? 'interior-khmer' : 'interior-rural-3gian';
    }
    if (style === STYLE.stilt) {
      if (W < 4.0 || W > 10.0 || D < 7.0 || D > 17.0) return null;
      return 'interior-canal-stilt';
    }
    if (style === STYLE.khmer) {
      if (W < 4.2 || W > 10.5 || D < 7.0 || D > 17.0) return null;
      return 'interior-khmer';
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

  _spawn(key, T, i, type) {
    const tpl = this.templates[type];
    if (!tpl) return;
    const D = T.data, o4 = i * 4, o3 = i * 3;
    const x = D.iA[o4], gy = D.iA[o4 + 1], z = D.iA[o4 + 2], theta = D.iA[o4 + 3];
    const W = D.iB[o3], dep = D.iB[o3 + 1];
    const sx = Math.min(1.32, Math.max(0.75, W / tpl.info.width));
    const sz = Math.min(1.32, Math.max(0.75, dep / tpl.info.depth));
    const obj = tpl.root.clone();
    obj.position.set(x, gy + 0.3, z);
    // Exact match to kit.js / houses.js orientation: (-sin*x + cos*z, y, -cos*x - sin*z)
    obj.rotation.set(0, Math.PI * 0.5 + theta, 0);
    obj.scale.set(sx, 1.0, sz);
    obj.matrixAutoUpdate = false;
    obj.updateMatrix();
    obj.updateMatrixWorld(true);
    applyShadowFlags(obj);
    obj.userData.noReflect = true;
    // Flag 2 hides the closed kit shell AND tells props.js not to drop a closed hero model on top of this interior
    this.buildings.setHidden(T, i, 2);
    this.group.add(obj);
    this.active.set(key, { T, i, obj, type, x, y: gy + 0.3, z, w: W, d: dep });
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
          if (d2 < bd) { bd = d2; best = { x, gy: D.iA[i * 4 + 1] + 0.3, z, theta: D.iA[i * 4 + 3], W, dep }; }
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
    this.buildings.setHidden(a.T, a.i, 0); // restores iC.w = 4 (kit model) cleanly
    this.active.delete(key);
  }

  update(camera, sunDir = null, fastMoving = false) {
    if (!this.ready || !this.group.visible) return;
    // Responsive interior lighting: bright neutral-warm daylight bounce by day, glowing golden lamps at sunset/night
    if (this.mats && sunDir) {
      const sunH = Math.max(0, Math.min(1, sunDir.y));
      const nightFactor = 1.0 - Math.min(1.0, sunH / 0.42);
      this.mats.opaque.emissiveIntensity = 0.58 + nightFactor * 0.34;
      this.mats.opaque.emissive.setRGB(1.0, 0.96 - nightFactor * 0.14, 0.88 - nightFactor * 0.34);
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

    // 1. Release active interiors that moved out of release radius
    for (const [k, a] of [...this.active]) {
      const dx = p.x - a.x, dz = p.z - a.z;
      if (dx * dx + dz * dz > rel2) this._release(k);
    }

    // 2. Find nearest eligible kit houses within attachR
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
          if (!type || !this.templates[type]) continue;
          cands.push({ d2: isPinned ? d2 * 0.01 : d2, key, T, i, type });
        }
      }
    }
    cands.sort((a, b) => a.d2 - b.d2);
    const keep = new Set(cands.slice(0, this.maxActive).map((c) => c.key));

    for (const k of [...this.active.keys()]) {
      if (!keep.has(k)) this._release(k);
    }
    // Pace spawning to max 1 interior per frame so arrival stays completely stutter-free (<100 ms)
    let spawned = 0;
    for (const c of cands) {
      if (this.active.size >= this.maxActive || spawned >= 1) break;
      if (!keep.has(c.key) || this.active.has(c.key)) continue;
      this._spawn(c.key, c.T, c.i, c.type);
      spawned++;
    }
  }
}
