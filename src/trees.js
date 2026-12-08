// Trees planted from the 10 m tree map (scripts/trees.py: ESA WorldCover tree cover + local species by zone).
//
//   near (< ~1 km): every tree, a real model per species built from leaf cards: coconut and areca fronds,
//                     sugar-palm (thÃ¡Â»â€˜t nÃ¡Â»â€˜t) fan crowns, banana leaves, bamboo clumps, nipa palms, trÃƒÂ m, fruit and
//                     shade trees. Foliage sways in the wind.
//   mid (to ~6 km):   one sprite tree per 30 m of canopy (crossed cards + a top card), species-correct.
//   beyond:           the satellite imagery already shows the canopy.
// CC0 photo foliage shares one 2K atlas (species silhouettes are adapted). Instances are generated per 3.84 km tile
// from the tree map when the camera comes near, so nothing is stored per tree.
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { photoTexture } from './photo-textures.js';
import { GLOBALS } from './render/globals.js';
import { cloudUniforms, patchCloudShadow } from './render/atmosphere.js';
import { closeTreeModels, outerCloseTreeModels, selectCloseTrees, CLOSE_TREE_RADIUS } from './near-tree-models.js';
import { nextTreeModels, outerTreeModels, hillWoodlandSpecies, sugarPalmModel } from './near-tree-species.js';
import { EXTRA_TREE_SPECIES, streetTreeCloseModels, streetTreeOuterModels } from './street-trees.js';
import { compileTreeExclusions, exclusionsInBounds, treeExcluded } from './tree-exclusions.js';
import { applyShadowFlags } from './render/warmup.js';
import { fetchBuffer, queueCpuJob, queueTextureUploads } from './render/prepare.js';

const SPECIES = ['fruit', 'shade', 'coconut', 'areca', 'banana', 'bamboo', 'thotnot', 'tram', 'nipa', 'forest', 'shrub', 'boulder', 'woodlandLobed', 'woodlandLean', 'dau', ...EXTRA_TREE_SPECIES.map((e) => e.name)];
const NS = SPECIES.length;
const S = Object.fromEntries(SPECIES.map((s, i) => [s, i]));
// expected trees per 10 m pixel of canopy (near)
const CH = 4;   // near chunks per tile side (960 m)
const DENSITY = [0.8, 0.22, 0.5, 0.7, 1.0, 0.3, 0.7, 1.5, 0.6, 0.85, 1.2, 0.8, 0, 0, 0, ...EXTRA_TREE_SPECIES.map(() => 0)];
// foliage tint (linear multiplier on the leaf textures)
const TINT = [[0.78, 0.9, 0.7], [0.88, 1.0, 0.78], [1.08, 1.04, 0.72], [0.98, 1.0, 0.74], [1.15, 1.15, 0.68],
              [0.82, 1.0, 0.62], [0.82, 0.95, 0.8], [0.92, 0.94, 0.86], [0.98, 1.0, 0.7], [0.7, 0.84, 0.64],
              [0.86, 0.92, 0.62], [1, 1, 1], [0.73, 0.86, 0.66], [0.78, 0.91, 0.71], [0.7, 0.84, 0.64],
              ...EXTRA_TREE_SPECIES.map((e) => e.tint)];

// ---------------------------------------------------------------- leaf atlas (canvas)
const AS = 2048;
const CELL = {
  white: [0, 0, 8, 8],
  broadSide: [16, 16, 480, 480], broadTop: [512, 16, 480, 480], tramSide: [1008, 16, 224, 480],
  bambooSide: [1248, 16, 384, 480], fan: [1648, 16, 384, 384],
  frond: [16, 512, 1008, 224], banana: [1040, 512, 640, 224],
  palmSprite: [16, 752, 480, 480], palmTop: [512, 752, 480, 480], thotnotSprite: [1008, 752, 320, 480],
  bananaSprite: [1344, 752, 320, 320], nipaSprite: [1680, 752, 352, 320], arecaSprite: [1680, 1088, 224, 480],
  rockSprite: [16, 1248, 256, 192],
  mangoTwig: [304, 1248, 480, 288], mangoBark: [16, 1472, 128, 512], coconutBark: [160, 1472, 128, 512],
  fineTwig: [800, 1248, 432, 288], narrowTwig: [304, 1552, 480, 224],
  paleBark: [800, 1552, 128, 432], bananaStem: [944, 1552, 128, 432], bananaBlade: [304, 1792, 480, 224],
  mangoOuter: [1248, 1584, 384, 400],
  // Original exact-model silhouettes, isolated in previously unused atlas pixels.
  woodlandRoundSide: [1248, 1248, 128, 320], woodlandLobedSide: [1376, 1248, 128, 320],
  woodlandLeanSide: [1504, 1248, 128, 320],
  woodlandRoundTop: [1648, 1584, 128, 128], woodlandLobedTop: [1776, 1584, 128, 128],
  woodlandLeanTop: [1904, 1584, 128, 128],
  woodlandShrubSide: [1648, 1728, 128, 256], woodlandShrubTop: [1792, 1728, 128, 128],
  thotnotTop: [1920, 1728, 112, 112],
};
const uvRect = ([x, y, w, h]) => [x / AS, 1 - (y + h) / AS, w / AS, h / AS];   // u0, v0, du, dv (flipY)

function makeAtlas() { return photoTexture('foliage/tree-atlas.webp'); }

