// Mekong building kit 1 (Codex, 19 models) + kit 2 (Antigravity, 25 An Giang town/rural/civic models).
// Each model is reflowed to its footprint in the vertex shader, following the kit's stretch contract:
//   mode 0 fixed, mode 1 spans (X/Z between metric insets; optional anchor on unspanned axis), mode 2 rigid anchor,
//   mode 3 Z-repeat, mode 4 X-repeat (multi-bay facades), plus optional y_stack (vertical floor stacking & roof pin;
//   floor heights never stretch). One instanced draw per model per sub-block; plaster & roof take per-house colours.
import * as THREE from 'three';
import { cloudUniforms, patchCloudShadow } from './render/atmosphere.js';
import { loadImageBitmapTexture, queueTextureUploads, queueCpuJob, fetchBuffer } from './render/prepare.js';
import { signAtlas } from './signs.js';

const BASE = 'models/kit/';
const MODE = { fixed: 0, span: 1, anchor: 2, repeatZ: 3, repeatX: 4 };

// ---------------------------------------------------------------- GLB reading (float attributes, ushort indices)
function parseGlb(buf) {
  const dv = new DataView(buf), jsonLen = dv.getUint32(12, true);
  const g = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 20, jsonLen)));
  const binStart = 20 + jsonLen + 8;
  const acc = (i) => {
    const a = g.accessors[i], bv = g.bufferViews[a.bufferView], off = binStart + (bv.byteOffset || 0) + (a.byteOffset || 0);
    const n = a.count * { SCALAR: 1, VEC2: 2, VEC3: 3 }[a.type];
    return a.componentType === 5126 ? new Float32Array(buf.slice(off, off + n * 4))
         : a.componentType === 5123 ? new Uint16Array(buf.slice(off, off + n * 2)) : new Uint32Array(buf.slice(off, off + n * 4));
  };
  const parts = [];
  for (const nd of g.nodes) {
    if (nd.mesh === undefined) continue;
    const meta = nd.extras?.kit ? JSON.parse(nd.extras.kit) : {};
    for (const p of g.meshes[nd.mesh].primitives) {
      const pos = acc(p.attributes.POSITION);
      parts.push({ meta, t: nd.translation || [0, 0, 0], pos, uv: acc(p.attributes.TEXCOORD_0),
                   idx: p.indices !== undefined ? acc(p.indices) : null,
                   glass: /glass/.test(g.materials[p.material]?.name || '') });
    }
  }
  return parts;
}

// Pre-resolve part reflow rules once at load time so per-sub-block CPU merging emits exact floors & bays (0 degenerate tris).
function prepareParts(rawParts) {
  const active = [], groups = {};
  for (const p of rawParts) {
    const ys = p.meta.y_stack;
    if (ys && ys.mode === 'repeat' && ys.index > 0) continue;
    if (p.meta.repeat) (groups[p.meta.repeat.group] ||= []).push(p);
    else active.push(p);
  }
  for (const ps of Object.values(groups)) {
    const minIdx = ps.reduce((m, p) => Math.min(m, p.meta.repeat.index), Infinity);
    for (const p of ps) if (p.meta.repeat.index === minIdx) active.push(p);
  }
  return active.map((p) => {
    const m = p.meta, r = m.repeat, sp = m.scale_spans, a = m.anchor, ys = m.y_stack || null;
    const vCount = p.pos.length / 3, iCount = p.idx ? p.idx.length : vCount;
    let mode = MODE.fixed;
    if (r) mode = r.axis === 'x' ? MODE.repeatX : MODE.repeatZ;
    else if (sp) mode = MODE.span;
    else if (a) mode = MODE.anchor;
    return {
      mode, pos: p.pos, uv: p.uv, idx: p.idx, vCount, iCount,
      tx: p.t[0], ty: p.t[1], tz: p.t[2], glass: p.glass ? 255 : 0,
      hasAnchor: !!a, ax: a ? a.x_fraction : 0, az: a ? a.z_fraction : 0,
      xRef: sp?.x ? sp.x.reference : 0, xIns: sp?.x ? sp.x.left_inset + sp.x.right_inset : 0,
      zRef: sp?.z ? sp.z.reference : 0, zIns: sp?.z ? sp.z.front_inset + sp.z.back_inset : 0,
      pitch: r ? r.pitch : 1,
      lo: r ? (r.axis === 'x' ? r.left_inset : r.front_inset) : 0,
      hi: r ? (r.axis === 'x' ? r.right_inset : r.back_inset) : 0,
      refSp: r ? (r.reference_spacing || r.pitch) : 1,
      fill: !!(r && r.scale_to_spacing),
      ys,
    };
  });
}

