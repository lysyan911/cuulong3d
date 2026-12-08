// Round 5C — Eye-Level 3D Standing Rice Fields (4 growth stages: young, mid, golden ripe, cut stubble).
// Shares the exact float32 field stage hash & linear stage colour ramp with web/src/shaders.js via
// web/src/surface.js fieldPatch(), scattering instanced botanical RGBA alpha-cutout rice clumps within
// ~105 m of the camera strictly on rice cover (never on bunds, dykes, roads, landmark lanes, houses, or water),
// with upward-pointing normals (matching grass.js so clumps blend seamlessly with sunlit paddy ground),
// wind-wave animation, and smooth distance fade-out into the terrain shader.
// Budget: <= 4 draw calls total (1 per stage), <= 115k tris at eye level, ZERO cost above 145 m altitude!
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { GLOBALS } from './render/globals.js';
import { cloudUniforms, patchCloudShadow } from './render/atmosphere.js';
import { warm, applyShadowFlags } from './render/warmup.js';
import { queueTextureUploads, queueCpuJob, fetchBuffer } from './render/prepare.js';
import { fieldPatch, hash12 } from './surface.js';

const RADIUS = 96;
const STEP = 2.40;
const MAX_ALT = 145;
const MAX_PER_STAGE = 5600;
const STAGES = ['rice_young', 'rice_mid', 'rice_ripe', 'rice_stubble'];
const BRIDGE_BIT = 1;

// Landmark/dirt-lane keepouts inside rice mask (in scene x, yN = -z coords)
const CLEAR_BOXES = [
  // Cổng trời Tri Tôn (Chùa Koh Kas) Khmer gate + dirt approach lane running N-S through the arch
  { x0: -21819.5, x1: -21800.5, y0: -13582.0, y1: -13505.0 },
  // Tà Pạ twin heart thốt nốt palm mound
  { x0: -20266.0, x1: -20256.0, y0: -18090.0, y1: -18080.0 },
];

// Exact linear stage palette from web/src/shaders.js lines 340-344
const C1 = [0.12, 0.17, 0.05];
const C2 = [0.165, 0.35, 0.04];
const C3 = [0.06, 0.21, 0.022];
const C4 = [0.22, 0.33, 0.03];
const C5 = [0.50, 0.41, 0.045];
const C6 = [0.36, 0.28, 0.115];

function smoothstep(e0, e1, x) {
  const t = Math.min(Math.max((x - e0) / (e1 - e0), 0), 1);
  return t * t * (3 - 2 * t);
}

function stageLinearRGB(st, out) {
  let a, b, t;
  if (st < 0.18) { a = C1; b = C2; t = smoothstep(0.12, 0.18, st); }
  else if (st < 0.45) { a = C2; b = C3; t = smoothstep(0.38, 0.45, st); }
  else if (st < 0.68) { a = C3; b = C3; t = 0; }
  else if (st < 0.80) { a = C3; b = C4; t = smoothstep(0.68, 0.76, st); }
  else if (st < 0.92) { a = C4; b = C5; t = smoothstep(0.80, 0.86, st); }
  else { a = C6; b = C6; t = 0; }
  out[0] = a[0] + (b[0] - a[0]) * t;
  out[1] = a[1] + (b[1] - a[1]) * t;
  out[2] = a[2] + (b[2] - a[2]) * t;
}

function distSegSq(px, py, ax, ay, bx, by) {
  const dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy;
  let t = l2 > 1e-6 ? ((px - ax) * dx + (py - ay) * dy) / l2 : 0;
  if (t < 0) t = 0; else if (t > 1) t = 1;
  const ex = px - (ax + dx * t), ey = py - (ay + dy * t);
  return ex * ex + ey * ey;
}

export class Rice3DLayer {
  constructor(meta, terrain, roads3d, shared, { mobile = false, modelsUrl = 'models/round5/' } = {}) {
    this.meta = meta;
    this.terrain = terrain;
    this.roads3d = roads3d;
    this.shared = shared;
    this.enabled = !mobile;
    this.modelsUrl = modelsUrl;
    this.ready = false;
    this.dead = false;

    this.group = new THREE.Group();
    this.group.name = 'rice-3d';
    this.group.matrixAutoUpdate = false;
    this.group.visible = false;

    this.meshes = []; // 4 persistent InstancedMeshes (1 per stage)
    this.material = null;
    this._lastScan = new THREE.Vector3(Infinity, Infinity, Infinity);
    this._rebuilding = false;
    this._m = new THREE.Matrix4();
    this._q = new THREE.Quaternion();
    this._p = new THREE.Vector3();
    this._s = new THREE.Vector3();
    this._up = new THREE.Vector3(0, 1, 0);
    this._col = new THREE.Color();
    this.stats = { draws: 0, instances: 0, triangles: 0, buildMs: 0 };
  }

