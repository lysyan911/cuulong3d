// Shader warm-up (Claude Code, rendering).
//
// The first time a material is drawn, the browser compiles its shader program; on Windows (ANGLE / D3D) that can
// freeze the frame for 50-500 ms (measured: first view of Long Xuyên ~330 ms, Trà Sư ~530 ms). warm(object) starts
// the compile in the background (KHR_parallel_shader_compile) and resolves when the programs are ready, so layers
// can keep a new tile or model hidden for those few frames. warm(scene) once the map is up covers everything that
// already exists, hidden things included (animals, wakes, grass, boats).
//
// The scene holds tens of thousands of meshes but few distinct (material, mesh kind) pairs, so one stand-in per pair
// is compiled, in one pass; shadow casters with their own depth material get a stand-in drawn as the shadow pass
// draws them (into a render target: linear colour, no tone mapping).
import * as THREE from 'three';
import { cloudUniforms, patchCloudShadow } from './atmosphere.js';

let ctx = null, target = null, depthTarget = null;
const compileQueue = [];
let compileRunning = false;

export function setWarmFlying() {}

function pumpCompileQueue() {
  if (compileRunning || !compileQueue.length) return;
  compileRunning = true;
  const task = compileQueue.shift();
  task.started = true;
  (async () => {
    try {
      await task.run();
      task.resolve();
    } catch {
      task.resolve();
    } finally {
      compileRunning = false;
      if (compileQueue.length) requestAnimationFrame(pumpCompileQueue);
    }
  })();
}
const SHADOW_SIDE = { [THREE.FrontSide]: THREE.BackSide, [THREE.BackSide]: THREE.FrontSide, [THREE.DoubleSide]: THREE.DoubleSide };
const defaultDepth = new Map();          // immutable stand-ins for three's own depth material, per variant
const alphaDepthCache = new WeakMap();   // per-material cut-out depth material (matches shadows.js depthFor)
const warmedPromises = new Map();        // key -> Promise resolving only once that shader actually finished compiling
let warmedMode = '';
let dummyAlphaTex = null;

/** offscreen(): true when the scene is drawn into a render target (post-processing on: linear colour, no tone map). */
export function setWarmContext(renderer, scene, camera, offscreen = () => false, shadowCamera = null) {
  ctx = { renderer, scene, camera, offscreen, shadowCamera };
}

export function resetWarmCache() { warmedPromises.clear(); warmedMode = ''; }

function depthForMaterial(m) {
  if (m.userData?.depthMaterial) return m.userData.depthMaterial;
  if (!(m.alphaTest > 0 && m.map)) return null;
  let d = alphaDepthCache.get(m);
  if (!d) {
    d = new THREE.MeshDepthMaterial({ depthPacking: THREE.RGBADepthPacking, map: m.map, alphaTest: m.alphaTest, side: m.side });
    alphaDepthCache.set(m, d);
  }
  return d;
}

// the depth material the shadow pass will use for material m (matches shadows.js depthFor + three's WebGLShadowMap)
function shadowDepth(o, m) {
  const cut = m.alphaTest > 0 && (m.map || m.alphaMap);
  const side = cut ? m.side : (m.shadowSide ?? SHADOW_SIDE[m.side]);
  const custom = o.customDepthMaterial || depthForMaterial(m);
  if (custom) {
    // Match what Three.js WebGLShadowMap.getDepthMaterial() writes onto customDepthMaterial at shadow render time
    custom.side = side;
    if (m.map && !custom.map) custom.map = m.map;
    return custom;
  }
  const mapCh = m.map ? (m.map.channel || 0) : -1;
  const aCh = m.alphaMap ? (m.alphaMap.channel || 0) : -1;
  const k = `${side}|${cut ? 1 : 0}|${mapCh}|${aCh}|${m.wireframe ? 1 : 0}|${m.displacementMap ? 1 : 0}`;
  let d = defaultDepth.get(k);
  if (!d) {
    if ((m.map || m.alphaMap || m.displacementMap) && !dummyAlphaTex) {
      dummyAlphaTex = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1);
      dummyAlphaTex.needsUpdate = true;
    }
    d = new THREE.MeshDepthMaterial({
      depthPacking: THREE.RGBADepthPacking,
      side,
      wireframe: !!m.wireframe,
      alphaTest: cut ? (m.alphaTest || 0.5) : 0,
      map: m.map ? dummyAlphaTex : null,
      alphaMap: cut && m.alphaMap ? dummyAlphaTex : null,
      displacementMap: m.displacementMap ? dummyAlphaTex : null,
    });
    defaultDepth.set(k, d);
  }
  return d;
}