// Count exact vertices & indices a single reflowed house contributes (only active nUpper floors & nBays bays).
function measureHouse(parts, W, D, H) {
  let vc = 0, ic = 0;
  for (let pi = 0; pi < parts.length; pi++) {
    const p = parts[pi];
    let hCount = 1;
    if (p.mode === MODE.repeatZ) {
      const usable = Math.max(0.5, D - p.lo - p.hi);
      hCount = Math.max(1, Math.min(10, Math.floor(usable / p.pitch + 0.5)));
    } else if (p.mode === MODE.repeatX) {
      const usable = Math.max(0.5, W - p.lo - p.hi);
      hCount = Math.max(1, Math.min(12, Math.floor(usable / p.pitch + 0.5)));
    }
    let yCount = 1;
    if (p.ys && p.ys.mode === 'repeat') {
      const nUp = Math.max(0, Math.min(p.ys.max_upper || 1, Math.floor((H - p.ys.base_y) / p.ys.floor_h + 0.5)));
      yCount = nUp;
    }
    const copies = hCount * yCount;
    if (copies) { vc += p.vCount * copies; ic += p.iCount * copies; }
  }
  return [vc, ic];
}

// Bake one house's exact reflowed geometry into a merged sub-block's typed arrays (bit-exact match to original GLSL reflow).
function bakeHouse(parts, W, D, H, relX, relY, relZ, theta, wallArr, wallOff, roofArr, roofOff, seedByte, dst) {
  const c = Math.cos(theta), s = Math.sin(theta);
  const wR = wallArr[wallOff], wG = wallArr[wallOff + 1], wB = wallArr[wallOff + 2];
  const rR = roofArr[roofOff], rG = roofArr[roofOff + 1], rB = roofArr[roofOff + 2];
  const P = dst.pos, UV = dst.uv, AW = dst.aWall, AR = dst.aRoof, AH = dst.aHouse, IX = dst.idx;
  let vo = dst.vOff, io = dst.iOff;
  const idxStart = io;

  for (let pi = 0; pi < parts.length; pi++) {
    const p = parts[pi];
    let hCount = 1, sp = 1, fillScale = 1;
    if (p.mode === MODE.repeatZ) {
      const usable = Math.max(0.5, D - p.lo - p.hi);
      hCount = Math.max(1, Math.min(10, Math.floor(usable / p.pitch + 0.5)));
      sp = usable / hCount;
      fillScale = p.fill ? sp / p.refSp : 1;
    } else if (p.mode === MODE.repeatX) {
      const usable = Math.max(0.5, W - p.lo - p.hi);
      hCount = Math.max(1, Math.min(12, Math.floor(usable / p.pitch + 0.5)));
      sp = usable / hCount;
      fillScale = p.fill ? sp / p.refSp : 1;
    }
    let yCount = 1, yBaseShift = 0, yStep = 0;
    if (p.ys) {
      const nUp = Math.max(0, Math.floor((H - p.ys.base_y) / p.ys.floor_h + 0.5));
      if (p.ys.mode === 'roof') {
        yBaseShift = (nUp - p.ys.ref_upper) * p.ys.floor_h;
      } else {
        yCount = Math.min(p.ys.max_upper || 1, nUp);
        yStep = p.ys.floor_h;
      }
    }
    if (!yCount) continue;

    let sx = 1, sz = 1, bx = p.tx, bz = p.tz;
    if (p.mode === MODE.span) {
      sx = p.xRef > 0 ? Math.max(0.05, (W - p.xIns) / p.xRef) : 1;
      sz = p.zRef > 0 ? Math.max(0.05, (D - p.zIns) / p.zRef) : 1;
      if (p.hasAnchor) {
        if (p.xRef <= 0) bx = p.ax * W;
        if (p.zRef <= 0) bz = p.az * D;
      }
    } else if (p.mode === MODE.anchor) {
      bx = p.ax * W; bz = p.az * D;
    } else if (p.mode === MODE.repeatZ) {
      bx = p.hasAnchor ? p.ax * W : p.tx; sz = fillScale;
    } else if (p.mode === MODE.repeatX) {
      bz = p.hasAnchor ? p.az * D : p.tz; sx = fillScale;
    }

    const pPos = p.pos, pUv = p.uv, pIdx = p.idx, vn = p.vCount, in_ = p.iCount, glass = p.glass;
    for (let hj = 0; hj < hCount; hj++) {
      let cx = bx, cz = bz;
      if (p.mode === MODE.repeatZ) cz = D * 0.5 - p.lo - (hj + 0.5) * sp;
      else if (p.mode === MODE.repeatX) cx = -W * 0.5 + p.lo + (hj + 0.5) * sp;
      for (let yk = 0; yk < yCount; yk++) {
        const cy = p.ty + yBaseShift + yk * yStep + 0.3;
        const baseV = vo;
        for (let k = 0; k < vn; k++) {
          const lx = cx + pPos[k * 3] * sx;
          const ly = cy + pPos[k * 3 + 1];
          const lz = cz + pPos[k * 3 + 2] * sz;
          const o3 = vo * 3, o2 = vo * 2, o4 = vo * 4;
          P[o3] = relX + (-s * lx + c * lz);
          P[o3 + 1] = relY + ly;
          P[o3 + 2] = relZ + (-c * lx - s * lz);
          UV[o2] = pUv[k * 2]; UV[o2 + 1] = pUv[k * 2 + 1];
          AW[o4] = wR; AW[o4 + 1] = wG; AW[o4 + 2] = wB; AW[o4 + 3] = glass;
          AR[o4] = rR; AR[o4 + 1] = rG; AR[o4 + 2] = rB; AR[o4 + 3] = seedByte;
          AH[o3] = relX; AH[o3 + 1] = relY; AH[o3 + 2] = relZ;
          vo++;
        }
        if (pIdx) {
          for (let k = 0; k < in_; k++) IX[io++] = baseV + pIdx[k];
        } else {
          for (let k = 0; k < vn; k++) IX[io++] = baseV + k;
        }
      }
    }
  }
  dst.vOff = vo;
  dst.iOff = io;
  return [idxStart, io - idxStart];
}

