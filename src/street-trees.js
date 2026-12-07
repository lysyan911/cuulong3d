// An Giang street-tree species kit (close + outer LODs) & district/street-class assignment.
// Adds 4 dedicated urban street species to trees.js (sao, banglang, phuong, bang) alongside existing
// shade (me tây), fruit (xoài), dau, areca (cau), coconut (dừa), and thotnot (thốt nốt).
// Shares tree-atlas.webp (0 extra VRAM); blossom sprays use aPart = 1.25 for vivid linear flower colour
// with full wind sway, crown normals, and alpha cut-out shadows.

const add = (a, b) => a.map((v, i) => v + b[i]);
const mul = (a, k) => a.map((v) => v * k);
const unit = (a) => { const n = Math.hypot(...a) || 1; return mul(a, 1 / n); };
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const tint = (a, k) => a.map((v) => v * k);
const GOLDEN = 2.399963229728653;

// Extra species appended to trees.js SPECIES (indices 15..18)
export const EXTRA_TREE_SPECIES = [
  { name: 'sao',      height: 17.5, tint: [0.74, 0.88, 0.68], sprite: ['broadSide', 'mangoTwig', 8.5, 17.5] },
  { name: 'banglang', height: 10.5, tint: [0.84, 0.96, 0.74], sprite: ['broadSide', 'broadTop',  8.0, 10.5] },
  { name: 'phuong',   height: 11.5, tint: [0.88, 1.00, 0.72], sprite: ['broadSide', 'broadTop', 11.5, 11.5] },
  { name: 'bang',     height: 10.5, tint: [0.80, 0.94, 0.68], sprite: ['broadSide', 'mangoTwig', 9.5, 10.5] },
];

// Nominal heights of all species used for street placement (metres at scale = 1)
const SP_HEIGHT = {
  fruit: 8.0, shade: 15.0, coconut: 13.5, areca: 12.0, thotnot: 18.84, dau: 24.71,
  sao: 17.5, banglang: 10.5, phuong: 11.5, bang: 10.5,
};