  async load(priority = 0) {
    if (!this.enabled || this.dead) return;
    const buf = await fetchBuffer(this.modelsUrl + 'rice-clumps.glb', priority);
    if (this.dead) return;

    const loader = new GLTFLoader();
    const gltf = await queueCpuJob(
      () => new Promise((res, rej) => loader.parse(buf, this.modelsUrl, res, rej)),
      priority, { heavy: true },
    );
    if (this.dead) return;

    const geos = new Map();
    let tex = null;
    gltf.scene.traverse((o) => {
      if (!o.isMesh) return;
      const g = o.geometry;
      // Point ALL vertex normals straight up (+Y), matching grass.js so crossed cards shade seamlessly with the ground!
      const pos = g.attributes.position;
      const nor = new Float32Array(pos.count * 3);
      for (let i = 0; i < pos.count; i++) { nor[i * 3] = 0; nor[i * 3 + 1] = 1; nor[i * 3 + 2] = 0; }
      g.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
      geos.set(o.name, g);
      if (!tex && o.material?.map) tex = o.material.map;
    });
    if (!tex || geos.size < 4) throw Error('rice-clumps.glb incomplete');

    tex.anisotropy = 2;
    await queueTextureUploads([tex], Math.max(1, priority));

    const mat = new THREE.MeshStandardMaterial({
      map: tex,
      alphaTest: 0.40,
      transparent: false,
      side: THREE.DoubleSide,
      roughness: 0.88,
      metalness: 0.0,
    });
    const uniforms = {
      uTime: this.shared.uTime,
      uViewPos: GLOBALS.uViewPos,
      uRiceR: { value: RADIUS },
    };
    mat.onBeforeCompile = (sh) => {
      Object.assign(sh.uniforms, uniforms);
      sh.vertexShader = sh.vertexShader
        .replace('#include <common>', '#include <common>\nuniform float uTime, uRiceR; uniform vec3 uViewPos;')
        .replace('#include <begin_vertex>', `#include <begin_vertex>
          vec3 rw = (modelMatrix * instanceMatrix * vec4(0.0, 0.0, 0.0, 1.0)).xyz;
          float rd = distance(rw, uViewPos);
          float fade = 1.0 - smoothstep(uRiceR * 0.66, uRiceR, rd);
          transformed *= fade;
          float hK = clamp(position.y, 0.0, 1.2);
          float wPhase = (rw.x * 0.8 - rw.z * 0.6) * 0.055 - uTime * 1.35;
          float gust = sin(wPhase) * 0.65 + sin(wPhase * 2.1 + rw.x * 0.13) * 0.35;
          transformed.x += gust * 0.085 * hK * hK;
          transformed.z += gust * 0.055 * hK * hK;`);
      sh.fragmentShader = sh.fragmentShader.replace(
        '#include <normal_fragment_begin>',
        '#include <normal_fragment_begin>\nnormal = normalize(vNormal);',
      );
      patchCloudShadow(sh, cloudUniforms());
    };
    mat.customProgramCacheKey = () => 'cuulong-rice3d-v3';
    this.material = mat;

    const probe = new THREE.Group();
    const white = new THREE.Color(1, 1, 1);
    for (let i = 0; i < STAGES.length; i++) {
      const name = STAGES[i];
      const geo = geos.get(name);
      const im = new THREE.InstancedMesh(geo, mat, MAX_PER_STAGE);
      im.name = name;
      im.setColorAt(0, white); // allocate instanceColor buffer upfront for shader warmup
      im.count = 0;
      im.frustumCulled = false;
      im.matrixAutoUpdate = false;
      im.raycast = () => {};
      im.userData.noShadow = true;
      im.userData.noReflect = true;
      applyShadowFlags(im);
      this.group.add(im);
      this.meshes.push({ name, mesh: im, trisPer: geo.index ? geo.index.count / 3 : geo.attributes.position.count / 3 });
      if (i === 0) {
        const pm = new THREE.InstancedMesh(geo, mat, 1);
        pm.setColorAt(0, white);
        probe.add(pm);
      }
    }
    await warm(probe, { batchSize: 1, priority });
    if (!this.dead) this.ready = true;
  }