// ---------------------------------------------------------------- model builder
class Model {
  constructor() { this.p = []; this.n = []; this.uv = []; this.part = []; this.col = []; this.quad = []; this.idx = []; this.v = 0; }
  vert(p, n, uv, part, col, quad = 0) {
    this.p.push(...p); this.n.push(...n); this.uv.push(...uv); this.part.push(part); this.col.push(...col); this.quad.push(quad);
    return this.v++;
  }
  // quad from 4 corners (counter-clockwise), uv rect, per-vertex normal fn
  quadP(c, rect, nfn, part, col, quadId = 0) {
    const [u0, v0, du, dv] = rect;
    const uvs = [[u0, v0], [u0 + du, v0], [u0 + du, v0 + dv], [u0, v0 + dv]];
    const ids = c.map((p, i) => this.vert(p, nfn(p), uvs[i], part, col, quadId));
    this.idx.push(ids[0], ids[1], ids[2], ids[0], ids[2], ids[3]);
  }
  // vertical card around (x, z), facing angle a, from y0 to y1
  card(x, z, a, w, y0, y1, cell, centre, col, quadId = 0) {
    const dx = Math.cos(a) * w / 2, dz = Math.sin(a) * w / 2;
    this.quadP([[x - dx, y0, z - dz], [x + dx, y0, z + dz], [x + dx, y1, z + dz], [x - dx, y1, z - dz]],
               uvRect(CELL[cell]), sphereN(centre), 1, col, quadId);
  }
  top(x, z, size, y, cell, centre, col, a = 0, quadId = 0) {
    const c = Math.cos(a) * size / 2, s = Math.sin(a) * size / 2;
    this.quadP([[x - c + s, y, z - s - c], [x + c + s, y, z + s - c], [x + c - s, y, z + s + c], [x - c - s, y, z - s + c]],
               uvRect(CELL[cell]), centre ? sphereN(centre, 0.6) : () => [0, 1, 0], 1, col, quadId);
  }
  // tapered (optionally bent) trunk: open cylinder
  trunk(h, r0, r1, col, { bend = 0, segs = 6, rings = 4, y0 = 0 } = {}) {
    const rows = [];
    for (let k = 0; k <= rings; k++) {
      const t = k / rings, y = y0 + h * t, r = r0 + (r1 - r0) * t, ox = bend * t * t;
      const row = [];
      for (let i = 0; i <= segs; i++) {
        const a = (i / segs) * Math.PI * 2, nx = Math.cos(a), nz = Math.sin(a);
        row.push(this.vert([ox + nx * r, y, nz * r], [nx, 0, nz], [0.5 / AS * 8, 1 - 0.5 / AS * 8], 0, col));
      }
      rows.push(row);
    }
    for (let k = 0; k < rings; k++) for (let i = 0; i < segs; i++) {
      const a = rows[k][i], b = rows[k][i + 1], c = rows[k + 1][i + 1], d = rows[k + 1][i];
      this.idx.push(a, c, b, a, d, c);
    }
    return [bend, y0 + h];
  }
  // frond / long leaf: strip from base along azimuth az, rising at elev, drooping; uv along the cell
  frond(base, az, elev, L, W, droop, cell, col, segs = 3) {
    const [u0, v0, du, dv] = uvRect(CELL[cell]);
    const hx = Math.cos(az), hz = Math.sin(az), px = -hz, pz = hx;
    const ids = [];
    for (let k = 0; k <= segs; k++) {
      const t = k / segs;
      const c = [base[0] + hx * L * t * Math.cos(elev), base[1] + L * t * Math.sin(elev) - droop * L * t * t,
                 base[2] + hz * L * t * Math.cos(elev)];
      const n = norm([hx * 0.35, 1, hz * 0.35]);
      const w = W / 2 * (k === 0 ? 0.4 : 1);
      ids.push(this.vert([c[0] - px * w, c[1], c[2] - pz * w], n, [u0 + du * t, v0], 1, col),
               this.vert([c[0] + px * w, c[1], c[2] + pz * w], n, [u0 + du * t, v0 + dv], 1, col));
    }
    for (let k = 0; k < segs; k++) {
      const a = ids[k * 2], b = ids[k * 2 + 1], c = ids[k * 2 + 3], d = ids[k * 2 + 2];
      this.idx.push(a, b, c, a, c, d);
    }
  }
  rock(col) {
    const src = new THREE.IcosahedronGeometry(1, 1).toNonIndexed(), P = src.attributes.position;
    const jit = (x, y, z) => { const h = Math.sin(x * 127.1 + y * 311.7 + z * 74.7) * 43758.5453; return 0.72 + 0.5 * (h - Math.floor(h)); };
    const v = [];
    for (let q = 0; q < P.count; q++) {
      const x = P.getX(q), y = P.getY(q), z = P.getZ(q), k = jit(x.toFixed(3), y.toFixed(3), z.toFixed(3));
      v.push([x * k * 1.25, Math.max(y * k * 0.7, -0.3) + 0.05, z * k]);         // flattened, a third buried
    }
    const uvw = [0.5 / AS * 8, 1 - 0.5 / AS * 8];
    for (let q = 0; q < v.length; q += 3) {
      const [a, b, c] = [v[q], v[q + 1], v[q + 2]];
      const e1 = [b[0] - a[0], b[1] - a[1], b[2] - a[2]], e2 = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
      const f = norm([e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]]);
      // mostly rounded normals with a little faceting: weathered granite, not crystal
      const ids = [a, b, c].map((p) => { const r = norm([p[0], p[1] + 0.3, p[2]]);
        return this.vert(p, norm([f[0] * 0.35 + r[0], f[1] * 0.35 + r[1], f[2] * 0.35 + r[2]]), uvw, 2, col); });
      this.idx.push(...ids);
    }
  }
  geometry() {
    const g = new THREE.InstancedBufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(this.p, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(this.n, 3));
    g.setAttribute('uv', new THREE.Float32BufferAttribute(this.uv, 2));
    g.setAttribute('aPart', new THREE.Float32BufferAttribute(this.part, 1));
    g.setAttribute('aColor', new THREE.Float32BufferAttribute(this.col, 3));
    g.setAttribute('aQuad', new THREE.Float32BufferAttribute(this.quad, 1));
    g.setIndex(this.idx);
    return g;
  }
}
const norm = (v) => { const l = Math.hypot(...v) || 1; return v.map((x) => x / l); };
const sphereN = (c, up = 0.35) => (p) => norm([p[0] - c[0], (p[1] - c[1]) + up * 3, p[2] - c[2]]);

const BARK = { dark: [0.11, 0.08, 0.06], pale: [0.52, 0.49, 0.44], palm: [0.24, 0.2, 0.16], areca: [0.36, 0.37, 0.31],
               sugar: [0.08, 0.07, 0.06], stem: [0.2, 0.3, 0.09], granite: [0.17, 0.16, 0.145] };
const ONE = [1, 1, 1], DEAD = [1.25, 0.8, 0.4];