function makeHelpers(cells, uvRect) {
  const white = uvRect(cells.white);
  const rect = (name) => uvRect(cells[name] || cells.mangoTwig || cells.broadSide);
  const colourUV = [white[0] + white[2] * 0.5, white[1] + white[3] * 0.5];

  function limb(m, points, radii, colour, sides = 5, cell = 'white') {
    const uv = cell === 'white' ? white : rect(cell);
    const rings = points.map((p, k) => {
      const before = points[Math.max(0, k - 1)], after = points[Math.min(points.length - 1, k + 1)];
      const axis = unit(after.map((v, i) => v - before[i]));
      const u = unit(cross(axis, Math.abs(axis[1]) > 0.9 ? [1, 0, 0] : [0, 1, 0]));
      const v = cross(axis, u);
      return Array.from({ length: sides + 1 }, (_, j) => {
        const a = (j / sides) * Math.PI * 2;
        const normal = add(mul(u, Math.cos(a)), mul(v, Math.sin(a)));
        const pos = add(p, mul(normal, radii[k]));
        pos[1] = Math.max(0, pos[1]);
        return m.vert(
          pos, normal,
          cell === 'white' ? colourUV : [uv[0] + uv[2] * (j / sides), uv[1] + uv[3] * (k / (points.length - 1))],
          0, tint(colour, 0.94 + 0.08 * Math.cos(a * 3 + k)),
        );
      });
    });
    for (let k = 0; k < rings.length - 1; k++) for (let j = 0; j < sides; j++) {
      const a = rings[k][j], b = rings[k][j + 1], c = rings[k + 1][j + 1], d = rings[k + 1][j];
      m.idx.push(a, b, c, a, c, d);
    }
  }

  function ribbon(m, points, widths, colour, plane = [0, 0, 1]) {
    const ids = points.map((p, k) => {
      const axis = unit(points[Math.min(points.length - 1, k + 1)].map((v, i) => v - points[Math.max(0, k - 1)][i]));
      let across = unit(cross(axis, plane));
      if (Math.hypot(...across) < 0.5) across = [1, 0, 0];
      const normal = unit(cross(across, axis));
      return [-1, 1].map((sign) => m.vert(add(p, mul(across, sign * widths[k] * 0.5)), normal, colourUV, 0, colour));
    });
    for (let k = 0; k < ids.length - 1; k++) {
      m.idx.push(ids[k][0], ids[k][1], ids[k + 1][1], ids[k][0], ids[k + 1][1], ids[k + 1][0]);
    }
  }

  // Leaf or blossom spray (part = 1 for green leaf, part = 1.25 for vivid flower cluster)
  function spray(m, base, length, width, az, elev, roll, cell, colour, part = 1) {
    const u = [Math.cos(az) * Math.cos(elev), Math.sin(elev), Math.sin(az) * Math.cos(elev)];
    const v = unit([-Math.sin(az) * Math.sin(roll), Math.cos(roll), Math.cos(az) * Math.sin(roll)]);
    const end = add(base, mul(u, length));
    const corners = [
      add(base, mul(v, -width * 0.5)), add(end, mul(v, -width * 0.5)),
      add(end, mul(v, width * 0.5)), add(base, mul(v, width * 0.5)),
    ];
    m.quadP(corners, rect(cell), (p) => unit([u[0] * 0.35, 0.72 + (p[1] - base[1]) * 0.16, u[2] * 0.35]), part, colour);
  }

  // Volumetric tuft: 2 crossed oblique foliage/blossom cards around a centre point (lean 4 tris/tuft, lush from every angle)
  function tuft(m, p, w, h, az, cell, colour, part = 1) {
    for (let j = 0; j < 2; j++) {
      const a = az + j * 1.57;
      const u = [Math.cos(a), 0.14 * Math.sin(a * 2), Math.sin(a)];
      const v = j === 1 ? unit([0.24 * Math.cos(a), 0.84, -0.46]) : [0, 1, 0];
      const centre = add(p, [0.08 * Math.sin(a), j * 0.08, 0.08 * Math.cos(a)]);
      const corners = [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([x, y]) =>
        add(centre, add(mul(u, x * w * 0.54), mul(v, y * h * 0.54))));
      m.quadP(corners, rect(cell), (q) => unit([q[0] * 0.4, 0.75 + (q[1] - p[1]) * 0.15, q[2] * 0.4]),
        part, tint(colour, 0.90 + j * 0.08));
    }
  }

  // Layered horizontal broad-leaf whorl pad for Terminalia catappa (bàng)
  function whorlPad(m, centre, radius, az, cell, colour, part = 1) {
    const [x, y, z] = centre;
    for (let k = 0; k < 2; k++) {
      const a = az + k * 0.75;
      const r = radius * (k === 0 ? 1.0 : 0.86);
      const c = Math.cos(a) * r, s = Math.sin(a) * r;
      const tilt = k === 0 ? 0.16 : -0.14;
      const corners = [
        [x - c + s, y - tilt, z - s - c],
        [x + c + s, y + tilt * 0.5, z + s - c],
        [x + c - s, y + tilt, z + s + c],
        [x - c - s, y - tilt * 0.5, z - s + c],
      ];
      m.quadP(corners, rect(cell), (p) => unit([p[0] * 0.2, 0.90, p[2] * 0.2]), part, tint(colour, k === 0 ? 0.94 : 1.04));
    }
  }

  return { limb, ribbon, spray, tuft, whorlPad };
}