  _collectRoads(cx, cyN) {
    const segs = [];
    if (!this.roads3d?.tiles) return segs;
    const lim = RADIUS + 30;
    for (const T of this.roads3d.tiles) {
      if (Math.abs(T.cx - cx) > 2200 || Math.abs(-T.cz - cyN) > 2200) continue;
      const D = T.data;
      for (let c = T.first; c < T.first + T.count; c++) {
        if (D.flags[c] & BRIDGE_BIT) continue;
        const np = D.npts[c], s0 = D.starts[c], hw = D.width[c] / 8 + 3.0;
        for (let i = 0; i < np - 1; i++) {
          const ax = D.cx + D.xy[(s0 + i) * 2] * 0.5, ay = D.cy + D.xy[(s0 + i) * 2 + 1] * 0.5;
          const bx = D.cx + D.xy[(s0 + i + 1) * 2] * 0.5, by = D.cy + D.xy[(s0 + i + 1) * 2 + 1] * 0.5;
          if (Math.max(ax, bx) < cx - lim || Math.min(ax, bx) > cx + lim) continue;
          if (Math.max(ay, by) < cyN - lim || Math.min(ay, by) > cyN + lim) continue;
          segs.push([ax, ay, bx, by, hw * hw]);
        }
      }
    }
    return segs;
  }

  _inClearBox(x, yN) {
    for (let i = 0; i < CLEAR_BOXES.length; i++) {
      const b = CLEAR_BOXES[i];
      if (x >= b.x0 && x <= b.x1 && yN >= b.y0 && yN <= b.y1) return true;
    }
    return false;
  }