function speciesModels() {
  const M = [];
  const broad = (trunkH, trunkR, cy, w, h, tops) => {
    const m = new Model();
    m.trunk(trunkH, trunkR, trunkR * 0.6, BARK.dark, { rings: 1 });
    const c = [0, cy, 0];
    for (const a of [0, Math.PI / 3, (2 * Math.PI) / 3]) m.card(0, 0, a, w, cy - h / 2, cy + h / 2, 'broadSide', c, ONE);
    tops.forEach(([y, s], i) => m.top(0, 0, s, y, 'broadTop', c, ONE, i * 0.9));
    return m.geometry();
  };
  M[S.fruit] = broad(2.6, 0.22, 5.2, 7.0, 6.0, [[6.4, 6.6]]);
  M[S.shade] = broad(6.5, 0.4, 11.5, 14, 9, [[12.5, 13], [14.2, 8.5]]);
  { const m = new Model();                       // hill forest: uneven crown of three clumps on a leaning trunk
    m.trunk(6, 0.3, 0.16, BARK.dark, { rings: 2, bend: 0.8 });
    const c = [0.4, 9.5, 0];
    for (const [ox, oz, cy, w, h] of [[0.4, 0, 9.5, 8, 7], [-2.2, 1.4, 7.6, 5.2, 4.6], [2.4, -1.6, 8.2, 5.6, 5]]) {
      for (const a of [0.3, 1.35, 2.4]) m.card(ox, oz, a, w, cy - h / 2, cy + h / 2, 'broadSide', c, ONE);
      m.top(ox, oz, w * 0.95, cy + h * 0.18, 'broadTop', c, ONE, ox);
    }
    M[S.forest] = m.geometry(); }
  { const m = new Model();                       // shrub / scrub bush on open hill slopes
    const c = [0, 1.0, 0];
    for (const a of [0, Math.PI / 3, (2 * Math.PI) / 3]) m.card(0, 0, a, 3.2, -0.2, 2.3, 'broadSide', c, ONE);
    m.top(0, 0, 3.0, 1.7, 'broadTop', c, ONE);
    M[S.shrub] = m.geometry(); }
  { const m = new Model();                       // granite boulder (solid, not a leaf card)
    m.rock(BARK.granite);
    M[S.boulder] = m.geometry(); }
  { const m = new Model(); m.trunk(10, 0.17, 0.1, BARK.pale, { rings: 1 });
    const c = [0, 11, 0];
    m.card(0, 0, 0, 4.4, 5.5, 15, 'tramSide', c, ONE); m.card(0, 0, Math.PI / 2, 4.4, 5.5, 15, 'tramSide', c, ONE);
    m.top(0, 0, 4.0, 13.0, 'broadTop', c, ONE);
    M[S.tram] = m.geometry(); }
  const palm = (h, r0, r1, bend, n, L, W, bark, dead = 2, droop = 0.45) => {
    const m = new Model();
    const [tx, ty] = m.trunk(h, r0, r1, bark, { bend, rings: 3, segs: 5 });
    const base = [tx, ty, 0];
    for (let i = 0; i < n; i++) {
      const az = (i / n) * Math.PI * 2 + (i % 2) * 0.25, elev = 0.85 - (i % 3) * 0.45;
      m.frond(base, az, elev, L * (0.85 + (i % 3) * 0.1), W, droop, 'frond', ONE);
    }
    for (let i = 0; i < dead; i++) m.frond([tx, ty - 0.3, 0], i * 2.4 + 0.5, -1.1, L * 0.7, W * 0.8, 0.05, 'frond', DEAD);
    return m.geometry();
  };
  M[S.coconut] = palm(12, 0.22, 0.15, 1.6, 11, 5.2, 1.4, BARK.palm, 1);
  M[S.areca] = palm(11, 0.1, 0.09, 0.15, 7, 2.6, 0.85, BARK.areca, 0, 0.35);
  { const m = new Model();                       // nipa: fronds straight from the mud, no trunk
    for (let i = 0; i < 8; i++) m.frond([0, 0.1, 0], (i / 8) * Math.PI * 2, 1.15 - (i % 2) * 0.2, 5.5, 1.2, 0.32, 'frond', ONE);
    M[S.nipa] = m.geometry(); }
  M[S.thotnot] = sugarPalmModel(Model, CELL, uvRect, BARK);
  { const m = new Model();                       // banana: green pseudo-stem, big arching leaves
    m.trunk(2.0, 0.13, 0.1, BARK.stem, { rings: 1, segs: 5 });
    for (let i = 0; i < 6; i++) m.frond([0, 1.9, 0], i * 1.05, 0.9 - (i % 3) * 0.3, 2.6, 0.8, 0.5, 'banana', ONE, 2);
    M[S.banana] = m.geometry(); }
  { const m = new Model();                       // bamboo clump
    const c = [0, 6, 0];
    for (let i = 0; i < 4; i++) m.card(0, 0, (i / 4) * Math.PI, 7, 0, 12.5, 'bambooSide', c, ONE);
    m.top(0, 0, 6, 10.5, 'broadTop', c, [0.95, 1.05, 0.7]);
    M[S.bamboo] = m.geometry(); }
  return M;
}

// mid: two crossed sprite cards + one top card; the cell per species is chosen in the shader
const SPRITE = {   // side cell, top cell, width, height
  fruit: ['mangoOuter', 'mangoTwig', 7, 8.22], shade: ['broadSide', 'broadTop', 14, 15], coconut: ['palmSprite', 'palmTop', 9, 13.5],
  areca: ['arecaSprite', 'palmTop', 4.5, 12], banana: ['bananaSprite', 'bananaBlade', 5.5, 5], bamboo: ['bambooSide', 'broadTop', 7, 12.5],
  thotnot: ['thotnotSprite', 'thotnotTop', 7.8, 19], tram: ['tramSide', 'broadTop', 3.6, 14], nipa: ['nipaSprite', 'palmTop', 6.5, 5.5],
  forest: ['woodlandRoundSide', 'woodlandRoundTop', 13, 9.3],
  shrub: ['woodlandShrubSide', 'woodlandShrubTop', 4, 2.95], boulder: ['rockSprite', 'rockSprite', 2.6, 1.8],
  woodlandLobed: ['woodlandLobedSide', 'woodlandLobedTop', 15, 10.4],
  woodlandLean: ['woodlandLeanSide', 'woodlandLeanTop', 15, 12.1],
  dau: ['broadSide', 'mangoTwig', 9, 25],
  ...Object.fromEntries(EXTRA_TREE_SPECIES.map((e) => [e.name, e.sprite])),
};
function midModel() {
  const m = new Model();
  const c = [0, 0.55, 0];
  const unit = [0, 0, 1, 1];
  const q = (corners, n, quadId) => m.quadP(corners, unit, n, 1, ONE, quadId);
  q([[-0.5, 0, 0], [0.5, 0, 0], [0.5, 1, 0], [-0.5, 1, 0]], sphereN(c), 0);
  q([[0, 0, -0.5], [0, 0, 0.5], [0, 1, 0.5], [0, 1, -0.5]], sphereN(c), 0);
  q([[-0.5, 0.8, -0.5], [0.5, 0.8, -0.5], [0.5, 0.8, 0.5], [-0.5, 0.8, 0.5]], () => [0, 1, 0], 1);
  return m.geometry();
}

