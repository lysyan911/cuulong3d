// Cửu Long 3D Map — three.js viewer. Data comes from scripts/export_web.py (web/data/).
import * as THREE from 'three';
import { MapControls } from 'three/addons/controls/MapControls.js';
import { CSS2DRenderer } from 'three/addons/renderers/CSS2DRenderer.js';
import { Terrain } from './terrain.js';
import { SurfaceMap } from './surface.js';
import { PaddyLayer } from './paddies.js';
import { GrassLayer } from './grass.js';
import { WaterLife } from './waterlife.js';
import { WetlandMap } from './wetland-map.js';
import { TraSuLayer } from './trasu.js';
import { StreamedImagery } from './imagery.js';
import { RoadLayer, buildLandmarks } from './world.js';
import { TreeLayer } from './trees.js';
import { HouseLayer } from './houses.js';
import { Road3DLayer } from './roads3d.js';
import { StreetFurniture } from './streets.js';
import { YardLayer } from './yards.js';
import { FaunaLayer } from './fauna.js';
import { BuildingKit } from './kit.js';
import { InteriorsLayer } from './interiors.js';
import { VillageGardensLayer } from './village-gardens.js';
import { MarketStreetsLayer } from './market-streets.js';
import { RiversideFrontsLayer } from './riverside-fronts.js';
import { UrbanBanksLayer } from './urban-banks.js';
import { StreetDetailsLayer } from './street-details.js';
import { Rice3DLayer } from './rice3d.js';
import { PhotoSpotsLayer } from './photo-spots.js';
import { setWarmContext, setWarmFlying, warm, warmCatalog, warmBuildingKit, resetWarmCache } from './render/warmup.js';
import { setPrepareRenderer, setBackgroundFetchesEnabled, queueTextureUploads, tickPrepare, isPrepareIdle } from './render/prepare.js';
import { OcclusionCuller } from './render/occlusion.js';
import { PropsLayer } from './props.js';
import { RoadFurnitureLayer } from './road-furniture.js';
import { MekongPlacesLayer } from './mekong-places.js';
import { CanalAccessLayer } from './canal-access.js';
import { Overlays } from './overlays.js';
import { UI, NOVEL_LAYERS } from './ui.js';
import { PlacesUX } from './places-ux.js';
import { photoInventory } from './photo-textures.js';
import { GLOBALS } from './render/globals.js';
import { skyMaterial, cloudUniforms, installAerialHaze } from './render/atmosphere.js';
import { SunShadows } from './render/shadows.js';
import { RenderPipeline } from './render/pipeline.js';
import { Weather } from './render/weather.js';
import { WaterReflection, REFLECT_ALWAYS } from './render/reflection.js';
import { loadGround } from './render/ground.js';
import { detectDeviceTier } from './render/tier.js';
import { initAnalytics, track, trackOnce, trackReady, trackFps } from './analytics.js';

const DATA = 'data/';
const MOBILE = matchMedia('(pointer: coarse)').matches || innerWidth < 760;

const getJSON = (f) => fetch(DATA + f).then((r) => { if (!r.ok) throw new Error(f); return r.json(); });