/** Immediately assign receiveShadow/castShadow/customDepthMaterial so new meshes never compile a throwaway no-shadow program. */
export function applyShadowFlags(root, receiveOnly = false) {
  if (!ctx || !root || !ctx.renderer.shadowMap.enabled) return;
  const visit = (o, ro) => {
    if (o.userData.noShadow) return;
    ro = ro || o.name === 'terrain' || o.name === 'roads3d' || o.name === 'roads';
    if (o.isMesh && !o.isLineSegments2) {
      const mats = Array.isArray(o.material) ? o.material : [o.material], m = mats[0];
      if (m && !m.isShaderMaterial && !m.isLineMaterial) {
        o.receiveShadow = true;
        const bulk = o.isInstancedMesh && o.count > 4000 && !m.userData?.depthMaterial;
        o.castShadow = !ro && !bulk && !o.userData.receiveOnly && !(o.geometry && o.geometry.type === 'PlaneGeometry');
        if (o.castShadow && !o.customDepthMaterial) {
          const dm = depthForMaterial(m);
          if (dm) o.customDepthMaterial = dm;
        }
      }
    }
    for (const ch of o.children) visit(ch, ro);
  };
  visit(root, receiveOnly);
}

function matSig(m) {
  if (!m) return '';
  const key = m.customProgramCacheKey ? m.customProgramCacheKey() : m.type;
  const defs = m.defines ? Object.keys(m.defines).sort().join(',') : '';
  const ch = (t) => (t ? 1 + (t.channel || 0) : 0);
  const phys = m.isMeshPhysicalMaterial
    ? `|${m.clearcoat > 0 ? 1 : 0}${m.sheen > 0 ? 1 : 0}${m.transmission > 0 ? 1 : 0}${m.iridescence > 0 ? 1 : 0}${m.anisotropy > 0 ? 1 : 0}${ch(m.specularIntensityMap)}${ch(m.specularColorMap)}`
    : '';
  return `${m.type}|${key}|${defs}|${ch(m.map)}${ch(m.normalMap)}${ch(m.roughnessMap)}${ch(m.metalnessMap)}${ch(m.aoMap)}${ch(m.emissiveMap)}${ch(m.alphaMap)}${ch(m.bumpMap)}${ch(m.displacementMap)}${ch(m.lightMap)}`
       + `|${m.vertexColors ? 1 : 0}${m.flatShading ? 1 : 0}${m.alphaTest > 0 ? 1 : 0}${m.transparent ? 1 : 0}${m.wireframe ? 1 : 0}${m.fog === false ? 0 : 1}${m.dithering ? 1 : 0}${m.premultipliedAlpha ? 1 : 0}${m.toneMapped === false ? 0 : 1}|${m.side}|${m.normalMapType || 0}|${m.depthPacking || 0}${phys}`;
}

function standIn(o, material) {
  let s;
  if (o.isInstancedMesh) {
    s = new THREE.InstancedMesh(o.geometry, material, 1);
    if (o.instanceColor) s.setColorAt(0, new THREE.Color(1, 1, 1));
  } else if (o.isLineSegments) s = new THREE.LineSegments(o.geometry, material);
  else if (o.isLine) s = new THREE.Line(o.geometry, material);
  else if (o.isPoints) s = new THREE.Points(o.geometry, material);
  else s = new THREE.Mesh(o.geometry, material);
  s.receiveShadow = o.receiveShadow;
  return s;
}