// ---------------------------------------------------------------- material
function treeMaterial(atlas, lod, uniforms, texSize = 2048, cacheTag = '') {
  const mat = new THREE.MeshStandardMaterial({ map: atlas, alphaTest: 0.45, side: THREE.DoubleSide, roughness: 0.85,
                                              metalness: 0, alphaToCoverage: true });
  mat.defines = { [lod]: '' };
  mat.onBeforeCompile = (sh) => {
    Object.assign(sh.uniforms, uniforms);
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', `#include <common>
        attribute float aPart; attribute vec3 aColor; attribute float aQuad;
        attribute vec4 iP; attribute vec4 iS;     // x, y, z, rotation | scale, tint, phase, species
        uniform float uTime, uNearR, uFarR, uBex; uniform vec3 uViewPos;
        uniform vec4 uSide[${NS}]; uniform vec4 uTop[${NS}]; uniform vec2 uSize[${NS}]; uniform vec3 uTint[${NS}];
        varying vec3 vTint; varying float vPart; varying float vRingY; varying float iSeedR;`)
      .replace('#include <beginnormal_vertex>', `
        float ncs = cos(iP.w), nsn = sin(iP.w);
        vec3 objectNormal = vec3(ncs * normal.x + nsn * normal.z, normal.y, -nsn * normal.x + ncs * normal.z);`)
      .replace('#include <uv_vertex>', `#include <uv_vertex>
        #ifdef MID
          int spc = int(iS.w + 0.5);
          vec4 cellR = aQuad < 0.5 ? uSide[spc] : uTop[spc];
          vMapUv = cellR.xy + uv * cellR.zw;
        #endif`)
      .replace('#include <begin_vertex>', `
        float tc = cos(iP.w), ts = sin(iP.w);
        float dist = distance(uViewPos, iP.xyz);
        float sc = iS.x * mix(1.0, uBex, smoothstep(1500.0, 6000.0, dist));
        #ifdef MID
          int sp = int(iS.w + 0.5);
          vec3 p = position * vec3(uSize[sp].x, uSize[sp].y, uSize[sp].x) * sc;
          vTint = uTint[sp] * iS.y;
        #else
          vec3 p = position * sc;
          // ~25% of flowering street trees (aPart > 1.26) bloom, clustered in 60 m street segments; rest stay lush green
          vec2 bBlk = floor(iP.xz / 60.0);
          float bSeg = fract(sin(dot(bBlk, vec2(12.9898, 78.233))) * 43758.5453);
          float bTree = fract(sin(dot(floor(iP.xz * 0.5), vec2(39.346, 11.135)) + iS.z * 17.3) * 24634.6345);
          float inBloom = step(bTree, bSeg < 0.40 ? 0.55 : 0.05);
          bool isGatedBloom = aPart > 1.26 && aPart < 1.5;
          bool showAccent = (aPart > 1.15 && aPart <= 1.26) || (isGatedBloom && inBloom > 0.5);
          vTint = (aPart > 0.5 && !showAccent ? uTint[int(iS.w + 0.5)] * (isGatedBloom ? vec3(0.76, 0.92, 0.64) : aColor) : aColor) * iS.y;
          vPart = (isGatedBloom && inBloom < 0.5) ? 1.0 : aPart;
        #endif
        #ifdef MID
          vPart = aPart;
        #endif
        vRingY = position.y;
        iSeedR = iS.z;
        float sway = step(0.5, aPart) * step(aPart, 1.5) * (sin(uTime * 1.5 + iS.z * 6.283 + p.y * 0.12) * 0.6 + sin(uTime * 2.6 + iS.z * 3.7) * 0.3);
        p.x += sway * 0.010 * p.y; p.z += sway * 0.007 * p.y;
        vec3 transformed = iP.xyz + vec3(tc * p.x + ts * p.z, p.y, -ts * p.x + tc * p.z);
        #ifdef MID
          if (dist <= uNearR || dist > uFarR) transformed = vec3(0.0);
        #else
          if (dist > uNearR) transformed = vec3(0.0);
        #endif`);
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vTint; varying float vPart; varying float vRingY; varying float iSeedR;')
      .replace('#include <color_fragment>', `#include <color_fragment>
        if (vPart > 1.15 && vPart < 1.5) {
          float lum = dot(diffuseColor.rgb, vec3(0.299, 0.587, 0.114));
          diffuseColor.rgb = vec3(mix(0.42, 1.25, clamp(lum * 4.5, 0.0, 1.0))) * vTint;
        } else {
          diffuseColor.rgb *= vTint;
        }
        #ifdef MID
          // a sprite crown is lit like its sunny top: darken for the shade inside it, more as crowns merge into forest
          diffuseColor.rgb *= vec3(0.60, 0.64, 0.66) * mix(1.0, 0.72, smoothstep(1200.0, 4000.0, length(vViewPosition)));
        #endif
        if (vPart < 0.5) diffuseColor.rgb *= 0.82 + 0.18 * step(0.5, fract(vRingY * 1.6));   // trunk rings
        if (vPart > 1.5) diffuseColor.rgb *= mix(vec3(0.75, 0.82, 0.62), vec3(1.15), smoothstep(0.1, 0.6, vRingY)) * (0.85 + 0.3 * fract(iSeedR * 7.3));`)
      .replace('#include <alphatest_fragment>', `
        // Apply identical mip coverage in colour and shadow passes.
        float mip = max(0.0, log2(max(fwidth(vMapUv.x), fwidth(vMapUv.y)) * ${texSize.toFixed(1)}));
        diffuseColor.a = min(1.0, diffuseColor.a * (1.0 + 0.6 * mip));
        #include <alphatest_fragment>`)
      .replace('#include <normal_fragment_begin>', `#include <normal_fragment_begin>
        if (vPart > 0.5 && vPart < 1.5) normal = normalize(vNormal);    // leaves: crown-shaped normals, both sides lit alike`);
  };
  mat.customProgramCacheKey = () => 'cuulong-trees-' + lod + cacheTag;
  const compile = mat.onBeforeCompile;
  mat.onBeforeCompile = (sh) => { compile(sh); patchCloudShadow(sh, cloudUniforms()); };
  // shadow pass: same placement and leaf cut-outs (the colour/normal edits find nothing to replace there)
  const depth = new THREE.MeshDepthMaterial({ depthPacking: THREE.RGBADepthPacking, map: atlas, alphaTest: 0.45,
                                              side: THREE.DoubleSide });
  depth.defines = { [lod]: '' };
  depth.onBeforeCompile = compile;
  depth.customProgramCacheKey = () => 'cuulong-trees-depth-' + lod + cacheTag;
  mat.userData.depthMaterial = depth;
  return mat;
}

// ---------------------------------------------------------------- layer
const MODEL_HEIGHT = { fruit: 8, shade: 15, coconut: 13.5, areca: 12, banana: 5, bamboo: 12.5, thotnot: 18.842856, tram: 14,
                       nipa: 5.5, forest: 9.088, shrub: 2.680, boulder: 1.8, woodlandLobed: 10.120, woodlandLean: 11.761, dau: 24.708,
                       ...Object.fromEntries(EXTRA_TREE_SPECIES.map((e) => [e.name, e.height])) };   // actual near-mesh metres at scale1; sprite frames include alpha padding

