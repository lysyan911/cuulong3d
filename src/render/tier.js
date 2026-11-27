// Device tier detection (mobile, memory, cores, WebGL GPU string, and a short CPU micro-benchmark).
// Picks sensible defaults so phones and weak PCs stay smooth (>= 30 fps) without degrading desktop quality.

function cpuBenchMs() {
  const t0 = performance.now();
  let acc = 0.1234567;
  for (let i = 1; i <= 40000; i++) {
    const x = i * 0.00137;
    acc += Math.sin(x) * 0.5 + (acc * 0.99991 - Math.floor(acc * 0.99991));
  }
  if (acc === -999999) console.log(acc);   // prevent dead-code elimination
  return +(performance.now() - t0).toFixed(2);
}

export function detectDeviceTier(renderer) {
  const params = new URLSearchParams(location.search);
  const forced = params.get('tier');
  const mobile = matchMedia('(pointer: coarse)').matches || innerWidth < 760;
  const cores = navigator.hardwareConcurrency || 4;
  const memory = navigator.deviceMemory || 0;
  let gpu = 'unknown';
  try {
    const gl = renderer.getContext();
    const dbg = gl.getExtension('WEBGL_debug_renderer_info');
    if (dbg) gpu = String(gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) || 'unknown');
  } catch { /* ignore */ }
  const benchMs = cpuBenchMs();

  const softwareGpu = /swiftshader|llvmpipe|software|microsoft basic/i.test(gpu);
  const discreteGpu = /nvidia|geforce|rtx|gtx|radeon rx|radeon pro|apple m[1-9]|arc a\d/i.test(gpu);
  const weakGpu = softwareGpu || /adreno \(tm\) [345]|adreno \(tm\) 61|mali-g[35]|powervr|intel\(r\) hd/i.test(gpu);

  let tier;
  if (forced === 'low' || forced === 'mid' || forced === 'high') {
    tier = forced;
  } else if (mobile || softwareGpu || weakGpu || (memory > 0 && memory <= 2) || cores <= 2 || benchMs > 6.0) {
    tier = 'low';
  } else if (discreteGpu && cores >= 8 && (memory === 0 || memory >= 8) && benchMs < 2.2) {
    tier = 'high';
  } else {
    tier = 'mid';
  }

  const presets = {
    low: {
      tier: 'low',
      defaultQuality: 'fast',
      pixelRatio: 1,
      dynMin: 0.6,
      treeDist: mobile ? 1600 : 2400,
      treeNear: mobile ? 220 : 300,
      closeTrees: false,
      roadRibbon: mobile ? 850 : 1400,
      buildingDist: mobile ? 2400 : 4500,
      houseNear: mobile ? 280 : 480,
      roofKitR: mobile ? 100 : 140,
      streetR: mobile ? 260 : 420,
      roadScale: 0.55,
      lodBias: 1,
      minTerrainLod: mobile ? 1 : 0,
      maxDetail: 3,
      paddyNear: mobile ? 260 : 380,
      grassR: mobile ? 25 : 40,
      grassCap: mobile ? 800 : 1800,
      waterLifeR: mobile ? 65 : 95,
      waterLifeCap: mobile ? 240 : 500,
      heroR: mobile ? 0 : 80,
      heroCap: mobile ? 0 : 2,
      boatR: mobile ? 700 : 950,
      boatCap: mobile ? 28 : 45,
      kitNear: mobile ? 75 : 100,
      touristLod: {
        near: mobile ? 0.40 : 0.55,
        mid: mobile ? 0.48 : 0.65,
        max: mobile ? 0.65 : 0.80,
        limit: mobile ? 0.35 : 0.55,
      },
      reflectionScale: 0.25,
      reflectionInterval: 6,
      shadowMap: 1024,
      occlusion: false,
      terrainBudgetMs: 2.0,
      builderBudgetMs: 1.5,
      labelEvery: 2,
      boatEvery: 2,
    },
    mid: {
      tier: 'mid',
      defaultQuality: 'good',
      pixelRatio: Math.min(devicePixelRatio, 1.5),
      dynMin: 0.7,
      treeDist: 8000,
      treeNear: 1000,
      closeTrees: true,
      roadRibbon: 4000,
      buildingDist: 14000,
      houseNear: 1200,
      roofKitR: 200,
      streetR: 900,
      roadScale: 1,
      lodBias: 0,
      minTerrainLod: 0,
      maxDetail: 10,
      paddyNear: 1150,
      grassR: 110,
      grassCap: null,
      waterLifeR: 260,
      waterLifeCap: null,
      heroR: 220,
      heroCap: 12,
      boatR: 2500,
      boatCap: 160,
      kitNear: 230,
      touristLod: null,
      reflectionScale: 0.4,
      reflectionInterval: 3,
      shadowMap: 2048,
      occlusion: true,
      terrainBudgetMs: 4.0,
      builderBudgetMs: 2.5,
      labelEvery: 1,
      boatEvery: 1,
    },
    high: {
      tier: 'high',
      defaultQuality: 'good',
      pixelRatio: Math.min(devicePixelRatio, 1.5),
      dynMin: 0.75,
      treeDist: 8000,
      treeNear: 1000,
      closeTrees: true,
      roadRibbon: 4000,
      buildingDist: 14000,
      houseNear: 1200,
      roofKitR: 200,
      streetR: 900,
      roadScale: 1,
      lodBias: 0,
      minTerrainLod: 0,
      maxDetail: 12,
      paddyNear: 1150,
      grassR: 110,
      grassCap: null,
      waterLifeR: 260,
      waterLifeCap: null,
      heroR: 220,
      heroCap: 12,
      boatR: 2500,
      boatCap: 160,
      kitNear: 230,
      touristLod: null,
      reflectionScale: 0.4,
      reflectionInterval: 2,
      shadowMap: 2048,
      occlusion: true,
      terrainBudgetMs: 4.5,
      builderBudgetMs: 3.0,
      labelEvery: 1,
      boatEvery: 1,
    },
  };

  return {
    ...presets[tier],
    mobile,
    cores,
    memory,
    gpu,
    benchMs,
  };
}