// ---------------------------------------------------------------- material (shared shader program for baked Kit 1 & Kit 2)
const BAKED_VERT_HEAD = /* glsl */`
attribute vec4 aWall;    // rgb wall colour (0..1), a = glass flag
attribute vec4 aRoof;    // rgb roof colour (0..1), a = seed (0..1)
attribute vec3 aHouse;   // house origin relative to sub-block mesh origin
uniform vec3 uViewPos;
uniform float uKitNear;
varying vec3 vKitWall, vKitRoof;
varying float vKitGlass, vKitSeed;
`;
const BAKED_VERT_BODY = /* glsl */`
  vec3 transformed = position;
  vec3 hWorld = (modelMatrix * vec4(aHouse, 1.0)).xyz;
  if (distance(uViewPos, hWorld) > uKitNear) transformed = vec3(0.0);
  vKitWall = aWall.rgb; vKitRoof = aRoof.rgb;
  vKitGlass = aWall.a; vKitSeed = aRoof.a;
`;
const FRAG_HEAD = /* glsl */`
varying vec3 vKitWall, vKitRoof;
varying float vKitGlass, vKitSeed;
uniform sampler2D uSigns;
uniform float uKitVer;
vec3 kitLin(vec3 c) { return pow(c / 255.0, vec3(2.2)); }
`;
// atlas cells are 256 px; row 0 cols 0-4: plaster (cream, gray, blue, mint, yellow);
// roof tint: (0,1) tin_gray, (1,1) kit1 tin_blue / kit2 tile_glazed, (4,3) tin_green; sign panels: (6,2) blue, (7,2) cream
const FRAG_TINT = /* glsl */`
  {
    vec2 cell = floor(vMapUv * vec2(8.0, 4.0));
    vec3 wallC = pow(vKitWall, vec3(2.2)), roofC = pow(vKitRoof, vec3(2.2));
    float wl = dot(wallC, vec3(0.2126, 0.7152, 0.0722)), rl = dot(roofC, vec3(0.2126, 0.7152, 0.0722));
    wallC = mix(vec3(wl), wallC, 0.55) * 0.88;
    roofC = mix(vec3(rl), roofC, 0.62) * 0.85;
    if (cell.y < 0.5 && cell.x < 4.5) {
      vec3 m = cell.x < 0.5 ? kitLin(vec3(214, 212, 187)) : cell.x < 1.5 ? kitLin(vec3(184, 188, 182))
             : cell.x < 2.5 ? kitLin(vec3(136, 175, 187)) : cell.x < 3.5 ? kitLin(vec3(158, 190, 167)) : kitLin(vec3(213, 198, 144));
      diffuseColor.rgb = mix(m, diffuseColor.rgb, 0.45) * clamp(wallC / m, vec3(0.25), vec3(2.5));
    } else if ((cell.y > 0.5 && cell.y < 1.5 && cell.x < 1.5) || (cell.y > 2.5 && cell.x > 3.5 && cell.x < 4.5)) {
      vec3 c11 = uKitVer > 1.5 ? kitLin(vec3(128, 134, 138)) : kitLin(vec3(56, 112, 144));
      vec3 m = cell.y > 2.5 ? kitLin(vec3(64, 111, 103)) : cell.x < 0.5 ? kitLin(vec3(153, 167, 166)) : c11;
      diffuseColor.rgb *= clamp(roofC / m, vec3(0.25), vec3(3.0));
    } else if (cell.y > 1.5 && cell.y < 2.5 && cell.x > 5.5) {
      vec2 lc = (fract(vMapUv * vec2(8.0, 4.0)) * 256.0 - 12.0) / 232.0;
      vec2 su = vec2((lc.x - 0.5) * 1.6 + 0.5, lc.y);
      float ci = floor(fract(vKitSeed * 13.7) * 32.0);
      float m = su.x > 0.02 && su.x < 0.98 && lc.y > 0.0 && lc.y < 1.0
              ? texture2D(uSigns, (vec2(mod(ci, 4.0), floor(ci / 4.0)) + clamp(su, 0.0, 1.0)) / vec2(4.0, 8.0)).r : 0.0;
      diffuseColor.rgb = mix(diffuseColor.rgb, cell.x < 6.5 ? vec3(1.0, 0.85, 0.35) : vec3(0.55, 0.03, 0.02), m);
    }
  }
`;

