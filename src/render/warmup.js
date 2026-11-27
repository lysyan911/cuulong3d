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

let ctx = null, target = null, depthTarget = null, shadowScene = null;
const SHADOW_SIDE = { [THREE.FrontSide]: THREE.BackSide, [THREE.BackSide]: THREE.FrontSide, [THREE.DoubleSide]: THREE.DoubleSide };
const defaultDepth = new Map();          // stand-ins for three's own depth material, per variant
const warmedKeys = new Set();
let warmedMode = '';

/** offscreen(): true when the scene is drawn into a render target (post-processing on: linear colour, no tone map). */
export function setWarmContext(renderer, scene, camera, offscreen = () => false, shadowCamera = null) {
  ctx = { renderer, scene, camera, offscreen, shadowCamera };
}

export function resetWarmCache() { warmedKeys.clear(); warmedMode = ''; }

// the depth material the shadow pass will use for material m (matches shadows.js depthFor + three's WebGLShadowMap)
function shadowDepth(o, m) {
  if (o.customDepthMaterial) return o.customDepthMaterial;
  const cut = m.alphaTest > 0 && (m.map || m.alphaMap);
  const side = cut ? m.side : (m.shadowSide ?? SHADOW_SIDE[m.side]);
  const k = `${side}|${cut ? 1 : 0}|${m.wireframe ? 1 : 0}|${m.displacementMap ? 1 : 0}`;
  let d = defaultDepth.get(k);
  if (!d) { d = new THREE.MeshDepthMaterial({ depthPacking: THREE.RGBADepthPacking }); defaultDepth.set(k, d); }
  Object.assign(d, { side, alphaMap: m.alphaMap, alphaTest: m.alphaTest, map: m.map, wireframe: m.wireframe,
                     displacementMap: m.displacementMap, displacementScale: m.displacementScale, displacementBias: m.displacementBias });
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
        if (o.castShadow && !o.customDepthMaterial && m.userData?.depthMaterial) o.customDepthMaterial = m.userData.depthMaterial;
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
  return `${m.type}|${key}|${defs}|${m.map ? 1 : 0}${m.normalMap ? 1 : 0}${m.roughnessMap ? 1 : 0}${m.metalnessMap ? 1 : 0}${m.alphaMap ? 1 : 0}`
       + `|${m.vertexColors ? 1 : 0}${m.flatShading ? 1 : 0}${m.alphaTest > 0 ? 1 : 0}${m.transparent ? 1 : 0}${m.side}|${m.map?.channel || 0}`;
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

async function compileInBatches(r, group, cam, sc, targetRT, batchSize) {
  if (!group.children.length) return;
  const items = group.children.slice();
  if (!batchSize || items.length <= batchSize) {
    const prev = r.getRenderTarget();
    if (targetRT) r.setRenderTarget(targetRT);
    await r.compileAsync(group, cam, sc).catch(() => {});
    r.setRenderTarget(prev);
    return;
  }
  for (let i = 0; i < items.length; i += batchSize) {
    const chunk = new THREE.Group();
    for (let j = i; j < Math.min(i + batchSize, items.length); j++) chunk.add(items[j]);
    const prev = r.getRenderTarget();
    if (targetRT) r.setRenderTarget(targetRT);
    await r.compileAsync(chunk, cam, sc).catch(() => {});
    r.setRenderTarget(prev);
    if (i + batchSize < items.length) await new Promise((res) => requestAnimationFrame(res));
  }
}

export function warm(root, { depth: doDepth = true, onlyVisible = false, batchSize = 0 } = {}) {
  if (!ctx || !root) return Promise.resolve();
  try {
    const r = ctx.renderer, shadows = r.shadowMap.enabled, off = ctx.offscreen();
    const modeKey = `${shadows ? 1 : 0}|${off ? 1 : 0}`;
    if (modeKey !== warmedMode) { warmedKeys.clear(); warmedMode = modeKey; }
    const main = new THREE.Group(), depth = new THREE.Group(), seen = new Set();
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
        if (!seen.has(key) && !warmedKeys.has(key)) { seen.add(key); warmedKeys.add(key); main.add(standIn(o, o.material)); }
        // the shadow pass draws casters with a depth material (their own, as shadows.js assigns it, or three's)
        const bulk = o.isInstancedMesh && o.count > 4000 && !m0?.userData?.depthMaterial;
        if (doDepth && shadows && castOk && !ro && !bulk && !o.userData.receiveOnly && o.isMesh && m0 && !m0.isShaderMaterial && !o.isLineSegments2) {
          if (!o.customDepthMaterial && m0.userData?.depthMaterial) o.customDepthMaterial = m0.userData.depthMaterial;
          const d = shadowDepth(o, m0);
          const dk = `D|${matSig(d)}|${o.isInstancedMesh ? 'i' : ''}|${Object.keys(o.geometry?.attributes || {}).join()}`;
          if (!seen.has(dk) && !warmedKeys.has(dk)) { seen.add(dk); warmedKeys.add(dk); depth.add(standIn(o, d)); }
        }
      }
      for (const ch of o.children) visit(ch, castOk, ro);
    };
    visit(root, true, false);
    target ||= new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType });
    depthTarget ||= new THREE.WebGLRenderTarget(1, 1);
    shadowScene ||= new THREE.Scene();
    const sCam = ctx.shadowCamera || ctx.camera;
    if (batchSize > 0) {
      return (async () => {
        await compileInBatches(r, main, ctx.camera, ctx.scene, off ? target : null, batchSize);
        if (doDepth) await compileInBatches(r, depth, sCam, shadowScene, depthTarget, batchSize);
      })();
    }
    const jobs = [];
    if (main.children.length) jobs.push(compileInBatches(r, main, ctx.camera, ctx.scene, off ? target : null, 0));
    if (doDepth && depth.children.length) jobs.push(compileInBatches(r, depth, sCam, shadowScene, depthTarget, 0));
    return Promise.all(jobs);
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

  // 7. Canonical weathered GLB PBR variants actually used by instanced props/landmarks/yards/temples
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
    [gBase, { roughness: 0.85, metalness: 0, side: THREE.FrontSide }, false],
    [gBase, { map: dummyTex, roughness: 0.85, metalness: 0, side: THREE.FrontSide }, false],
    [gBase, { map: dummyTex, roughness: 0.84, metalness: 0, alphaTest: 0.45, side: THREE.DoubleSide }, false],
    [gBase, { map: dummyTex, roughnessMap: dummyLin, metalnessMap: dummyLin, roughness: 1, metalness: 1, side: THREE.FrontSide }, false],
    [gBase, { map: dummyTex, roughnessMap: dummyLin, metalnessMap: dummyLin, roughness: 1, metalness: 1, side: THREE.FrontSide }, true],
    [gBase, { map: dummyTex, normalMap: dummyLin, roughnessMap: dummyLin, metalnessMap: dummyLin, roughness: 1, metalness: 1, side: THREE.FrontSide }, false],
    [gBase, { map: dummyTex, aoMap: dummyLin, roughnessMap: dummyLin, metalnessMap: dummyLin, roughness: 1, metalness: 1, side: THREE.FrontSide }, false],
    [gBase, { map: dummyTex, normalMap: dummyLin, roughnessMap: dummyLin, roughness: 1, metalness: 0, side: THREE.FrontSide }, false],
    [gVC,   { vertexColors: true, roughness: 0.88, metalness: 0, side: THREE.DoubleSide }, false],
  ];
  for (const [geo, opts, phys] of stdVariants) {
    root.add(new THREE.InstancedMesh(geo, makeStd(opts, phys), 1));
  }
  return warm(root, { batchSize: 3 });
}

/** Pre-compile buildingKit near & far shaders before buildings swaps them in. */
export function warmBuildingKit(kit) {
  if (!ctx || !kit?.ready || !kit.models?.[0]) return Promise.resolve();
  const root = new THREE.Group();
  for (const [model, mat] of [[kit.models[0].near, kit.matNear], [kit.models[0].far, kit.matFar]]) {
    const g = new THREE.InstancedBufferGeometry();
    g.index = model.index;
    for (const [k, a] of Object.entries(model.attributes)) g.setAttribute(k, a);
    g.setAttribute('iA', new THREE.InstancedBufferAttribute(new Float32Array(4), 4));
    g.setAttribute('iB', new THREE.InstancedBufferAttribute(new Float32Array([5, 10, 4]), 3));
    g.setAttribute('iC', new THREE.InstancedBufferAttribute(new Uint8Array(4), 4));
    g.setAttribute('iRoof', new THREE.InstancedBufferAttribute(new Uint8Array(3), 3, true));
    g.setAttribute('iWall', new THREE.InstancedBufferAttribute(new Uint8Array(3), 3, true));
    g.instanceCount = 1;
    root.add(new THREE.Mesh(g, mat));
  }
  return warm(root, { batchSize: 3 });
}