export class TreeLayer {
  /** terrain: for ground heights; nearR: full trees within (m); farR: sprite trees within (m). */
  constructor(meta, terrain, shared, { dataUrl = 'data/', nearR = 1000, farR = 6000, closeTrees = true, budgetMs = 2.5 } = {}) {
    this.meta = meta;
    this.terrain = terrain;
    this.dataUrl = dataUrl;
    this.group = new THREE.Group();
    this.group.name = 'trees';
    this.nearR = nearR;
    this.farR = farR;
    this.closeTrees = closeTrees;
    this.budgetMs = budgetMs;
    this.nearRowMask = budgetMs <= 1.8 ? 3 : 7;
    this.midRowMod = budgetMs <= 1.8 ? 12 : 24;
    const atlas = makeAtlas();
    const sp = SPECIES.map((s) => SPRITE[s]);
    this.uniforms = {
      uTime: shared.uTime, uNearR: { value: nearR }, uFarR: { value: farR }, uBex: { value: meta.building_exag },
      uViewPos: GLOBALS.uViewPos,
      uSide: { value: sp.map(([c]) => new THREE.Vector4(...uvRect(CELL[c]))) },
      uTop: { value: sp.map(([, c]) => new THREE.Vector4(...uvRect(CELL[c]))) },
      uSize: { value: sp.map(([, , w, h]) => new THREE.Vector2(w, h)) },
      uTint: { value: TINT.map((t) => new THREE.Vector3(...t)) },
    };
    this.matNear = treeMaterial(atlas, 'NEAR', this.uniforms);
    this.matMid = treeMaterial(atlas, 'MID', this.uniforms);
    this.speciesMat = {};
    this._thotnotMeshes = new Set();
    this.models = speciesModels();
    this.speciesIndex = S;
    this.speciesNames = SPECIES;
    // Outer trees share the close silhouettes. Public models stay cheap for their bulk reuse in paddies.
    for (const [name, model] of Object.entries({...outerCloseTreeModels(Model, CELL, uvRect, BARK), ...outerTreeModels(Model, CELL, uvRect, BARK), ...streetTreeOuterModels(Model, CELL, uvRect)})) this.models[S[name]] = model;
    this.closeModels = [];
    for (const [name, model] of Object.entries({...closeTreeModels(Model, CELL, uvRect, BARK), ...nextTreeModels(Model, CELL, uvRect, BARK), ...streetTreeCloseModels(Model, CELL, uvRect)})) this.closeModels[S[name]] = model;
    this.baseTriangles = this.models.map(g => g.index.count / 3);
    this.detailTriangles = this.closeModels.map(g => g.index.count / 3);
    this.closeChunks = new Map();
    this.closePosition = new THREE.Vector3(Infinity, Infinity, Infinity);
    this.mid = midModel();
    const res = meta.grid_res_m, span = meta.group * res;
    this.tileM = meta.tile * res;
    const terrainMax = new Map();
    for (const tt of terrain.tiles || []) terrainMax.set(`${tt.gx}_${tt.gy}_${tt.tx - tt.gx * 7}_${tt.ty - tt.gy * 7}`, tt.hmax * meta.vert_exag);
    this.tiles = (meta.tree_tiles || []).map(([gx, gy, tx, ty]) => {
      const x0 = -meta.width_m / 2 + (gx * meta.group + 0.5) * res + tx * this.tileM;
      const y0 = meta.height_m / 2 - (gy * meta.group + 0.5) * res - ty * this.tileM;   // north edge
      const key = `${gx}_${gy}_${tx}_${ty}`;
      const ground = terrain.heightAt(x0 + this.tileM / 2, y0 - this.tileM / 2) * meta.vert_exag;
      return { key, x0, y0, cx: x0 + this.tileM / 2, cz: -(y0 - this.tileM / 2),
               ground, yMax: Math.max(ground, terrainMax.get(key) || 0),
               state: 0, px: null, midMesh: null, chunks: null, used: 0 };
    });
    void span;
    this.loading = 0;
    this.frame = 0;
    this.treeExclusions = [];
    this.jobs = new Map();       // time-sliced mid / near-chunk instance builders
    this._canvas = null;
    this._ctx = null;
    this.group.matrixAutoUpdate = false;
    this._loadThotnotGlbs();
  }

  /** Load botanical Borassus flabellifer (thốt nốt) GLBs (near 250 tris, mid 148 tris) with own RGBA fan texture. */
  async _loadThotnotGlbs() {
    try {
      const [nearBuf, midBuf] = await Promise.all([
        fetchBuffer('models/trees/thotnot-near.glb', 1),
        fetchBuffer('models/trees/thotnot-mid.glb', 1),
      ]);
      const loader = new GLTFLoader();
      const parse = (buf) => queueCpuJob(
        () => new Promise((res, rej) => loader.parse(buf, 'models/trees/', res, rej)),
        1, { heavy: true },
      );
      const [nearGltf, midGltf] = await Promise.all([parse(nearBuf), parse(midBuf)]);
      let tex = null;
      const toTreeGeo = (scene) => {
        let src = null;
        scene.traverse((o) => {
          if (o.isMesh && !src) {
            src = o.geometry;
            if (!tex && o.material?.map) tex = o.material.map;
          }
        });
        if (!src) return null;
        const g = new THREE.InstancedBufferGeometry();
        const posSrc = src.attributes.position, nrmSrc = src.attributes.normal, uvSrc = src.attributes.uv;
        const count = posSrc.count;
        const pos = new Float32Array(count * 3);
        const nrm = new Float32Array(count * 3);
        const uv  = new Float32Array(count * 2);
        const part = new Float32Array(count);
        const col  = new Float32Array(count * 3);
        const quad = new Float32Array(count);
        const scale = 1.08; // match MODEL_HEIGHT.thotnot (~18.8 m at scale 1)
        for (let i = 0; i < count; i++) {
          const x = posSrc.getX(i) * scale, y = posSrc.getY(i) * scale, z = posSrc.getZ(i) * scale;
          pos[i * 3] = x; pos[i * 3 + 1] = y; pos[i * 3 + 2] = z;
          if (nrmSrc) { nrm[i * 3] = nrmSrc.getX(i); nrm[i * 3 + 1] = nrmSrc.getY(i); nrm[i * 3 + 2] = nrmSrc.getZ(i); }
          else { nrm[i * 3 + 1] = 1; }
          if (uvSrc) { uv[i * 2] = uvSrc.getX(i); uv[i * 2 + 1] = uvSrc.getY(i); }
          // Crown fans above 10.5 m sway in wind (aPart=1) and neutralize uTint[thotnot] so true grey-green texture reads cleanly
          const isLeaf = y > 10.5;
          part[i] = isLeaf ? 1.0 : 0.0;
          col[i * 3]     = isLeaf ? 1.18 : 1.0;
          col[i * 3 + 1] = isLeaf ? 1.06 : 1.0;
          col[i * 3 + 2] = isLeaf ? 1.20 : 1.0;
        }
        g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
        g.setAttribute('normal', new THREE.Float32BufferAttribute(nrm, 3));
        g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
        g.setAttribute('aPart', new THREE.Float32BufferAttribute(part, 1));
        g.setAttribute('aColor', new THREE.Float32BufferAttribute(col, 3));
        g.setAttribute('aQuad', new THREE.Float32BufferAttribute(quad, 1));
        if (src.index) g.setIndex(src.index.clone());
        return g;
      };
      const geoNear = toTreeGeo(nearGltf.scene);
      const geoMid = toTreeGeo(midGltf.scene);
      if (!geoNear || !geoMid || !tex) return;
      tex.anisotropy = 2;
      await queueTextureUploads([tex], 1);
      const mat = treeMaterial(tex, 'NEAR', this.uniforms, 512, '-tn');
      this.speciesMat[S.thotnot] = mat;
      this.models[S.thotnot] = geoMid;
      this.closeModels[S.thotnot] = geoNear;
      this.baseTriangles[S.thotnot] = (geoMid.index ? geoMid.index.count : geoMid.attributes.position.count) / 3;
      this.detailTriangles[S.thotnot] = (geoNear.index ? geoNear.index.count : geoNear.attributes.position.count) / 3;
      // Upgrade any already-built thốt nốt meshes (including paddies.js bund palms!) in-place
      for (const m of this._thotnotMeshes) {
        const src = m.userData.treeLod === 'close' ? geoNear : geoMid;
        const g = m.geometry;
        g.index = src.index;
        for (const k of ['position', 'normal', 'uv', 'aPart', 'aColor', 'aQuad']) g.setAttribute(k, src.attributes[k]);
        m.material = mat;
        m.customDepthMaterial = mat.userData.depthMaterial;
      }
      this.closePosition.set(Infinity, Infinity, Infinity);
    } catch (e) {
      console.warn('Thotnot GLB fallback to procedural:', e.message);
    }
  }

