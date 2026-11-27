// Sharp terrain edits from the tourist-place handoff (Claude Code, rendering): things the ~20 m terrain mesh cannot
// shape by itself.
//   dry pits   archaeological excavations (Óc Eo – Ba Thê): the terrain is cut away exactly inside the outline (the
//              terrain shader discards there) and an own earth pit fills the hole: a floor at the excavated level
//              and vertical earth walls up to the actual ground along each edge, so the foundations Codex modelled
//              sit in a crisp cut instead of being buried by the mesh between its vertices.
//   bare rock  polygons the ground shader paints as bare granite (soft 3 m edge): large slabs beside the authored
//              rock meshes (Óc Eo's Thạch Đại Đao summit, Cô Tô's upper slabs).
// The uniforms are shared by every terrain material (shared.terrainEdits, read in shaders.js).
import * as THREE from 'three';
import { cloudUniforms, patchCloudShadow } from './render/atmosphere.js';

export const MAX_PITS = 8, MAX_ROCKS = 8, ROCK_PTS = 12;

export const EDITS_GLSL = /* glsl */ `
uniform int uPitN;
uniform vec4 uPitAB[${MAX_PITS}];     // corners a, b
uniform vec4 uPitCD[${MAX_PITS}];     // corners c, d (a convex quad)
uniform int uRockN;
uniform vec4 uRockBox[${MAX_ROCKS}];  // bounding box (+ edge) of each rock polygon
uniform vec2 uRockPts[${MAX_ROCKS * ROCK_PTS}];
float teCross(vec2 a, vec2 b, vec2 p) { return (b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x); }
bool inDryPit(vec2 p) {
  for (int i = 0; i < ${MAX_PITS}; i++) {
    if (i >= uPitN) break;
    vec2 a = uPitAB[i].xy, b = uPitAB[i].zw, c = uPitCD[i].xy, d = uPitCD[i].zw;
    float s1 = teCross(a, b, p), s2 = teCross(b, c, p), s3 = teCross(c, d, p), s4 = teCross(d, a, p);
    if ((s1 >= 0.0 && s2 >= 0.0 && s3 >= 0.0 && s4 >= 0.0) || (s1 <= 0.0 && s2 <= 0.0 && s3 <= 0.0 && s4 <= 0.0)) return true;
  }
  return false;
}
// 0..1: inside a bare-rock polygon (soft over the last 3 m inside its edge)
float bareRock(vec2 p) {
  float k = 0.0;
  for (int i = 0; i < ${MAX_ROCKS}; i++) {
    if (i >= uRockN) break;
    vec4 bx = uRockBox[i];
    if (p.x < bx.x || p.y < bx.y || p.x > bx.z || p.y > bx.w) continue;
    bool inside = false;
    float dmin = 1e9;
    for (int j = 0; j < ${ROCK_PTS}; j++) {
      vec2 a = uRockPts[i * ${ROCK_PTS} + j], b = uRockPts[i * ${ROCK_PTS} + (j + 1) % ${ROCK_PTS}];
      if ((a.y > p.y) != (b.y > p.y) && p.x < (b.x - a.x) * (p.y - a.y) / (b.y - a.y + 1e-6) + a.x) inside = !inside;
      vec2 ab = b - a; float t = clamp(dot(p - a, ab) / max(dot(ab, ab), 1e-6), 0.0, 1.0);
      dmin = min(dmin, length(p - a - ab * t));
    }
    if (inside) k = max(k, smoothstep(0.0, 3.0, dmin));
  }
  return k;
}
`;

export function editUniforms() {
  return {
    uPitN: { value: 0 },
    uPitAB: { value: Array.from({ length: MAX_PITS }, () => new THREE.Vector4()) },
    uPitCD: { value: Array.from({ length: MAX_PITS }, () => new THREE.Vector4()) },
    uRockN: { value: 0 },
    uRockBox: { value: Array.from({ length: MAX_ROCKS }, () => new THREE.Vector4()) },
    uRockPts: { value: Array.from({ length: MAX_ROCKS * ROCK_PTS }, () => new THREE.Vector2()) },
  };
}