async function main() {
  installAerialHaze(GLOBALS.uSunDir.value);
  // ---------------------------------------------------------------- renderer, scene, camera
  const container = document.getElementById('viewport');
  const renderer = new THREE.WebGLRenderer({ antialias: true, logarithmicDepthBuffer: true });
  setPrepareRenderer(renderer);
  const TIER = detectDeviceTier(renderer);
  const QUALITY = TIER;
  const LOW_TIER = TIER.tier === 'low';
  renderer.setPixelRatio(QUALITY.pixelRatio);
  renderer.setSize(innerWidth, innerHeight);
  container.append(renderer.domElement);
  const labelRenderer = new CSS2DRenderer();
  labelRenderer.setSize(innerWidth, innerHeight);
  Object.assign(labelRenderer.domElement.style, { position: 'absolute', inset: '0', pointerEvents: 'none' });
  container.append(labelRenderer.domElement);

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(42, innerWidth / innerHeight, 5, 700000);
  const controls = new MapControls(camera, renderer.domElement);
  Object.assign(controls, { enableDamping: true, dampingFactor: 0.2,   // (0.08 glided too far after a swipe: Reddit feedback)
                            screenSpacePanning: false, maxPolarAngle: 1.54,
                            minDistance: 25, maxDistance: 320000, zoomToCursor: true });

  // ---------------------------------------------------------------- sky, sun, haze (render/atmosphere.js)
  // Late-afternoon sun from the south-west (~32° up); one drifting cloud layer that both fills the sky and shades the ground.
  const HORIZON = GLOBALS.uHorizon.value, ZENITH = GLOBALS.uZenith.value;
  const sunDir = GLOBALS.uSunDir.value;
  const sky = new THREE.Mesh(new THREE.SphereGeometry(400000, 48, 24), skyMaterial(cloudUniforms(), { horizon: HORIZON, zenith: ZENITH }));
  sky.renderOrder = -10;
  sky.frustumCulled = false;
  sky.userData.noShadow = true;
  scene.add(sky);
  const pmrem = new THREE.PMREMGenerator(renderer);
  const envScene = new THREE.Scene();
  const envSky = skyMaterial(cloudUniforms(), { horizon: HORIZON, zenith: ZENITH });
  envSky.uniforms.uClouds.value = 0;                       // smooth sky light for the environment
  envScene.add(new THREE.Mesh(new THREE.SphereGeometry(500, 32, 16), envSky));
  scene.environment = pmrem.fromScene(envScene, 0, 1, 2000).texture;
  scene.environmentIntensity = 0.42;
  const sun = new THREE.DirectionalLight(0xffe2c0, 3.5);
  sun.position.copy(sunDir).multiplyScalar(100000);
  scene.add(sun, sun.target, new THREE.HemisphereLight(0xbcd6ff, 0x6a5a40, 0.42));
  const HAZE = 0.65e-4;   // humid delta air: sea-level haze extinction per m (render/atmosphere.js installAerialHaze)
  scene.fog = new THREE.FogExp2(HORIZON.clone(), HAZE);
  const shadows = new SunShadows(renderer, sun, sunDir);
  const reflection = new WaterReflection(renderer, scene);
  // hide blocks, far house tiles and street cells that nearer things cover (render/occlusion.js); ?occlusion=0 turns it off
  const occlusion = new OcclusionCuller(renderer, scene, camera, () => pipeline.depthTarget());
  if (!QUALITY.occlusion || new URLSearchParams(location.search).get('occlusion') === '0') occlusion.enabled = false;
  const pipeline = new RenderPipeline(renderer, scene, camera, shadows, { mobile: MOBILE, reflection, tier: TIER });
  const weather = new Weather({ renderer, scene, sun, shadows, pipeline, mobile: LOW_TIER });   // render/weather.js
  let quality = QUALITY.defaultQuality;
  try { quality = localStorage.getItem('cuulong-quality') || quality; } catch { /* private mode */ }

  // ---------------------------------------------------------------- UI + loading
  let meta;
  const layers = {};
  const ui = new UI({
    credits: [],
    onView: (id) => { track(`view-${id}`); flyTo(views[id]); },
    onSite: (s) => { track(`site-${s.id}`); openSite(s, true); },
    onLayer: (name, on) => { track(`layer-${name}-${on ? 'on' : 'off'}`); if (name === 'paddies') shared.uRice.value = on ? 1 : 0; if (layers[name]) for (const o of [].concat(layers[name])) o.visible = on; },
    onLang: (lang) => { track(`lang-${lang}`); overlays.setLanguage(lang); },
    onMode: (m) => { track(`mode-${m}`); applyMode(); },
    onWeather: (w) => { track(`weather-${w}`); weather.set(w); },
    onQuality: (q) => { track(`quality-${q}`); quality = q; try { localStorage.setItem('cuulong-quality', q); } catch { /* ignore */ } resetWarmCache(); pipeline.setMode(q).then(() => { shadows.assign(scene); warm(scene); warmCatalog({ terrain, trees, buildings, roads3d, streets, paddies }); }); },
  });
  ui.loading('meta', 0.02);
  meta = await getJSON('meta.json');
  // Heights at true scale (the data was prepared with x3, which made Bảy Núi look alpine); ?exag=3 for the old look
  const exagParam = parseFloat(new URLSearchParams(location.search).get('exag'));
  meta.vert_exag = exagParam > 0 && exagParam <= 5 ? exagParam : 1;
  ui.credits = meta.credits;

  ui.loading('terrain', 0.08);
  const hbuf = await fetch(DATA + 'heights.bin').then((r) => r.arrayBuffer());
  const h16 = new Uint16Array(hbuf), heights = new Float32Array(h16.length);
  for (let i = 0; i < h16.length; i++) heights[i] = h16[i] / 10;

  ui.loading('tex', 0.25);
  const loader = new THREE.TextureLoader();
  const maxAniso = renderer.capabilities.getMaxAnisotropy();
  const [ngx, ngy] = meta.groups;
  const textures = { sat: [], water: [], crop: [] };
  const texKinds = meta.surface ? ['sat', 'water', 'crop'] : ['sat', 'water'];
  let done = 0;
  const texJobs = [];
  for (let gy = 0; gy < ngy; gy++) {
    textures.sat[gy] = []; textures.water[gy] = []; textures.crop[gy] = [];
    for (let gx = 0; gx < ngx; gx++) {
      for (const kind of texKinds) {
        texJobs.push(loader.loadAsync(`${DATA}${kind === 'crop' ? 'surface' : 'tex'}/${kind}_${gx}_${gy}.${kind === 'sat' ? 'jpg' : 'png'}`).then((t) => {
          t.colorSpace = kind === 'sat' ? THREE.SRGBColorSpace : THREE.NoColorSpace;
          t.anisotropy = maxAniso;
          t.wrapS = t.wrapT = THREE.ClampToEdgeWrapping;
          textures[kind][gy][gx] = t;
          ui.loading('tex', 0.25 + 0.3 * (++done / (ngx * ngy * texKinds.length)));
        }));
      }
    }
  }
  await Promise.all(texJobs);

  const shared = { uTime: { value: 0 }, uExag: { value: meta.vert_exag }, uDetail: { value: 0.45 }, uRice: { value: 1 } };
  // optional live high-res imagery near the camera (needs an Esri key in web/config.js)
  let cfg = {};
  let cfgFile = new URLSearchParams(location.search).get('config') || 'config';   // ?config=config.test for checks
  if (!/^[\w.-]+$/.test(cfgFile)) cfgFile = 'config';   // only sibling files of index.html, never other paths/hosts
  try { cfg = (await import(`../${cfgFile}.js`)).default || {}; } catch { /* no config: Sentinel-2 only */ }
  const imgCredit = document.getElementById('imgCredit');
  if (cfg.credit) imgCredit.textContent = cfg.credit;   // other tile providers need their own credit line
  const imagery = cfg.esriKey || cfg.tileUrl ? new StreamedImagery(meta, {
    key: cfg.esriKey, template: cfg.tileUrl, maxTiles: MOBILE ? 3 : 8, anisotropy: maxAniso,
    onCredit: (on) => imgCredit.classList.toggle('hidden', !on),
    onError: () => console.warn('High-res imagery unavailable (key, quota or network); using Sentinel-2 only.'),
  }) : null;
  if (imagery) ui.credits = [...meta.credits, `Close-up imagery (streamed live): ${cfg.credit || 'Esri World Imagery — Esri, Maxar, Earthstar Geographics'}`];
  // anonymous visit statistics on the public site only (see analytics.js)
  if (initAnalytics(cfg.goatcounter)) ui.credits = [...ui.credits, 'Anonymous visit statistics: GoatCounter (no cookies, no personal '
    + 'data). To count return visits, this browser only remembers how many times it opened the map and when (localStorage); nothing '
    + 'identifying is stored or sent.'];
  const surface = meta.surface ? await SurfaceMap.load(meta, DATA) : null;
  const wetland = await WetlandMap.load(DATA, meta.vert_exag);
  if (wetland) ui.credits = [...ui.credits, wetland.data.credit];
  const terrain = new Terrain(meta, heights, textures, shared,
                              { dataUrl: DATA, maxDetail: QUALITY.maxDetail, anisotropy: maxAniso, imagery, surface,
                                minLod: QUALITY.minTerrainLod, buildMs: QUALITY.terrainBudgetMs });
  terrain.wetland = wetland;
  await terrain.loadRelief();                  // 30 m hills: before anything places houses, trees or roads
  terrain.setPatches(await getJSON('tourist-terrain-handoff.json').catch(() => null));   // temple courts, terraces, lake bank
  terrain.lodBias = QUALITY.lodBias;
  scene.add(terrain.group);

  ui.loading('data', 0.6);
  const [sites, labels, villageLabels, boundaries, landmarks] = await Promise.all(
    ['sites.json', 'labels.json', 'labels_villages.json', 'boundaries.json', 'landmarks.json'].map(getJSON));
  const overlays = new Overlays(meta);
  overlays.addBoundaries(boundaries);
  overlays.addSites(sites, (s) => openSite(s, false));
  overlays.addLabels(labels, 'labels');
  // (a village label with a town's name within 3 km is the same place: Châu Đốc, Long Xuyên, Tân Châu, Tịnh Biên showed twice)
  const townAt = labels.filter((b) => b.kind === 'city' || b.kind === 'town');
  overlays.addLabels(villageLabels.filter((v) => !townAt.some((b) => b.text === v.text && Math.hypot(b.x - v.x, b.y - v.y) < 3000)), 'villages');
  for (const g of Object.values(overlays.layers)) scene.add(g);

  const heroData = await getJSON('props.json').catch(() => ({ heroes: [] }));
  const lm = buildLandmarks(landmarks, meta, heroData.heroes, heroData.suppressedLandmarks);
  scene.add(lm);

  // ---------------------------------------------------------------- trees, real buildings, roads (per group)
  const trees = new TreeLayer(meta, terrain, shared, { dataUrl: DATA, nearR: QUALITY.treeNear, farR: QUALITY.treeDist,
                                                       closeTrees: QUALITY.closeTrees, budgetMs: QUALITY.builderBudgetMs });
  const buildings = new HouseLayer(meta, QUALITY.buildingDist, QUALITY.houseNear, terrain, { roofKitR: QUALITY.roofKitR, lowTier: LOW_TIER });
  // Codex's Mekong building kit replaces the generated near houses that fit one of its models (loads in the background)
  const buildingKit = new BuildingKit(buildings.uniforms, QUALITY.kitNear);
  buildingKit.load(surface).then(async () => {
    await warmBuildingKit(buildingKit);
    buildings.setBuildingKit(buildingKit);
    let kn = 0;                                // water reflections: the light versions all the way in
    reflection?.hooks.push((on) => { const u = buildingKit.uniforms.uKitNear; if (on) { kn = u.value; u.value = 0; } else u.value = kn; });
  }).catch((e) => console.warn('Building kit unavailable', e));
  const roads = new RoadLayer(meta, QUALITY.roadScale, QUALITY.roadRibbon, { lowTier: LOW_TIER });
  const streets = new StreetFurniture(trees, { traffic: !LOW_TIER, showR: QUALITY.streetR });   // poles, cables, lamps, trees, stalls, traffic
  const roads3d = new Road3DLayer(meta, terrain, { farR: QUALITY.roadRibbon, streets, buildings });
  const grass = new GrassLayer(meta, terrain, textures, { roads3d, mobile: LOW_TIER, time: shared.uTime, range: QUALITY.grassR, cap: QUALITY.grassCap });   // tufts and reeds near the camera
  scene.add(grass.group);
  roads.group.add(roads3d.group);          // the Roads layer switch covers both
  const paddies = new PaddyLayer(terrain, { nearR: QUALITY.paddyNear, trees });   // bunds, dykes, thốt nốt palms
  const trasu = wetland ? new TraSuLayer(wetland, terrain, shared, { mobile: LOW_TIER }) : null;
  scene.add(trees.group, buildings.group, roads.group, paddies.group, streets.group);
  if (trasu) scene.add(trasu.group);
  // hero houses (the owner's Blender models, ~36k triangles each) replace generated houses only right around the camera
  const props = new PropsLayer(meta, terrain, buildings, shared,
                               { heroR: QUALITY.heroR, heroCap: QUALITY.heroCap, boatR: QUALITY.boatR, boatCap: QUALITY.boatCap, boatEvery: QUALITY.boatEvery, touristLod: QUALITY.touristLod });
  const waterLife = new WaterLife(meta, terrain, props, { mobile: LOW_TIER, time: shared.uTime, range: QUALITY.waterLifeR, cap: QUALITY.waterLifeCap });   // boat wakes, lục bình rafts
  scene.add(waterLife.group);
  scene.add(props.group, props.boatGroup);
  const layerOf = { bld: buildings, roads, ways: roads3d, water: props };
  const keys = Object.keys(meta.instance_counts);
  let loaded = 0;
  await Promise.all(keys.map((key) => {
    const [kind, gx, gy] = key.split('_');
    return layerOf[kind].loadCell(+gx, +gy, `${DATA}inst/${key}.bin`).then(() =>
      ui.loading('houses', 0.65 + 0.33 * (++loaded / keys.length)));
  }));

  props.setLandmarks(heroData.heroes);
  ui.loading('models', .98);
  const roadFurniture = new RoadFurnitureLayer(meta, terrain, { dataUrl: DATA, mobile: MOBILE, roads3d });
  const mekongPlaces = new MekongPlacesLayer(terrain, { mobile: MOBILE, dataUrl: DATA });
  const canalAccess = new CanalAccessLayer(meta, terrain, { dataUrl: DATA, mobile: MOBILE });
  const roadPlaces = new THREE.Group(); roadPlaces.name = 'road-places';
  roadPlaces.add(roadFurniture.group, mekongPlaces.group); scene.add(roadPlaces);
  props.boatGroup.add(canalAccess.group); buildings.group.add(canalAccess.supportGroup);
  props.placeLayers.push(roadFurniture, mekongPlaces, canalAccess);
  const yards = new YardLayer(meta, terrain, { dataUrl: DATA, mobile: MOBILE });
  buildings.group.add(yards.group);           // follows the Buildings layer switch
  const villageGardens = new VillageGardensLayer(meta, terrain, buildings, trees, grass, { mobile: MOBILE, heroes: heroData.heroes });
  scene.add(villageGardens.group);
  const marketStreets = new MarketStreetsLayer(meta, terrain, buildings, roads3d, trees, { mobile: MOBILE });
  scene.add(marketStreets.group);
  const riversideFronts = new RiversideFrontsLayer(meta, terrain, buildings, roads3d, trees, { mobile: MOBILE });
  scene.add(riversideFronts.group);
  const urbanBanks = new UrbanBanksLayer(meta, terrain, roads3d, { mobile: MOBILE, dataUrl: DATA, mekongPlaces, grass });
  scene.add(urbanBanks.group);
  const streetDetails = new StreetDetailsLayer(meta, terrain, buildings, roads3d, { mobile: MOBILE, heroes: heroData.heroes });
  scene.add(streetDetails.group);
  const rice3d = new Rice3DLayer(meta, terrain, roads3d, shared, { mobile: MOBILE });
  scene.add(rice3d.group);
  const photoSpots = new PhotoSpotsLayer(meta, terrain, trees, { mobile: MOBILE, houses: buildings });
  scene.add(photoSpots.group);
  const interiors = new InteriorsLayer(buildings, { maxActive: LOW_TIER ? 2 : 4, attachR: 32, releaseR: 40 });
  interiors.props = props;
  buildings.group.add(interiors.group);
  const fauna = new FaunaLayer(terrain, { mobile: MOBILE, streets, renderer });
  scene.add(fauna.group);
  await fauna.loadIndex().catch(() => {});
  Object.assign(layers, { sites: overlays.layers.sites, route: overlays.layers.route, rings: overlays.layers.rings,
                          labels: overlays.layers.labels, villages: overlays.layers.villages, roads: [roads.group, streets.group, roadPlaces],
                          buildings: [buildings.group, props.group, marketStreets.group, riversideFronts.group, urbanBanks.group, streetDetails.group, photoSpots.group], boats: [props.boatGroup, waterLife.group], trees: [trees.group, grass.group, villageGardens.group], landmarks: lm,
                          boundaries: overlays.layers.boundaries, paddies: [paddies.group, rice3d.group], fauna: fauna.group });

  // ---------------------------------------------------------------- camera views
  const ex = meta.vert_exag;
  const V = (x, y, z) => new THREE.Vector3(x, y, z);
  const site = Object.fromEntries(sites.sites.map((s) => [s.id, s]));
  const lbl = Object.fromEntries(labels.map((l) => [l.text, l]));
  const story = sites.sites.filter((s) => ['real', 'embellished', 'fictional'].includes(s.match));
  const mx = story.reduce((a, s) => a + s.x, 0) / story.length, my = story.reduce((a, s) => a + s.y, 0) / story.length;
  const near = (x, y, z, dx, dh, dy) => ({ target: V(x, z * ex, -y), pos: V(x + dx, z * ex + dh, -(y + dy)) });
  const views = {
    overview: { target: V(0, 0, 2000), pos: V(14000, 78000, 92000) },
    baynui: { target: V(-26500, 300, -3500), pos: V(-6000, 14000, 30000) },
    sites: { target: V(mx - 1500, 0, -(my + 1500)), pos: V(mx + 13000, 15000, -(my - 24000)) },
    tapa: near(site.B.x, site.B.y, site.B.z, 2200, 1100, -2600),
    nuiket: { pos: V(site.C.x - 250, site.C.z * ex + 60, -(site.C.y + 250)), target: V(site.F.x, 25 * ex, -site.F.y) },
    paddies: { target: V(-26000, 9, 4400), pos: V(-25300, 360, 5050) },
    river: { target: V(-3417, 0, -14963), pos: V(-217, 1100, -11163) },
    chaudoc: near(lbl['Châu Đốc'].x, lbl['Châu Đốc'].y, lbl['Châu Đốc'].z, 1500, 650, -1700),
    longxuyen: near(lbl['Long Xuyên'].x, lbl['Long Xuyên'].y, lbl['Long Xuyên'].z, 1700, 750, -1900),
  };
  // landmarks of Long Xuyên (positions as web/data/props.json: scene x, scene z)
  const at = (x, z, dx, dh, dz, lift = 8) => { const g = terrain.heightAt(x, -z) * ex; return { target: V(x, g + lift, z), pos: V(x + dx, g + dh, z + dz) }; };
  views.lxCathedral = at(28946, 20810, 70, 60, 95, 14);
  views.agu = at(28032, 21988, 420, 260, 380, 10);
  // Enterable An Giang house interior views (resolved live from loaded real footprints so they stay aligned after any data rebuild)
  const intView = (hx, hyN, theta, zCam, hCam, zTgt, hTgt, pinType) => {
    interiors.pinHouse(hx, hyN, pinType);
    const g = terrain.heightAt(hx, hyN) * ex, c = Math.cos(theta), s = Math.sin(theta);
    return {
      pos: V(hx + c * zCam, g + hCam, -hyN - s * zCam),
      target: V(hx + c * zTgt, g + hTgt, -hyN - s * zTgt),
      eyeLevel: true, closeUp: true, eyeHeight: hCam, fov: 58, interior: true,
    };
  };
  views['interior-lx-shophouse'] = interiors.buildPostcardView(28371.7, -19848.4, 0, 'interior-shophouse', [4.2, 5.8], [10.0, 15.0], [6.0, 8.6], 0.42, 1.65, -0.20, 1.45, intView(28311.5, -19993.0, 0.6627, 5.4, 1.65, -2.2, 1.45, 'interior-shophouse'));
  views['interior-lx-bedroom']   = interiors.buildPostcardView(28371.7, -19848.4, 0, 'interior-shophouse', [4.2, 5.8], [10.0, 15.0], [6.0, 8.6], 0.50, 4.95,  0.04, 4.45, intView(28311.5, -19993.0, 0.6627, 6.7, 4.95,  0.5, 4.45, 'interior-shophouse'));
  views['interior-rural-house']  = interiors.buildPostcardView(23472.8, -13960.7, 2, 'interior-rural-3gian', [6.5, 11.0], [8.5, 13.5], [2.4, 4.5], 0.38, 1.85, -0.22, 1.55, intView(23382.5, -13953.5, 1.2272, 4.6, 1.85, -2.0, 1.55, 'interior-rural-3gian'));
  views['interior-canal-stilt']  = interiors.buildPostcardView(-5885.0,  15437.1, 4, 'interior-canal-stilt', [4.8, 8.5], [8.5, 14.5], [2.0, 4.2], 0.40, 3.40, -0.22, 3.05, intView(-5775.5,  15600.5, 2.2580, 5.1, 3.40, -2.2, 3.05, 'interior-canal-stilt'));
  views['interior-khmer-house']  = interiors.buildPostcardView(-18920.0, -16420.0, 5, 'interior-khmer', [5.0, 8.8], [8.0, 14.5], [2.0, 4.2], 0.42, 3.85, -0.20, 3.30, intView(-19147.5, -16261.5, 1.6690, 3.6, 3.85, -1.8, 3.30, 'interior-khmer'));
  views['interior-cd-cafe']      = interiors.buildPostcardView(-6372.0,  15432.5, 0, 'interior-market-cafe', [4.5, 6.8], [8.5, 14.5], [6.0, 11.5], 0.42, 1.65, -0.22, 1.35, intView(-6372.0,  15432.5, 1.5708, 4.3, 1.65, -2.2, 1.35, 'interior-market-cafe'));
  // Tourist postcard poses use the source Blender entrance basis (X right, Y back, Z up).
  for (const L of heroData.heroes) if (L.asset?.tourist && L.postcard) {
    const g = (L.groundLevel ?? terrain.heightAt(L.x, L.y)) * ex, t = L.front;
    const p = ([x, y, h]) => V(L.x - x * Math.sin(t) - y * Math.cos(t), g + h,
                              -L.y - x * Math.cos(t) + y * Math.sin(t));
    views[L.model] = { pos: p(L.postcard.pos), target: p(L.postcard.target), eyeLevel: !!L.postcard.eyeLevel, eyeHeight: L.postcard.eyeHeight, closeUp: !!L.postcard.closeUp, fov: L.postcard.fov };
    for (const v of L.postcards || []) views[v.id] = { pos: p(v.pos), target: p(v.target), eyeLevel: !!v.eyeLevel, eyeHeight: v.eyeHeight, closeUp: !!v.closeUp, fov: v.fov };
  }
  if (fauna.pilot) views.faunaPilot = at(fauna.pilot.x, -fauna.pilot.north, 21, 12, 26, .6);
  const photoSpotPlaces = photoSpots.registerAll(views, ui);
  // hand-placed trees (Codex: Long Xuyên medians, canal banks and courtyards)
  const placedTrees = new THREE.Group();
  scene.add(placedTrees);
  layers.trees = [].concat(layers.trees, placedTrees);
  getJSON('long-xuyen-greenery.json').then((d) => placedTrees.add(trees.placed(d.trees || []))).catch(() => {});
  getJSON('tourist-greenery.json').then(d => {
    trees.setExclusions((d.places || []).flatMap(site => site.treeExclusions || []));
    const batches = new Map();
    for (const site of d.places || []) {
      const id = site.renderGroup || site.id;
      if (!batches.has(id)) batches.set(id, []);
      batches.get(id).push(...(site.trees || []));
    }
    for (const [id, list] of batches) {
      const group = trees.placed(list); group.name = `tourist-greenery:${id}`;
      placedTrees.add(group);
    }
  }).catch(() => {});
  if (trasu) {
    Object.assign(views, trasu.views);
    layers.trasu = trasu.group;
    layers.trees = [trees.group, trasu.treeGroup, placedTrees, grass.group, villageGardens.group];
    layers.boats = [props.boatGroup, trasu.boatGroup];
    layers.landmarks = [lm, trasu.boardwalk];
  }
  ui.build({ views, sites: sites.sites, layers: Object.keys(layers) });
  // study mode hides the novel's layers; novel mode restores them to their switches
  function applyMode() {
    for (const l of NOVEL_LAYERS) if (layers[l]) for (const o of [].concat(layers[l])) o.visible = ui.mode === 'novel' && ui.layerState[l];
  }
  applyMode();

  let flight = null, postcardEye = null;
  // tall (portrait) screens need to stand further back to fit the same area
  const fit = (v) => {
    const aspect = camera.aspect > 0 && Number.isFinite(camera.aspect) ? camera.aspect : 16 / 9;   // (0 x 0 view while loading)
    const k = v.eyeHeight ? 1 : Math.max(1, 1.25 / aspect) ** 0.8;
    return { target: v.target, pos: v.target.clone().add(v.pos.clone().sub(v.target).multiplyScalar(k)) };
  };
  function flyTo(v, ms = 1800) {
    camera.fov = v.fov || 42; camera.updateProjectionMatrix();
    postcardEye = v.eyeLevel ? { x: v.pos.x, z: v.pos.z, closeUp: !!v.closeUp, height: v.eyeHeight || 1.65 } : null;
    if (v.eyeHeight) { v = { ...v, pos: v.pos.clone() }; v.pos.y = terrain.heightAt(v.pos.x, -v.pos.z) * meta.vert_exag + v.eyeHeight; }
    v = fit(v);
    // (a camera left at NaN, e.g. a view clicked while the page was still loading, would make the whole flight NaN)
    const ok = (p) => Number.isFinite(p.x + p.y + p.z);
    flight = { t0: performance.now(), ms, p0: ok(camera.position) ? camera.position.clone() : v.pos.clone(),
               t0v: ok(controls.target) ? controls.target.clone() : v.target.clone(), p1: v.pos.clone(), t1: v.target.clone() };
    // Prefetch destination landmarks, place layers, boats, near houses, 10 m terrain detail & grass bitmaps ahead of arrival.
    props.prefetch(v.pos, 3);
    photoSpots.prefetch(v.pos);
    buildings.prefetch(v.pos);
    if (v.interior) {
      if (!interiors.ready) interiors.load(2);
      interiors.lastScanPos.set(Infinity, Infinity, Infinity);
    }
    terrain.prefetch(v.pos);
    grass.prefetch(v.pos);
    // Start Trà Sư forest generation as soon as a flight targets near it so the canopy is ready before arrival.
    if (trasu && !trasu.built) {
      const tx = trasu.group.position.x, tz = trasu.group.position.z;
      if (Math.hypot(v.target.x - tx, v.target.z - tz) < 8500 || Math.hypot(v.pos.x - tx, v.pos.z - tz) < 8500) trasu.preload();
    }
  }
  function openSite(s, fly) {
    ui.showSite(s);
    history.replaceState(null, '', '#site=' + encodeURIComponent(s.id));
    if (fly) flyTo(s.id === 'D' && trasu ? views.trasu : near(s.x, s.y, s.z, 1600, 1400, -2400));
  }

  // ---------------------------------------------------------------- picking (landmarks, site dots)
  const ray = new THREE.Raycaster();
  const ndc = new THREE.Vector2();
  let down = null;
  renderer.domElement.addEventListener('pointerdown', (e) => { down = [e.clientX, e.clientY]; flight = null; });
  renderer.domElement.addEventListener('pointerup', (e) => {
    if (!down || Math.hypot(e.clientX - down[0], e.clientY - down[1]) > 5) return;
    const r = renderer.domElement.getBoundingClientRect();
    ndc.set(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
    ray.setFromCamera(ndc, camera);
    const hit = ray.intersectObjects(lm.visible ? lm.children : [], false)[0];
    if (hit && hit.instanceId !== undefined) ui.showLandmark(hit.object.userData.items[hit.instanceId]);
  });

  // size from the container (the window can report 0x0 while a tab/pane is hidden; no resize event follows)
  const resize = () => {
    const w = container.clientWidth, h = container.clientHeight;
    if (!w || !h) return;
    camera.aspect = w / h;
    // desktop: centre the picture in the space right of the sidebar (316 px)
    if (w > 760) camera.setViewOffset(w, h, -158, 0, w, h); else camera.clearViewOffset();
    camera.updateProjectionMatrix();
    renderer.setSize(w, h);
    pipeline.setSize(w, h);
    labelRenderer.setSize(w, h);
    overlays.setResolution(w, h);
    roads.setResolution(w, h);
  };
  new ResizeObserver(resize).observe(container);
  resize();

  // ---------------------------------------------------------------- start
  const startSite = new URLSearchParams(location.hash.slice(1)).get('site') || '';
  const start = fit(views.overview);
  camera.position.copy(start.pos);
  controls.target.copy(start.target);
  if (site[startSite]) { ui.setMode('novel'); openSite(site[startSite], true); }   // shared story links open in novel mode
  await pipeline.setMode(quality);
  ui.quality = quality;
  ui.render();
  const placesUX = new PlacesUX({ ui, camera, controls, terrain, meta, views, labels, villages: villageLabels, landmarks, heroes: heroData.heroes, sites: sites.sites, extraPlaces: photoSpotPlaces, flyTo, cancelFlight: () => { flight = null; } });
  // Pre-build initial overview terrain, upload overview textures in slices, and compile ONLY lightweight overview shaders
  // before hiding the loading screen (~4 s boot + no Frame-1 freeze). The full terrain shader + deferred/shadow shaders
  // compile asynchronously in the background via KHR_parallel_shader_compile (zero long tasks) and swap in seamlessly.
  controls.update();
  setWarmContext(renderer, scene, camera, () => !!pipeline.composer, sun.shadow.camera);
  // Start full terrain shader on ANGLE's background thread early (independent: true so it never blocks boot or compileChain)
  const fullTerrainPromise = terrain.warmFullShader();
  await terrain.prebuild(camera);
  {
    let t0 = performance.now();
    for (const kind of texKinds) for (let gy = 0; gy < ngy; gy++) for (let gx = 0; gx < ngx; gx++) {
      const tex = textures[kind][gy][gx];
      if (tex) renderer.initTexture(tex);
      if (performance.now() - t0 > 12) { await new Promise((r) => setTimeout(r, 0)); t0 = performance.now(); }
    }
  }
  shadows.assign(scene);
  await warm(scene, { depth: false, onlyVisible: true });
  // One hidden warm-up render initializes post-processing/AO/shadow targets before the loading screen clears
  if (shadows.enabled) sun.shadow.needsUpdate = true;
  sky.position.copy(camera.position);
  sky.material.uniforms.uCam.value.copy(camera.position);
  GLOBALS.uViewPos.value.copy(camera.position);
  pipeline.render();
  await new Promise((r) => requestAnimationFrame(r));
  ui.loading('ready', 1);
  setBackgroundFetchesEnabled(true);
  // Pre-upload tree atlas + near-house photo/sign textures 1/frame during overview so the first close-up flight has 0 upload burst.
  queueTextureUploads([trees.matNear?.map, ...buildings.nearTextures].filter(Boolean), 2);
  // Start close-up background loaders (all route through priority-0 fetchBuffer / queueCpuJob / queueTextureUploads so active flights jump ahead).
  if (!MOBILE) loadGround().catch((e) => console.warn('Ground photos unavailable:', e.message));
  roadFurniture.load().catch(e => console.warn('Places assets unavailable:', e.message));
  canalAccess.load().catch(e => console.warn('Places assets unavailable:', e.message));
  mekongPlaces.load().then(() => {
    for (const p of mekongPlaces.bridgeData?.placements || []) {
      if (/^(cầu|bridge)\s/i.test(p.name || '')) {
        placesUX._addItem({ name: p.name, x: p.x, n: p.north, distance: Math.min(4000, Math.max(140, p.length * .85)), type: 'landmark' });
      }
    }
  }).catch(e => console.warn('Places assets unavailable:', e.message));
  yards.load().catch(e => console.warn('Yards unavailable:', e.message));
  fauna.load().catch(e => { fauna.dispose(); console.warn('Fauna unavailable:', e.message); });
  // Wait for fullTerrainPromise FIRST so ANGLE compiles the full terrain shader uncontested during overview
  // (never leaving nui-cam on patchBootTerrain), then warm close-up layers & load interiors.
  (async () => {
    await fullTerrainPromise;
    villageGardens.load(1).catch(e => console.warn('Village gardens unavailable:', e.message));
    marketStreets.load(1).catch(e => console.warn('Market streets unavailable:', e.message));
    riversideFronts.load(2).catch(e => console.warn('Riverside fronts unavailable:', e.message));
    urbanBanks.load(2).catch(e => console.warn('Urban banks unavailable:', e.message));
    streetDetails.load(1).catch(e => console.warn('Street details unavailable:', e.message));
    rice3d.load(1).catch(e => console.warn('Rice 3D unavailable:', e.message));
    if (buildingKit.ready) await warmBuildingKit(buildingKit);
    await warm(scene, { batchSize: 1, priority: 1 });
    await warmCatalog({ terrain, trees, buildings, roads3d, streets, paddies });
    interiors.load(0).catch(e => console.warn('Interiors unavailable:', e.message));
  })();
  const readyAt = performance.now();
  trackReady(MOBILE, readyAt);
  renderer.domElement.addEventListener('webglcontextlost', () => trackOnce('error-webgl'));
  // analytics: parts of the province looked at closely (towns, cities, peaks, Trà Sư), street level, smoothness
  const slug = (t) => t.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[đĐ]/g, 'd').toLowerCase()
    .replace(/ \d+ m$/, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  const areas = labels.filter((l) => ['city', 'town', 'peak'].includes(l.kind))
    .map((l) => ({ id: slug(l.text), x: l.x, z: -l.y, r: l.kind === 'city' ? 3500 : l.kind === 'peak' ? 1500 : 1800, dwell: 0 }));
  if (trasu) areas.push({ id: 'tra-su', x: trasu.group.position.x, z: trasu.group.position.z, r: 2500, dwell: 0 });
  let visitClock = performance.now(), streetDwell = 0, fpsFrames = 0, fpsStart = 0;
  const watchVisit = (now) => {
    const dt = Math.min((now - visitClock) / 1000, 0.5);
    visitClock = now;
    const t = controls.target, close = camera.position.distanceTo(t) < 3000;
    for (const a of areas) {
      if (close && Math.hypot(t.x - a.x, t.z - a.z) < a.r) { a.dwell += dt; if (a.dwell > 8) trackOnce(`area-${a.id}`); }
    }
    const above = camera.position.y - terrain.heightAt(camera.position.x, -camera.position.z) * ex;
    streetDwell = above < 25 ? streetDwell + dt : 0;
    if (streetDwell > 5) trackOnce('explore-street');
    // smoothness: average over 30 s of continuous use, starting 20 s after the map is ready (once per visit);
    // a pause (hidden tab, a long stall) starts the measurement again
    if (fpsFrames >= 0 && dt >= 0.5) { fpsStart = 0; fpsFrames = 0; }
    if (!fpsStart && fpsFrames >= 0 && now > readyAt + 20000) fpsStart = now;
    if (fpsStart && fpsFrames >= 0) {
      fpsFrames++;
      if (now - fpsStart > 30000) { trackFps(fpsFrames * 1000 / (now - fpsStart), pipeline.mode); fpsFrames = -1; }
    }
  };
  // left out of the water reflection: the sky (the shader reflects it), flat lines/labels, detailed hero models
  REFLECT_ALWAYS.add('bung-lake-life');   // (models inside props that still mirror in the water: Búng Bình Thiên rafts, poles, boats)
  REFLECT_ALWAYS.add('da-phuoc-stilt-houses');   // (Đa Phước's Cham stilt houses on the river bank)
  REFLECT_ALWAYS.add('bung-cham-village');   // (Búng Bình Thiên's Cham stilt houses, landings and moored boats)
  for (const n of ['mosque-mubarak', 'temples-kit-mosques', 'temples-kit-churches', 'temples-kit-caodai']) REFLECT_ALWAYS.add(n);   // (riverside mosques, churches, Cao Đài)
  REFLECT_ALWAYS.add('river-lang-be-chau-doc');   // (Châu Đốc's raft village, boats and ferries)
  for (const n of ['river-cho-noi-long-xuyen', 'river-ton-duc-thang']) REFLECT_ALWAYS.add(n);   // (Long Xuyên floating market boats; Tôn Đức Thắng landing)
  REFLECT_ALWAYS.add('final-tra-su');   // (Trà Sư's tower, piers, boats and huts over the wetland water)
  REFLECT_ALWAYS.add('final-tuc-dup');   // (Tức Dụp's memorial, monument and pond)
  REFLECT_ALWAYS.add('final-nui-sap');   // (Núi Sập's statue, bridges and Zen hall over the quarry lakes)
  REFLECT_ALWAYS.add('final-soai-so');   // (Soài So's dam, palms and Cô Tô over the reservoir)
  const reflSkip = [sky, ...['roads', 'boundaries', 'route', 'rings', 'sites', 'landmarks', 'props',
    'streets', 'road-places', 'grass', 'yards', 'village-gardens', 'market-streets', 'street-details', 'rice-3d', 'interiors', 'fauna']
    .map((n) => scene.getObjectByName(n)).filter(Boolean)];
  window.__cl = { scene, sky, renderer, camera, controls, terrain, trees, buildings, buildingKit, interiors, villageGardens, marketStreets, riversideFronts, urbanBanks, streetDetails, rice3d, photoSpots, occlusion, roads, roads3d, props, paddies, grass, waterLife, yards, fauna, surface, trasu, views, flyTo, shared, pipeline, shadows, sun, reflection, weather, deviceTier: TIER };  // debugging handle

  // Optional local QA counter; absent from the normal map UI.
  const stats = new URLSearchParams(location.search).get('stats') === '1' ? document.createElement('output') : null;
  let statStart = performance.now(), statFrames = 0, sceneTriangles = 0;
  // Read the main scene's count before fullscreen post passes reset renderer.info.
  if (stats) scene.onAfterRender = (r, _scene, view) => {
    if (view === camera) sceneTriangles = Math.max(sceneTriangles, r.info.render.triangles);
  };
  if (stats) {
    stats.id = 'perfStats';
    Object.assign(stats.style, { position: 'absolute', right: '12px', bottom: '38px', padding: '8px', color: '#fff',
                                background: '#182820dd', font: '12px monospace', pointerEvents: 'none' });
    container.append(stats);
  }

  const forestHaze = new THREE.Color(.36, .44, .30);
  let faunaLast = performance.now(), weatherLast = faunaLast, frameIdx = 0;
  const prevCamPos = camera.position.clone(), reflFwd = new THREE.Vector3();
  const hasWaterNearby = (px, pyN, tx, tyN) => {
    // Always reflect near mapped tourist lakes (Tà Pạ quarry pools, Núi Cấm Thủy Liêm, Núi Sập, Búng Bình Thiên, etc.)
    const lakes = terrain.lakes;
    if (lakes?.length) {
      const pad = 650;
      for (let i = 0; i < lakes.length; i++) {
        const b = lakes[i].box;
        if ((px >= b[0] - pad && px <= b[2] + pad && pyN >= b[1] - pad && pyN <= b[3] + pad)
            || (tx >= b[0] - pad && tx <= b[2] + pad && tyN >= b[1] - pad && tyN <= b[3] + pad)) return true;
      }
    }
    // Always reflect near REFLECT_ALWAYS place heroes (riverside pagodas/mosques, ponds, quarry lakes, dams)
    if (REFLECT_ALWAYS.size && heroData?.heroes?.length) {
      const r2 = 650 * 650;
      for (let i = 0; i < heroData.heroes.length; i++) {
        const it = heroData.heroes[i];
        if (!REFLECT_ALWAYS.has(it.model)) continue;
        const dx1 = px - it.x, dy1 = pyN - it.y, dx2 = tx - it.x, dy2 = tyN - it.y;
        if (dx1 * dx1 + dy1 * dy1 < r2 || dx2 * dx2 + dy2 * dy2 < r2) return true;
      }
    }
      if (photoSpots.hasWaterNear(px, pyN, tx, tyN)) return true;
      if (!surface) return false;
    if (surface.waterAt(px, pyN) > 0.05 || surface.waterAt(tx, tyN) > 0.05) return true;
    camera.getWorldDirection(reflFwd);
    const fx = reflFwd.x, fyN = -reflFwd.z, fl = Math.hypot(fx, fyN) || 1;
    const ux = fx / fl, uy = fyN / fl, rx = -uy, ry = ux;
    for (const d of [45, 110, 220, 380]) {
      if (surface.waterAt(px + ux * d, pyN + uy * d) > 0.05) return true;
      if (surface.waterAt(px + ux * d + rx * d * 0.45, pyN + uy * d + ry * d * 0.45) > 0.05) return true;
      if (surface.waterAt(px + ux * d - rx * d * 0.45, pyN + uy * d - ry * d * 0.45) > 0.05) return true;
    }
    return false;
  };
  const ease = (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
  renderer.setAnimationLoop((now) => {
    frameIdx++;
    if (stats) sceneTriangles = 0;
    shared.uTime.value = now / 1000;
    const isFlying = !!flight;
    setWarmFlying(isFlying);
    if (flight) {
      const k = Math.min((now - flight.t0) / flight.ms, 1), e = ease(k);
      camera.position.lerpVectors(flight.p0, flight.p1, e);
      controls.target.lerpVectors(flight.t0v, flight.t1, e);
      if (k >= 1) flight = null;
    }
    const inWetland = wetland && wetland.floodAt(camera.position.x, -camera.position.z) > .8;
    const eyePostcard = postcardEye && Math.hypot(camera.position.x - postcardEye.x, camera.position.z - postcardEye.z) < 150;
    const nearInt = interiors.isNearInterior(camera.position);
    controls.maxPolarAngle = (eyePostcard && postcardEye.closeUp) || nearInt ? 1.85 : 1.54;
    controls.minDistance = (eyePostcard && postcardEye.closeUp) || nearInt ? 1.2 : inWetland ? 18 : 25;
    controls.update();
    // a hidden pane (0 x 0 view) can leave the camera at NaN: put it back on the overview
    if (!Number.isFinite(camera.position.x + camera.position.y + camera.position.z)) {
      const o = fit(views.overview);
      camera.position.copy(o.pos);
      controls.target.copy(o.target);
    }
    const camSpeed = camera.position.distanceTo(prevCamPos);
    prevCamPos.copy(camera.position);
    const fastFly = isFlying && camSpeed > 150;
    sky.position.copy(camera.position);
    sky.material.uniforms.uCam.value.copy(camera.position);
    GLOBALS.uViewPos.value.copy(camera.position);
    GLOBALS.uCloudTime.value = now / 1000;
    const underCanopy = wetland && camera.position.y < wetland.level + 80 && wetland.floodAt(camera.position.x, -camera.position.z) > .8;
    pipeline.limitPixelRatio(underCanopy ? 1 : null);
    // haze colour (warm towards the sun, blue away) is per pixel: render/atmosphere.js installAerialHaze
    scene.fog.color.copy(underCanopy ? forestHaze : HORIZON);
    scene.fog.density = underCanopy ? 0.0035 : HAZE;
    weather.update((now - weatherLast) / 1000, camera); weatherLast = now;   // clouds, rain, wet ground, light (after the fog)
    // stay above the ground (compute ground height under camera once per frame)
    const camGround = terrain.heightAt(camera.position.x, -camera.position.z) * ex;
    const g = camGround + (inWetland ? 2.4 : eyePostcard ? postcardEye.height : nearInt ? 1.2 : 8);
    const nearPlane = (eyePostcard && postcardEye.closeUp) || nearInt ? .15 : inWetland ? .35 : 5;
    if (camera.near !== nearPlane) { camera.near = nearPlane; camera.updateProjectionMatrix(); }
    if (camera.position.y < g) camera.position.y = g;
    // Advance frame-paced GLB parsing & texture uploads (never stack uploads on reflection or shadow frames while flying).
    const isReflFrame = isFlying && frameIdx % 4 === 0;
    const isFreeFrame = !isFlying || frameIdx % 4 === 2;
    tickPrepare({ isFlying, budgetMs: isFlying ? 3.0 : 4.5, maxTextures: isFreeFrame ? 1 : 0, maxCpu: isReflFrame ? 0 : 4, fromLoop: true });
    if (!isFlying && camSpeed < 1 && frameIdx % 90 === 0 && isPrepareIdle()) props.prefetchNearby(camera.position);
    terrain.lodBias = underCanopy ? Math.max(1, QUALITY.lodBias) : QUALITY.lodBias;
    terrain.update(camera, fastFly);
    const deferHeavy = fastFly || (isFlying && frameIdx % 3 === 0);
    if (!deferHeavy) {
      paddies.update(camera);
      grass.update(camera);
    }
    if (trasu) trasu.update(camera);
    trees.update(camera, fastFly);
    if (LOW_TIER && placedTrees.visible && placedTrees.children.length) {
      const cp = camera.position, lim = QUALITY.treeDist + 200;
      for (let i = 0; i < placedTrees.children.length; i++) {
        const g = placedTrees.children[i], sp = g.userData.cullSphere;
        if (sp) g.visible = cp.distanceTo(sp.center) - sp.radius < lim;
      }
    }
    buildings.update(camera, fastFly);
    interiors.update(camera, GLOBALS.uSunDir.value, fastFly);
    roads.update(camera);
    if (!fastFly) roads3d.update(camera);
    props.update(camera, fastFly);
    if (!deferHeavy) {
      waterLife.update(camera);
      yards.update(camera);
      villageGardens.update(camera, fastFly);
      marketStreets.update(camera, fastFly);
      riversideFronts.update(camera, fastFly);
      urbanBanks.update(camera, fastFly);
      streetDetails.update(camera, fastFly);
      rice3d.update(camera, fastFly);
      photoSpots.update(camera, fastFly);
      if (!LOW_TIER || frameIdx % 2 === 0) {
        fauna.update(camera, (now - faunaLast) / 1000);
        faunaLast = now;
      }
    } else {
      faunaLast = now;
    }
    if (QUALITY.labelEvery <= 1 || frameIdx % QUALITY.labelEvery === 0 || camSpeed < 0.05) {
      overlays.update(camera, underCanopy, camera.position.y - camGround);
    }
    shadows.update(camera, controls.target, scene, isFlying, frameIdx);
    // Trà Sư: the flooded forest's water mirrors the trunks and boats, also under the canopy
    const overWetland = wetland && wetland.floodAt(controls.target.x, -controls.target.z) > .5 && camera.position.y < wetland.level + 400;
    const camAlt = camera.position.y - camGround;
    if (overWetland) reflection.update(camera, wetland.level + .025, reflSkip, isFlying, frameIdx);
    else if (!underCanopy && surface && (camAlt > 140 || hasWaterNearby(camera.position.x, -camera.position.z, controls.target.x, -controls.target.z))) {
      reflection.update(camera, surface.waterHeight(controls.target.x, -controls.target.z), reflSkip, isFlying, frameIdx);
    } else GLOBALS.uRefl.value.x = 0;
    occlusion.apply();
    pipeline.render();
    occlusion.query();
    if (QUALITY.labelEvery <= 1 || frameIdx % QUALITY.labelEvery === 0 || camSpeed < 0.05) {
      labelRenderer.render(scene, camera);
    }
    watchVisit(now);
    if (stats && ++statFrames && now - statStart >= 2000) {
      const fps = statFrames * 1000 / (now - statStart);
      stats.textContent = `${fps.toFixed(1)} fps · ${sceneTriangles.toLocaleString()} triangles · ${renderer.info.memory.textures} textures · ${(photoInventory.mipBytes / 1048576).toFixed(1)} MiB photo · ${buildings.rejectedWater} water conflicts hidden`;
      stats.dataset.fps = fps.toFixed(1);
      stats.dataset.triangles = sceneTriangles;
      stats.dataset.textures = renderer.info.memory.textures;
      stats.dataset.photoMiB = (photoInventory.mipBytes / 1048576).toFixed(1);
      stats.dataset.photoImages = photoInventory.images;
      stats.dataset.quality = pipeline.mode;
      stats.dataset.view = camera.position.toArray().map(n => n.toFixed(2)).join(',');
      stats.dataset.detailInstances = trasu?.nearMeshes?.reduce((n,m) => n + m.count,0) || 0;
      stats.dataset.rejected = buildings.rejectedWater;
      stats.dataset.paddyTiles = paddies.tiles.size;
      stats.dataset.trasuTrees = trasu?.records?.length || 0;
      stats.dataset.pixelRatio = renderer.getPixelRatio();
      statStart = now; statFrames = 0;
    }
  });
}

main().catch((err) => {
  console.error(err);
  document.getElementById('loadingText').textContent = 'Không tải được bản đồ / Failed to load: ' + err.message;
});
