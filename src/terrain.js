// Chunked terrain: 64x64-cell tiles (60 m cells), each tile picks a level of detail from its
// distance to the camera (step 1, 2, 4, 8, 16 cells). Skirts hide cracks between LODs.
// Heights are bicubic (no creases along the 60 m grid). Hill tiles (Bảy Núi, Núi Sam, Ba Thê) use the 30 m DEM
// (relief/*.bin.z) plus fine roughness on steep ground, and get finer meshes (15 m close up) at larger distances.
// Imagery: 20 m texture per 26.9 km group always; near the camera, 10 m "detail" sub-tiles (imagery + water)
// are loaded on demand and the least recently used ones are released (GPU memory on integrated graphics).
import * as THREE from 'three';
import { patchTerrainMaterial } from './shaders.js';
import { MapTable } from './render/maptable.js';
import { editUniforms, applyEdits } from './terrain-edits.js';
import { splitShoreSteps } from './shore.js';
import { REFLECT_ALWAYS } from './render/reflection.js';

const MAX_LOD = 4;
const REBUILDS_PER_FRAME = 10;
const DETAIL_LOD = 1;            // tiles at LOD <= this use 10 m detail textures
const HILL_RANGE = 40;           // metres of relief that make a tile a "hill tile" (finer mesh)
const HILL_STEP = [1 / 3, 2 / 3, 1, 2, 4];   // hill tile vertex spacing per LOD, in 60 m cells (20 m close up)
const BUILD_MS = 10;             // terrain rebuild budget per frame
const MERGE_LOD = 3;             // tiles this coarse are drawn merged per texture group (one draw instead of up to 49)
const SLICE_MS = 3;              // the detailed (LOD 0) tiles are built in steps, this long per frame (no hitch)