/** High-detail close models (<= 70-150 m) for the 4 new An Giang street-tree species. */
export function streetTreeCloseModels(Model, cells, uvRect) {
  const { limb, spray, tuft, whorlPad } = makeHelpers(cells, uvRect);

  // 1. SAO / DẦU (Dipterocarpus alatus / Hopea odorata) — street-scaled 17.5 m tall columnar boulevard tree
  // Straight grey-brown bole with root buttresses, clean stem to 9.5 m, full layered high oval canopy
  const sao = new Model();
  const saoBark = [0.76, 0.75, 0.69];
  limb(sao, [[0, 0, 0], [0.02, 2.5, 0.02], [0.06, 7.0, -0.02], [0.10, 11.5, 0.04], [0.14, 15.6, 0.03]],
    [0.38, 0.30, 0.24, 0.16, 0.055], saoBark, 7, 'paleBark');
  // Subtle lime-washed lower trunk base (authentic on Long Xuyên's Tôn Đức Thắng / Hai Bà Trưng)
  limb(sao, [[0, 0, 0], [0.01, 1.15, 0.01]], [0.395, 0.33], [0.88, 0.88, 0.84], 6, 'white');
  for (let i = 0; i < 4; i++) {
    const a = i * Math.PI * 0.5 + 0.35;
    limb(sao, [[Math.cos(a) * 0.78, 0.02, Math.sin(a) * 0.78], [Math.cos(a) * 0.30, 0.8, Math.sin(a) * 0.30], [0.02, 1.7, 0]],
      [0.05, 0.11, 0.17], [0.70, 0.70, 0.64], 4, 'paleBark');
  }
  for (let i = 0; i < 10; i++) {
    const a = i * GOLDEN, y = 9.6 + (i % 4) * 1.25, reach = 2.25 + (i % 3) * 0.58;
    const start = [0.09, y, 0.03];
    const elbow = [Math.cos(a) * reach * 0.56, y + 1.0, Math.sin(a) * reach * 0.56];
    const tip = [Math.cos(a) * reach, y + 1.9, Math.sin(a) * reach];
    limb(sao, [start, elbow, tip], [0.095, 0.054, 0.018], saoBark, 4, 'paleBark');
    tuft(sao, tip, 2.75, 2.05, a, 'mangoTwig', tint([0.74, 0.90, 0.68], 0.90 + (i % 3) * 0.05), 1);
    tuft(sao, add(elbow, [0, 0.45, 0]), 2.35, 1.85, a + 0.8, 'mangoTwig', [0.68, 0.84, 0.62], 1);
  }
  for (let i = 0; i < 5; i++) {
    const a = i * GOLDEN + 0.4, r = 0.85 * (i < 4 ? 1 : 0);
    tuft(sao, [Math.cos(a) * r, 15.6 + (i === 4 ? 0.9 : (i % 2) * 0.4), Math.sin(a) * r],
      2.85, 2.1, a, 'mangoTwig', [0.82, 0.97, 0.74], 1);
  }

  // 2. BẰNG LĂNG (Lagerstroemia speciosa) — 10.5 m lush oval canopy; bloom quads use aPart=1.32 (~25% of trees bloom, rest green)
  const banglang = new Model();
  const blBark = [0.68, 0.62, 0.52];
  limb(banglang, [[0, 0, 0], [0.04, 1.2, -0.02], [-0.04, 2.5, 0.04], [0.03, 3.8, 0]],
    [0.25, 0.21, 0.17, 0.12], blBark, 6, 'paleBark');
  const blPurpleA = [0.44, 0.21, 0.62];   // muted natural dusty violet (real photo tone, ~20% softer)
  const blPurpleB = [0.56, 0.31, 0.72];   // muted natural sunlit lilac
  for (let i = 0; i < 7; i++) {
    const a = i * GOLDEN + 0.25, reach = 2.55 + (i % 3) * 0.50, y = 5.4 + (i % 3) * 0.72;
    const start = [0.02, 2.6 + (i % 3) * 0.3, 0.02];
    const elbow = [Math.cos(a) * reach * 0.52, y - 0.65, Math.sin(a) * reach * 0.52];
    const tip = [Math.cos(a) * reach, y + 0.65, Math.sin(a) * reach];
    limb(banglang, [start, elbow, tip], [0.095, 0.055, 0.018], blBark, 4, 'paleBark');
    // Dense leafy inner green canopy
    tuft(banglang, add(elbow, [0, 0.45, 0]), 2.55, 1.90, a + 0.5, 'mangoTwig', [0.68, 0.86, 0.60], 1);
    tuft(banglang, tip, 2.40, 1.75, a, 'mangoTwig', [0.74, 0.92, 0.64], 1);
    // Purple flower panicles bursting from the upper-outer surface of each leafy tuft (gated by shader vBloom)
    tuft(banglang, add(tip, [Math.cos(a) * 0.35, 0.52, Math.sin(a) * 0.35]),
      1.95, 1.55, a + 0.7, 'mangoTwig', i % 2 ? blPurpleB : blPurpleA, 1.32);
  }
  // Lush green + purple crown apex
  for (let i = 0; i < 5; i++) {
    const a = i * GOLDEN + 0.7, r = i === 4 ? 0.15 : 1.15, y = 8.15 + (i % 2) * 0.55;
    const p = [Math.cos(a) * r, y, Math.sin(a) * r];
    tuft(banglang, p, 2.45, 1.80, a, 'mangoTwig', [0.74, 0.92, 0.66], 1);
    tuft(banglang, add(p, [0, 0.55, 0]), 2.05, 1.50, a + 0.9, 'mangoTwig', i % 2 ? blPurpleA : blPurpleB, 1.32);
  }

  // 3. PHƯỢNG VĨ (Delonix regia) — 11.5 m lush flat-topped umbrella; bloom quads use aPart=1.32 (~25% of trees bloom, rest green)
  const phuong = new Model();
  const phBark = [0.58, 0.55, 0.49];
  limb(phuong, [[0, 0, 0], [0.08, 1.3, 0.02], [-0.06, 2.7, 0.05], [0.04, 3.8, 0]],
    [0.34, 0.27, 0.22, 0.16], phBark, 6, 'mangoBark');
  const phRedA = [0.72, 0.14, 0.065];     // muted natural flame crimson (~20% softer toward real photos)
  const phRedB = [0.80, 0.24, 0.085];     // muted natural sunlit scarlet-orange
  for (let i = 0; i < 7; i++) {
    const a = i * GOLDEN + 0.15, reach = 4.35 + (i % 3) * 0.52;
    const start = [0.02, 2.9 + (i % 2) * 0.35, 0.02];
    const elbow = [Math.cos(a) * 2.15, 5.7 + (i % 2) * 0.35, Math.sin(a) * 2.15];
    const tip = [Math.cos(a) * reach, 7.65 + (i % 3) * 0.32, Math.sin(a) * reach];
    limb(phuong, [start, elbow, tip], [0.14, 0.08, 0.026], phBark, 4, 'mangoBark');
    // Lush dark-green feathery umbrella underside
    tuft(phuong, add(elbow, [Math.cos(a) * 0.4, 0.95, Math.sin(a) * 0.4]), 3.0, 1.85, a + 0.4, 'fineTwig', [0.68, 0.88, 0.56], 1);
    tuft(phuong, add(tip, [0, 0.15, 0]), 3.1, 1.80, a, 'fineTwig', [0.76, 0.95, 0.62], 1);
    // Rich scarlet flower domes sitting atop the outer umbrella (gated by shader vBloom)
    tuft(phuong, add(tip, [Math.cos(a) * 0.25, 0.68, Math.sin(a) * 0.25]),
      2.35, 1.45, a + 0.8, 'mangoTwig', i % 2 ? phRedB : phRedA, 1.32);
  }
  // Upper flat-topped canopy deck (no pale sticks — solid green base + gated scarlet top)
  for (let i = 0; i < 6; i++) {
    const a = i * GOLDEN + 0.5, r = i === 5 ? 0.2 : 1.75, y = 8.75 + (i % 2) * 0.38;
    const p = [Math.cos(a) * r, y, Math.sin(a) * r];
    tuft(phuong, p, 2.95, 1.65, a, 'fineTwig', [0.74, 0.93, 0.60], 1);
    if (i % 3 !== 2) {
      tuft(phuong, add(p, [0, 0.58, 0]), 2.45, 1.35, a + 0.6, 'mangoTwig', i % 2 ? phRedA : phRedB, 1.32);
    }
  }

  // 4. BÀNG (Terminalia catappa) — 10.5 m pagoda tree with 3 lush horizontal tiered branch whorls
  const bang = new Model();
  const bgBark = [0.60, 0.54, 0.44];
  limb(bang, [[0, 0, 0], [0.02, 2.4, -0.02], [-0.02, 5.2, 0.02], [0.01, 7.6, 0], [0, 9.5, 0]],
    [0.28, 0.23, 0.17, 0.11, 0.04], bgBark, 6, 'mangoBark');
  const russet = [0.56, 0.18, 0.07];    // subtle muted autumn bàng leaf accent (aPart=1.20)
  const tiers = [
    { y: 4.5, reach: 4.1, n: 6, rPad: 1.75, thick: 0.095 },
    { y: 6.9, reach: 3.2, n: 5, rPad: 1.55, thick: 0.075 },
    { y: 8.9, reach: 2.0, n: 4, rPad: 1.35, thick: 0.055 },
  ];
  tiers.forEach((tier, ti) => {
    for (let i = 0; i < tier.n; i++) {
      const a = (i / tier.n) * Math.PI * 2 + ti * 0.65;
      const r = tier.reach * (0.90 + (i % 2) * 0.14);
      const mid = [Math.cos(a) * r * 0.50, tier.y + 0.16, Math.sin(a) * r * 0.50];
      const tip = [Math.cos(a) * r, tier.y + 0.36, Math.sin(a) * r];
      limb(bang, [[0, tier.y, 0], mid, tip], [tier.thick, tier.thick * 0.58, 0.016], bgBark, 4, 'mangoBark');
      const isRusset = (ti === 0 && i === 2) || (ti === 1 && i === 4);
      whorlPad(bang, add(mid, [0, 0.28, 0]), tier.rPad * 0.90, a + 0.3, 'mangoTwig',
        tint([0.68, 0.86, 0.56], 0.92 + (i % 2) * 0.08), 1);
      whorlPad(bang, add(tip, [0, 0.20, 0]), tier.rPad, a, 'mangoTwig',
        isRusset ? russet : tint([0.74, 0.92, 0.60], 0.94 + (i % 3) * 0.04), isRusset ? 1.20 : 1);
      // Leafy side volume so whorls look lush from eye level too
      spray(bang, add(tip, [-Math.cos(a) * 0.7, 0.28, -Math.sin(a) * 0.7]),
        2.05, 1.55, a + 0.35, 0.04, 0.28, 'mangoTwig', [0.72, 0.90, 0.60], 1);
    }
  });
  tuft(bang, [0, 9.75, 0], 2.55, 1.45, 0.4, 'mangoTwig', [0.78, 0.95, 0.64], 1);

  return {
    sao: sao.geometry(),
    banglang: banglang.geometry(),
    phuong: phuong.geometry(),
    bang: bang.geometry(),
  };
}