function bakedKitMaterial(uniforms, atlas, kitVer = 1) {
  const mat = new THREE.MeshStandardMaterial({ map: atlas, roughness: 0.82, metalness: 0, flatShading: true });
  const signs = { value: signAtlas() };
  const ver = { value: kitVer };
  mat.onBeforeCompile = (sh) => {
    Object.assign(sh.uniforms, uniforms, { uSigns: signs, uKitVer: ver });
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\n' + BAKED_VERT_HEAD)
      .replace('#include <begin_vertex>', BAKED_VERT_BODY);
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', '#include <common>\n' + FRAG_HEAD)
      .replace('#include <map_fragment>', '#include <map_fragment>\n' + FRAG_TINT)
      .replace('#include <roughnessmap_fragment>', 'float roughnessFactor = vKitGlass > 0.5 ? 0.3 : 0.82;');
    patchCloudShadow(sh, cloudUniforms());
  };
  mat.customProgramCacheKey = () => 'cuulong-kit-baked';
  const depth = new THREE.MeshDepthMaterial({ depthPacking: THREE.RGBADepthPacking });
  depth.onBeforeCompile = (sh) => {
    Object.assign(sh.uniforms, uniforms);
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\n' + BAKED_VERT_HEAD)
      .replace('#include <begin_vertex>', BAKED_VERT_BODY);
  };
  depth.customProgramCacheKey = () => 'cuulong-kit-baked-depth';
  mat.userData.depthMaterial = depth;
  return mat;
}

// ---------------------------------------------------------------- the kit (kit 1 + kit 2)
const TUBE = 0, BLOCK = 1, GABLE = 2, HIP = 3, STILT = 4, KHMER = 5, HALL = 6;
const TIN = 0, CLAY = 1, CONCRETE = 2, THATCH = 3, GLAZED = 4;

// Town / district architectural character zones (Stage D — real An Giang geography, not random)
function districtAt(x, yN) {
  // Historic Châu Đốc market streets around Chợ Châu Đốc (old Hoa & colonnaded 2-3fl shophouse rows)
  if ((x + 5650) ** 2 + (yN - 15250) ** 2 < 1100 * 1100) return 'chau-doc-market';
  // Historic Tân Châu silk-town market around Chợ Tân Châu (continuous colonnaded market rows)
  if ((x - 7140) ** 2 + (yN - 25380) ** 2 < 950 * 950) return 'tan-chau-market';
  // Long Xuyên provincial-capital commercial centre around Chợ Long Xuyên / Trần Hưng Đạo / Hai Bà Trưng
  if ((x - 28900) ** 2 + (yN + 20500) ** 2 < 1600 * 1600) return 'long-xuyen-centre';
  // Bảy Núi Khmer-area towns & surrounding rural hamlets (Tri Tôn, Tịnh Biên, Nhà Bàng, Chi Lăng, Ba Chúc, Cô Tô)
  if ((x + 19072) ** 2 + (yN + 16545) ** 2 < 7000 * 7000
      || (x + 24801) ** 2 + (yN - 4105) ** 2 < 4600 * 4600
      || (x + 17324) ** 2 + (yN - 5510) ** 2 < 3200 * 3200
      || (x + 14650) ** 2 + (yN + 3950) ** 2 < 2800 * 2800
      || (x + 29143) ** 2 + (yN + 8383) ** 2 < 3600 * 3600) return 'bay-nui-khmer';
  return 'delta';
}

export class BuildingKit {
  /** uniforms: shared with houses.js (uViewPos, uNearR, uKitNear); kitNear: detailed models within this distance (m). */
  constructor(uniforms, kitNear = 175) {
    this.kitNearTarget = Math.min(kitNear, 250);
    this.uniforms = uniforms.uKitNear ? uniforms : { ...uniforms, uKitNear: { value: -1 } };
    this.models = [];
    this.byId = {};
    this.ready = false;
  }

  async load(surface = null) {
    this.surface = surface;
    const noKit2 = typeof location !== 'undefined' && new URLSearchParams(location.search).get('kit2') === '0';
    const [kit1, kit2] = await Promise.all([
      fetch(BASE + 'kit.json').then((r) => r.json()),
      noKit2 ? null : fetch(BASE + 'kit2.json').then((r) => (r.ok ? r.json() : null)).catch(() => null),
    ]);
    const [atlas1, atlas2] = await Promise.all([
      loadImageBitmapTexture(BASE + kit1.atlas.file, { flipY: false, colorSpace: THREE.SRGBColorSpace, anisotropy: 4 }),
      kit2 ? loadImageBitmapTexture(BASE + kit2.atlas.file, { flipY: false, colorSpace: THREE.SRGBColorSpace, anisotropy: 4 }) : null,
    ]);
    this.matNear = bakedKitMaterial(this.uniforms, atlas1, 1);
    if (atlas2) this.matNear2 = bakedKitMaterial(this.uniforms, atlas2, 2);

    const entries = [
      ...kit1.models.map((m) => ({ m, kitVer: 1, matNear: this.matNear })),
      ...(kit2 ? kit2.models.map((m) => ({ m, kitVer: 2, matNear: this.matNear2 })) : []),
    ];
    await Promise.all([
      queueTextureUploads([atlas1, atlas2, signAtlas()].filter(Boolean), 1),
      ...entries.map(async ({ m, kitVer, matNear }, i) => {
        const range = m.stretch_range;
        const nearBuf = await fetchBuffer(BASE + m.near.file, 1);
        await queueCpuJob(() => {
          this.models[i] = {
            id: m.id, type: m.type, kit: kitVer, ref: m.reference, range,
            xs: m.stretchable_axes.includes('x'), ys: m.y_stack_info || null,
            matNear,
            parts: prepareParts(parseGlb(nearBuf)),
          };
          this.byId[m.id] = i;
        }, 1);
      }),
    ]);
    this.ready = true;
  }