// Catmull-Rom weights: C1-smooth and passes through the samples (keeps peaks)
function crw(t, w) {
  const t2 = t * t, t3 = t2 * t;
  w[0] = (-t3 + 2 * t2 - t) / 2; w[1] = (3 * t3 - 5 * t2 + 2) / 2; w[2] = (-3 * t3 + 4 * t2 + t) / 2; w[3] = (t3 - t2) / 2;
}
const WU = new Float64Array(4), WV = new Float64Array(4);
// value noise for fine roughness (deterministic, so houses and trees sit on the same ground)
function hash2(x, y) { let h = Math.imul(x, 374761393) ^ Math.imul(y, 668265263); h = Math.imul(h ^ (h >>> 13), 1274126177); return ((h ^ (h >>> 16)) >>> 0) / 4294967296; }
function vnoise(x, y) {
  const i = Math.floor(x), j = Math.floor(y), u = x - i, v = y - j, su = u * u * (3 - 2 * u), sv = v * v * (3 - 2 * v);
  const a = hash2(i, j), b = hash2(i + 1, j), c = hash2(i, j + 1), d = hash2(i + 1, j + 1);
  return a + (b - a) * su + (c - a) * sv + (a - b - c + d) * su * sv;
}
const smooth01 = (a, b, x) => { const t = Math.min(Math.max((x - a) / (b - a), 0), 1); return t * t * (3 - 2 * t); };
// signed distance (m) from (x, y) to a polygon [[x, y], ...]: negative inside
function polyDist(P, x, y) {
  let d = Infinity, inside = false;
  for (let i = 0, j = P.length - 1; i < P.length; j = i++) {
    const [ax, ay] = P[j], [bx, by] = P[i];
    if ((by > y) !== (ay > y) && x < (ax - bx) * (y - by) / (ay - by) + bx) inside = !inside;
    const dx = bx - ax, dy = by - ay, t = Math.min(Math.max(((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy || 1), 0), 1);
    d = Math.min(d, Math.hypot(x - ax - dx * t, y - ay - dy * t));
  }
  return inside ? -d : d;
}
// value of per-vertex numbers V along polygon P at its edge nearest to (x, y)
function polyEdgeValue(P, V, x, y) {
  let best = Infinity, v = V[0];
  for (let i = 0, j = P.length - 1; i < P.length; j = i++) {
    const [ax, ay] = P[j], [bx, by] = P[i], dx = bx - ax, dy = by - ay;
    const t = Math.min(Math.max(((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy || 1), 0), 1);
    const d = Math.hypot(x - ax - dx * t, y - ay - dy * t);
    if (d < best) { best = d; v = V[j] + (V[i] - V[j]) * t; }
  }
  return v;
}

export class Terrain {
  constructor(meta, heights, textures, shared, { dataUrl, maxDetail = 10, anisotropy = 4, imagery = null, surface = null } = {}) {
    this.meta = meta;
    this.surface = surface;
    this.h = heights;                         // Float32Array, metres, row 0 = north
    this.R = meta.rows;
    this.C = meta.cols;
    this.res = meta.grid_res_m;
    this.ex = meta.vert_exag;
    this.T = meta.tile;
    this.G = meta.group;
    this.W = meta.width_m;
    this.H = meta.height_m;
    this.lodBias = 0;
    this.shared = shared;
    this.waterTex = textures.water;           // (setPatches may redraw tourist lakes into them)
    this.dataUrl = dataUrl;
    this.maxDetail = maxDetail;
    this.anisotropy = anisotropy;
    this.loader = new THREE.TextureLoader();
    this.imagery = imagery;   // optional StreamedImagery (live high-res tiles for the nearest tiles)
    this.detail = new Map();   // "gx_gy_sx_sy" -> { state, material, textures, lastUsed }
    this.jobs = new Map();     // tile -> { lod, steps }: detailed tiles being built over a few frames
    this.frame = 0;
    this.subOf = {};            // tile index within group -> sub-tile index
    for (const st of meta.subtiles) {
      if (st.g[0] !== 0 || st.g[1] !== 0) continue;
      const [c0, c1, r0, r1] = st.tiles;
      for (let r = r0; r < r1; r++) for (let c = c0; c < c1; c++) this.subOf[`${c}_${r}`] = st;
    }
    this.group = new THREE.Group();
    this.group.name = 'terrain';
    // the antique map the 3D map lies on (render/maptable.js); its uniforms reach every terrain material
    this.mapTable = new MapTable({ anisotropy });
    shared.mapTable = this.mapTable.uniforms;
    this.group.add(this.mapTable.mesh);
    shared.terrainEdits = editUniforms();       // dry excavation pits and bare-rock polygons (terrain-edits.js, setPatches)
    this.bankMaterial = new THREE.MeshStandardMaterial({ color: 0x786b49, roughness: 1, flatShading: true, side: THREE.DoubleSide });

    // one material per texture group (same shader program, different textures)
    this.materials = [];
    for (let gy = 0; gy < meta.groups[1]; gy++) {
      this.materials[gy] = [];
      for (let gx = 0; gx < meta.groups[0]; gx++) {
        const m = new THREE.MeshStandardMaterial({ map: textures.sat[gy][gx], roughness: 0.95, metalness: 0,
                                                   side: THREE.DoubleSide });
        patchTerrainMaterial(m, textures.water[gy][gx], shared, { texelM: 20, crop: textures.crop?.[gy]?.[gx] });
        this.materials[gy][gx] = m;
      }
    }

    this.tiles = [];
    const ntx = Math.ceil((this.C - 1) / this.T), nty = Math.ceil((this.R - 1) / this.T);
    for (let ty = 0; ty < nty; ty++) {
      for (let tx = 0; tx < ntx; tx++) {
        const j0 = tx * this.T, i0 = ty * this.T;
        const j1 = Math.min(j0 + this.T, this.C - 1), i1 = Math.min(i0 + this.T, this.R - 1);
        const gx = Math.floor(j0 / this.G), gy = Math.floor(i0 / this.G);
        let hmax = 0, hsum = 0, n = 0;
        for (let i = i0; i <= i1; i += 4) for (let j = j0; j <= j1; j += 4) {
          const v = this.h[i * this.C + j]; hmax = Math.max(hmax, v); hsum += v; n++;
        }
        const center = new THREE.Vector3(this.wx((j0 + j1) / 2), (hsum / n) * this.ex, this.wz((i0 + i1) / 2));
        const mesh = new THREE.Mesh(undefined, [this.materials[gy][gx], this.bankMaterial]);
        mesh.matrixAutoUpdate = false;
        mesh.visible = false;
        this.group.add(mesh);
        this.tiles.push({ tx, ty, j0, j1, i0, i1, gx, gy, center, hmax, lod: -1, mesh, base: this.materials[gy][gx], hill: false,
                          baseWater: textures.water[gy][gx], crop: textures.crop?.[gy]?.[gx] });
      }
    }
  }

  // grid index -> world
  wx(j) { return -this.W / 2 + (j + 0.5) * this.res; }
  wz(i) { return -(this.H / 2 - (i + 0.5) * this.res); }

  rawHeightAtGrid(i, j) {
    i = Math.min(Math.max(i, 0), this.R - 1);
    j = Math.min(Math.max(j, 0), this.C - 1);
    return this.h[i * this.C + j];
  }

  /** Load the 30 m hill windows (meta.relief); call once before anything samples heights. */
  async loadRelief() {
    const R = this.meta.relief;
    this.relief = new Map();
    if (!R) return;
    await Promise.all(R.tiles.map(async ([tx, ty, r0, c0, rows, cols]) => {
      const res = await fetch(`${this.dataUrl}relief/r_${tx}_${ty}.bin.z`);
      const buf = await new Response(res.body.pipeThrough(new DecompressionStream('deflate'))).arrayBuffer();
      const u16 = new Uint16Array(buf), h = new Float32Array(u16.length);
      let lo = Infinity, hi = -Infinity;
      for (let q = 0; q < u16.length; q++) { h[q] = u16[q] / 10; lo = Math.min(lo, h[q]); hi = Math.max(hi, h[q]); }
      this.relief.set(`${tx}_${ty}`, { tx, ty, r0, c0, rows, cols, h, hill: hi - lo > HILL_RANGE });
    }));
    this.ntx = Math.ceil((this.C - 1) / this.T);
    this.reliefAt = new Array(this.ntx * Math.ceil((this.R - 1) / this.T)).fill(null);
    for (const w of this.relief.values()) {                // which sides blend back to the 60 m grid
      w.open = [[-1, 0], [1, 0], [0, -1], [0, 1]].map(([dx, dy]) => !this.relief.has(`${w.tx + dx}_${w.ty + dy}`));
      this.reliefAt[w.ty * this.ntx + w.tx] = w;
    }
    for (const t of this.tiles) {
      const w = this.relief.get(`${t.tx}_${t.ty}`);
      t.hill = !!(w && w.hill);
    }
  }

  /** Terrain height (metres, unexaggerated) at scene coords (x east, y north): bicubic 60 m, or the 30 m hill DEM. */
  heightAtRaw(x, y) {
    const fj = (x + this.W / 2) / this.res - 0.5, fi = (this.H / 2 - y) / this.res - 0.5;
    const tx = Math.floor(fj / this.T), ty = Math.floor(fi / this.T);
    const w = this.reliefAt && tx >= 0 && ty >= 0 && tx < this.ntx ? this.reliefAt[ty * this.ntx + tx] : null;
    if (!w) return this.gridBicubic(fi, fj);
    // blend towards the 60 m grid near tile sides that have no 30 m neighbour
    const tm = this.T * this.res, lx = (fj - w.tx * this.T) * this.res, ly = (fi - w.ty * this.T) * this.res;
    let k = 1;
    if (w.open[0]) k = Math.min(k, smooth01(0, 240, lx));
    if (w.open[1]) k = Math.min(k, smooth01(0, 240, tm - lx));
    if (w.open[2]) k = Math.min(k, smooth01(0, 240, ly));
    if (w.open[3]) k = Math.min(k, smooth01(0, 240, tm - ly));
    const fr = (this.H / 2 - y) / 30 - 0.5 - w.r0, fc = (x + this.W / 2) / 30 - 0.5 - w.c0;
    const H = w.h, cols = w.cols;
    const i = Math.min(Math.max(Math.floor(fr), 1), w.rows - 3), j = Math.min(Math.max(Math.floor(fc), 1), cols - 3);
    crw(fc - j, WU); crw(fr - i, WV);
    let h = 0;
    for (let a = 0; a < 4; a++) {
      const o = (i - 1 + a) * cols + j;
      h += WV[a] * (WU[0] * H[o - 1] + WU[1] * H[o] + WU[2] * H[o + 1] + WU[3] * H[o + 2]);
    }
    if (w.hill) {
      // fine roughness on steep ground only (gullies, rock steps): +-1.8 m, 15-45 m wavelengths
      const o = i * cols + j;
      const g = Math.hypot(H[o + 1] - H[o - 1], H[o + cols] - H[o - cols]) / 60;
      const steep = smooth01(0.08, 0.4, g);
      if (steep > 0) h += steep * 1.8 * ((vnoise(x / 41, y / 41) - 0.5) * 1.3 + (vnoise(x / 16 + 7.3, y / 16) - 0.5) * 0.7);
    }
    return k >= 1 ? h : this.gridBicubic(fi, fj) * (1 - k) + h * k;
  }

  gridBicubic(fi, fj) {
    const C = this.C, R = this.R, A = this.h;
    const i = Math.floor(fi), j = Math.floor(fj);
    crw(fj - j, WU); crw(fi - i, WV);
    let h = 0;
    for (let a = 0; a < 4; a++) {
      const r = Math.min(Math.max(i - 1 + a, 0), R - 1) * C;
      for (let b = 0; b < 4; b++) h += WV[a] * WU[b] * A[r + Math.min(Math.max(j - 1 + b, 0), C - 1)];
    }
    return h;
  }

  heightAt(x, y) {
    const raw = this.heightAtRaw(x, y);
    const sceneHeight = this.surface ? this.surface.sceneHeight(x, y, raw) : raw * this.ex;
    const h = (this.wetland ? this.wetland.sceneHeight(x, y, sceneHeight) : sceneHeight) / this.ex;
    return this.patches ? this.patched(x, y, h) : h;
  }

  /**
   * Ground edits handed over with the tourist places (web/data/tourist-terrain-handoff.json): temple courts and
   * terraces cut / filled to their level, stair ramps, the low bank around Hồ Thủy Liêm (Núi Cấm). The 30 m DEM runs
   * smoothly through what are engineered terraces. Courts get a margin of about half a mesh cell (20 m near) so the
   * old slope can't poke through them, then a feathered edge. Later patches win where they overlap. Call before
   * anything samples heights (true scale only).
   */
  setPatches(data) {
    if (this.ex !== 1 || !data?.places) return;
    const list = [], lakes = [], mid = (a, b) => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
    const add = (poly, o) => {
      const r = (o.margin || 0) + (o.feather || 0), xs = poly.map((p) => p[0]), ys = poly.map((p) => p[1]);
      list.push({ poly, ...o, box: [Math.min(...xs) - r, Math.min(...ys) - r, Math.max(...xs) + r, Math.max(...ys) + r] });
    };
    for (const place of data.places) {
      for (const m of place.masks || []) if (m.kind === 'flat-court')
        add(m.polygon_scene_EN, { h: m.target_height_m - 0.15, margin: 8, feather: Math.max(m.feather_m || 3, 12) });
      // (court supports a place hands over as requests, to be checked live: applied the same way, with their own feather)
      for (const m of place.requests || []) if (m.kind === 'flat-court')
        add(m.polygon_scene_EN, { h: m.target_height_m - 0.1, margin: 2, feather: Math.max(m.feather_m || 3, 4) });
      // round temple pads on hill slopes (Antigravity's temple kit: centre, level, radius), eased into the slope
      for (const t of place.terraces || []) {
        const r = t.radius_m || 8, poly = Array.from({ length: 12 }, (_, i) => [t.x + r * Math.cos(i * Math.PI / 6), t.y + r * Math.sin(i * Math.PI / 6)]);
        add(poly, { h: t.level_m, margin: 0, feather: t.feather_m || 10 });
      }
      for (const p of [...(place.patches || []), ...(place.requests || [])]) {
        if (p.kind === 'terrace') add(p.polygon_scene_EN, { h: p.height_m, margin: 0, feather: Math.max(p.blend_outside_m || p.feather_m || 1.5, 4) });
        else if (p.kind === 'linear-ramp') {
          // the flight runs along the pair of sides as long as it; its two ends are the other sides, the lower end low
          const P = p.polygon_scene_EN, len = Math.abs(p.local_end_Y - p.local_start_Y);
          const L0 = Math.hypot(P[1][0] - P[0][0], P[1][1] - P[0][1]), L1 = Math.hypot(P[2][0] - P[1][0], P[2][1] - P[1][1]);
          const along1 = Math.abs(L1 - len) < Math.abs(L0 - len);
          let a = along1 ? mid(P[0], P[1]) : mid(P[1], P[2]), b = along1 ? mid(P[2], P[3]) : mid(P[3], P[0]);
          if (this.heightAt(a[0], a[1]) > this.heightAt(b[0], b[1])) [a, b] = [b, a];
          add(P, { h: Math.min(p.start_height_m, p.end_height_m), h1: Math.max(p.start_height_m, p.end_height_m), a, b,
                   margin: 0, feather: Math.max(p.blend_outside_m || 0.6, 2) });
        }
      }
      // the lake itself is the map's water (surface.js, already at its level). Its shore follows the 20 m water mask
      // (the water shading does too), up to ~30 m off the mapped outline, so near the lake the land on the mask's dry
      // side is one low bank at the authored height, not the generic +1.5 m delta bank (and no ledges where the two
      // outlines disagree). Water points are left alone.
      if (place.lake?.polygon_scene_EN && place.banks?.top_height_m) {
        add(place.lake.polygon_scene_EN, { h: place.banks.top_height_m, margin: 30, feather: 15, lake: true });
        lakes.push({ poly: place.lake.polygon_scene_EN, reach: 30, out: 0, jade: 0 });
      }
      // a natural lake with its own level and no authored banks (Búng Bình Thiên): the mapped outline drawn into the
      // water masks at that level, clear blue-green (mask blue 0.7), while the river outside it stays silty brown
      else if (place.lake?.polygon_scene_EN && place.lake.level_m != null && !place.pit) {
        lakes.push({ poly: place.lake.polygon_scene_EN, reach: 20, out: 0, jade: place.lake.jade ?? 0.7, level: place.lake.level_m });   // (jade: 0 silt .. 1 clear turquoise)
        // optional natural shore: the land eases down to a low lip over `slope_m` instead of the delta's 1.5 m earth wall
        const S = place.lake.shore;
        if (S?.lip_m != null) add(place.lake.polygon_scene_EN, { h: place.lake.level_m + S.lip_m, margin: 0, feather: S.slope_m || 12, lake: true });
      }
      // more natural lakes of one place, each with its own level (Núi Sập: Hồ Ông Thoại and the Trúc Lâm quarry lakes)
      for (const L of place.lakes || []) if (L.polygon_scene_EN && L.level_m != null && L.name !== place.lake?.name)
        lakes.push({ poly: L.polygon_scene_EN, reach: 20, out: 0, jade: L.jade ?? 0.7, level: L.level_m });
      // a quarry lake (Hồ Tà Pạ): water up to the pit outline, the ground just outside at the rim heights (the 30 m DEM
      // smooths the pit away), feathered back to the DEM. The shore split then makes a vertical cliff at the outline,
      // just behind the authored rock walls (the mask is drawn 1 m outside); jade water (mask blue channel)
      if (place.pit?.polygon_scene_EN) {
        const Q = place.pit, P = Q.polygon_scene_EN, R = Q.renderer_rim_height_per_vertex_m || Q.rim_height_per_vertex_m;
        add(P, { pit: true, rim: R || P.map(() => Q.rim_height_m), water: Q.water_height_m, margin: 8, feather: 30 });
        lakes.push({ poly: P, reach: 30, out: 1, jade: 1 });
        REFLECT_ALWAYS.add(place.id);                   // its walls show in the water
      }
      // a small pond with its own level (Chùa Xvay Ton): map water drawn to its outline at that level, so it gets the
      // water shader (reflections, ripples, rain) instead of a flat placeholder mesh
      // open water the 20 m mask misses (raft roofs read as land): drawn into the masks, never taken away
      for (const W of place.water_add || []) lakes.push({ poly: W.polygon_scene_EN || W,   // (bare polygons or { polygon_scene_EN })
       reach: 12, out: 0, jade: 0, add: true });
      if (place.pond_water?.polygon_scene_EN) {
        const W = place.pond_water;
        lakes.push({ poly: W.polygon_scene_EN, reach: 12, out: 0, jade: 0.4, level: W.level_m });   // (olive temple pond, not silt)
        // (the terrain mesh is 20 m: the ground is held at the water level up to 3 m outside, under the authored rim walls,
        // and no bank wall is raised at the mask edge, so the small square basin doesn't come out as a pentagon of walls)
        add(W.polygon_scene_EN, { pit: true, pond: true, flat: 3, water: W.level_m, margin: 0, feather: 0 });
      }
    }
    this.patches = list;
    // sharp edits the 20 m mesh can't make: dry archaeological pits (cut out, own earth pit) and bare-rock polygons
    const pits = [], rocks = [];
    for (const place of data.places) {
      for (const p of [...(place.patches || []), ...(place.requests || [])]) {
        if (p.kind === 'pit' && p.dry && p.polygon_scene_EN?.length === 4) pits.push({ poly: p.polygon_scene_EN, floor: p.floor_height_m });
        if (p.kind === 'bare-rock' && p.polygon_scene_EN) rocks.push(p.polygon_scene_EN);
      }
      for (const r of place.bare_rock_polygons_scene_EN || []) if (r.polygon_scene_EN) rocks.push(r.polygon_scene_EN);
    }
    const pitMesh = applyEdits(this.shared.terrainEdits, pits, rocks, (x, y) => this.heightAt(x, y), this.ex);
    if (pitMesh) this.group.add(pitMesh);
    // the mapped lake outline replaces the 20 m water mask's (up to ~30 m off) within 30 m of it: in the CPU surface
    // grid (mesh, houses, trees) and the water textures (shading; 10 m detail ones as they load)
    for (const L of lakes) {
      const xs = L.poly.map((p) => p[0]), ys = L.poly.map((p) => p[1]), r = L.reach;
      L.box = [Math.min(...xs) - r, Math.min(...ys) - r, Math.max(...xs) + r, Math.max(...ys) + r];
    }
    this.lakes = lakes;
    if (!lakes.length) return;
    const S = this.surface;
    // water level inside lakes that bring their own (the 60 m level grid can't hold a 40 m pond)
    const levelled = lakes.filter((L) => L.level != null);
    if (S && levelled.length && !S.levelOverride) {
      const base = S.waterHeight.bind(S);
      S.levelOverride = levelled;
      S.waterHeight = (x, y) => {
        for (const L of levelled) {
          const b = L.box;
          if (x >= b[0] && x <= b[2] && y >= b[1] && y <= b[3] && polyDist(L.poly, x, y) < L.reach) return L.level * this.ex;
        }
        return base(x, y);
      };
    }
    if (S) for (const L of this.lakes) {
      const [x0, y0, x1, y1] = L.box, n = S.n, gw = this.meta.groups[0] * n, gh = this.meta.groups[1] * n;
      for (let r = Math.max(0, Math.floor((S.top - y1) / S.res)); r <= Math.min(gh - 1, Math.ceil((S.top - y0) / S.res)); r++) {
        for (let c = Math.max(0, Math.floor((x0 - S.left) / S.res)); c <= Math.min(gw - 1, Math.ceil((x1 - S.left) / S.res)); c++) {
          const d = polyDist(L.poly, S.left + (c + 0.5) * S.res, S.top - (r + 0.5) * S.res) - L.out;
          if (d > L.reach) continue;
          const cell = S.groups[Math.floor(r / n)][Math.floor(c / n)], ci = ((r % n) * n + c % n) * 3;
          const v = Math.round(Math.min(Math.max(0.5 - d / S.res, 0), 1) * 255);
          cell[ci] = L.add ? Math.max(cell[ci], v) : v;
        }
      }
    }
    for (let gy = 0; gy < this.meta.groups[1]; gy++) for (let gx = 0; gx < this.meta.groups[0]; gx++)
      this.paintLakes(this.waterTex[gy][gx], gx * this.G, gy * this.G, this.G, this.G);
  }

  // redraw the tourist lakes into a water mask texture covering grid cells [J0, J0 + spanJ) x [I0, I0 + spanI)
  paintLakes(tex, J0, I0, spanJ, spanI) {
    const img = tex?.image;
    if (!this.lakes?.length || !img?.width) return;
    const w = img.width, h = img.height, res = this.res, pm = spanJ * res / w;
    const toCol = (x) => ((x + this.W / 2) / res - 0.5 - J0) / spanJ * w - 0.5;
    const toRow = (y) => ((this.H / 2 - y) / res - 0.5 - I0) / spanI * h - 0.5;
    let ctx = null, data = null;
    for (const L of this.lakes) {
      const [x0, y0, x1, y1] = L.box;
      const c0 = Math.max(0, Math.floor(toCol(x0))), c1 = Math.min(w - 1, Math.ceil(toCol(x1)));
      const r0 = Math.max(0, Math.floor(toRow(y1))), r1 = Math.min(h - 1, Math.ceil(toRow(y0)));
      if (c0 > c1 || r0 > r1) continue;
      if (!ctx) {
        const cv = document.createElement('canvas'); cv.width = w; cv.height = h;
        ctx = cv.getContext('2d', { willReadFrequently: true });
        ctx.drawImage(img, 0, 0);
        data = ctx.getImageData(0, 0, w, h);
      }
      for (let r = r0; r <= r1; r++) for (let c = c0; c <= c1; c++) {
        const j = J0 + (c + 0.5) / w * spanJ, i = I0 + (r + 0.5) / h * spanI;
        const d = polyDist(L.poly, -this.W / 2 + (j + 0.5) * res, this.H / 2 - (i + 0.5) * res) - L.out;
        if (d > L.reach) continue;
        const k = Math.min(Math.max(0.5 - d / pm, 0), 1), o = (r * w + c) * 4;
        data.data[o] = L.add ? Math.max(data.data[o], Math.round(k * 255)) : Math.round(k * 255);
        if (L.jade) data.data[o + 2] = Math.round(Math.min(Math.max(0.5 - (d - 3) / pm, 0), 1) * 255 * L.jade);
      }
    }
    if (!ctx) return;
    ctx.putImageData(data, 0, 0);
    tex.image = ctx.canvas;
    tex.needsUpdate = true;
  }

  /** Is (x, north) inside a redrawn tourist lake (setPatches), at least `inset` m in from its outline? */
  inLake(x, y, inset = 0) {
    for (const L of this.lakes || []) {
      const b = L.box;
      if (x >= b[0] && x <= b[2] && y >= b[1] && y <= b[3] && polyDist(L.poly, x, y) < -inset) return true;
    }
    return false;
  }

  /** Height of the bank above the water at a shore: the delta default, or an authored lake bank (setPatches). */
  bankAbove(x, y) {
    const def = this.meta.surface.bank_height_m;
    if (!this.patches) return def;
    for (const p of this.patches) {
      if (p.pond) {
        const b = p.box;
        if (x >= b[0] - 10 && x <= b[2] + 10 && y >= b[1] - 10 && y <= b[3] + 10 && polyDist(p.poly, x, y) < 10) return 0.03;
        continue;
      }
      if (!p.lake) continue;
      const b = p.box;
      if (x < b[0] || x > b[2] || y < b[1] || y > b[3]) continue;
      if (polyDist(p.poly, x, y) < p.margin + p.feather) return Math.min(def, Math.max(0.2, p.h - this.waterHeightAt(x, y)));
    }
    return def;
  }

  patched(x, y, h) {
    for (const p of this.patches) {
      const b = p.box;
      if (x < b[0] || x > b[2] || y < b[1] || y > b[3]) continue;
      const d = polyDist(p.poly, x, y);
      if (p.lake && (this.surface?.waterAt(x, y) ?? 0) >= 0.5) continue;
      if (p.pit) {
        if (d < (p.flat || 0) || (this.surface?.waterAt(x, y) ?? 0) >= 0.5) { h = p.water; continue; }   // the water (mask drawn to it)
        if (!p.feather) continue;                         // (a pond: its banks stay as they are)
        const w = 1 - smooth01(p.margin, p.margin + p.feather, d);
        if (w > 0) h += (polyEdgeValue(p.poly, p.rim, x, y) - h) * w;
        continue;
      }
      const w = p.feather ? 1 - smooth01(p.margin, p.margin + p.feather, d) : d <= p.margin ? 1 : 0;
      if (w <= 0) continue;
      let t = p.h;
      if (p.a) {
        const [ax, ay] = p.a, dx = p.b[0] - ax, dy = p.b[1] - ay;
        t += (p.h1 - p.h) * Math.min(Math.max(((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy || 1), 0), 1);
      }
      h += (t - h) * w;
    }
    return h;
  }

  heightAtGrid(i, j) { return this.heightAt(this.wx(j), -this.wz(i)); }
  waterHeightAt(x, y) {
    if (this.wetland && this.wetland.floodAt(x, y) > .8) return this.wetland.level;
    return this.surface ? this.surface.waterHeight(x, y) : this.heightAt(x, y) * this.ex;
  }

  build(t, lod) { const g = this.buildSteps(t, lod); let r; while (!(r = g.next()).done); return r.value; }

  // the tile geometry, built in steps (yield = a good place to pause until the next frame)
  *buildSteps(t, lod) {
    const s = t.hill ? HILL_STEP[lod] : lod === 0 && this.surface ? 1 / 3 : 1 << lod;
    const ex = this.ex, res = this.res, G = this.G;
    const cols = [], rows = [];
    for (let q = 0; q < Math.ceil((t.j1 - t.j0) / s); q++) cols.push(t.j0 + q * s);
    cols.push(t.j1);
    for (let q = 0; q < Math.ceil((t.i1 - t.i0) / s); q++) rows.push(t.i0 + q * s);
    rows.push(t.i1);
    const nx = cols.length, ny = rows.length;
    const nGrid = nx * ny, nSkirt = 2 * (nx + ny);
    let pos = new Float32Array((nGrid + nSkirt) * 3);
    let nor = new Float32Array((nGrid + nSkirt) * 3);
    let uv = new Float32Array((nGrid + nSkirt) * 2);
    const confidence = new Float32Array(nGrid);
    const gx = Math.floor(t.j0 / G), gy = Math.floor(t.i0 / G);

    // heights once per vertex on a grid with a one-vertex ring around it (for the normals), not 5x per vertex
    const ex1 = [cols[0] - s, ...cols, cols[nx - 1] + s], ey1 = [rows[0] - s, ...rows, rows[ny - 1] + s];
    const HE = new Float32Array((nx + 2) * (ny + 2));
    for (let r = 0; r < ny + 2; r++) {
      for (let c = 0; c < nx + 2; c++) HE[r * (nx + 2) + c] = this.heightAtGrid(ey1[r], ex1[c]);
      if ((r & 7) === 7) yield;
    }
    const rowOf = new Map(rows.map((v, q) => [v, q])), colOf = new Map(cols.map((v, q) => [v, q]));
    const writeVertex = (k, i, j, drop) => {
      const r = rowOf.get(i) + 1, c = colOf.get(j) + 1, W2 = nx + 2;
      const h = HE[r * W2 + c];
      pos[k * 3] = this.wx(j);
      pos[k * 3 + 1] = h * ex - drop;
      pos[k * 3 + 2] = this.wz(i);
      if (k < nGrid && this.surface) confidence[k] = this.wetland && this.wetland.floodAt(pos[k * 3], -pos[k * 3 + 2]) > .8
        ? 0 : this.surface.waterAt(pos[k * 3], -pos[k * 3 + 2]);
      const hx = (HE[r * W2 + c + 1] - HE[r * W2 + c - 1]) / ((ex1[c + 1] - ex1[c - 1]) * res) * ex;
      const hz = (HE[(r + 1) * W2 + c] - HE[(r - 1) * W2 + c]) / ((ey1[r + 1] - ey1[r - 1]) * res) * ex;  // +i = +z (south)
      const l = Math.hypot(hx, 1, hz);
      nor[k * 3] = -hx / l; nor[k * 3 + 1] = 1 / l; nor[k * 3 + 2] = -hz / l;
      uv[k * 2] = (j - gx * G) / G;
      uv[k * 2 + 1] = 1 - (i - gy * G) / G;
    };

    let k = 0;
    for (let r = 0; r < ny; r++) {
      for (const j of cols) writeVertex(k++, rows[r], j, 0);
      if ((r & 15) === 15) yield;
    }
    let idx = [];
    for (let r = 0; r < ny - 1; r++) {
      for (let c = 0; c < nx - 1; c++) {
        const a = r * nx + c, b = a + 1, d = a + nx, e = d + 1;
        idx.push(a, d, b, b, d, e);
      }
    }
    // skirts: duplicate each edge vertex lower down and stitch (double-sided faces)
    const drop = 20 * s * ex;
    const edge = (list) => {
      const start = k;
      for (const [i, j] of list) writeVertex(k++, i, j, drop);
      return start;
    };
    const top = cols.map((j, c) => [rows[0], j]), bottom = cols.map((j) => [rows[ny - 1], j]);
    const left = rows.map((i) => [i, cols[0]]), right = rows.map((i) => [i, cols[nx - 1]]);
    const stitch = (gridIdx, skirtStart) => {
      for (let q = 0; q < gridIdx.length - 1; q++) {
        const a = gridIdx[q], b = gridIdx[q + 1], c = skirtStart + q, d = skirtStart + q + 1;
        idx.push(a, c, b, b, c, d);
      }
    };
    stitch(cols.map((_, c) => c), edge(top));
    stitch(cols.map((_, c) => (ny - 1) * nx + c), edge(bottom));
    stitch(rows.map((_, r) => r * nx), edge(left));
    stitch(rows.map((_, r) => r * nx + nx - 1), edge(right));

    let surfaceIndexCount = idx.length, bankIndexCount = 0;
    if (this.surface && lod <= 1) {
      yield;
      const clipped = yield* splitShoreSteps(pos, nor, uv, idx, confidence, (nx - 1) * (ny - 1) * 6,
        (x, y) => this.waterHeightAt(x, y),
        (x, y) => Math.max(this.heightAt(x, y) * ex, this.waterHeightAt(x, y) + this.bankAbove(x, y) * ex));
      pos = clipped.position; nor = clipped.normal; uv = clipped.uv; idx = clipped.indices;
      surfaceIndexCount = clipped.surfaceIndexCount; bankIndexCount = clipped.bankIndexCount;
    }
    if (lod <= 1) yield;
    const g = new THREE.BufferGeometry();
    g.addGroup(0, surfaceIndexCount, 0);
    if (bankIndexCount) g.addGroup(surfaceIndexCount, bankIndexCount, 1);
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    g.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
    g.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
    if (lod === 0 && this.imagery) {   // second UV set onto the streamed high-res canvas
      this.imagery.frameOf(t, this.wx(t.j0), this.wx(t.j1), this.wz(t.i0), this.wz(t.i1));
      // UTM -> Web Mercator is practically affine over one 3.84 km tile: exact at the corners, interpolated inside
      const x0 = this.wx(t.j0), x1 = this.wx(t.j1), z0 = this.wz(t.i0), z1 = this.wz(t.i1);
      const c00 = this.imagery.uv1(t, x0, z0), c10 = this.imagery.uv1(t, x1, z0);
      const c01 = this.imagery.uv1(t, x0, z1), c11 = this.imagery.uv1(t, x1, z1);
      const uv1 = new Float32Array(pos.length / 3 * 2);
      for (let q = 0; q < pos.length / 3; q++) {
        const u = (pos[q * 3] - x0) / (x1 - x0), v = (pos[q * 3 + 2] - z0) / (z1 - z0);
        for (let e = 0; e < 2; e++) {
          uv1[q * 2 + e] = (c00[e] * (1 - u) + c10[e] * u) * (1 - v) + (c01[e] * (1 - u) + c11[e] * u) * v;
        }
      }
      g.setAttribute('uv1', new THREE.BufferAttribute(uv1, 2));
    }
    yield;
    const ia = pos.length / 3 > 65535 ? new Uint32Array(idx.length) : new Uint16Array(idx.length);
    for (let q = 0; q < idx.length; q += 65536) {        // (a plain array would be converted in one go by setIndex)
      ia.set(idx.slice(q, q + 65536), q);
      if (lod <= 1 && q && (q & 262143) === 0) yield;
    }
    g.setIndex(new THREE.BufferAttribute(ia, 1));
    g.computeBoundingSphere();
    return g;
  }

  /** 10 m detail entry for a tile's sub-tile, loading it if needed ({state, material, water, maskXf}). */
  detailFor(t) {
    const st = this.subOf[`${t.tx - t.gx * 7}_${t.ty - t.gy * 7}`];
    if (!st) return null;
    const key = `${t.gx}_${t.gy}_${st.s[0]}_${st.s[1]}`;
    let d = this.detail.get(key);
    if (!d) {
      d = { state: 'loading', lastUsed: this.frame };
      this.detail.set(key, d);
      const [c0, c1, r0, r1] = st.tiles, T = this.T, G = this.G;
      const spanU = (c1 - c0) * T, spanV = (r1 - r0) * T;
      Promise.all([
        this.loader.loadAsync(`${this.dataUrl}tex/sathi_${key}.jpg`),
        this.loader.loadAsync(`${this.dataUrl}tex/waterhi_${key}.png`),
      ]).then(([img, water]) => {
        img.colorSpace = THREE.SRGBColorSpace;
        img.anisotropy = this.anisotropy;
        img.repeat.set(G / spanU, G / spanV);                       // group UV -> sub-tile UV
        img.offset.set((-c0 * T) / spanU, 1 - G / spanV + (r0 * T) / spanV);
        water.colorSpace = THREE.NoColorSpace;
        this.paintLakes(water, t.gx * G + c0 * T, t.gy * G + r0 * T, spanU, spanV);
        const m = new THREE.MeshStandardMaterial({ map: img, roughness: 0.95, metalness: 0, side: THREE.DoubleSide });
        const maskXf = [img.repeat.x, img.repeat.y, img.offset.x, img.offset.y];   // same mapping as the imagery
        patchTerrainMaterial(m, water, this.shared, { maskXf, texelM: 10, crop: t.crop });
        Object.assign(d, { state: 'ready', material: m, textures: [img, water], water, maskXf });
      }).catch(() => { d.state = 'failed'; });
    }
    d.lastUsed = this.frame;
    return d;
  }

  releaseDetail() {
    const ready = [...this.detail.entries()].filter(([, d]) => d.state === 'ready');
    if (ready.length <= this.maxDetail) return;
    ready.sort((a, b) => a[1].lastUsed - b[1].lastUsed);
    for (const [key, d] of ready.slice(0, ready.length - this.maxDetail)) {
      if (d.lastUsed === this.frame) break;               // still on screen
      for (const t of this.tiles) if (t.mesh.material[0] === d.material) t.mesh.material[0] = t.base;
      d.material.dispose();
      for (const tex of d.textures) tex.dispose();
      this.detail.delete(key);
    }
  }

  update(camera) {
    this.frame++;
    this.mapTable.update(camera);
    let rebuilt = 0;
    const frameStart = performance.now();
    const tileWorld = this.T * this.res;
    for (const t of this.tiles) {
      const d = camera.position.distanceTo(t.center);
      let lod = Math.floor(Math.log2(Math.max(d, 1) / (tileWorld * 1.2))) + 1 + this.lodBias - (t.hill ? 1 : 0);
      lod = Math.min(Math.max(lod, 0), MAX_LOD);
      const overBudget = performance.now() - frameStart > BUILD_MS;
      const heavy = lod === 0 || (t.hill && lod <= 1);               // the slow builds (12-37 ms): in steps over a few frames
      if (heavy && t.lod !== lod && t.lod !== -1) {
        const job = this.jobs.get(t);
        if (!job || job.lod !== lod) this.jobs.set(t, { lod, steps: this.buildSteps(t, lod) });
      } else if (this.jobs.has(t) && lod !== this.jobs.get(t).lod) this.jobs.delete(t);
      else if (lod !== t.lod && (t.lod === -1 || (rebuilt < REBUILDS_PER_FRAME && !overBudget))) {
        if (t.lod === -1 && overBudget) lod = Math.max(lod, 3);      // something cheap now, the real LOD later
        const old = t.mesh.geometry;
        t.mesh.geometry = this.build(t, lod);
        if (old) old.dispose();
        t.lod = lod;
        t.mesh.visible = true;
        rebuilt++;
      }
      let mat = t.base;
      const det = t.lod <= DETAIL_LOD ? this.detailFor(t) : null;
      const ready = !!det && det.state === 'ready';
      if (ready) mat = det.material;
      if (t.lod === 0 && this.imagery && t.mesh.geometry.attributes.uv1) {
        const hi = this.imagery.materialFor(t, this.shared, ready ? det.water : t.baseWater, ready ? det.maskXf : [1, 1, 0, 0], t.crop);
        if (hi) mat = hi;
      }
      t.mesh.material[0] = mat;
    }
    // advance the detailed-tile jobs for SLICE_MS, nearest tiles first; swap each in when it is done
    if (this.jobs.size) {
      const deadline = performance.now() + SLICE_MS;
      const order = [...this.jobs.keys()].sort((a, b) => camera.position.distanceTo(a.center) - camera.position.distanceTo(b.center));
      for (const t of order) {
        const job = this.jobs.get(t);
        let r;
        while (performance.now() < deadline && !(r = job.steps.next()).done);
        if (r && r.done) {
          const old = t.mesh.geometry;
          t.mesh.geometry = r.value;
          if (old) old.dispose();
          t.lod = job.lod;
          this.jobs.delete(t);
        }
        if (performance.now() >= deadline) break;
      }
    }
    this.mergeFar();
    this.releaseDetail();
    if (this.imagery) this.imagery.release();
  }

  // Distant tiles of a texture group share one material: draw them as one merged mesh. Rebuilt (< 1 ms, one group
  // per frame) when one of them changes level; until then that tile draws on its own, so nothing is ever missing.
  mergeFar() {
    if (!this.byGroup) {
      this.byGroup = new Map();
      for (const t of this.tiles) {
        const k = t.gy * 100 + t.gx;
        if (!this.byGroup.has(k)) this.byGroup.set(k, { tiles: [], lods: new Map(), mesh: null, sig: '' });
        this.byGroup.get(k).tiles.push(t);
      }
    }
    let rebuilt = 0;
    for (const G of this.byGroup.values()) {
      const list = G.tiles.filter((t) => t.lod >= MERGE_LOD && t.mesh.material[0] === t.base && !this.jobs.has(t) && t.mesh.geometry);
      const sig = list.map((t) => t.tx * 100000 + t.ty * 10 + t.lod).join();
      G.stale = false;
      if (sig !== G.sig) {
        if (list.length < 2) { G.sig = sig; G.lods = new Map(); }
        else if (rebuilt < 2) {
          rebuilt++;
          G.sig = sig;
          G.lods = new Map(list.map((t) => [t, t.lod]));
          let nv = 0, ni = 0;
          for (const t of list) { nv += t.mesh.geometry.attributes.position.count; ni += t.mesh.geometry.index.count; }
          const pos = new Float32Array(nv * 3), nor = new Float32Array(nv * 3), uv = new Float32Array(nv * 2);
          const idx = new Uint32Array(ni);
          let v = 0, i = 0;
          for (const t of list) {
            const g = t.mesh.geometry, n = g.attributes.position.count, ix = g.index.array;
            pos.set(g.attributes.position.array, v * 3); nor.set(g.attributes.normal.array, v * 3); uv.set(g.attributes.uv.array, v * 2);
            for (let k = 0; k < ix.length; k++) idx[i + k] = ix[k] + v;
            v += n; i += ix.length;
          }
          const geo = new THREE.BufferGeometry();
          geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
          geo.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
          geo.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
          geo.setIndex(new THREE.BufferAttribute(idx, 1));
          geo.computeBoundingSphere();
          if (!G.mesh) {
            G.mesh = new THREE.Mesh(geo, list[0].base);
            G.mesh.matrixAutoUpdate = false;
            this.group.add(G.mesh);
          } else { G.mesh.geometry.dispose(); G.mesh.geometry = geo; }
        } else G.stale = true;                      // out of date: its tiles draw on their own this frame
      }
      if (G.mesh) G.mesh.visible = !G.stale && G.lods.size > 0;
      // a tile is drawn by the merged mesh only at the level it was merged with
      for (const t of G.tiles) if (t.lod !== -1) t.mesh.visible = G.stale || G.lods.get(t) !== t.lod || t.mesh.material[0] !== t.base;
    }
  }
}