/** Lean outer near-LOD models (70–520 m, 45–80 tris each) keeping each species' exact silhouette & blooms. */
export function streetTreeOuterModels(Model, cells, uvRect) {
  const { limb, ribbon, spray, whorlPad } = makeHelpers(cells, uvRect);

  // 1. SAO outer (~62 tris)
  const sao = new Model();
  limb(sao, [[0, 0, 0], [0.08, 11.5, 0.03], [0.12, 15.5, 0.02]], [0.36, 0.17, 0.06], [0.78, 0.77, 0.71], 4, 'paleBark');
  for (let i = 0; i < 3; i++) {
    const a = i * Math.PI * 2 / 3 + 0.3, y = 10.6 + i * 0.8;
    ribbon(sao, [[0.08, y, 0.02], [Math.cos(a) * 2.1, y + 1.9, Math.sin(a) * 2.1]], [0.12, 0.03], [0.74, 0.74, 0.68]);
  }
  for (let i = 0; i < 9; i++) {
    const a = i * GOLDEN, r = i < 6 ? 1.85 : 0.55, y = i < 6 ? 11.8 + (i % 3) * 1.25 : 15.5;
    spray(sao, [Math.cos(a) * r, y, Math.sin(a) * r], 2.65, 2.15, a, 0.18, 0.25 + (i % 3) * 0.4,
      'mangoTwig', [0.76, 0.93, 0.70], 1);
  }

  // 2. BẰNG LĂNG outer (~64 tris — bloom quads gated by aPart=1.32 so ~25% bloom, 75% green)
  const banglang = new Model();
  limb(banglang, [[0, 0, 0], [0.02, 3.8, 0]], [0.24, 0.12], [0.68, 0.62, 0.52], 4, 'paleBark');
  const blPurpleA = [0.44, 0.21, 0.62], blPurpleB = [0.56, 0.31, 0.72];
  for (let i = 0; i < 10; i++) {
    const a = i * GOLDEN, r = i < 6 ? 2.15 : 0.85, y = i < 6 ? 5.9 + (i % 3) * 0.75 : 8.4 + (i % 2) * 0.45;
    const bloom = i % 2 === 1;
    spray(banglang, [Math.cos(a) * r, y, Math.sin(a) * r], 2.55, 2.05, a, 0.22, 0.25 + (i % 3) * 0.42,
      'mangoTwig', bloom ? (i % 4 === 1 ? blPurpleB : blPurpleA) : [0.72, 0.90, 0.62], bloom ? 1.32 : 1);
  }

  // 3. PHƯỢNG VĨ outer (~66 tris — bloom quads gated by aPart=1.32 so ~25% bloom, 75% green)
  const phuong = new Model();
  limb(phuong, [[0, 0, 0], [0.04, 3.8, 0]], [0.32, 0.16], [0.58, 0.55, 0.49], 4, 'mangoBark');
  for (let i = 0; i < 3; i++) {
    const a = i * Math.PI * 2 / 3 + 0.4;
    ribbon(phuong, [[0, 3.2, 0], [Math.cos(a) * 4.0, 7.5, Math.sin(a) * 4.0]], [0.15, 0.04], [0.58, 0.55, 0.49]);
  }
  const phRedA = [0.72, 0.14, 0.065], phRedB = [0.80, 0.24, 0.085];
  for (let i = 0; i < 10; i++) {
    const a = i * GOLDEN, r = i < 6 ? 3.7 : 1.35, y = i < 6 ? 7.8 + (i % 2) * 0.45 : 9.15;
    const bloom = i % 2 === 0;
    spray(phuong, [Math.cos(a) * r, y, Math.sin(a) * r], 3.1, 2.35, a, 0.10, 0.20 + (i % 3) * 0.38,
      bloom ? 'mangoTwig' : 'fineTwig', bloom ? (i % 4 === 0 ? phRedB : phRedA) : [0.74, 0.93, 0.60], bloom ? 1.32 : 1);
  }

  // 4. BÀNG outer (~68 tris — keeps 3 unmistakable lush pagoda tiers)
  const bang = new Model();
  limb(bang, [[0, 0, 0], [0, 5.2, 0], [0, 9.5, 0]], [0.27, 0.16, 0.04], [0.60, 0.54, 0.44], 4, 'mangoBark');
  for (const [y, rad, n, off] of [[4.7, 2.45, 4, 0.0], [7.1, 2.05, 3, 0.6], [9.2, 1.65, 2, 1.1]]) {
    for (let i = 0; i < n; i++) {
      const a = (i / n) * Math.PI * 2 + off, rr = rad * 0.82;
      const isRusset = y < 5 && i === 1;
      whorlPad(bang, [Math.cos(a) * rr, y + 0.15, Math.sin(a) * rr], rad * 0.92, a, 'mangoTwig',
        isRusset ? [0.56, 0.18, 0.07] : [0.74, 0.92, 0.60], isRusset ? 1.20 : 1);
    }
  }

  return {
    sao: sao.geometry(),
    banglang: banglang.geometry(),
    phuong: phuong.geometry(),
    bang: bang.geometry(),
  };
}

