// Frame-paced GPU preparation & off-main-thread texture decoding (Stage 7a).
//
// Spreads GLB parsing/merging and WebGL texture uploads (renderer.initTexture) across frames so arriving at a
// tourist place or deferred layer never stalls a single frame > 50 ms.
import * as THREE from 'three';

let _renderer = null;
const uploadedTex = new WeakSet();
const pendingTex = new Map();     // texture -> { tex, priority, waiters: [] }
const texQueue = [];              // [{ tex, priority, waiters }]
const cpuQueue = [];              // [{ fn, priority, heavy, key, resolve, reject }]
const fetchQueue = [];            // [{ url, priority, waiters }]
const pendingFetch = new Map();   // url -> entry (queued or in-flight)
let activeFetches = 0;
let activeBgFetches = 0;
let bgFetchesEnabled = false;
let pumpScheduled = false;
let lastMainTick = 0;

const MAX_FETCH_TOTAL = 6;
const MAX_FETCH_BG = 2;

const TEX_SLOTS = [
  'map', 'normalMap', 'roughnessMap', 'metalnessMap', 'aoMap', 'emissiveMap',
  'alphaMap', 'bumpMap', 'displacementMap', 'lightMap', 'specularIntensityMap', 'specularColorMap',
];

export function setPrepareRenderer(renderer) {
  _renderer = renderer;
}

/** Unlock priority-0 background fetches once initial boot has finished so they never slow down loading or active flights. */
export function setBackgroundFetchesEnabled(on = true) {
  bgFetchesEnabled = !!on;
  pumpFetchQueue();
}

function pumpFetchQueue() {
  while (fetchQueue.length && activeFetches < MAX_FETCH_TOTAL) {
    const next = fetchQueue[0];
    const isBg = next.priority <= 0;
    if (isBg && (!bgFetchesEnabled || activeBgFetches >= MAX_FETCH_BG)) break;
    // Never let background priority-0 downloads steal slots when a high-priority arrival fetch is in flight.
    if (isBg && activeFetches > activeBgFetches) break;
    fetchQueue.shift();
    next.started = true;
    activeFetches++;
    if (isBg) activeBgFetches++;
    fetch(next.url)
      .then((res) => { if (!res.ok) throw new Error(`HTTP ${res.status}: ${next.url}`); return res.arrayBuffer(); })
      .then(
        (buf) => {
          pendingFetch.delete(next.url);
          for (const w of next.waiters) w.resolve(buf);
        },
        (err) => {
          pendingFetch.delete(next.url);
          for (const w of next.waiters) w.reject(err);
        },
      )
      .finally(() => {
        activeFetches--;
        if (isBg) activeBgFetches--;
        pumpFetchQueue();
      });
  }
}

/** Prioritized ArrayBuffer fetch so active flight destinations jump ahead of background -lod/layer downloads. */
export function fetchBuffer(url, priority = 1) {
  const existing = pendingFetch.get(url);
  if (existing) {
    if (!existing.started && priority > existing.priority) {
      existing.priority = priority;
      fetchQueue.sort((a, b) => b.priority - a.priority);
      pumpFetchQueue();
    }
    return new Promise((resolve, reject) => existing.waiters.push({ resolve, reject }));
  }
  return new Promise((resolve, reject) => {
    const entry = { url, priority, started: false, waiters: [{ resolve, reject }] };
    pendingFetch.set(url, entry);
    let idx = fetchQueue.length;
    while (idx > 0 && fetchQueue[idx - 1].priority < priority) idx--;
    fetchQueue.splice(idx, 0, entry);
    pumpFetchQueue();
  });
}

/** Raise the priority of an already-queued fetch without duplicating the request. */
export function bumpFetch(url, priority) {
  const existing = pendingFetch.get(url);
  if (existing && !existing.started && priority > existing.priority) {
    existing.priority = priority;
    fetchQueue.sort((a, b) => b.priority - a.priority);
    pumpFetchQueue();
  }
}

/** Raise the priority of an already-queued CPU job (e.g. a background GLB now needed for a flight). */
export function bumpCpuJob(key, priority) {
  if (!key) return;
  let moved = false;
  for (let i = 0; i < cpuQueue.length; i++) {
    if (cpuQueue[i].key === key && priority > cpuQueue[i].priority) {
      cpuQueue[i].priority = priority;
      moved = true;
    }
  }
  if (moved) cpuQueue.sort((a, b) => b.priority - a.priority);
}

export function markTextureUploaded(tex) {
  if (tex) uploadedTex.add(tex);
}

/** Decode an image off the main thread via createImageBitmap and return a ready-to-upload THREE.Texture. */
export async function loadImageBitmapTexture(url, {
  flipY = true,
  colorSpace = THREE.SRGBColorSpace,
  anisotropy = 4,
  wrapS = THREE.ClampToEdgeWrapping,
  wrapT = THREE.ClampToEdgeWrapping,
} = {}) {
  let tex;
  if (typeof createImageBitmap === 'function') {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`Texture fetch failed: ${url}`);
    const blob = await res.blob();
    const bmp = await createImageBitmap(blob, {
      imageOrientation: flipY ? 'flipY' : 'none',
      premultiplyAlpha: 'none',
      colorSpaceConversion: 'none',
    });
    tex = new THREE.Texture(bmp);
    tex.flipY = false;            // orientation already handled off-thread by createImageBitmap
    tex.needsUpdate = true;
  } else {
    tex = await new THREE.TextureLoader().loadAsync(url);
    tex.flipY = flipY;
  }
  tex.colorSpace = colorSpace;
  tex.anisotropy = anisotropy;
  tex.wrapS = wrapS;
  tex.wrapT = wrapT;
  return tex;
}