  /** Build a merged sub-block group (at most 2 draw calls: 1 for Kit 1 atlas, 1 for Kit 2 atlas; 0 degenerate tris). */
  buildMergedSubBlock(T, sb) {
    const D = T.data, kitSel = T.kitSel;
    const ox = sb.cx, oy = sb.minY, oz = sb.cz;
    // Pass 1: count exact verts & indices per atlas bucket
    const counts = [[0, 0], [0, 0]];
    for (let hi = 0; hi < sb.houses.length; hi++) {
      const i = sb.houses[hi];
      if (D.iC[i * 4 + 3] === 3) continue;
      const sel = kitSel.get(i);
      if (!sel) continue;
      const km = this.models[sel[0] - 1];
      const [vc, ic] = measureHouse(km.parts, sel[1], sel[2], sel[3] ?? D.iB[i * 3 + 2]);
      const b = km.kit === 2 ? 1 : 0;
      counts[b][0] += vc; counts[b][1] += ic;
    }
    const sg = new THREE.Group();
    sg.position.set(ox, oy, oz);
    sg.updateMatrix();
    sg.matrixAutoUpdate = false;
    sg.userData.sphere = sb.sphere;
    sg.userData.maxY = sb.maxY;
    sg.userData.occBox = sb.box;

    const buckets = [0, 1].map((b) => {
      const [vc, ic] = counts[b];
      if (!vc || !ic) return null;
      return {
        mat: b === 1 ? this.matNear2 : this.matNear,
        pos: new Float32Array(vc * 3),
        uv: new Float32Array(vc * 2),
        aWall: new Uint8Array(vc * 4),
        aRoof: new Uint8Array(vc * 4),
        aHouse: new Float32Array(vc * 3),
        idx: vc > 65535 ? new Uint32Array(ic) : new Uint16Array(ic),
        vOff: 0, iOff: 0,
        ranges: new Map(), hidden: new Map(),
      };
    });

    // Pass 2: bake each house directly into its atlas buffer
    for (let hi = 0; hi < sb.houses.length; hi++) {
      const i = sb.houses[hi];
      const flg = D.iC[i * 4 + 3];
      if (flg === 3) continue;
      const sel = kitSel.get(i);
      if (!sel) continue;
      const km = this.models[sel[0] - 1];
      const dst = buckets[km.kit === 2 ? 1 : 0];
      if (!dst) continue;
      const o4 = i * 4, o3 = i * 3;
      const range = bakeHouse(
        km.parts, sel[1], sel[2], sel[3] ?? D.iB[o3 + 2],
        D.iA[o4] - ox, D.iA[o4 + 1] - oy, D.iA[o4 + 2] - oz, D.iA[o4 + 3],
        D.wall, o3, D.roof, o3, D.iC[o4 + 2], dst,
      );
      dst.ranges.set(i, range);
      if (flg === 1 || flg === 2) {
        dst.hidden.set(i, dst.idx.slice(range[0], range[0] + range[1]));
        dst.idx.fill(0, range[0], range[0] + range[1]);
      }
    }

    const localSphere = new THREE.Sphere(new THREE.Vector3(0, (sb.maxY - oy) * 0.5, 0), sb.radius);
    for (const dst of buckets) {
      if (!dst || !dst.vOff) continue;
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.BufferAttribute(dst.pos, 3));
      geo.setAttribute('uv', new THREE.BufferAttribute(dst.uv, 2));
      geo.setAttribute('aWall', new THREE.BufferAttribute(dst.aWall, 4, true));
      geo.setAttribute('aRoof', new THREE.BufferAttribute(dst.aRoof, 4, true));
      geo.setAttribute('aHouse', new THREE.BufferAttribute(dst.aHouse, 3));
      geo.setIndex(new THREE.BufferAttribute(dst.idx, 1));
      geo.boundingSphere = localSphere;
      geo.userData.ranges = dst.ranges;
      geo.userData.hidden = dst.hidden;
      const m = new THREE.Mesh(geo, dst.mat);
      m.matrixAutoUpdate = false;
      m.raycast = () => {};
      m.userData.noReflect = true;
      m.userData.dynamicShadow = true;
      sg.add(m);
    }
    return sg;
  }

  /** Hide or restore one house inside a merged sub-block by zeroing/restoring its index slice. */
  setMergedHidden(sg, houseIdx, hide) {
    if (!sg) return;
    for (let k = 0; k < sg.children.length; k++) {
      const g = sg.children[k].geometry, range = g?.userData?.ranges?.get(houseIdx);
      if (!range) continue;
      const [s, len] = range, hidden = g.userData.hidden, arr = g.index.array;
      if (hide) {
        if (!hidden.has(houseIdx)) {
          hidden.set(houseIdx, arr.slice(s, s + len));
          arr.fill(0, s, s + len);
          g.index.needsUpdate = true;
        }
      } else if (hidden.has(houseIdx)) {
        arr.set(hidden.get(houseIdx), s);
        hidden.delete(houseIdx);
        g.index.needsUpdate = true;
      }
    }
  }

  /**
   * Which kit model (index + 1, 0 = keep the generated house) fits a house, and its kit size [W, D, H_kit].
   * style / kind as houses.py; W front width, D depth, H eaves height (m); x, yN position for the shore test.
   */
  choose(style, kind, W, D, H, seed, x, yN) {
    const pick = (ids) => {
      let best = -1, bd = 1e9;
      for (const id of ids) {
        const k = this.byId[id];
        if (k === undefined) continue;
        const m = this.models[k], dw = m.ref.width > W + 1.0 ? 1e6 : W - m.ref.width;
        if (dw < bd) { bd = dw; best = k; }
      }
      return best;
    };
    const fit = (k, maxDW, floors = null) => {
      if (k === undefined || k < 0) return null;
      const m = this.models[k], r = m.range;
      if (!m.xs) {
        if (m.ref.width > W + 1.0 || m.ref.width < W - maxDW) return null;
        if (D < r.depth[0] * 0.85 - 1 || D > r.depth[1] * 1.6) return null;
        return [k + 1, m.ref.width, Math.min(Math.max(D, r.depth[0] * 0.85), Math.min(D + 0.5, r.depth[1] * 1.15))];
      }
      // Stretchable-X (Kit 1 tube & all Kit 2 models)
      const wMin = m.kit === 2 ? r.width[0] * 0.85 : 3.0;
      const wMax = m.kit === 2 ? r.width[1] * 1.25 : 7.0;
      const dMin = m.kit === 2 ? r.depth[0] * 0.82 : r.depth[0] * 0.85 - 1;
      const dMax = m.kit === 2 ? r.depth[1] * 1.35 : r.depth[1] * 1.6;
      if (W < wMin || W > wMax || D < dMin || D > dMax) return null;
      const w = Math.min(Math.max(W, m.kit === 2 ? r.width[0] : 3.2), m.kit === 2 ? r.width[1] : 7.0);
      const d = Math.min(Math.max(D, r.depth[0] * 0.85), Math.min(D + 0.5, r.depth[1] * 1.15));
      if (m.ys) {
        const wantFl = floors ?? Math.max(1, Math.round((H - 0.4) / 3.4));
        const nUp = Math.min(m.ys.max_upper, Math.max(m.ys.min_upper, wantFl - 1));
        const hKit = m.ys.base_y + nUp * m.ys.floor_h;
        return [k + 1, w, d, hKit];
      }
      return [k + 1, w, d];
    };
    const fitId = (id, maxDW = 99, floors = null) => fit(this.byId[id], maxDW, floors);
    const fl = Math.max(1, Math.round((H - 0.4) / 3.4));
    const s2 = (seed * 7.31) % 1;
    const dist = districtAt(x, yN);

    if (style === TUBE) {
      if (W < 3.1 || D < 8.5) {
        if (W <= 7.8 && D <= 12.0) return fitId('tube-compact-01', 99, Math.min(fl, 5));
      }
      if (W <= 7.2) {
        if (fl >= 5) return fitId('tube-05-tall', 99, Math.min(fl, 8)) || fitId('tube-compact-01', 99, Math.min(fl, 5));
        if (fl >= 2) {
          if (dist === 'tan-chau-market' && (fl === 2 || fl === 3)) {
            if (s2 < 0.54) { const r = fitId('shophouse-colonnade-01', 99, fl); if (r) return r; }
            if (s2 < 0.80) { const r = fitId('shophouse-old-hoa-01', 99, fl); if (r) return r; }
            if (s2 < 0.92) { const r = fitId('shophouse-open-shop-01', 99, fl); if (r) return r; }
          } else if (dist === 'chau-doc-market' && (fl === 2 || fl === 3)) {
            if (s2 < 0.42) { const r = fitId('shophouse-old-hoa-01', 99, fl); if (r) return r; }
            if (s2 < 0.74) { const r = fitId('shophouse-colonnade-01', 99, fl); if (r) return r; }
            if (s2 < 0.90) { const r = fitId('shophouse-open-shop-01', 99, fl); if (r) return r; }
          } else if (dist === 'long-xuyen-centre') {
            if ((fl === 2 || fl === 3) && W >= 3.8 && s2 < 0.08) { const r = fitId('shophouse-old-hoa-01', 99, fl); if (r) return r; }
            if (s2 < 0.46) { const r = fitId('shophouse-glass-shop-01', 99, Math.min(fl, 5)); if (r) return r; }
            if (s2 < 0.80) { const r = fitId('shophouse-open-shop-01', 99, Math.min(fl, 4)); if (r) return r; }
          } else if (dist === 'bay-nui-khmer') {
            if ((fl === 2 || fl === 3) && s2 < 0.24) { const r = fitId('shophouse-old-hoa-01', 99, fl); if (r) return r; }
            if ((fl === 2 || fl === 3) && s2 < 0.40) { const r = fitId('shophouse-colonnade-01', 99, fl); if (r) return r; }
            if (s2 < 0.78) { const r = fitId('shophouse-open-shop-01', 99, Math.min(fl, 4)); if (r) return r; }
          } else {
            if ((fl === 2 || fl === 3) && W >= 3.8 && s2 < 0.14) { const r = fitId('shophouse-old-hoa-01', 99, fl); if (r) return r; }
            if ((fl === 2 || fl === 3) && W >= 3.6 && s2 < 0.22) { const r = fitId('shophouse-colonnade-01', 99, fl); if (r) return r; }
            if (s2 < 0.54) { const r = fitId('shophouse-open-shop-01', 99, Math.min(fl, 4)); if (r) return r; }
            if (s2 < 0.74) { const r = fitId('shophouse-glass-shop-01', 99, Math.min(fl, 5)); if (r) return r; }
          }
        }
        const id = fl <= 1 ? 'tube-01-shop' : fl === 2 ? 'tube-02-balcony' : fl === 3 ? 'tube-03-tiled' : 'tube-04-terrace';
        return fitId(id, 99) || fitId('tube-compact-01', 99, Math.min(fl, 5));
      }
      // Wide town shophouses (W > 7.2 m)
      if (W <= 15.5) {
        if (fl <= 3 && dist === 'tan-chau-market') {
          if (s2 < 0.58) { const r = fitId('shophouse-colonnade-01', 99, Math.max(2, fl)); if (r) return r; }
          if (s2 < 0.82) { const r = fitId('shophouse-old-hoa-01', 99, Math.max(2, fl)); if (r) return r; }
        } else if (fl <= 3 && dist === 'chau-doc-market') {
          if (s2 < 0.44) { const r = fitId('shophouse-old-hoa-01', 99, Math.max(2, fl)); if (r) return r; }
          if (s2 < 0.76) { const r = fitId('shophouse-colonnade-01', 99, Math.max(2, fl)); if (r) return r; }
        } else if (fl <= 3 && s2 < 0.22) {
          const r = fitId(s2 < 0.14 ? 'shophouse-old-hoa-01' : 'shophouse-colonnade-01', 99, Math.max(2, fl));
          if (r) return r;
        }
        if (s2 < (dist === 'long-xuyen-centre' ? 0.52 : 0.44)) {
          const r = fitId('shophouse-corner-01', 99, Math.max(2, Math.min(fl, 6)));
          if (r) return r;
        }
        const r = fitId('shophouse-wide-01', 99, Math.max(2, Math.min(fl, 6)));
        if (r) return r;
      }
      return fitId('commercial-block-01', 99, Math.min(fl, 6)) || fitId('shophouse-wide-01', 99, Math.max(2, Math.min(fl, 6)));
    }

    if (style === BLOCK) {
      if (W < 7.5 || D < 8.5) {
        return fitId('shophouse-wide-01', 99, Math.max(2, Math.min(fl, 6)))
            || fitId('tube-compact-01', 99, Math.min(fl, 5));
      }
      if (fl >= 6) {
        return (W <= 34 ? fitId('hotel-tower-01', 99, Math.min(fl, 10)) : null)
            || fitId('flats-block-01', 99, Math.min(fl, 7))
            || fitId('commercial-block-01', 99, Math.min(fl, 6));
      }
      if (fl >= 4) {
        const order = s2 < 0.36 ? ['flats-block-01', 'office-block-01', 'commercial-block-01']
                    : s2 < 0.66 ? ['office-block-01', 'flats-block-01', 'commercial-block-01']
                    : ['commercial-block-01', 'office-block-01', 'flats-block-01'];
        for (const id of order) { const r = fitId(id, 99, fl); if (r) return r; }
        return null;
      }
      // 1-3 storey blocks: schools, offices, villas, petrol stations, commercial blocks
      if (fl === 1 && W <= 28 && D <= 32 && s2 < 0.14) { const r = fitId('petrol-station-01'); if (r) return r; }
      if ((W >= 12 && D <= 18 && s2 < 0.55) || (W / Math.max(D, 1) >= 1.4 && s2 < 0.45)) {
        const r = fitId('school-block-01', 99, fl); if (r) return r;
      }
      if (fl >= 2 && W <= 17.5 && D <= 28 && s2 < 0.25) {
        const r = fitId(seed < 0.5 ? 'villa-02' : 'villa-01', 99, Math.min(fl, 3)); if (r) return r;
      }
      if (fl >= 2 && s2 < 0.52) { const r = fitId('office-block-01', 99, fl); if (r) return r; }
      return fitId('commercial-block-01', 99, fl) || fitId('office-block-01', 99, fl) || fitId('market-hall-02');
    }

    if (style === GABLE) {
      // Tri Tôn / Tịnh Biên / Ba Chúc Bảy Núi Khmer-area domestic fabric: raised Khmer timber homes + clay-tile roofs
      if (dist === 'bay-nui-khmer' && fl === 1 && kind !== CONCRETE && kind !== GLAZED) {
        if (s2 < 0.34) {
          const kh = fit(this.byId[kind === CLAY ? 'khmer-house-01' : 'khmer-house-02'], 2.5) || fitId('khmer-house-wide');
          if (kh) return kh;
        }
        if (s2 < 0.62) {
          const tl = fit(pick(W >= 10.4 ? ['traditional-3gian-01', 'traditional-3gian-02'] : ['rural-tile-01', 'rural-tile-02']), 2.5)
                  || fitId('rural-compact-tile');
          if (tl) return tl;
        }
      }
      if (kind === CONCRETE) return (W >= 6.8 ? fitId('rural-flat-02', 99, Math.min(fl, 2)) : null) || fitId('rural-flat-01');
      if (kind === GLAZED) return (W >= 8.2 ? fitId('maithai-02') : null) || fitId('maithai-01');
      if (fl >= 2 && W >= 6.5) return fitId('rural-flat-02', 99, 2) || fitId('shophouse-wide-01', 99, 2);
      if (kind === TIN) {
        if (s2 < 0.22) {
          const rf = (W >= 7.0 ? fitId('rural-flat-02', 99, 1) : null) || fitId('rural-flat-01');
          if (rf) return rf;
        }
        return fit(pick(['rural-tin-01', 'rural-tin-02']), 2.5) || fitId('rural-compact-tin');
      }
      if (kind === CLAY) {
        if (s2 < 0.16) {
          const rf = (W >= 7.0 ? fitId('rural-flat-02', 99, 1) : null) || fitId('rural-flat-01');
          if (rf) return rf;
        }
        return fit(pick(W >= 10.4 ? ['traditional-3gian-01', 'traditional-3gian-02'] : ['rural-tile-01', 'rural-tile-02']), 2.5)
            || fitId('rural-compact-tile');
      }
      return fitId('rural-compact-tin') || fitId('rural-flat-01');
    }

    if (style === HIP) {
      if (fl >= 2 || H >= 5.2) {
        const v = fitId(s2 < (dist === 'long-xuyen-centre' ? 0.45 : 0.62) ? 'villa-01' : 'villa-02', 99, Math.max(2, Math.min(fl, 3)));
        if (v) return v;
        return fitId('rural-flat-02', 99, 2) || fitId('tube-compact-01', 99, Math.min(fl, 3));
      }
      if (dist === 'bay-nui-khmer' && s2 < 0.24) {
        const kh = fit(this.byId['khmer-house-01'], 2.5) || fitId('khmer-house-wide');
        if (kh) return kh;
      }
      if (W >= 8.2) {
        return (s2 < 0.80 ? fitId('maithai-02') : fitId('rural-flat-02', 99, 1)) || fitId('maithai-01') || fitId('rural-flat-01');
      }
      return (s2 < 0.82 ? fitId('maithai-01') : fitId('rural-flat-01')) || fitId('rural-compact-tile');
    }

    if (style === STILT) {
      return fit(this.byId[kind === CLAY ? 'canal-stilt-02' : 'canal-stilt-01'], 2.5) || fitId('canal-stilt-wide');
    }
    if (style === KHMER) {
      return fit(this.byId[kind === CLAY ? 'khmer-house-01' : 'khmer-house-02'], 2.5) || fitId('khmer-house-wide');
    }
    if (style === HALL) {
      const shore = this.surface ? this.surface.shoreAt(x, yN) : 999;
      if (W >= 10 && D >= 18) {
        const id = shore < 45 ? (seed < 0.6 ? 'warehouse-canal-01' : 'rice-mill-01')
                 : D >= 40 ? (seed < 0.45 ? 'factory-portal-01' : seed < 0.80 ? 'warehouse-rice-01' : 'market-hall-02')
                 : seed < 0.35 ? 'warehouse-rice-01' : seed < 0.60 ? 'rice-mill-01' : seed < 0.85 ? 'market-hall-02' : 'market-hall-01';
        const r = fitId(id, 8);
        if (r) return r;
      }
      if (W <= 28 && D <= 32 && s2 < 0.10) { const p = fitId('petrol-station-01'); if (p) return p; }
      return fitId('market-hall-02') || fitId('commercial-block-01', 99, 1) || fitId('rural-compact-tin');
    }
    return null;
  }
}