/** Fill the uniforms and build the pit meshes. pits: [{poly: [[e, n] x4], floor}], rocks: [[[e, n], ...], ...]. */
export function applyEdits(U, pits, rocks, heightAt, ex) {
  pits = pits.slice(0, MAX_PITS);
  U.uPitN.value = pits.length;
  pits.forEach(({ poly }, i) => {
    U.uPitAB.value[i].set(poly[0][0], poly[0][1], poly[1][0], poly[1][1]);
    U.uPitCD.value[i].set(poly[2][0], poly[2][1], poly[3][0], poly[3][1]);
  });
  rocks = rocks.slice(0, MAX_ROCKS);
  U.uRockN.value = rocks.length;
  rocks.forEach((poly, i) => {
    const pts = poly.length > ROCK_PTS ? Array.from({ length: ROCK_PTS }, (_, k) => poly[Math.floor(k * poly.length / ROCK_PTS)]) : poly;
    const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
    U.uRockBox.value[i].set(Math.min(...xs) - 1, Math.min(...ys) - 1, Math.max(...xs) + 1, Math.max(...ys) + 1);
    for (let k = 0; k < ROCK_PTS; k++) {           // (short polygons repeat their last point: zero-length edges)
      const p = pts[Math.min(k, pts.length - 1)];
      U.uRockPts.value[i * ROCK_PTS + k].set(p[0], p[1]);
    }
  });
  if (!pits.length) return null;

  // the pits: earth walls from the floor up to the ground along each edge (sampled every metre, a little above it so
  // no gap shows between the wall and the coarse mesh), and a floor just under the excavated level
  const pos = [], col = [], idx = [];
  const wallTop = [0.33, 0.24, 0.16], wallFoot = [0.22, 0.16, 0.11], floorC = [0.36, 0.29, 0.21];
  const vert = (x, y, n, c, v = 0) => {
    pos.push(x, y, -n);
    const s = 0.9 + 0.2 * (Math.sin(x * 1.7 + n * 2.3) * 0.5 + 0.5) + v;
    col.push(c[0] * s, c[1] * s, c[2] * s);
    return pos.length / 3 - 1;
  };
  for (const { poly, floor } of pits) {
    const fy = (floor - 0.03) * ex;
    const f = poly.map(([e, n]) => vert(e, fy, n, floorC));
    idx.push(f[0], f[1], f[2], f[0], f[2], f[3]);
    for (let s = 0; s < 4; s++) {
      const [a, b] = [poly[s], poly[(s + 1) % 4]];
      const L = Math.hypot(b[0] - a[0], b[1] - a[1]), n = Math.max(2, Math.ceil(L) + 1);
      let prev = null;
      for (let k = 0; k < n; k++) {
        const t = k / (n - 1), e = a[0] + (b[0] - a[0]) * t, nn = a[1] + (b[1] - a[1]) * t;
        const top = Math.max(heightAt(e, nn), floor + 0.2) * ex + 0.12;
        const pair = [vert(e, fy, nn, wallFoot), vert(e, top, nn, wallTop)];
        if (prev) idx.push(prev[0], pair[0], pair[1], prev[0], pair[1], prev[1]);
        prev = pair;
      }
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  g.setIndex(idx);
  g.computeVertexNormals();
  const m = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 1, metalness: 0, side: THREE.DoubleSide });
  m.onBeforeCompile = (sh) => patchCloudShadow(sh, cloudUniforms());
  m.customProgramCacheKey = () => 'cuulong-cloud-std-v1';
  const mesh = new THREE.Mesh(g, m);
  mesh.name = 'dry-pits';
  mesh.receiveShadow = true;
  return mesh;
}