/** Collect all unique THREE.Texture instances referenced by materials, parts ({ material }), or Object3Ds. */
export function collectTextures(source) {
  const out = new Set();
  const addMat = (m) => {
    if (!m) return;
    for (let i = 0; i < TEX_SLOTS.length; i++) {
      const t = m[TEX_SLOTS[i]];
      if (t && t.isTexture) out.add(t);
    }
  };
  if (!source) return [];
  if (Array.isArray(source)) {
    for (const item of source) {
      if (!item) continue;
      if (item.isTexture) out.add(item);
      else if (item.isMaterial) addMat(item);
      else if (item.material) {
        if (Array.isArray(item.material)) item.material.forEach(addMat);
        else addMat(item.material);
      }
    }
  } else if (source.isObject3D) {
    source.traverse((o) => {
      if (!o.material) return;
      if (Array.isArray(o.material)) o.material.forEach(addMat);
      else addMat(o.material);
    });
  } else if (source.isMaterial) {
    addMat(source);
  }
  return [...out];
}

function schedulePump() {
  if (pumpScheduled) return;
  // If the main animation loop ticked recently, it will drive tickPrepare() directly.
  if (performance.now() - lastMainTick < 80) return;
  pumpScheduled = true;
  requestAnimationFrame(() => {
    pumpScheduled = false;
    if (performance.now() - lastMainTick >= 80) tickPrepare({ budgetMs: 4, maxTextures: 2 });
    if (texQueue.length || cpuQueue.length) schedulePump();
  });
}

/** Queue a single CPU-heavy task (e.g. GLB parse + merge) to run paced across frames. */
export function queueCpuJob(fn, priority = 1, { heavy = false, key = null } = {}) {
  return new Promise((resolve, reject) => {
    const job = { fn, priority, heavy, key, resolve, reject };
    let idx = cpuQueue.length;
    while (idx > 0 && cpuQueue[idx - 1].priority < priority) idx--;
    cpuQueue.splice(idx, 0, job);
    schedulePump();
  });
}

/** Upload one or more textures 1-2 per frame via renderer.initTexture() and resolve once all are GPU-resident. */
export function queueTextureUploads(textures, priority = 1) {
  const list = collectTextures(textures);
  if (!list.length || !_renderer) return Promise.resolve();
  const jobs = list.map((tex) => {
    if (!tex || uploadedTex.has(tex)) return Promise.resolve();
    const enqueue = () => {
      if (uploadedTex.has(tex)) return Promise.resolve();
      const existing = pendingTex.get(tex);
      if (existing) {
        if (priority > existing.priority) {
          existing.priority = priority;
          texQueue.sort((a, b) => b.priority - a.priority);
        }
        return new Promise((r) => existing.waiters.push(r));
      }
      return new Promise((resolve) => {
        const entry = { tex, priority, waiters: [resolve] };
        pendingTex.set(tex, entry);
        let idx = texQueue.length;
        while (idx > 0 && texQueue[idx - 1].priority < priority) idx--;
        texQueue.splice(idx, 0, entry);
        schedulePump();
      });
    };
    const ready = tex.userData?.readyPromise;
    return ready ? ready.then(enqueue, () => {}) : enqueue();
  });
  return Promise.all(jobs);
}

/** Run queued CPU prep jobs (GLB parse/merge) and 1 texture upload within the per-frame budget. */
export function tickPrepare({ isFlying = false, budgetMs = 4.5, maxTextures = 1, maxCpu = 4, fromLoop = false } = {}) {
  const t0 = performance.now();
  if (fromLoop) lastMainTick = t0;
  // 1. Run queued CPU jobs (tiny models batch up to maxCpu within budget; a heavy GLB parse runs alone per frame)
  let ran = 0;
  while (cpuQueue.length && ran < maxCpu) {
    if (ran > 0 && (cpuQueue[0].heavy || performance.now() - t0 >= budgetMs)) break;
    const job = cpuQueue.shift();
    ran++;
    try {
      Promise.resolve(job.fn()).then(job.resolve, job.reject);
    } catch (e) {
      job.reject(e);
    }
    if (job.heavy) break;
  }
  // 2. Upload at most maxTextures (1 while flying, 2 steady) if within frame budget
  if (_renderer && texQueue.length) {
    const cap = isFlying ? Math.min(1, maxTextures) : maxTextures;
    let uploaded = 0;
    let scan = 0;
    while (scan < texQueue.length && uploaded < cap) {
      if (uploaded > 0 && performance.now() - t0 >= budgetMs) break;
      if (isFlying && texQueue[scan].tex?.userData?.deferWhileFlying) { scan++; continue; }
      const [entry] = texQueue.splice(scan, 1);
      pendingTex.delete(entry.tex);
      if (!uploadedTex.has(entry.tex)) {
        const img = entry.tex.image;
        // Guard against disposed or empty images; ensure version > 0 so initTexture always uploads.
        if (img && (img.width > 0 || img.data)) {
          if (entry.tex.version === 0) entry.tex.needsUpdate = true;
          try { _renderer.initTexture(entry.tex); } catch { /* ignore */ }
          uploadedTex.add(entry.tex);
          uploaded++;
        }
      }
      for (const w of entry.waiters) w();
    }
  }
}

export function isPrepareIdle() {
  return texQueue.length === 0 && cpuQueue.length === 0;
}