  // Optional late-loaded site clearings: rebuild only affected mapped tiles, preserving authored trees.
  setExclusions(zones = []) {
    const previous = this.treeExclusions;
    this.treeExclusions = compileTreeExclusions(zones);
    let invalidated = 0;
    for (const T of this.tiles) {
      const old = exclusionsInBounds(previous, T.x0, T.y0 - this.tileM, T.x0 + this.tileM, T.y0);
      T.treeExclusions = exclusionsInBounds(this.treeExclusions, T.x0, T.y0 - this.tileM, T.x0 + this.tileM, T.y0);
      if (!old.length && !T.treeExclusions.length) continue;
      if (T.midMesh) { this.dispose(T.midMesh); T.midMesh = null; }
      if (T.chunks) { for (const g of T.chunks.values()) this.dispose(g); T.chunks.clear(); }
      this.jobs.delete(T.key + ':mid');
      for (let k = 0; k < CH * CH; k++) this.jobs.delete(`${T.key}:${k}`);
      invalidated++;
    }
    this.closePosition.set(Infinity, Infinity, Infinity);
    return { zones: this.treeExclusions.length, tiles: invalidated };
  }

  async load(T) {
    T.state = 1;
    this.loading++;
    try {
      const blob = await fetch(`${this.dataUrl}trees/t_${T.key}.png`).then((r) => r.blob());
      const bmp = await createImageBitmap(blob, { colorSpaceConversion: 'none', premultiplyAlpha: 'none' });
      const cv = this._canvas || (this._canvas = document.createElement('canvas'));
      if (cv.width !== bmp.width || cv.height !== bmp.height) { cv.width = bmp.width; cv.height = bmp.height; this._ctx = null; }
      const ctx = this._ctx || (this._ctx = cv.getContext('2d', { willReadFrequently: true }));
      ctx.drawImage(bmp, 0, 0);
      const rgba = ctx.getImageData(0, 0, bmp.width, bmp.height).data;
      T.n = bmp.width;
      bmp.close();
      const px = new Uint8Array(T.n * T.n);
      for (let i = 0; i < px.length; i++) px[i] = rgba[i * 4];
      T.px = px;
      T.state = 2;
    } catch (e) {
      console.warn('tree tile', T.key, e);
      T.state = 3;
    }
    this.loading--;
  }

  // instances: iP (x, y, z, rot), iS (scale, tint, phase, species)
  instances(T, near, chunk = null) {
    const g = this.instanceSteps(T, near, chunk);
    let r; while (!(r = g.next()).done);
    return r.value;
  }

  // Stepped instance builder so dense tree tiles never stall a frame (budgeted in update()).
  *instanceSteps(T, near, chunk = null) {
    const n = T.n, cell = this.tileM / n, ex = this.meta.vert_exag;
    const perSpecies = near ? SPECIES.map(() => []) : null;
    const P = near ? null : [];
    const excl = T.treeExclusions || [], hasExcl = excl.length > 0;
    const wet = this.terrain.wetland, water = this.terrain.surface;
    const hasLakes = !!this.terrain.lakeGrid;
    const terrain = this.terrain;
    const hash = (a, b) => { let h = Math.imul(a, 374761393) ^ Math.imul(b, 668265263); h = Math.imul(h ^ (h >>> 13), 1274126177); return ((h ^ (h >>> 16)) >>> 0) / 4294967296; };
    const add = (x, yN, sp, scale, k) => {
      if (hasExcl && treeExcluded(excl, x, yN)) return;
      if (wet && wet.floodAt(x, yN) > .6) return;
      if (water && water.waterAt(x, yN) > 0.65 && water.shoreAt(x, yN) < -12) return;
      if (hasLakes && terrain.inLake(x, yN, 3)) return;      // (old dry patches inside a redrawn lake: open water now)
      // Cached map codes stay unchanged: only the broad forest category gets a stable
      // lower woodland mix. Explicitly planted tall dầu/sao remain a separate species.
      if (sp === S.forest) { sp = S[hillWoodlandSpecies(x, yN)]; scale = Math.min(scale, 1.18); }
      const y = terrain.heightAt(x, yN) * ex - 0.2;
      const rec = [x, y, -yN, hash(k, 3) * Math.PI * 2, scale, 0.82 + hash(k, 4) * 0.36, hash(k, 5), sp];
      if (near) perSpecies[sp].push(rec); else P.push(rec);
    };
    const gx0 = Math.round(T.x0 / cell), gy0 = Math.round(T.y0 / cell);   // global pixel ids for stable hashes
    const px = T.px;
    if (near) {
      const cs = n / CH, r0 = chunk[1] * cs, c0 = chunk[0] * cs;
      for (let r = r0; r < r0 + cs; r++) {
        const rowOff = r * n;
        for (let c = c0; c < c0 + cs; c++) {
          const v = px[rowOff + c];
          if (!v) continue;
          const sp = v - 1, k = (gy0 - r) * 100003 + (gx0 + c);
          const cnt = Math.floor(DENSITY[sp] + hash(k, 1));
          for (let j = 0; j < cnt; j++) {
            const kk = k * 7 + j;
            add(T.x0 + (c + hash(kk, 8)) * cell, T.y0 - (r + hash(kk, 9)) * cell, sp, 0.75 + hash(kk, 2) * 0.55, kk);
          }
        }
        if (((r - r0) & this.nearRowMask) === this.nearRowMask) yield;
      }
      return perSpecies;
    }
    const B = 3;                                  // one sprite per 30 m of canopy
    for (let r = 0; r < n; r += B) {
      for (let c = 0; c < n; c += B) {
        let cnt = 0, sp = -1;
        const k = (gy0 - r) * 100003 + (gx0 + c);
        for (let i = 0; i < B; i++) for (let j = 0; j < B; j++) {
          const v = r + i < n && c + j < n ? px[(r + i) * n + c + j] : 0;
          if (v) { cnt++; if (sp < 0 || hash(k, i * 3 + j) < 0.3) sp = v - 1; }
        }
        if (!cnt || hash(k, 11) > 0.25 + cnt / (B * B)) continue;
        add(T.x0 + (c + B * hash(k, 8)) * cell, T.y0 - (r + B * hash(k, 9)) * cell, sp,
            (0.8 + hash(k, 2) * 0.4) * (0.85 + 0.25 * Math.min(cnt, 6) / 6), k);
      }
      if ((r % this.midRowMod) === this.midRowMod - B) yield;
    }
    return P;
  }