function compileSerialized(r, group, keys, cam, sc, targetRT, batchSize, immediate = false, noFog = false, priority = 1) {
  if (!group.children.length) return Promise.resolve();
  const items = group.children.slice();
  const runChunk = (chunk) => {
    const prevRT = r.getRenderTarget();
    const prevFog = noFog ? sc.fog : undefined;
    if (targetRT) r.setRenderTarget(targetRT);
    if (noFog) sc.fog = null;
    let p;
    try {
      p = r.compileAsync(chunk, cam, sc);
    } finally {
      // Restore synchronously right after program creation (before awaiting KHR_parallel_shader_compile)
      // so main render frames never observe fog=null or wrong renderTarget.
      if (noFog) sc.fog = prevFog;
      r.setRenderTarget(prevRT);
    }
    return p.catch(() => {});
  };
  if (immediate) {
    const p = runChunk(group);
    for (let i = 0; i < keys.length; i++) warmedPromises.set(keys[i], { promise: p, task: null });
    return p;
  }
  const step = batchSize > 0 ? batchSize : 1;
  // Queue each small batch as its own prioritized task and register per-batch promises so high-priority arrivals
  // only wait for their own shader key (and bump its queue priority if it was queued by low-priority catalog warm-up).
  const jobs = [];
  for (let i = 0; i < items.length; i += step) {
    const end = Math.min(i + step, items.length);
    const slice = items.slice(i, end);
    let task;
    const jobP = new Promise((resolve) => {
      task = {
        priority,
        started: false,
        resolve,
        run: () => {
          const chunk = new THREE.Group();
          for (let j = 0; j < slice.length; j++) chunk.add(slice[j]);
          return runChunk(chunk);
        },
      };
      let idx = compileQueue.length;
      while (idx > 0 && compileQueue[idx - 1].priority < priority) idx--;
      compileQueue.splice(idx, 0, task);
      pumpCompileQueue();
    });
    for (let k = i; k < end; k++) warmedPromises.set(keys[k], { promise: jobP, task });
    jobs.push(jobP);
  }
  return Promise.all(jobs).then(() => {});
}

export function warm(root, { depth: doDepth = true, onlyVisible = false, batchSize = 0, independent = false, priority = 2 } = {}) {
  if (!ctx || !root) return Promise.resolve();
  try {
    const r = ctx.renderer, shadows = r.shadowMap.enabled, off = ctx.offscreen();
    const modeKey = `${shadows ? 1 : 0}|${off ? 1 : 0}`;
    if (modeKey !== warmedMode) { warmedPromises.clear(); warmedMode = modeKey; }
    const main = new THREE.Group(), depth = new THREE.Group(), seen = new Set();
    const mainKeys = [], depthKeys = [], waitExisting = [];
    const visit = (o, castOk, ro) => {
      if (onlyVisible && !o.visible) return;
      if (o.userData.noShadow) castOk = false;
      if (o.name === 'terrain' || o.name === 'roads3d' || o.name === 'roads') ro = true;   // receive only (shadows.js)
      if (o.isMesh || o.isLine || o.isPoints) {
        const mats = Array.isArray(o.material) ? o.material : [o.material], m0 = mats[0];
        // receiving shadows changes the program: the rule of shadows.js assign(), applied now, not 45 frames later
        if (shadows && castOk && o.isMesh && !o.isLineSegments2 && m0 && !m0.isShaderMaterial && !m0.isLineMaterial) {
          o.receiveShadow = true;
          const bulk = o.isInstancedMesh && o.count > 4000 && !m0.userData?.depthMaterial;
          o.castShadow = !ro && !bulk && !o.userData.receiveOnly && !(o.geometry && o.geometry.type === 'PlaneGeometry');
        }
        const kind = `${o.isInstancedMesh ? 'i' : ''}${o.instanceColor ? 'c' : ''}${o.isLine ? 'l' : ''}${o.isPoints ? 'p' : ''}${o.receiveShadow ? 'r' : ''}`
                   + `|${Object.keys(o.geometry?.attributes || {}).join()}`;
        const key = 'M|' + mats.map(matSig).join(';') + '|' + kind;
        if (!seen.has(key)) {
          seen.add(key);
          const existing = warmedPromises.get(key);
          if (existing) {
            if (existing.task && !existing.task.started && priority > existing.task.priority) {
              existing.task.priority = priority;
              compileQueue.sort((a, b) => b.priority - a.priority);
              pumpCompileQueue();
            }
            waitExisting.push(existing.promise);
          } else { mainKeys.push(key); main.add(standIn(o, o.material)); }
        }
        // the shadow pass draws casters with a depth material (their own, as shadows.js assigns it, or three's)
        const bulk = o.isInstancedMesh && o.count > 4000 && !m0?.userData?.depthMaterial;
        if (doDepth && shadows && castOk && !ro && !bulk && !o.userData.receiveOnly && o.isMesh && m0 && !m0.isShaderMaterial && !o.isLineSegments2) {
          if (!o.customDepthMaterial) {
            const dm = depthForMaterial(m0);
            if (dm) o.customDepthMaterial = dm;
          }
          const d = shadowDepth(o, m0);
          const dk = `D|${matSig(d)}|${o.isInstancedMesh ? 'i' : ''}${o.instanceColor ? 'c' : ''}|${Object.keys(o.geometry?.attributes || {}).join()}`;
          if (!seen.has(dk)) {
            seen.add(dk);
            const existing = warmedPromises.get(dk);
            if (existing) {
              if (existing.task && !existing.task.started && priority > existing.task.priority) {
                existing.task.priority = priority;
                compileQueue.sort((a, b) => b.priority - a.priority);
                pumpCompileQueue();
              }
              waitExisting.push(existing.promise);
            } else { depthKeys.push(dk); depth.add(standIn(o, d)); }
          }
        }
      }
      for (const ch of o.children) visit(ch, castOk, ro);
    };
    visit(root, true, false);
    target ||= new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType });
    depthTarget ||= new THREE.WebGLRenderTarget(1, 1);
    const sCam = ctx.shadowCamera || ctx.camera;
    const immediate = independent || (onlyVisible && !batchSize);
    const step = batchSize > 0 ? batchSize : 1;
    const jobs = [];
    if (main.children.length) {
      jobs.push(compileSerialized(r, main, mainKeys, ctx.camera, ctx.scene, off ? target : null, step, immediate, false, priority));
    }
    if (doDepth && depth.children.length) {
      // Exact match for Three.js WebGLShadowMap: sun.shadow.camera + ctx.scene with fog=null + BackSide/map depth material.
      jobs.push(compileSerialized(r, depth, depthKeys, sCam, ctx.scene, depthTarget, step, immediate, true, priority));
    }
    if (waitExisting.length) jobs.push(...waitExisting);
    return jobs.length ? Promise.all(jobs).then(() => {}) : Promise.resolve();
  } catch (e) {
    console.warn('Shader warm-up:', e.message);
    return Promise.resolve();
  }
}