// ---------------------------------------------------------------- district & street-class species assignment
const inBayNui = (x, yN) => x < -12500 && yN < 11500 && yN > -28000;

function pickFromWeights(r, table) {
  let acc = 0;
  for (const [sp, w] of table) { acc += w; if (r <= acc) return sp; }
  return table[table.length - 1][0];
}

/**
 * Pick a consistent avenue species for a road segment (called once per road in streets.js).
 * Returns { primary, alt, altChance } where primary/alt are species names in trees.js.
 */
export function streetAvenuePlan(R, hStreet) {
  const mid = R.P[Math.floor(R.P.length / 2)];
  const x = mid[0], yN = mid[1];
  const main = R.cl <= 4;
  // Ward/block hash (350 m cells) keeps neighbouring lanes cohesive & bounds per-cell species draw calls
  const bx = Math.floor(x / 350), by = Math.floor(yN / 350);
  let bh = Math.imul(bx, 374761393) ^ Math.imul(by, 668265263);
  bh = Math.imul(bh ^ (bh >>> 13), 1274126177);
  const hBlock = ((bh ^ (bh >>> 16)) >>> 0) / 4294967296;
  const hPick = main ? hStreet : hBlock;

  // Rural village & country roads (cau/dừa/xoài in delta, thốt nốt in Bảy Núi)
  if (R.rural) {
    if (inBayNui(x, yN)) {
      const sp = pickFromWeights(hBlock, [['thotnot', 0.58], ['fruit', 0.24], ['bang', 0.18]]);
      return { primary: sp, alt: sp, altChance: 0 };
    }
    const sp = pickFromWeights(hBlock, [['coconut', 0.38], ['areca', 0.24], ['fruit', 0.24], ['bang', 0.14]]);
    return { primary: sp, alt: sp, altChance: 0 };
  }

  // Explicit palm boulevard flag from OSM/roads.py
  if (R.palms) return { primary: 'areca', alt: 'areca', altChance: 0 };

  // Long Xuyên: real documented corridors first!
  // Tôn Đức Thắng (Mỹ Bình, ~28200..28680, -20350..-19600) & Hai Bà Trưng (Mỹ Long, ~28980..29450, -20980..-20300):
  // iconic tall straight dầu / sao avenues!
  const onTonDucThang = x > 28150 && x < 28680 && yN > -20380 && yN < -19650;
  const onHaiBaTrung  = x > 28980 && x < 29420 && yN > -20980 && yN < -20320;
  if (main && (onTonDucThang || onHaiBaTrung)) {
    return { primary: 'sao', alt: 'sao', altChance: 0 };
  }

  const dLX = Math.hypot(x - 28750, yN + 20450);
  if (dLX < 3200) {
    const inOldCore = dLX < 1350 && x > 28250;
    if (main) {
      const sp = inOldCore
        ? pickFromWeights(hPick, [['sao', 0.42], ['phuong', 0.22], ['banglang', 0.20], ['shade', 0.16]])
        : pickFromWeights(hPick, [['banglang', 0.30], ['sao', 0.26], ['phuong', 0.22], ['shade', 0.12], ['bang', 0.10]]);
      return { primary: sp, alt: sp, altChance: 0 };
    }
    const sp = pickFromWeights(hPick, [['bang', 0.34], ['banglang', 0.28], ['fruit', 0.20], ['sao', 0.18]]);
    return { primary: sp, alt: sp, altChance: 0 };
  }

  // Châu Đốc (Lê Lợi, Trưng Nữ Vương, Quang Trung, Bạch Đằng, bờ kè)
  if (Math.hypot(x + 6150, yN - 15450) < 2600) {
    if (main) {
      const sp = pickFromWeights(hPick, [['sao', 0.36], ['shade', 0.24], ['banglang', 0.22], ['bang', 0.18]]);
      return { primary: sp, alt: sp, altChance: 0 };
    }
    const sp = pickFromWeights(hPick, [['bang', 0.36], ['fruit', 0.26], ['banglang', 0.20], ['phuong', 0.18]]);
    return { primary: sp, alt: sp, altChance: 0 };
  }

  // Tân Châu (iconic bằng lăng & phượng vĩ along Trần Hưng Đạo / Tôn Đức Thắng / bờ kè)
  if (Math.hypot(x - 7150, yN - 25400) < 2200) {
    if (main) {
      const sp = pickFromWeights(hPick, [['banglang', 0.42], ['phuong', 0.24], ['sao', 0.20], ['bang', 0.14]]);
      return { primary: sp, alt: sp, altChance: 0 };
    }
    const sp = pickFromWeights(hPick, [['banglang', 0.32], ['bang', 0.30], ['fruit', 0.24], ['phuong', 0.14]]);
    return { primary: sp, alt: sp, altChance: 0 };
  }

  // Bảy Núi towns (Tri Tôn, Tịnh Biên, Nhà Bàng, Chi Lăng, Ba Chúc, Cô Tô)
  if (inBayNui(x, yN)) {
    if (main) {
      const sp = pickFromWeights(hPick, [['phuong', 0.34], ['banglang', 0.24], ['thotnot', 0.18], ['sao', 0.14], ['bang', 0.10]]);
      return { primary: sp, alt: sp, altChance: 0 };
    }
    const sp = pickFromWeights(hPick, [['fruit', 0.32], ['thotnot', 0.28], ['bang', 0.22], ['phuong', 0.18]]);
    return { primary: sp, alt: sp, altChance: 0 };
  }

  // Other An Giang district towns (Chợ Mới, Phú Mỹ, Núi Sập, Cái Dầu, An Châu, An Phú, Mỹ Luông, Chợ Vàm, Óc Eo)
  if (main) {
    const sp = pickFromWeights(hPick, [['banglang', 0.26], ['phuong', 0.22], ['sao', 0.20], ['bang', 0.18], ['shade', 0.14]]);
    return { primary: sp, alt: sp, altChance: 0 };
  }
  const sp = pickFromWeights(hPick, [['fruit', 0.36], ['bang', 0.28], ['banglang', 0.20], ['areca', 0.16]]);
  return { primary: sp, alt: sp, altChance: 0 };
}

/** True-scale height factor for a street tree of species `name` given random r in [0, 1]. */
export function streetTreeScale(name, main, r) {
  const ranges = {
    sao:      main ? [13.5, 17.5] : [10.0, 13.0],
    dau:      main ? [16.0, 20.0] : [12.5, 15.5],
    shade:    main ? [9.2, 12.2]  : [7.5, 9.8],
    banglang: main ? [7.6, 10.2]  : [6.4, 8.6],
    phuong:   main ? [8.4, 11.0]  : [7.0, 9.2],
    bang:     main ? [7.8, 10.2]  : [6.5, 8.5],
    fruit:    main ? [6.8, 8.8]   : [5.6, 7.6],
    areca:    main ? [9.0, 12.0]  : [8.0, 10.8],
    coconut:  [10.0, 13.5],
    thotnot:  [13.5, 17.5],
  };
  const [h0, h1] = ranges[name] || [7.0, 9.5];
  return (h0 + (h1 - h0) * r) / (SP_HEIGHT[name] || 10.0);
}