  mesh(model, recs, mat, T, sphere = null) {
    const isThotnot = mat === this.matNear && (model === this.models[S.thotnot] || model === this.closeModels[S.thotnot]);
    if (isThotnot && this.speciesMat[S.thotnot]) mat = this.speciesMat[S.thotnot];
    const n = recs.length, iP = new Float32Array(n * 4), iS = new Float32Array(n * 4);
    for (let i = 0; i < n; i++) {
      const r = recs[i], o = i * 4;
      iP[o] = r[0]; iP[o + 1] = r[1]; iP[o + 2] = r[2]; iP[o + 3] = r[3];
      iS[o] = r[4]; iS[o + 1] = r[5]; iS[o + 2] = r[6]; iS[o + 3] = r[7];
    }
    const g = new THREE.InstancedBufferGeometry();
    g.index = model.index;
    for (const k of ['position', 'normal', 'uv', 'aPart', 'aColor', 'aQuad']) g.setAttribute(k, model.attributes[k]);
    g.setAttribute('iP', new THREE.InstancedBufferAttribute(iP, 4));
    g.setAttribute('iS', new THREE.InstancedBufferAttribute(iS, 4));
    g.instanceCount = n;
    g.boundingSphere = sphere || new THREE.Sphere(new THREE.Vector3(T.cx, T.ground, T.cz), this.tileM * 0.75 + 400);
    const m = new THREE.Mesh(g, mat);
    m.matrixAutoUpdate = false;
    m.raycast = () => {};
    m.frustumCulled = true;
    if (mat === this.matNear || mat === this.speciesMat[S.thotnot]) { m.userData.dynamicShadow = true; applyShadowFlags(m); }
    if (isThotnot) this._thotnotMeshes.add(m);
    return m;
  }

  // Retain the existing instance layout / shared model attributes. Only instance buffers change on camera movement.
  writeRecords(mesh, recs) {
    const g = mesh.geometry, n = recs.length;
    let aP = g.getAttribute('iP'), aS = g.getAttribute('iS');
    if (aP.count < n) {
      aP = new THREE.InstancedBufferAttribute(new Float32Array(n * 4), 4);
      aP.setUsage(THREE.DynamicDrawUsage); g.setAttribute('iP', aP);
      aS = new THREE.InstancedBufferAttribute(new Float32Array(n * 4), 4);
      aS.setUsage(THREE.DynamicDrawUsage); g.setAttribute('iS', aS);
    }
    const pArr = aP.array, sArr = aS.array;
    for (let i = 0; i < n; i++) {
      const r = recs[i], o = i * 4;
      pArr[o] = r[0]; pArr[o + 1] = r[1]; pArr[o + 2] = r[2]; pArr[o + 3] = r[3];
      sArr[o] = r[4]; sArr[o + 1] = r[5]; sArr[o + 2] = r[6]; sArr[o + 3] = r[7];
    }
    aP.needsUpdate = true;
    aS.needsUpdate = true;
    g.instanceCount = n;
    mesh.visible = n > 0;
  }

  treeChunk(group, records, T, sphere) {
    const ordinary = [], detail = [];
    const bounds = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
    records.forEach((recs, sp) => {
      if (!recs.length) return;
      const mesh = this.mesh(this.models[sp], recs, this.matNear, T, sphere);
      mesh.name = `tree-${SPECIES[sp]}-near`;
      mesh.userData.treeSpecies = SPECIES[sp]; mesh.userData.treeLod = 'near';
      ordinary[sp] = mesh; group.add(mesh);
      if (this.closeModels[sp]) for (const r of recs) for (let i = 0; i < 3; i++) {
        bounds[i] = Math.min(bounds[i], r[i]); bounds[i + 3] = Math.max(bounds[i + 3], r[i]);
      }
    });
    this.closeChunks.set(group, { records, ordinary, detail, T, sphere, bounds, selected: records.map(() => []), active: false });
  }

  refreshCloseTrees(camera) {
    if (camera.position.distanceToSquared(this.closePosition) < 64 && this.closeNearR === this.uniforms.uNearR.value && this.frame % 120 !== 0) return;
    this.closePosition.copy(camera.position);
    this.closeNearR = this.uniforms.uNearR.value;
    for (const [group, chunk] of this.closeChunks) {
      // A cheap instance bound skips scanning distant chunks. Disable detail too when entering TrÃƒÂ  SÃ†Â°.
      const p = camera.position, b = chunk.bounds;
      const distance = Math.hypot(Math.max(b[0] - p.x, p.x - b[3], 0), Math.max(b[1] - p.y, p.y - b[4], 0),
        Math.max(b[2] - p.z, p.z - b[5], 0));
      const nearby = this.uniforms.uNearR.value > 0 && distance <= CLOSE_TREE_RADIUS;
      if (!nearby && !chunk.active) continue;
      const result = selectCloseTrees(chunk.records, this.baseTriangles, this.detailTriangles, p, nearby ? CLOSE_TREE_RADIUS : 0);
      chunk.active = result.close.some(recs => recs.length > 0);
      group.userData.closeTreeTriangles = result.extra;
      group.userData.closeTreeBudget = result.budget;
      group.userData.closeTreeMandatory = result.mandatoryCount;
      group.userData.closeTreeMandatoryTriangles = result.mandatoryExtra;
      group.userData.closeTreeRingTriangles = result.ringExtra;
      chunk.records.forEach((recs, sp) => {
        if (!this.closeModels[sp] || !recs.length) return;
        const selected = result.close[sp], previous = chunk.selected[sp];
        if (selected.length === previous.length && selected.every((r, i) => r === previous[i])) return;
        chunk.selected[sp] = selected;
        this.writeRecords(chunk.ordinary[sp], result.ordinary[sp]);
        if (!chunk.detail[sp] && result.close[sp].length) {
          // Allocate for the chunk's whole species once. Moving closer reuses capacity without growing GPU buffers.
          const m = this.mesh(this.closeModels[sp], recs, this.matNear, chunk.T, chunk.sphere);
          this.writeRecords(m, result.close[sp]);
          m.name = `tree-${SPECIES[sp]}-close`;
          m.userData.treeSpecies = SPECIES[sp]; m.userData.treeLod = 'close';
          chunk.detail[sp] = m; group.add(m);
        } else if (chunk.detail[sp]) this.writeRecords(chunk.detail[sp], result.close[sp]);
      });
    }
  }

  /**
   * Hand-placed trees (e.g. web/data/long-xuyen-greenery.json: [{x, y (north), species, height_m}]): one near and one
   * mid mesh per list, same models and materials as the mapped trees. Trees on water are skipped.
   */
  placed(list) {
    const ex = this.meta.vert_exag, water = this.terrain.surface, recs = [];
    let k = 0;
    for (const t of list) {
      const species = t.species === 'forest'
        ? (t.height_m >= 18 ? 'dau' : hillWoodlandSpecies(t.x, t.y)) : t.species;
      const sp = SPECIES.indexOf(species);
      if (sp < 0 || (water && water.waterAt(t.x, t.y) > 0.5)) continue;
      const ground = Number.isFinite(t.ground_m) ? t.ground_m : this.terrain.heightAt(t.x, t.y);
      const y = ground * ex - 0.2, sc = (t.height_m || MODEL_HEIGHT[species]) / MODEL_HEIGHT[species];
      recs.push([t.x, y, -t.y, (k * 2.399) % 6.283, sc, 0.9 + (k % 7) * 0.03, (k * 0.618) % 1, sp]);
      k++;
    }
    const g = new THREE.Group();
    g.name = 'placed-trees';
    if (!recs.length) return g;
    const cx = recs.reduce((a, r) => a + r[0], 0) / recs.length, cz = recs.reduce((a, r) => a + r[2], 0) / recs.length;
    const R = Math.max(...recs.map((r) => Math.hypot(r[0] - cx, r[2] - cz))) + 30;
    const sphere = new THREE.Sphere(new THREE.Vector3(cx, recs[0][1], cz), R);
    g.userData.cullSphere = sphere;
    const T = { cx, ground: recs[0][1], cz };
    this.treeChunk(g, SPECIES.map((_, sp) => recs.filter(q => q[7] === sp)), T, sphere);
    this.closePosition.set(Infinity, Infinity, Infinity);
    const mid = this.mesh(this.mid, recs, this.matMid, T, sphere);
    mid.userData.noShadow = true;
    g.add(mid);
    return g;
  }