/** Pre-compile all deferred layer & GLB material variants during loading so flights have zero shader-compile hitches. */
export function warmCatalog({ terrain, trees, buildings, roads3d, streets, paddies } = {}) {
  if (!ctx) return Promise.resolve();
  const root = new THREE.Group();
  const tinyGeo = () => {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute([0, 0, 0, 1, 0, 0, 0, 1, 0], 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute([0, 1, 0, 0, 1, 0, 0, 1, 0], 3));
    g.setAttribute('uv', new THREE.Float32BufferAttribute([0, 0, 1, 0, 0, 1], 2));
    g.setIndex([0, 1, 2]);
    return g;
  };
  const dummyTex = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1);
  dummyTex.needsUpdate = true;
  const dummyLin = new THREE.DataTexture(new Uint8Array([128, 128, 255, 255]), 1, 1);
  dummyLin.needsUpdate = true;

  // 1. Terrain bank material
  if (terrain?.bankMaterial) {
    const m = new THREE.Mesh(tinyGeo(), terrain.bankMaterial);
    m.name = 'terrain';
    root.add(m);
  }
  // 2. Trees: near (casting + receiving shadows) & mid (noShadow)
  if (trees?.matNear && trees.models?.[0]) {
    const g = new THREE.InstancedBufferGeometry();
    g.index = trees.models[0].index;
    for (const k of ['position', 'normal', 'uv', 'aPart', 'aColor', 'aQuad']) g.setAttribute(k, trees.models[0].attributes[k]);
    g.setAttribute('iP', new THREE.InstancedBufferAttribute(new Float32Array(4), 4));
    g.setAttribute('iS', new THREE.InstancedBufferAttribute(new Float32Array([1, 1, 0, 0]), 4));
    g.instanceCount = 1;
    root.add(new THREE.Mesh(g, trees.matNear));
  }
  if (trees?.matMid && trees.mid) {
    const g = new THREE.InstancedBufferGeometry();
    g.index = trees.mid.index;
    for (const k of ['position', 'normal', 'uv', 'aPart', 'aColor', 'aQuad']) g.setAttribute(k, trees.mid.attributes[k]);
    g.setAttribute('iP', new THREE.InstancedBufferAttribute(new Float32Array(4), 4));
    g.setAttribute('iS', new THREE.InstancedBufferAttribute(new Float32Array([1, 1, 0, 0]), 4));
    g.instanceCount = 1;
    const m = new THREE.Mesh(g, trees.matMid);
    m.userData.noShadow = true;
    root.add(m);
  }
  // 3. Houses: near (casting + receiving shadows)
  if (buildings?.matNear && buildings.models?.near?.[0]) {
    const model = buildings.models.near[0], g = new THREE.InstancedBufferGeometry();
    g.index = model.index;
    for (const k of ['position', 'aOff', 'aK']) g.setAttribute(k, model.attributes[k]);
    g.setAttribute('iA', new THREE.InstancedBufferAttribute(new Float32Array(4), 4));
    g.setAttribute('iB', new THREE.InstancedBufferAttribute(new Float32Array([6, 12, 4]), 3));
    g.setAttribute('iC', new THREE.InstancedBufferAttribute(new Uint8Array(4), 4));
    g.setAttribute('iRoof', new THREE.InstancedBufferAttribute(new Uint8Array(3), 3, true));
    g.setAttribute('iWall', new THREE.InstancedBufferAttribute(new Uint8Array(3), 3, true));
    g.instanceCount = 1;
    root.add(new THREE.Mesh(g, buildings.matNear));
  }
  // 4. 3D Roads (receive-only)
  if (roads3d?.material) {
    const g = tinyGeo();
    g.setAttribute('aUV', new THREE.Float32BufferAttribute([0, 0, 1, 0, 0, 1], 2));
    g.setAttribute('aInfo', new THREE.Float32BufferAttribute([3, 0, 2, 0, 3, 0, 2, 0, 3, 0, 2, 0], 4));
    const m = new THREE.Mesh(g, roads3d.material);
    m.name = 'roads3d';
    root.add(m);
  }
  // 5. Streets (InstancedMesh with & without instanceColor, plus wire LineSegments)
  if (streets?.material) {
    const g = tinyGeo();
    g.setAttribute('color', new THREE.Float32BufferAttribute([1, 1, 1, 1, 1, 1, 1, 1, 1], 3));
    const im1 = new THREE.InstancedMesh(g, streets.material, 1);
    const im2 = new THREE.InstancedMesh(g, streets.material, 1);
    im2.setColorAt(0, new THREE.Color(1, 1, 1));
    root.add(im1, im2);
  }
  if (streets?.wireMat) {
    const wg = new THREE.BufferGeometry();
    wg.setAttribute('position', new THREE.Float32BufferAttribute([0, 0, 0, 1, 0, 0], 3));
    const w = new THREE.LineSegments(wg, streets.wireMat);
    w.userData.noShadow = true;
    root.add(w);
  }
  // 6. Paddies
  if (paddies?.material) root.add(new THREE.Mesh(tinyGeo(), paddies.material));

  // Warm core map layers ahead of canonical GLB variants so early flights never hit uncompiled terrain/tree/house/road shaders.
  const coreP = warm(root, { batchSize: 1, priority: 2 });

  // 7. Canonical weathered GLB PBR variants actually used by instanced props/landmarks/yards/temples
  const glbRoot = new THREE.Group();
  const makeStd = (opts, phys = false) => {
    const m = phys ? new THREE.MeshPhysicalMaterial(opts) : new THREE.MeshStandardMaterial(opts);
    m.onBeforeCompile = (sh) => patchCloudShadow(sh, cloudUniforms());
    m.customProgramCacheKey = () => 'cuulong-cloud-std-v1';
    return m;
  };
  const gBase = tinyGeo();
  const gVC = tinyGeo();
  gVC.setAttribute('color', new THREE.Float32BufferAttribute([1, 1, 1, 1, 1, 1, 1, 1, 1], 3));
  const stdVariants = [
    [gBase, { roughness: 0.85, metalness: 0, side: THREE.FrontSide }, false, false],
    [gBase, { roughness: 0.85, metalness: 0, side: THREE.FrontSide }, false, true],
    [gBase, { map: dummyTex, roughness: 0.85, metalness: 0, side: THREE.FrontSide }, false, false],
    [gBase, { map: dummyTex, roughness: 0.85, metalness: 0, side: THREE.FrontSide }, false, true],
    [gBase, { map: dummyTex, roughness: 0.84, metalness: 0, alphaTest: 0.45, side: THREE.DoubleSide }, false, false],
    [gBase, { map: dummyTex, roughnessMap: dummyLin, metalnessMap: dummyLin, roughness: 1, metalness: 1, side: THREE.FrontSide }, false, false],
    [gBase, { map: dummyTex, roughnessMap: dummyLin, metalnessMap: dummyLin, roughness: 1, metalness: 1, side: THREE.FrontSide }, false, true],
    [gBase, { map: dummyTex, roughnessMap: dummyLin, metalnessMap: dummyLin, roughness: 1, metalness: 1, side: THREE.DoubleSide }, false, false],
    [gBase, { map: dummyTex, roughnessMap: dummyLin, metalnessMap: dummyLin, roughness: 1, metalness: 1, side: THREE.FrontSide }, true, false],
    [gBase, { map: dummyTex, normalMap: dummyLin, roughnessMap: dummyLin, metalnessMap: dummyLin, roughness: 1, metalness: 1, side: THREE.FrontSide }, false, false],
    [gBase, { map: dummyTex, normalMap: dummyLin, roughnessMap: dummyLin, metalnessMap: dummyLin, roughness: 1, metalness: 1, side: THREE.DoubleSide }, false, false],
    [gBase, { map: dummyTex, aoMap: dummyLin, roughnessMap: dummyLin, metalnessMap: dummyLin, roughness: 1, metalness: 1, side: THREE.FrontSide }, false, false],
    [gBase, { map: dummyTex, aoMap: dummyLin, roughnessMap: dummyLin, metalnessMap: dummyLin, roughness: 1, metalness: 1, side: THREE.FrontSide }, false, true],
    [gBase, { map: dummyTex, normalMap: dummyLin, aoMap: dummyLin, roughnessMap: dummyLin, metalnessMap: dummyLin, roughness: 1, metalness: 1, side: THREE.FrontSide }, false, false],
    [gBase, { map: dummyTex, normalMap: dummyLin, roughnessMap: dummyLin, roughness: 1, metalness: 0, side: THREE.FrontSide }, false, false],
    [gBase, { map: dummyTex, normalMap: dummyLin, roughnessMap: dummyLin, roughness: 1, metalness: 0, side: THREE.DoubleSide }, false, false],
    [gVC,   { vertexColors: true, roughness: 0.88, metalness: 0, side: THREE.DoubleSide }, false, false],
    [gVC,   { vertexColors: true, roughness: 0.88, metalness: 0, side: THREE.FrontSide }, false, false],
  ];
  for (const [geo, opts, phys, noShadow] of stdVariants) {
    const im = new THREE.InstancedMesh(geo, makeStd(opts, phys), 1);
    if (noShadow) im.userData.noShadow = true;
    glbRoot.add(im);
  }
  const glbP = warm(glbRoot, { batchSize: 1, priority: 0 });
  return Promise.all([coreP, glbP]).then(() => {});
}

/** Pre-compile buildingKit baked shader before buildings swaps it in. */
export function warmBuildingKit(kit) {
  if (!ctx || !kit?.ready || !kit.matNear) return Promise.resolve();
  const root = new THREE.Group();
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute([0, 0, 0, 1, 0, 0, 0, 1, 0], 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute([0, 0, 1, 0, 0, 1], 2));
  g.setAttribute('aWall', new THREE.BufferAttribute(new Uint8Array(12), 4, true));
  g.setAttribute('aRoof', new THREE.BufferAttribute(new Uint8Array(12), 4, true));
  g.setAttribute('aHouse', new THREE.Float32BufferAttribute([0, 0, 0, 0, 0, 0, 0, 0, 0], 3));
  g.setIndex([0, 1, 2]);
  root.add(new THREE.Mesh(g, kit.matNear));
  if (kit.matNear2) root.add(new THREE.Mesh(g, kit.matNear2));
  return warm(root, { batchSize: 1, priority: 1 });
}