  _rebuild(cx, cz) {
    const t0 = performance.now();
    const surf = this.terrain.surface;
    const wet = this.terrain.wetland;
    const ex = this.meta.vert_exag;
    if (!surf) return;

    const cyN = -cz;
    // Quick 9-point probe: skip grid scan completely in towns / hills / rivers (0 ms!)
    let anyRice = false;
    for (const [ox, oy] of [[0, 0], [50, 0], [-50, 0], [0, 50], [0, -50], [70, 70], [-70, 70], [70, -70], [-70, -70]]) {
      if (surf.cropAt(cx + ox, cyN + oy) > 0.48) { anyRice = true; break; }
    }
    if (!anyRice) {
      for (let i = 0; i < 4; i++) { this.meshes[i].mesh.count = 0; this.meshes[i].mesh.visible = false; }
      this.stats = { draws: 0, instances: 0, triangles: 0, buildMs: +(performance.now() - t0).toFixed(2) };
      return;
    }

    const roads = this._collectRoads(cx, cyN);
    const onRoad = (x, yN) => {
      for (let i = 0; i < roads.length; i++) {
        const r = roads[i];
        if (distSegSq(x, yN, r[0], r[1], r[2], r[3]) < r[4]) return true;
      }
      return false;
    };

    const counts = [0, 0, 0, 0];
    const gx0 = Math.floor((cx - RADIUS) / STEP);
    const gx1 = Math.ceil((cx + RADIUS) / STEP);
    const gn0 = Math.floor((cyN - RADIUS) / STEP);
    const gn1 = Math.ceil((cyN + RADIUS) / STEP);
    const r2Max = RADIUS * RADIUS;
    const _m = this._m, _q = this._q, _p = this._p, _s = this._s, _up = this._up, _col = this._col;
    const rgb = [0, 0, 0];

    for (let gn = gn0; gn <= gn1; gn++) {
      for (let gx = gx0; gx <= gx1; gx++) {
        const jx = (hash12(gx * 1.13 + 7.1, gn * 1.37 - 3.9) - 0.5) * STEP * 0.78;
        const jn = (hash12(gx * 1.71 - 11.3, gn * 0.91 + 5.7) - 0.5) * STEP * 0.78;
        const x = gx * STEP + jx;
        const yN = gn * STEP + jn;
        const dx = x - cx, dn = yN - cyN;
        if (dx * dx + dn * dn > r2Max) continue;

        // Strict rice-cover & non-water filter
        if (surf.cropAt(x, yN) < 0.65) continue;
        if (surf.waterAt(x, yN) > 0.22) continue;
        if (wet && wet.floodAt(x, yN) > 0.22) continue;
        if (this._inClearBox(x, yN)) continue;

        const hRaw = this.terrain.heightAt(x, yN);
        if (hRaw > 16.0) continue; // lowland rice only

        // Exact shader stage + bund/dyke exclusion via surface.js CPU twin
        const fp = fieldPatch(x, yN);
        if (fp.edge < 1.85 || fp.blockEdge < 3.25) continue; // keep bunds & dykes spotless!
        const st = fp.stage;
        if (st < 0.14) continue; // flooded water / submerged mud paddy stays glossy water!

        if (roads.length && onRoad(x, yN)) continue;

        let bucket, hMul = 1.0;
        if (st < 0.45) {
          bucket = 0; // young lime-green shoots
          hMul = st < 0.18 ? 0.55 : 0.82 + 0.25 * smoothstep(0.18, 0.45, st);
        } else if (st < 0.78) {
          bucket = 1; // mid deep-green lush rice
        } else if (st < 0.92) {
          bucket = 2; // golden ripe with drooping panicles
        } else {
          // harvested stubble: skip burnt black ash patches (exact hf*7.13 hash from shaders.js!)
          const hf = hash12(fp.id[0] * 13 + fp.id[2], fp.id[1] * 13 + fp.id[3] * 7 + 3);
          const kind = (hf * 7.13) % 1;
          if (kind < 0.14) continue;
          bucket = 3;
        }

        const idx = counts[bucket];
        if (idx >= MAX_PER_STAGE) continue;

        const rRot = hash12(gx * 3.17, gn * 2.83) * Math.PI * 2;
        const scXZ = 0.94 + hash12(gx * 5.31, gn * 1.97) * 0.28;
        const scY  = hMul * (0.88 + hash12(gx * 2.41, gn * 4.73) * 0.26);
        _p.set(x, hRaw * ex, -yN);
        _q.setFromAxisAngle(_up, rRot);
        _s.set(scXZ, scY, scXZ);
        _m.compose(_p, _q, _s);

        // Tint instance directly from shaders.js continuous linear stage palette (+ subtle sun shimmer)
        stageLinearRGB(st, rgb);
        const lum = 1.28 + (hash12(gx * 4.19, gn * 6.07) - 0.5) * 0.22;
        _col.setRGB(rgb[0] * lum, rgb[1] * lum, rgb[2] * lum); // linear space directly!

        const im = this.meshes[bucket].mesh;
        im.setMatrixAt(idx, _m);
        im.setColorAt(idx, _col);
        counts[bucket] = idx + 1;
      }
    }

    let draws = 0, instances = 0, triangles = 0;
    for (let i = 0; i < 4; i++) {
      const m = this.meshes[i];
      m.mesh.count = counts[i];
      m.mesh.visible = counts[i] > 0;
      if (counts[i] > 0) {
        m.mesh.instanceMatrix.needsUpdate = true;
        if (m.mesh.instanceColor) m.mesh.instanceColor.needsUpdate = true;
        draws++;
        instances += counts[i];
        triangles += counts[i] * m.trisPer;
      }
    }
    this.stats = { draws, instances, triangles, buildMs: +(performance.now() - t0).toFixed(2) };
  }

  update(camera, fastFly = false) {
    if (!this.ready || this.dead) return;
    const cp = camera.position;
    const ground = this.terrain.heightAt(cp.x, -cp.z) * this.meta.vert_exag;
    const alt = cp.y - ground;
    // Zero cost from above 145 m altitude (overview / regional flight)
    if (alt > MAX_ALT || cp.y > 200) {
      if (this.group.visible) {
        this.group.visible = false;
        this.stats.draws = 0; this.stats.instances = 0; this.stats.triangles = 0;
      }
      return;
    }
    this.group.visible = true;
    if (fastFly || this._rebuilding) return;
    const dx = cp.x - this._lastScan.x, dz = cp.z - this._lastScan.z;
    if (dx * dx + dz * dz < 16 * 16) return;
    this._lastScan.copy(cp);
    const sx = cp.x, sz = cp.z;
    this._rebuilding = true;
    queueCpuJob(() => {
      this._rebuilding = false;
      if (!this.dead && this.ready) this._rebuild(sx, sz);
    }, 1, { heavy: true });
  }

  dispose() {
    this.dead = true;
    this.ready = false;
    for (const m of this.meshes) {
      m.mesh.geometry.dispose();
      m.mesh.removeFromParent();
    }
    this.meshes = [];
    this.material?.dispose();
    this.group.clear();
    this.group.removeFromParent();
  }
}