  dispose(obj) {
    if (!obj) return;
    this.group.remove(obj);
    this.closeChunks.delete(obj);
    obj.traverse((m) => {
      if (!m.isMesh) return;
      this._thotnotMeshes.delete(m);
      for (const k of ['position', 'normal', 'uv', 'aPart', 'aColor', 'aQuad']) m.geometry.deleteAttribute(k);
      m.geometry.index = null;
      m.geometry.dispose();
    });
  }

  update(camera, fastMoving = false) {
    this.frame++;
    if (!this.group.visible) return;
    const p = camera.position, half = this.tileM / 2;
    // The flooded forest has its own close-up trees. Outside its boundary, sprites
    // are sufficient through the 650 m forest haze; don't submit invisible village crowns.
    const wet = this.terrain.wetland;
    const immersed = wet && p.y < wet.level + 80 && wet.floodAt(p.x, -p.z) > .8;
    // At street level (< 45 m above ground), trees > 500 m away are hidden behind facades/hedgerows; sprites read identically
    const camAlt = p.y - this.terrain.heightAt(p.x, -p.z) * this.meta.vert_exag;
    const altK = Math.min(1, Math.max(0, (camAlt - 30) / 60));
    const streetNear = Math.min(this.nearR, 520 + (this.nearR - 520) * altK);
    const streetFar = Math.min(this.farR, 3500 + (this.farR - 3500) * altK);
    const nearR = immersed ? 0 : streetNear, farR = immersed ? Math.min(650, this.farR) : streetFar;
    this.uniforms.uNearR.value = nearR; this.uniforms.uFarR.value = farR;
    const want = [];
    for (const T of this.tiles) {
      const dx = Math.max(Math.abs(p.x - T.cx) - half, 0), dz = Math.max(Math.abs(p.z - T.cz) - half, 0);
      const d = Math.hypot(dx, dz, Math.max(p.y - T.yMax - 60, 0));
      if (d < farR + 200) {
        T.used = this.frame;
        if (T.state === 0 && !fastMoving) want.push([d, T]);
        if (T.state === 2) {
          const midKey = T.key + ':mid';
          if (!T.midMesh && !fastMoving) {
            const job = this.jobs.get(midKey);
            if (!job) this.jobs.set(midKey, { dist: d, T, near: false, steps: this.instanceSteps(T, false) });
            else job.dist = d;
          } else if (T.midMesh) T.midMesh.visible = true;
          // full trees per chunk (CH x CH per tile), only the chunks within reach exist
          T.chunks ||= new Map();
          const cm = this.tileM / CH;
          for (let cy = 0; cy < CH; cy++) for (let cx = 0; cx < CH; cx++) {
            const ccx = T.x0 + (cx + 0.5) * cm, ccz = -(T.y0 - (cy + 0.5) * cm), key = cy * CH + cx;
            const ddx = Math.max(Math.abs(p.x - ccx) - cm / 2, 0), ddz = Math.max(Math.abs(p.z - ccz) - cm / 2, 0);
            const cd = Math.hypot(ddx, ddz, Math.max(p.y - T.yMax - 60, 0));
            const inReach = nearR > 0 && d < nearR + 50 && cd < nearR + 50;
            const jobKey = `${T.key}:${key}`;
            let g = T.chunks.get(key);
            if (inReach && !g && !fastMoving) {
              const job = this.jobs.get(jobKey);
              if (!job) this.jobs.set(jobKey, { dist: cd - 200, T, near: true, cx, cy, key, ccx, ccz, cm, steps: this.instanceSteps(T, true, [cx, cy]) });
              else job.dist = cd - 200;
            } else if (inReach && g) {
              const cast = cd < 140;
              if (g.userData.castShadow !== cast) {
                g.userData.castShadow = cast;
                for (let mi = 0; mi < g.children.length; mi++) g.children[mi].castShadow = cast;
              }
            } else if (!inReach) {
              if (this.jobs.has(jobKey)) this.jobs.delete(jobKey);
              if (g) { this.dispose(g); T.chunks.delete(key); }
            }
          }
        }
      } else {
        if (this.jobs.size) {
          this.jobs.delete(T.key + ':mid');
          for (let k = 0; k < CH * CH; k++) this.jobs.delete(`${T.key}:${k}`);
        }
        if (T.midMesh) { this.dispose(T.midMesh); T.midMesh = null; }
        if (T.chunks) { for (const g of T.chunks.values()) this.dispose(g); T.chunks.clear(); }
        if (T.state === 2 && this.frame - T.used > 600) { T.px = null; T.state = 0; }   // forget the map after a while
      }
    }
    // Time-slice tree instance generation: nearest chunks/tiles first, skipped during high-speed flyovers
    if (this.jobs.size && !fastMoving) {
      const deadline = performance.now() + this.budgetMs;
      const order = [...this.jobs.entries()].sort((a, b) => a[1].dist - b[1].dist);
      for (const [jkey, job] of order) {
        if (job.T.state !== 2 || !job.T.px) { this.jobs.delete(jkey); continue; }
        let r;
        while (performance.now() < deadline && !(r = job.steps.next()).done);
        if (r && r.done) {
          this.jobs.delete(jkey);
          if (job.near) {
            const g = new THREE.Group();
            g.matrixAutoUpdate = false;
            const sphere = new THREE.Sphere(new THREE.Vector3(job.ccx, job.T.ground, job.ccz), job.cm * 0.75 + 300);
            this.treeChunk(g, r.value, job.T, sphere);
            this.closePosition.set(Infinity, Infinity, Infinity);
            this.group.add(g);
            job.T.chunks.set(job.key, g);
          } else {
            job.T.midMesh = this.mesh(this.mid, r.value, this.matMid, job.T);
            job.T.midMesh.userData.noShadow = true;
            this.group.add(job.T.midMesh);
          }
        }
        if (performance.now() >= deadline) break;
      }
    }
    want.sort((a, b) => a[0] - b[0]);
    for (const [, T] of want) { if (this.loading >= 4) break; this.load(T); }
    if (this.closeTrees && !fastMoving) this.refreshCloseTrees(camera);
  }
}
