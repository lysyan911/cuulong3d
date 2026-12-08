// Round 4 Photo Spots layer: photo-matched details, upgraded landmarks, and newly built famous An Giang photo spots.
// Each spot lazy-loads its GLB(s) only when the camera is nearby (0 draw calls at overview / other towns),
// applies patchCloudShadow + sun shadows, places optional local trees via TreeLayer, and registers VI + EN postcard views.
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';
import { cloudUniforms, patchCloudShadow } from './render/atmosphere.js';
import { warm, applyShadowFlags } from './render/warmup.js';
import { queueTextureUploads, collectTextures, queueCpuJob, fetchBuffer } from './render/prepare.js';

function weathered(mat) {
  if (mat.isMeshStandardMaterial && mat.onBeforeCompile === THREE.Material.prototype.onBeforeCompile) {
    mat.onBeforeCompile = (sh) => patchCloudShadow(sh, cloudUniforms());
    mat.customProgramCacheKey = () => 'cuulong-cloud-std-v1';
  }
  return mat;
}

// Photo spots registry — populated spot by spot as each photo-match pass is researched, built, and verified.
export const PHOTO_SPOTS = [
  {
    id: 'tra-su-core',
    x: -12732.6,
    yN: 1623.3,
    radius: 1500,
    maxAlt: 900,
    reflect: true,
    glb: 'models/photo-spots/tra-su-core.glb',
    ground: 'water',
    level: 1.025,
    postcards: [
      {
        id: 'ps-tra-su-bamboo',
        vi: 'Trà Sư – Cầu tre vạn bước',
        en: 'Tra Su – Ten-Thousand-Step Bamboo Bridge',
        pos: [-12646.0, 2.65, -1578.8],
        target: [-12649.8, 2.45, -1604.0],
        waterLevel: 1.025,
        fov: 50,
        eyeLevel: true,
        eyeHeight: 2.65,
        closeUp: true,
      },
      {
        id: 'ps-tra-su-tower-pan',
        vi: 'Trà Sư – Toàn cảnh từ Lầu vọng cảnh',
        en: 'Tra Su – Observation Tower Panorama',
        pos: [-12726.0, 21.4, -1616.5],
        target: [-12665.0, 2.2, -1568.0],
        waterLevel: 1.025,
        fov: 50,
        eyeLevel: true,
        eyeHeight: 21.4,
        closeUp: false,
      },
    ],
  },
  {
    id: 'tra-su-sw',
    x: -14088.0,
    yN: 340.0,
    radius: 1400,
    maxAlt: 900,
    reflect: true,
    glb: 'models/photo-spots/tra-su-sw.glb',
    ground: 'water',
    level: 1.025,
    postcards: [
      {
        id: 'ps-tra-su-landing',
        vi: 'Trà Sư – Bến tàu & Thành phố Bồ Câu',
        en: 'Tra Su – Boat Landing & Pigeon City',
        pos: [-14056.0, 4.2, -280.0],
        target: [-14088.0, 2.0, -356.0],
        waterLevel: 1.025,
        fov: 50,
        eyeLevel: true,
        eyeHeight: 4.2,
        closeUp: false,
      },
      {
        id: 'ps-tra-su-caukieu',
        vi: 'Trà Sư – Cầu Kiều & Cổng chào',
        en: 'Tra Su – Cau Kieu Bridge & Welcome Gate',
        pos: [-14140.0, 5.2, -304.0],
        target: [-14164.0, 2.8, -332.0],
        waterLevel: 1.025,
        fov: 50,
        eyeLevel: true,
        eyeHeight: 5.2,
        closeUp: false,
      },
    ],
  },
  {
    id: 'ta-pa-lake-ps',
    x: -20433.2,
    yN: -17321.6,
    radius: 1600,
    maxAlt: 1000,
    reflect: true,
    glb: 'models/photo-spots/ta-pa-lake-details.glb',
    ground: 'abs',
    level: 50.4,
    postcards: [
      {
        id: 'ps-ta-pa-monument',
        vi: 'Hồ Tà Pạ – Mỏm đá & Bia Hồ Tà Pạ',
        en: 'Ta Pa Lake – Granite Monument & Cliff Ledge',
        pos: [-20385.5, 53.8, 17316.0],
        target: [-20416.0, 51.3, 17325.0],
        fov: 52,
        closeUp: true,
      },
      {
        id: 'ps-ta-pa-drone',
        vi: 'Hồ Tà Pạ – Toàn cảnh từ trên cao',
        en: 'Ta Pa Quarry Lake – Aerial View',
        pos: [-20355.0, 92.0, 17345.0],
        target: [-20445.0, 50.4, 17315.0],
        fov: 48,
      },
    ],
  },
  {
    id: 'chua-ta-pa-ps',
    x: -19931.0,
    yN: -17135.0,
    radius: 1600,
    maxAlt: 1000,
    glb: 'models/photo-spots/chua-ta-pa-details.glb',
    ground: 'abs',
    level: 62.80,
    postcards: [
      {
        id: 'ps-chua-ta-pa-causeway',
        vi: 'Chùa Tà Pạ – Cầu đỏ & Tháp vàng Khmer',
        en: 'Ta Pa Pagoda – Red Causeway & Golden Stupas',
        pos: [-19986.5, 64.9, 17135.0],
        target: [-19931.0, 68.8, 17135.0],
        fov: 50,
        closeUp: true,
      },
    ],
  },
  {
    id: 'ta-pa-fields-ps',
    x: -20260.0,
    yN: -17860.0,
    radius: 1800,
    maxAlt: 1200,
    glb: 'models/photo-spots/ta-pa-twin-palm.glb',
    ground: 'terrain',
    trees: [
      // Classic Cánh đồng Tà Pạ horizon: dozens of thốt nốt palms (singles, pairs & clusters, 10–20 m) along paddy bunds framing Núi Tà Pạ
      { x: -20296, y: -17840, species: 'thotnot', height_m: 16.5 }, { x: -20302, y: -17838, species: 'thotnot', height_m: 14.2 },
      { x: -20320, y: -17890, species: 'thotnot', height_m: 15.5 }, { x: -20326, y: -17886, species: 'thotnot', height_m: 13.4 },
      { x: -20350, y: -17820, species: 'thotnot', height_m: 17.8 }, { x: -20358, y: -17824, species: 'thotnot', height_m: 15.0 },
      { x: -20210, y: -17810, species: 'thotnot', height_m: 16.0 }, { x: -20202, y: -17805, species: 'thotnot', height_m: 18.2 },
      { x: -20185, y: -17915, species: 'thotnot', height_m: 14.5 }, { x: -20385, y: -17950, species: 'thotnot', height_m: 15.0 },
      { x: -20290, y: -17775, species: 'thotnot', height_m: 13.8 }, { x: -20282, y: -17772, species: 'thotnot', height_m: 17.2 },
      { x: -20420, y: -17855, species: 'thotnot', height_m: 16.2 }, { x: -20160, y: -17760, species: 'thotnot', height_m: 14.8 },
      { x: -20245, y: -17755, species: 'thotnot', height_m: 18.5 }, { x: -20238, y: -17752, species: 'thotnot', height_m: 15.4 },
      { x: -20335, y: -17745, species: 'thotnot', height_m: 16.8 }, { x: -20378, y: -17765, species: 'thotnot', height_m: 19.0 },
      { x: -20384, y: -17762, species: 'thotnot', height_m: 16.0 }, { x: -20415, y: -17790, species: 'thotnot', height_m: 17.5 },
      { x: -20445, y: -17815, species: 'thotnot', height_m: 15.2 }, { x: -20462, y: -17770, species: 'thotnot', height_m: 18.0 },
      { x: -20265, y: -17700, species: 'thotnot', height_m: 19.2 }, { x: -20258, y: -17696, species: 'thotnot', height_m: 16.4 },
      { x: -20312, y: -17688, species: 'thotnot', height_m: 17.0 }, { x: -20356, y: -17695, species: 'thotnot', height_m: 18.4 },
      { x: -20364, y: -17690, species: 'thotnot', height_m: 14.6 }, { x: -20404, y: -17710, species: 'thotnot', height_m: 17.8 },
      { x: -20195, y: -17712, species: 'thotnot', height_m: 16.5 }, { x: -20155, y: -17718, species: 'thotnot', height_m: 18.8 },
      { x: -20148, y: -17714, species: 'thotnot', height_m: 15.6 }, { x: -20125, y: -17785, species: 'thotnot', height_m: 14.4 },
      { x: -20140, y: -17845, species: 'thotnot', height_m: 16.2 }, { x: -20132, y: -17848, species: 'thotnot', height_m: 13.8 },
      { x: -20285, y: -17935, species: 'thotnot', height_m: 15.0 }, { x: -20345, y: -17920, species: 'thotnot', height_m: 16.8 },
      { x: -20395, y: -17895, species: 'thotnot', height_m: 17.2 }, { x: -20438, y: -17898, species: 'thotnot', height_m: 15.8 },
      { x: -20232, y: -17645, species: 'thotnot', height_m: 18.6 }, { x: -20288, y: -17638, species: 'thotnot', height_m: 19.5 },
      { x: -20338, y: -17642, species: 'thotnot', height_m: 17.4 }, { x: -20390, y: -17652, species: 'thotnot', height_m: 16.8 },
      { x: -20432, y: -17668, species: 'thotnot', height_m: 18.2 }, { x: -20180, y: -17658, species: 'thotnot', height_m: 17.0 },
      { x: -20140, y: -17665, species: 'thotnot', height_m: 15.5 }, { x: -20252, y: -17605, species: 'thotnot', height_m: 19.0 },
      { x: -20318, y: -17602, species: 'thotnot', height_m: 18.0 }, { x: -20374, y: -17608, species: 'thotnot', height_m: 17.6 },
      { x: -20420, y: -17618, species: 'thotnot', height_m: 16.4 }, { x: -20208, y: -17612, species: 'thotnot', height_m: 18.4 },
      { x: -20305, y: -17805, species: 'thotnot', height_m: 12.2 }, { x: -20368, y: -17855, species: 'thotnot', height_m: 13.0 },
      { x: -20192, y: -17858, species: 'thotnot', height_m: 12.6 }, { x: -20275, y: -17812, species: 'thotnot', height_m: 11.4 },
    ],
    postcards: [
      {
        id: 'ps-ta-pa-fields',
        vi: 'Cánh đồng Tà Pạ – Hàng thốt nốt & Cây đôi',
        en: 'Ta Pa Rice Fields – Sugar Palms & Twin Palm',
        pos: [-20228.0, 2.4, 17892.0],
        target: [-20276.0, 11.0, 17790.0],
        groundRel: true,
        fov: 50,
        eyeLevel: true,
        eyeHeight: 2.4,
        closeUp: true,
      },
    ],
  },
  {
    id: 'nui-cam-maitreya-ps',
    x: -21054.13,
    yN: -7127.26,
    radius: 1800,
    maxAlt: 1400,
    glb: 'models/photo-spots/nui-cam-maitreya-details.glb',
    ground: 'abs',
    level: 525.59,
    rotY: -Math.PI * 0.25,
    trees: [
      // Lush park shrubs & ornamental trees framing the Maitreya terrace slopes
      { x: -21080, y: -7132, species: 'shrub', height_m: 3.5 }, { x: -21072, y: -7148, species: 'fruit', height_m: 7.5 },
      { x: -21056, y: -7162, species: 'shrub', height_m: 3.2 }, { x: -21036, y: -7166, species: 'fruit', height_m: 8.0 },
      { x: -21018, y: -7154, species: 'shrub', height_m: 3.8 }, { x: -21004, y: -7138, species: 'shade', height_m: 10.5 },
      { x: -21000, y: -7116, species: 'shrub', height_m: 3.6 }, { x: -21012, y: -7094, species: 'fruit', height_m: 8.5 },
      { x: -21088, y: -7112, species: 'shade', height_m: 11.0 }, { x: -21074, y: -7094, species: 'shrub', height_m: 4.0 },
      { x: -21048, y: -7150, species: 'shrub', height_m: 2.8 }, { x: -21024, y: -7144, species: 'shrub', height_m: 2.8 },
    ],
    postcards: [
      {
        id: 'ps-nui-cam-bridge',
        vi: 'Núi Cấm – Hồ Thủy Liêm, Cầu Đỏ & Phật Di Lặc',
        en: 'Cam Mountain – Thuy Liem Lake, Red Bridge & Maitreya',
        pos: [-21072.0, 517.8, 7428.0],
        target: [-21054.0, 524.0, 7240.0],
        fov: 50,
      },
      {
        id: 'ps-nui-cam-cablecar',
        vi: 'Núi Cấm – Cáp treo Thiên Cấm Sơn',
        en: 'Cam Mountain – Thien Cam Son Cable Car',
        pos: [-20390.0, 533.0, 7612.0],
        target: [-20270.0, 508.0, 7632.0],
        fov: 40,
      },
    ],
  },
  {
    id: 'nui-cam-vanlinh-ps',
    x: -21216.1,
    yN: -7381.0,
    radius: 1800,
    maxAlt: 1400,
    glb: 'models/photo-spots/nui-cam-vanlinh-details.glb',
    ground: 'abs',
    level: 520.85,
    rotY: Math.PI * 0.5,
    trees: [
      // Lush green hillside canopy framing the bare brown slope behind & left of Chùa Vạn Linh (clear of courtyard)
      { x: -21290, y: -7355, species: 'dau', height_m: 19 }, { x: -21305, y: -7385, species: 'forest', height_m: 16 },
      { x: -21285, y: -7415, species: 'dau', height_m: 18 }, { x: -21315, y: -7410, species: 'forest', height_m: 15 },
      { x: -21270, y: -7440, species: 'forest', height_m: 16 }, { x: -21295, y: -7450, species: 'dau', height_m: 19 },
      { x: -21245, y: -7455, species: 'forest', height_m: 15 }, { x: -21220, y: -7460, species: 'dau', height_m: 18 },
      { x: -21195, y: -7455, species: 'forest', height_m: 14 }, { x: -21170, y: -7445, species: 'forest', height_m: 15 },
      { x: -21325, y: -7360, species: 'dau', height_m: 20 }, { x: -21310, y: -7330, species: 'forest', height_m: 16 },
      { x: -21280, y: -7325, species: 'forest', height_m: 15 }, { x: -21255, y: -7315, species: 'dau', height_m: 18 },
      { x: -21230, y: -7310, species: 'forest', height_m: 14 }, { x: -21205, y: -7305, species: 'forest', height_m: 15 },
      { x: -21340, y: -7395, species: 'forest', height_m: 17 }, { x: -21335, y: -7435, species: 'dau', height_m: 19 },
      { x: -21315, y: -7465, species: 'forest', height_m: 16 }, { x: -21265, y: -7475, species: 'forest', height_m: 16 },
      { x: -21235, y: -7480, species: 'dau', height_m: 19 }, { x: -21205, y: -7480, species: 'forest', height_m: 15 },
      { x: -21180, y: -7470, species: 'forest', height_m: 14 }, { x: -21275, y: -7365, species: 'fruit', height_m: 11 },
      { x: -21272, y: -7395, species: 'fruit', height_m: 12 }, { x: -21265, y: -7422, species: 'fruit', height_m: 11 },
      { x: -21242, y: -7432, species: 'fruit', height_m: 10 }, { x: -21295, y: -7340, species: 'forest', height_m: 16 },
      { x: -21260, y: -7330, species: 'fruit', height_m: 12 }, { x: -21345, y: -7350, species: 'dau', height_m: 18 },
      { x: -21225, y: -7430, species: 'forest', height_m: 14 }, { x: -21200, y: -7435, species: 'fruit', height_m: 11 },
      { x: -21175, y: -7428, species: 'forest', height_m: 14 }, { x: -21152, y: -7435, species: 'dau', height_m: 17 },
      { x: -21250, y: -7445, species: 'forest', height_m: 15 }, { x: -21210, y: -7455, species: 'dau', height_m: 18 },
      { x: -21185, y: -7450, species: 'forest', height_m: 15 }, { x: -21160, y: -7455, species: 'fruit', height_m: 12 },
      { x: -21285, y: -7380, species: 'forest', height_m: 15 }, { x: -21295, y: -7410, species: 'dau', height_m: 18 },
      { x: -21275, y: -7445, species: 'dau', height_m: 19 }, { x: -21310, y: -7445, species: 'forest', height_m: 16 },
    ],
    postcards: [
      {
        id: 'ps-nui-cam-vanlinh',
        vi: 'Núi Cấm – Chùa Vạn Linh & Bảo tháp 9 tầng',
        en: 'Cam Mountain – Van Linh Pagoda & 9-Storey Tower',
        pos: [-21158.0, 568.0, 7458.0],
        target: [-21232.0, 540.0, 7380.0],
        fov: 46,
      },
    ],
  },
  {
    id: 'nui-sam-bachuaxu-ps',
    x: -10436.0,
    yN: 12350.7,
    radius: 1600,
    maxAlt: 1200,
    glb: 'models/photo-spots/nui-sam-bachuaxu-details.glb',
    ground: 'abs',
    level: 19.13,
    rotY: -2.175218 + Math.PI * 0.5,
    postcards: [
      {
        id: 'ps-ba-chua-xu-court',
        vi: 'Miếu Bà Chúa Xứ – Sân lễ, Đèn lồng & Mái ngói xanh',
        en: 'Ba Chua Xu Shrine – Courtyard, Lanterns & Emerald Roofs',
        pos: [-10457.5, 22.8, -12319.5],
        target: [-10424.0, 26.8, -12366.0],
        fov: 50,
        closeUp: true,
      },
      {
        id: 'ps-tay-an-front',
        vi: 'Chùa Tây An – Cổng Tam Quan & Tháp Ấn Độ',
        en: 'Tay An Pagoda – Front Gate & Onion Dome',
        pos: [-10296.7, 19.6, -12309.6],
        target: [-10320.8, 25.7, -12285.6],
        fov: 50,
        closeUp: true,
      },
    ],
  },
  {
    id: 'nui-sam-thoai-ps',
    x: -10501.1,
    yN: 12387.9,
    radius: 1600,
    maxAlt: 1200,
    glb: 'models/photo-spots/nui-sam-thoai-details.glb',
    ground: 'abs',
    level: 20.00,
    rotY: 0.98867 + Math.PI * 0.5,
    postcards: [
      {
        id: 'ps-thoai-ngoc-hau-front',
        vi: 'Lăng Thoại Ngọc Hầu – Cổng đá & Cờ hội',
        en: 'Thoai Ngoc Hau Tomb – Stone Gate & Festival Flags',
        pos: [-10496.5, 22.8, -12394.5],
        target: [-10514.0, 26.8, -12368.0],
        fov: 52,
        closeUp: true,
      },
    ],
  },
  {
    id: 'nui-sam-cablecar-ps',
    x: -10665.0,
    yN: 12245.0,
    radius: 2200,
    maxAlt: 1600,
    glb: 'models/photo-spots/nui-sam-cablecar.glb',
    ground: 'abs',
    level: 0.0,
    postcards: [
      {
        id: 'ps-nui-sam-cablecar',
        vi: 'Cáp treo Núi Sam – Cabin cáp treo & Toàn cảnh Châu Đốc',
        en: 'Sam Mountain Cable Car – Colourful Cabins & Chau Doc',
        pos: [-10715.0, 148.0, -12142.0],
        target: [-10648.0, 74.0, -12330.0],
        fov: 44,
      },
    ],
    searchPlace: {
      name: 'Cáp treo Núi Sam',
      en: 'Sam Mountain Cable Car',
      aliases: ['Cap treo Nui Sam', 'Khu du lich Cap treo Nui Sam'],
      x: -10665.0,
      n: 12245.0,
      viewId: 'ps-nui-sam-cablecar',
    },
  },
  {
    id: 'lang-be-chau-doc-ps',
    x: -5418.0,
    yN: 16115.0,
    radius: 1800,
    nearR: 420,
    maxAlt: 1000,
    reflect: true,
    glb: 'models/photo-spots/lang-be-welcome.glb',
    midGlb: 'models/photo-spots/lang-be-welcome-mid.glb',
    ground: 'water',
    level: 0.0,
    rotY: -0.62,
    postcards: [
      {
        id: 'ps-lang-be-closeup',
        vi: 'Làng bè sắc màu Châu Đốc – Nhà bè cá & Bến chào trên sông',
        en: 'Chau Doc Rainbow Floating Village – Riverfront Fish Rafts',
        pos: [-5436.0, 3.2, -16086.0],
        target: [-5416.0, 2.5, -16118.0],
        waterLevel: 0.0,
        fov: 50,
        closeUp: true,
      },
      {
        id: 'ps-lang-be-drone',
        vi: 'Làng bè sắc màu Châu Đốc – Toàn cảnh ngã ba sông',
        en: 'Chau Doc Rainbow Floating Village – River Confluence Aerial',
        pos: [-5560.0, 48.0, -15910.0],
        target: [-5420.0, 2.0, -16125.0],
        fov: 48,
      },
    ],
  },
  {
    id: 'chau-doc-park-ps',
    x: -5785.0,
    yN: 15385.0,
    radius: 1400,
    maxAlt: 900,
    reflect: true,
    glb: 'models/photo-spots/chau-doc-park-details.glb',
    ground: 'terrain',
    rotY: 0.72,
    postcards: [
      {
        id: 'ps-chau-doc-basa',
        vi: 'Công viên 30/4 & Tượng đài Cá Basa – Châu Đốc',
        en: '30/4 Park & Basa Fish Monument – Chau Doc',
        pos: [-5804.0, 3.2, -15400.0],
        target: [-5785.0, 6.4, -15385.0],
        groundRel: true,
        fov: 50,
        closeUp: true,
      },
    ],
    searchPlace: {
      name: 'Tượng đài Cá Basa – Công viên 30/4 Châu Đốc',
      en: 'Basa Fish Monument – 30/4 Park Chau Doc',
      aliases: ['Tuong dai Ca Basa', 'Cong vien 30/4 Chau Doc', 'Bo ke Chau Doc'],
      x: -5785.0,
      n: 15385.0,
      viewId: 'ps-chau-doc-basa',
    },
  },
  {
    id: 'cho-noi-lx-ps',
    x: 29970.0,
    yN: -20555.0,
    radius: 1600,
    nearR: 380,
    maxAlt: 900,
    reflect: true,
    glb: 'models/photo-spots/cho-noi-lx-beo.glb',
    midGlb: 'models/photo-spots/cho-noi-lx-beo-mid.glb',
    ground: 'water',
    level: 0.0,
    postcards: [
      {
        id: 'ps-cho-noi-lx-beo',
        vi: 'Chợ nổi Long Xuyên – Ghe thương hồ & Cây bẹo',
        en: 'Long Xuyen Floating Market – Produce Boats & Cay Beo Poles',
        pos: [29944.0, 2.2, 20556.0],
        target: [29992.0, 3.0, 20554.0],
        waterLevel: 0.0,
        fov: 48,
        closeUp: true,
      },
    ],
  },
  {
    id: 'lx-riverside-ps',
    x: 29285.0,
    yN: -20245.0,
    radius: 1400,
    maxAlt: 900,
    reflect: true,
    glb: 'models/photo-spots/lx-riverside-pier.glb',
    ground: 'terrain',
    rotY: -0.78,
    postcards: [
      {
        id: 'ps-lx-riverside',
        vi: 'Bờ kè Long Xuyên – Sông Hậu & Tôn Đức Thắng',
        en: 'Long Xuyen Riverside – Hau River Promenade',
        pos: [29306.0, 2.6, 20266.0],
        target: [29228.0, 2.2, 20182.0],
        groundRel: true,
        fov: 50,
      },
      {
        id: 'ps-lx-hoang-dieu',
        vi: 'Long Xuyên – Cầu Hoàng Diệu & Rạch Long Xuyên',
        en: 'Long Xuyen – Hoang Dieu Bridge & Canal Front',
        pos: [28930.0, 8.5, 20550.0],
        target: [28794.0, 6.0, 20618.0],
        groundRel: true,
        fov: 50,
      },
    ],
  },
  {
    id: 'a7-xvay-ton-ps',
    x: -19126.7,
    yN: -16217.9,
    radius: 1400,
    maxAlt: 900,
    reflect: true,
    glb: 'models/photo-spots/a7-xvayton-lotus.glb',
    ground: 'abs',
    level: 5.66,
    rotY: 0.24 + Math.PI * 0.5,
  },
  {
    id: 'a7-tuc-dup-ps',
    x: -23742.0,
    yN: -21338.0,
    radius: 1400,
    maxAlt: 900,
    glb: 'models/photo-spots/a7-tucdup-arch.glb',
    ground: 'terrain',
    rotY: 0.25,
  },
  {
    id: 'a7-soai-so-ps',
    x: -19175.2,
    yN: -19738.0,
    radius: 1400,
    maxAlt: 900,
    reflect: true,
    glb: 'models/photo-spots/a7-soaiso-deck.glb',
    ground: 'abs',
    level: 19.55,
  },
  {
    id: 'a7-bung-pier-ps',
    x: -11985.0,
    yN: 38315.0,
    radius: 1600,
    maxAlt: 900,
    reflect: true,
    glb: 'models/photo-spots/a7-bung-pier.glb',
    ground: 'water',
    level: 1.84,
    rotY: -1.42,
    postcards: [
      {
        id: 'ps-bung-pier',
        vi: 'Búng Bình Thiên – Bến gỗ, Bông súng & Hồ nước trời',
        en: 'Bung Binh Thien – Lakeside Pier, Water-Lilies & Lake',
        pos: [-11955.0, 4.5, -38335.0],
        target: [-12180.0, 4.5, -38210.0],
        waterLevel: 1.84,
        fov: 48,
      },
    ],
  },
  {
    id: 'a7-co-to-deck-ps',
    x: -19570.1,
    yN: -19884.9,
    radius: 1600,
    maxAlt: 1200,
    glb: 'models/photo-spots/a7-coto-deck.glb',
    ground: 'terrain',
    rotY: 0.87,
  },
  {
    id: 'a7-an-hoa-tu-ps',
    x: 19635.2,
    yN: 770.4,
    radius: 1400,
    maxAlt: 900,
    glb: 'models/photo-spots/a7-anhoatu-sign.glb',
    ground: 'terrain',
    rotY: 0.22,
    postcards: [
      {
        id: 'ps-an-hoa-tu-front',
        vi: 'An Hòa Tự – Cổng chính & Tổ đình Phật giáo Hòa Hảo (Phú Tân)',
        en: 'An Hoa Tu – Front Gate, Signboard & Main Hall (Phu Tan)',
        pos: [19633.5, 4.2, -742.0],
        target: [19635.0, 5.0, -782.0],
        groundRel: true,
        fov: 48,
      },
    ],
  },
  {
    id: 'a7-da-phuoc-ps',
    x: -5562.0,
    yN: 17078.0,
    radius: 1400,
    maxAlt: 900,
    glb: 'models/photo-spots/a7-daphuoc-sign.glb',
    ground: 'terrain',
    rotY: -0.37 + Math.PI * 0.5,
  },
  {
    id: 'a7-oc-eo-ps',
    x: -1718.0,
    yN: -37680.0,
    radius: 1400,
    maxAlt: 900,
    glb: 'models/photo-spots/a7-oceo-board.glb',
    ground: 'terrain',
    rotY: -0.31 + Math.PI * 0.5,
  },
  {
    id: 'a7-mubarak-ps',
    x: -5121.0,
    yN: 15494.0,
    radius: 1400,
    maxAlt: 900,
    glb: 'models/photo-spots/a7-mubarak-urns.glb',
    ground: 'terrain',
    rotY: -1.78 + Math.PI * 0.5,
  },
  {
    id: 'a7-tan-chau-ferry-ps',
    x: 7297.0,
    yN: 25623.0,
    radius: 1800,
    maxAlt: 900,
    reflect: true,
    glb: 'models/photo-spots/a7-tanchau-ferry.glb',
    ground: 'water',
    level: 0.0,
    rotY: -0.13,
    postcards: [
      {
        id: 'ps-tan-chau-ferry',
        vi: 'Bến phà Tân Châu – Hồng Ngự (Sông Tiền)',
        en: 'Tan Chau – Hong Ngu Ferry Landing (Tien River)',
        pos: [7303.0, 5.4, -25606.0],
        target: [7298.0, 2.8, -25644.0],
        waterLevel: 0.0,
        fov: 52,
      },
    ],
    searchPlace: {
      name: 'Bến phà Tân Châu – Hồng Ngự',
      en: 'Tan Chau – Hong Ngu Ferry Landing',
      aliases: ['Ben pha Tan Chau', 'Pha Tan Chau Hong Ngu'],
      x: 7295.0,
      n: 25608.0,
      viewId: 'ps-tan-chau-ferry',
    },
  },
  // ── Part B: Missing famous An Giang photo spots (pre-July 2025) ──────────
  {
    id: 'b1-cong-troi-tri-ton',
    x: -21810.0,
    yN: -13548.0,
    radius: 2200,
    nearR: 350,
    maxAlt: 1200,
    glb: 'models/photo-spots/cong-troi-tri-ton.glb',
    midGlb: 'models/photo-spots/cong-troi-tri-ton-mid.glb',
    ground: 'terrain',
    trees: [
      { x: -21836, y: -13510, species: 'thotnot', height_m: 14.5 },
      { x: -21852, y: -13495, species: 'thotnot', height_m: 16.0 },
      { x: -21780, y: -13504, species: 'thotnot', height_m: 15.2 },
      { x: -21764, y: -13488, species: 'thotnot', height_m: 13.8 },
      { x: -21862, y: -13548, species: 'thotnot', height_m: 15.5 },
      { x: -21750, y: -13536, species: 'thotnot', height_m: 14.0 },
      { x: -21826, y: -13462, species: 'thotnot', height_m: 16.5 },
      { x: -21792, y: -13450, species: 'thotnot', height_m: 15.0 },
      { x: -21878, y: -13478, species: 'thotnot', height_m: 14.8 },
      { x: -21736, y: -13468, species: 'thotnot', height_m: 15.8 },
    ],
    postcards: [
      {
        id: 'ps-cong-troi-tri-ton',
        vi: 'Cổng trời Tri Tôn – Chùa Koh Kas giữa đồng lúa',
        en: 'Tri Ton Sky Gate – Koh Kas Khmer Gate in Rice Fields',
        pos: [-21810.0, 2.35, 13558.0],
        target: [-21810.0, 2.20, 13528.0],
        groundRel: true,
        fov: 56,
        closeUp: true,
      },
      {
        id: 'ps-cong-troi-wide',
        vi: 'Cổng trời Tri Tôn – Toàn cảnh đồng lúa & Bảy Núi',
        en: 'Tri Ton Sky Gate – Rice Fields & Bay Nui Panorama',
        pos: [-21790.0, 15.5, 13576.0],
        target: [-21810.0, 4.8, 13548.0],
        groundRel: true,
        fov: 48,
      },
    ],
    searchPlace: {
      name: 'Cổng trời Tri Tôn (Chùa Koh Kas)',
      en: 'Tri Ton Sky Gate (Koh Kas Pagoda)',
      aliases: ['Cong troi Tri Ton', 'Cong thoi gian', 'Chua Koh Kas', 'Chau Lang'],
      x: -21810.0,
      n: -13548.0,
      featured: true,
      viewId: 'ps-cong-troi-tri-ton',
    },
  },
  {
    id: 'b2-canh-dong-thot-not',
    x: -16600.0,
    yN: 800.0,
    radius: 2600,
    nearR: 380,
    maxAlt: 1400,
    glb: 'models/photo-spots/canh-dong-thot-not.glb',
    midGlb: 'models/photo-spots/canh-dong-thot-not-mid.glb',
    ground: 'terrain',
    instanced: [
      {
        glb: 'models/trees/thotnot-near.glb',
        midGlb: 'models/trees/thotnot-mid.glb',
        ground: 'terrain',
        transforms: [
          [-16640, 830, 1.02], [-16665, 845, 0.94], [-16692, 818, 1.10], [-16628, 878, 1.06],
          [-16585, 862, 0.97], [-16552, 848, 1.00], [-16522, 832, 1.08], [-16540, 895, 0.99],
          [-16605, 925, 1.04], [-16655, 910, 0.95], [-16715, 880, 1.07], [-16748, 842, 1.03],
          [-16725, 780, 0.98], [-16682, 758, 1.05], [-16645, 745, 0.92], [-16518, 770, 1.00],
          [-16492, 810, 0.96], [-16555, 735, 0.90], [-16632, 970, 1.08], [-16695, 955, 1.00],
          [-16768, 920, 1.05], [-16565, 960, 0.97], [-16505, 915, 1.03], [-16790, 865, 1.12],
          [-16815, 805, 1.01], [-16750, 730, 0.93], [-16695, 705, 1.00], [-16625, 710, 0.95],
          [-16475, 865, 1.04], [-16585, 1015, 1.07], [-16665, 1020, 1.01], [-16735, 1005, 1.10],
          [-16618, 838, 0.88], [-16572, 822, 0.92], [-16672, 882, 1.05], [-16534, 864, 0.96],
          [-16708, 848, 1.02], [-16762, 790, 0.98], [-16648, 940, 1.04], [-16590, 905, 0.95],
          [-16462, 785, 1.02], [-16520, 965, 1.06], [-16780, 965, 1.10], [-16830, 895, 1.04],
          [-16622, 1055, 1.08], [-16705, 1065, 1.02], [-16550, 1040, 0.98], [-16800, 745, 0.96],
        ].map(([x, yN, scale], idx) => ({ x, yN, scale, rotY: ((idx * 2.39996) % (Math.PI * 2)) })),
      },
    ],
    postcards: [
      {
        id: 'ps-cay-thot-not-trai-tim',
        vi: 'Cây thốt nốt trái tim – Cánh đồng Văn Giáo, Tịnh Biên',
        en: 'Heart-Shaped Sugar Palm – Van Giao Rice Fields, Tinh Bien',
        pos: [-16598.0, 4.4, -772.0],
        target: [-16600.0, 4.2, -804.0],
        groundRel: true,
        fov: 50,
        closeUp: true,
      },
      {
        id: 'ps-canh-dong-thot-not',
        vi: 'Cánh đồng thốt nốt Bảy Núi – Tịnh Biên',
        en: 'Bay Nui Sugar-Palm Rice Fields – Tinh Bien',
        pos: [-16548.0, 18.0, -748.0],
        target: [-16635.0, 6.5, -830.0],
        groundRel: true,
        fov: 50,
      },
    ],
    searchPlace: {
      name: 'Cây thốt nốt trái tim & Cánh đồng thốt nốt',
      en: 'Heart-Shaped Sugar Palm & Sugar-Palm Fields',
      aliases: ['Cay thot not trai tim', 'Canh dong thot not', 'Van Giao', 'Tinh Bien'],
      x: -16600.0,
      n: 800.0,
      featured: true,
      viewId: 'ps-cay-thot-not-trai-tim',
    },
  },
  {
    id: 'b3-con-duong-tam-vong',
    x: -25400.0,
    yN: -12120.0,
    radius: 2200,
    nearR: 350,
    maxAlt: 1000,
    ground: 'terrain',
    instanced: [
      {
        glb: 'models/photo-spots/con-duong-tam-vong.glb',
        ground: 'terrain',
        transforms: Array.from({ length: 16 }, (_, i) => {
          const dy = -47.0 + i * 6.3;
          return { x: -25400.0 + 0.45 * Math.sin(dy * 0.055), yN: -12120.0 + dy, rotY: 0.0, scale: 1.0 };
        }),
      },
      ...[1, 2, 3].map((v) => ({
        glb: `models/photo-spots/tam-vong-clump-${v}.glb`,
        midGlb: 'models/photo-spots/tam-vong-clump-mid.glb',
        ground: 'terrain',
        transforms: (() => {
          const list = [];
          for (let i = 0; i < 15; i++) {
            const dy = -44.0 + i * 6.3;
            const cx = -25400.0 + 0.45 * Math.sin(dy * 0.055);
            const yN = -12120.0 + dy;
            if ((i % 3) + 1 === v) {
              list.push({ x: cx - 3.35, yN, rotY: 0.0, scale: 0.96 + ((i * 7) % 5) * 0.035 });
            }
            if (((i + 1) % 3) + 1 === v) {
              list.push({ x: cx + 3.35, yN: yN + 1.8, rotY: Math.PI, scale: 0.96 + ((i * 11) % 5) * 0.035 });
            }
          }
          return list;
        })(),
      })),
    ],
    postcards: [
      {
        id: 'ps-tam-vong-tunnel',
        vi: 'Con đường tầm vông Tà Sóc – Đường hầm tre Tri Tôn',
        en: 'Ta Soc Bamboo Tunnel – Arching Tam Vong Trail, Tri Ton',
        pos: [-25400.0, 1.85, 12082.0],
        target: [-25400.0, 1.55, 12142.0],
        groundRel: true,
        fov: 56,
        closeUp: true,
      },
      {
        id: 'ps-tam-vong-wide',
        vi: 'Đường tầm vông Ô Tà Sóc – Toàn cảnh dải tre xanh',
        en: 'O Ta Soc Bamboo Trail – Aerial Corridor Overview',
        pos: [-25372.0, 24.0, 12174.0],
        target: [-25400.0, 4.5, 12116.0],
        groundRel: true,
        fov: 48,
      },
    ],
    searchPlace: {
      name: 'Con đường tầm vông Tà Sóc',
      en: 'Ta Soc Bamboo Arch Trail',
      aliases: ['Con duong tam vong', 'Duong tam vong', 'O Ta Soc', 'Luong Phi', 'Tri Ton'],
      x: -25400.0,
      n: -12120.0,
      featured: true,
      viewId: 'ps-tam-vong-tunnel',
    },
  },
  {
    id: 'b4-ho-latina',
    x: -19100.0,
    yN: -12234.4,
    radius: 2200,
    nearR: 380,
    maxAlt: 1200,
    reflect: true,
    glb: 'models/photo-spots/ho-latina.glb',
    midGlb: 'models/photo-spots/ho-latina-mid.glb',
    ground: 'abs',
    level: 16.6,
    postcards: [
      {
        id: 'ps-ho-latina-rocks',
        vi: 'Hồ Latina – Vách đá hoa cương & Mặt hồ xanh ngọc chân Núi Cấm',
        en: 'Latina Lake – Granite Quarry Pit & Jade Water at Cam Mountain',
        pos: [-19083.0, 18.8, 12253.0],
        target: [-19101.0, 14.5, 12222.0],
        fov: 52,
        closeUp: true,
      },
      {
        id: 'ps-ho-latina-wide',
        vi: 'Hồ Latina – Toàn cảnh hồ đá chân Núi Cấm',
        en: 'Latina Quarry Lake – Sunken Quarry Pit below Mount Cam',
        pos: [-19066.0, 36.0, 12272.0],
        target: [-19100.0, 15.0, 12232.0],
        fov: 48,
      },
    ],
    searchPlace: {
      name: 'Hồ Latina (Hồ Đá chân Núi Cấm)',
      en: 'Latina Quarry Lake (Mount Cam Foothills)',
      aliases: ['Ho Latina', 'Ho Da Latina', 'An Cu', 'Nui Cam'],
      x: -19101.9,
      n: -12238.4,
      featured: true,
      viewId: 'ps-ho-latina-rocks',
    },
  },
  {
    id: 'b5-cuu-trung-dai',
    x: -19574.3,
    yN: 5192.5,
    radius: 2600,
    nearR: 450,
    maxAlt: 1400,
    glb: 'models/photo-spots/cuu-trung-dai.glb',
    midGlb: 'models/photo-spots/cuu-trung-dai-mid.glb',
    ground: 'terrain',
    hidePolygons: [
      {
        polygon_scene_EN: [
          [-19599.0, 5150.0], [-19549.0, 5150.0],
          [-19549.0, 5235.0], [-19599.0, 5235.0], [-19599.0, 5150.0],
        ],
      },
    ],
    trees: [
      { x: -19598, y: 5168, species: 'forest', height_m: 12.0 },
      { x: -19550, y: 5168, species: 'forest', height_m: 12.5 },
      { x: -19600, y: 5198, species: 'forest', height_m: 13.5 },
      { x: -19548, y: 5198, species: 'forest', height_m: 13.0 },
      { x: -19598, y: 5226, species: 'forest', height_m: 14.0 },
      { x: -19550, y: 5226, species: 'forest', height_m: 14.5 },
      { x: -19574, y: 5236, species: 'forest', height_m: 15.0 },
    ],
    postcards: [
      {
        id: 'ps-cuu-trung-dai-front',
        vi: 'Cửu Trùng Đài – Quần thể tháp 9 tầng Nhà Bàng, Tịnh Biên',
        en: 'Cuu Trung Dai – Nine-Tiered Cao Dai Sanctuary, Tinh Bien',
        pos: [-19574.3, 12.5, -5142.0],
        target: [-19574.3, 11.5, -5198.0],
        groundRel: true,
        fov: 50,
        closeUp: true,
      },
      {
        id: 'ps-cuu-trung-dai-side',
        vi: 'Cửu Trùng Đài – Góc nghiêng Lục Giác, Bát Quái & Tháp 9 tầng',
        en: 'Cuu Trung Dai – Three-Tower Axial Hillside Ensemble',
        pos: [-19526.0, 28.0, -5154.0],
        target: [-19574.3, 12.5, -5196.0],
        groundRel: true,
        fov: 48,
      },
    ],
    searchPlace: {
      name: 'Cửu Trùng Đài (Nhà Bàng, Tịnh Biên)',
      en: 'Cuu Trung Dai Sanctuary (Tinh Bien)',
      aliases: ['Cuu Trung Dai', 'Nha Bang', 'That Son Cuu Trung Dai', 'QL91'],
      x: -19574.3,
      n: 5192.5,
      featured: true,
      viewId: 'ps-cuu-trung-dai-front',
    },
  },
  {
    id: 'b6-kdl-an-hao',
    x: -17980.0,
    yN: -11560.0,
    radius: 3600,
    nearR: 520,
    maxAlt: 1800,
    reflect: true,
    glb: 'models/photo-spots/kdl-an-hao.glb',
    midGlb: 'models/photo-spots/kdl-an-hao-mid.glb',
    ground: 'terrain',
    hidePolygons: [
      {
        polygon_scene_EN: [
          [-18680.0, -11880.0], [-17580.0, -11880.0],
          [-17580.0, -10960.0], [-18680.0, -10960.0], [-18680.0, -11880.0],
        ],
      },
    ],
    instanced: [
      {
        glb: 'models/photo-spots/an-hao-solar-block-near.glb',
        midGlb: 'models/photo-spots/an-hao-solar-block-mid.glb',
        ground: 'terrain',
        transforms: (() => {
          const list = [];
          // 110+ hectare rectilinear Sao Mai Solar Farm (20 x 18 blocks of 46 x 34 m separated by access tracks)
          for (let ix = 0; ix < 20; ix++) {
            const x = -18620 + ix * 52 + Math.floor(ix / 5) * 14;
            for (let iy = 0; iy < 18; iy++) {
              const yN = -11840 + iy * 40 + Math.floor(iy / 4) * 14;
              // Leave crisp cutout around Tourist Park (Gate, Hồ Thiên Cảnh & Thủy đài Sao Mai at -17980, -11560)
              if (Math.abs(x - (-17980)) < 68 && Math.abs(yN - (-11560)) < 58) continue;
              list.push({ x, yN, rotY: 0.0, scale: 1.0 });
            }
          }
          return list;
        })(),
      },
      {
        glb: 'models/photo-spots/an-hao-inverter.glb',
        ground: 'terrain',
        transforms: (() => {
          const list = [];
          for (let ix = 0; ix < 4; ix++) {
            const x = -18380 + ix * 274;
            for (let iy = 0; iy < 4; iy++) {
              const yN = -11700 + iy * 174;
              if (Math.abs(x - (-17980)) < 75 && Math.abs(yN - (-11560)) < 70) continue;
              list.push({ x, yN, rotY: 0.0, scale: 1.0 });
            }
          }
          return list;
        })(),
      },
    ],
    postcards: [
      {
        id: 'ps-an-hao-solar-wide',
        vi: 'Điện mặt trời An Hảo – Thảo nguyên pin mặt trời chân Núi Cấm',
        en: 'An Hao Solar Park – Vast Photovoltaic Fields below Mount Cam',
        pos: [-17914.0, 34.0, 11642.0],
        target: [-18035.0, 6.0, 11495.0],
        groundRel: true,
        fov: 52,
      },
      {
        id: 'ps-an-hao-thien-canh',
        vi: 'Điện mặt trời An Hảo – Cổng chào, Hồ Thiên Cảnh & Thủy đài Sao Mai',
        en: 'An Hao Solar Park – Gate, Thien Canh Pond & Sao Mai Tower',
        pos: [-17992.0, 5.2, 11618.0],
        target: [-17976.0, 4.8, 11548.0],
        groundRel: true,
        fov: 52,
        closeUp: true,
      },
    ],
    searchPlace: {
      name: 'KDL Điện mặt trời An Hảo (Sao Mai Solar)',
      en: 'An Hao Solar Ecotourism Park (Sao Mai Solar)',
      aliases: ['Dien mat troi An Hao', 'Thao nguyen nang luong An Hao', 'Sao Mai Solar', 'Ho Thien Canh'],
      x: -17980.0,
      n: -11560.0,
      featured: true,
      viewId: 'ps-an-hao-solar-wide',
    },
  },
  {
    id: 'b7-nha-tho-cu-lao-gieng',
    x: 35303.1,
    yN: -6892.0,
    radius: 2600,
    nearR: 480,
    maxAlt: 1400,
    glb: 'models/photo-spots/nha-tho-cu-lao-gieng.glb',
    midGlb: 'models/photo-spots/nha-tho-cu-lao-gieng-mid.glb',
    ground: 'terrain',
    rotY: -2.42 + Math.PI * 0.5,
    hidePolygons: [
      {
        polygon_scene_EN: [
          [35252.0, -6948.0], [35356.0, -6948.0],
          [35356.0, -6836.0], [35252.0, -6836.0], [35252.0, -6948.0],
        ],
      },
    ],
    trees: [
      { x: 35270, y: -6928, species: 'dau', height_m: 14.5 },
      { x: 35332, y: -6926, species: 'dau', height_m: 15.0 },
      { x: 35262, y: -6872, species: 'forest', height_m: 13.5 },
      { x: 35342, y: -6868, species: 'forest', height_m: 14.0 },
      { x: 35282, y: -6846, species: 'dau', height_m: 15.5 },
      { x: 35326, y: -6848, species: 'dau', height_m: 14.8 },
    ],
    postcards: [
      {
        id: 'ps-cu-lao-gieng-front',
        vi: 'Nhà thờ Cù Lao Giêng – Mặt tiền kiến trúc Pháp 1889 (Chợ Mới)',
        en: 'Cu Lao Gieng Church – 1889 French Neo-Romanesque Facade & Complex',
        pos: [35250.0, 14.5, 6942.0],
        target: [35303.1, 13.8, 6892.0],
        groundRel: true,
        fov: 54,
        closeUp: true,
      },
      {
        id: 'ps-cu-lao-gieng-aerial',
        vi: 'Nhà thờ Giáo xứ Cù Lao Giêng – Toàn cảnh quần thể cù lao Chợ Mới',
        en: 'Cu Lao Gieng Parish Church – Aerial Complex & Mission Wings',
        pos: [35238.0, 32.0, 6950.0],
        target: [35303.1, 10.5, 6892.0],
        groundRel: true,
        fov: 50,
      },
    ],
    searchPlace: {
      name: 'Nhà thờ Cù Lao Giêng (1889)',
      en: 'Cu Lao Gieng Historic Church (1889)',
      aliases: ['Nha tho Cu Lao Gieng', 'Cu Lao Gieng', 'Cho Moi', 'Tan My'],
      x: 35303.1,
      n: -6892.0,
      featured: true,
      viewId: 'ps-cu-lao-gieng-front',
    },
  },
  {
    id: 'b8-jamiul-azhar',
    x: -4110.0,
    yN: 15468.3,
    radius: 2400,
    nearR: 420,
    maxAlt: 1300,
    reflect: true,
    glb: 'models/photo-spots/thanh-duong-jamiul-azhar.glb',
    midGlb: 'models/photo-spots/thanh-duong-jamiul-azhar-mid.glb',
    ground: 'terrain',
    rotY: -1.78 + Math.PI * 0.5,
    hidePolygons: [
      {
        polygon_scene_EN: [
          [-4134.0, 15442.0], [-4086.0, 15442.0],
          [-4086.0, 15496.0], [-4134.0, 15496.0], [-4134.0, 15442.0],
        ],
      },
    ],
    postcards: [
      {
        id: 'ps-jamiul-azhar-front',
        vi: 'Thánh đường Jamiul Azhar – Cổng vòm & Mái vòm trắng ngọc (Châu Phong)',
        en: 'Jamiul Azhar Mosque – Moorish Gate & Striped Onion Domes (Tan Chau)',
        pos: [-4098.0, 10.8, -15434.0],
        target: [-4110.0, 8.8, -15468.3],
        groundRel: true,
        fov: 52,
        closeUp: true,
      },
      {
        id: 'ps-jamiul-azhar-angle',
        vi: 'Thánh đường Hồi giáo Jamiul Azhar – Toàn cảnh 4 tháp & hồ phản chiếu',
        en: 'Jamiul Azhar Cham Mosque – Four Minarets & Reflecting Pool',
        pos: [-4082.0, 14.5, -15438.0],
        target: [-4110.0, 8.2, -15468.3],
        groundRel: true,
        fov: 50,
      },
    ],
    searchPlace: {
      name: 'Thánh đường Hồi giáo Jamiul Azhar',
      en: 'Jamiul Azhar Cham Mosque (Chau Phong)',
      aliases: ['Jamiul Azhar', 'Thanh duong Jamiul Azhar', 'Chau Phong', 'Tan Chau'],
      x: -4110.0,
      n: 15468.3,
      featured: true,
      viewId: 'ps-jamiul-azhar-front',
    },
  },
  {
    id: 'b9-ba-chuc',
    x: -29168.6,
    yN: -7858.0,
    radius: 2400,
    nearR: 420,
    maxAlt: 1300,
    glb: 'models/photo-spots/ba-chuc-memorial.glb',
    midGlb: 'models/photo-spots/ba-chuc-memorial-mid.glb',
    ground: 'terrain',
    hidePolygons: [
      {
        polygon_scene_EN: [
          [-29206.0, -7900.0], [-29132.0, -7900.0],
          [-29132.0, -7812.0], [-29206.0, -7812.0], [-29206.0, -7900.0],
        ],
      },
    ],
    trees: [
      { x: -29194, y: -7886, species: 'dau', height_m: 14.0 },
      { x: -29196, y: -7864, species: 'forest', height_m: 12.5 },
      { x: -29194, y: -7840, species: 'dau', height_m: 14.5 },
      { x: -29140, y: -7886, species: 'dau', height_m: 13.5 },
      { x: -29142, y: -7834, species: 'forest', height_m: 12.5 },
      { x: -29182, y: -7822, species: 'dau', height_m: 14.0 },
      { x: -29154, y: -7822, species: 'dau', height_m: 13.8 },
    ],
    postcards: [
      {
        id: 'ps-ba-chuc-memorial',
        vi: 'Nhà mồ Ba Chúc – Khu di tích lịch sử Quốc gia (Tri Tôn)',
        en: 'Ba Chuc Memorial – National Historic Relic & Lotus Pavilion (Tri Ton)',
        pos: [-29168.6, 5.4, 7892.0],
        target: [-29168.6, 5.1, 7856.0],
        groundRel: true,
        fov: 50,
        closeUp: true,
      },
      {
        id: 'ps-ba-chuc-complex',
        vi: 'Cụm di tích Ba Chúc – Nhà mồ, Nhà trưng bày & Chùa Phi Lai',
        en: 'Ba Chuc Memorial Park – Lotus Pavilion, Exhibition House & Phi Lai Pagoda',
        pos: [-29128.0, 27.0, 7908.0],
        target: [-29165.0, 4.5, 7848.0],
        groundRel: true,
        fov: 50,
      },
    ],
    searchPlace: {
      name: 'Nhà mồ Ba Chúc (Di tích Quốc gia)',
      en: 'Ba Chuc Memorial (National Historic Site)',
      aliases: ['Nha mo Ba Chuc', 'Ba Chuc', 'Chua Phi Lai', 'Chua Tam Buu'],
      x: -29168.6,
      n: -7858.0,
      featured: true,
      viewId: 'ps-ba-chuc-memorial',
    },
  },
  {
    id: 'b10-nui-ket',
    x: -19296.0,
    yN: 4262.0,
    radius: 2800,
    nearR: 420,
    maxAlt: 1600,
    glb: 'models/photo-spots/nui-ket-mo-ong-ket.glb',
    midGlb: 'models/photo-spots/nui-ket-mo-ong-ket-mid.glb',
    ground: 'terrain',
    postcards: [
      {
        id: 'ps-nui-ket-beak',
        vi: 'Núi Két (Anh Vũ Sơn) – Mỏ Ông Két & Miếu Ông Két (Tịnh Biên)',
        en: 'Mount Ket (Anh Vu Son) – Parrot Beak Overhang & Shrine',
        pos: [-19324.0, 130.5, -4236.0],
        target: [-19297.0, 125.0, -4262.0],
        fov: 50,
        closeUp: true,
      },
      {
        id: 'ps-nui-ket-panorama',
        vi: 'Núi Két – Tầm nhìn từ Mỏ Ông Két xuống đồng bằng Tịnh Biên',
        en: 'Mount Ket – Panorama from Parrot Beak Rock over Tinh Bien',
        pos: [-19284.0, 138.0, -4228.0],
        target: [-19312.0, 118.0, -4262.0],
        fov: 52,
      },
    ],
    searchPlace: {
      name: 'Núi Két – Mỏ Ông Két (Anh Vũ Sơn)',
      en: 'Mount Ket – Parrot Beak Rock',
      aliases: ['Nui Ket', 'Mo Ong Ket', 'Anh Vu Son', 'Thoi Son', 'Tinh Bien'],
      x: -19296.0,
      n: 4262.0,
      featured: true,
      viewId: 'ps-nui-ket-beak',
    },
  },
  {
    id: 'b11-chua-lau',
    x: -23540.9,
    yN: 4207.2,
    radius: 2400,
    nearR: 420,
    maxAlt: 1300,
    glb: 'models/photo-spots/chua-lau.glb',
    midGlb: 'models/photo-spots/chua-lau-mid.glb',
    ground: 'terrain',
    rotY: -0.6745 + Math.PI * 0.5,
    hidePolygons: [
      {
        polygon_scene_EN: [
          [-23582.0, 4168.0], [-23498.0, 4168.0],
          [-23498.0, 4246.0], [-23582.0, 4246.0], [-23582.0, 4168.0],
        ],
      },
    ],
    postcards: [
      {
        id: 'ps-chua-lau-front',
        vi: 'Chùa Lầu (Phước Lâm Tự) – Chùa đỏ tầng mái phong cách Nhật (Tịnh Biên)',
        en: 'Chua Lau (Phuoc Lam Pagoda) – Multi-Tiered Vermilion Pagoda',
        pos: [-23508.0, 7.8, -4181.5],
        target: [-23540.9, 7.2, -4207.2],
        groundRel: true,
        fov: 50,
        closeUp: true,
      },
      {
        id: 'ps-chua-lau-angle',
        vi: 'Chùa Lầu Tịnh Biên – Toàn cảnh kiến trúc mái tầng xanh lam & đỏ son',
        en: 'Chua Lau Tinh Bien – Stacked Blue-Slate & Vermilion Roofs',
        pos: [-23502.0, 16.0, -4226.0],
        target: [-23540.9, 7.5, -4207.2],
        groundRel: true,
        fov: 48,
      },
    ],
    searchPlace: {
      name: 'Chùa Lầu (Phước Lâm Tự, Tịnh Biên)',
      en: 'Chua Lau (Phuoc Lam Pagoda, Tinh Bien)',
      aliases: ['Chua Lau', 'Phuoc Lam Tu', 'Chua Phuoc Lam', 'Tinh Bien'],
      x: -23540.9,
      n: 4207.2,
      featured: true,
      viewId: 'ps-chua-lau-front',
    },
  },
];

export class PhotoSpotsLayer {
  constructor(meta, terrain, trees, { mobile = false, houses = null } = {}) {
    this.meta = meta;
    this.terrain = terrain;
    this.trees = trees;
    this.houses = houses;
    this.mobile = mobile;
    this.group = new THREE.Group();
    this.group.name = 'photo-spots';
    this.group.matrixAutoUpdate = false;
    this.loader = new GLTFLoader();
    this.loader.setMeshoptDecoder(MeshoptDecoder);
    this.cache = new Map();       // glbPath -> Promise<THREE.Group> | { scene }
    this.active = new Map();      // spot.id -> { group, ready, loading, built }
    this._lastCam = new THREE.Vector3(Infinity, Infinity, Infinity);
    this._appliedHouseTiles = -1;
  }

  _applyHouseHides() {
    if (!this.houses?.tiles) return;
    const n = this.houses.tiles.length;
    if (n === this._appliedHouseTiles) return;
    this._appliedHouseTiles = n;
    for (const spot of PHOTO_SPOTS) {
      if (this.houses.hideInRect && spot.hideRects?.length) {
        for (const r of spot.hideRects) this.houses.hideInRect(r.x, -r.yN, r.rot || 0, r.hw, r.hd);
      }
      if (this.houses.hideInPolygon && spot.hidePolygons?.length) {
        for (const poly of spot.hidePolygons) {
          this.houses.hideInPolygon(Array.isArray(poly) ? poly : poly.polygon_scene_EN);
        }
      }
    }
  }

  /** Register all photo-spot postcard views into `views`, VI/EN labels into `ui`, and return extraPlaces for PlacesUX. */
  registerAll(views, ui) {
    const ex = this.meta.vert_exag;
    const extraPlaces = [];
    const labels = {};
    this._applyHouseHides();
    for (const spot of PHOTO_SPOTS) {
      for (const pc of spot.postcards || []) {
        const [px, py, pz] = pc.pos;
        const [tx, ty, tz] = pc.target;
        const baseP = pc.waterLevel != null ? pc.waterLevel * ex : (pc.groundRel ? this.terrain.heightAt(px, -pz) * ex : 0);
        const baseT = pc.waterLevel != null ? pc.waterLevel * ex : (pc.groundRel ? this.terrain.heightAt(tx, -tz) * ex : 0);
        views[pc.id] = {
          pos: new THREE.Vector3(px, baseP + py, pz),
          target: new THREE.Vector3(tx, baseT + ty, tz),
          fov: pc.fov || 46,
          eyeLevel: !!pc.eyeLevel,
          eyeHeight: pc.eyeHeight || 0,
          closeUp: !!pc.closeUp,
        };
        if (pc.vi || pc.en) labels[pc.id] = { vi: pc.vi || pc.id, en: pc.en || pc.vi || pc.id };
      }
      if (spot.searchPlace) {
        const sp = spot.searchPlace;
        extraPlaces.push({
          name: sp.name,
          en: sp.en,
          alias: (sp.aliases || []).join(' '),
          x: sp.x ?? spot.x,
          n: sp.n ?? spot.yN,
          h: this.terrain.heightAt(sp.x ?? spot.x, sp.n ?? spot.yN),
          featured: !!sp.featured,
          view: sp.viewId ? views[sp.viewId] : undefined,
        });
      }
    }
    if (ui?.registerViewLabels) ui.registerViewLabels(labels);
    return extraPlaces;
  }

  hasWaterNear(px, pyN, tx, tyN) {
    for (let i = 0; i < PHOTO_SPOTS.length; i++) {
      const s = PHOTO_SPOTS[i];
      if (!s.reflect) continue;
      const r2 = (s.reflectRadius || 650) ** 2;
      const dx1 = px - s.x, dy1 = pyN - s.yN, dx2 = tx - s.x, dy2 = tyN - s.yN;
      if (dx1 * dx1 + dy1 * dy1 < r2 || dx2 * dx2 + dy2 * dy2 < r2) return true;
    }
    return false;
  }

  _loadGLB(url, priority = 2) {
    if (this.cache.has(url)) return this.cache.get(url);
    const p = fetchBuffer(url, priority)
      .then((buf) => queueCpuJob(() => new Promise((res, rej) => {
        const basePath = url.includes('/') ? url.slice(0, url.lastIndexOf('/') + 1) : '';
        this.loader.parse(buf, basePath, res, rej);
      }), priority, { heavy: true, key: `pspot:${url}` }))
      .then(async (gltf) => {
        const root = gltf.scene;
        const textures = [];
        root.traverse((o) => {
          if (!o.isMesh) return;
          const mats = Array.isArray(o.material) ? o.material : [o.material];
          for (let i = 0; i < mats.length; i++) {
            const m = weathered(mats[i]);
            if (m.alphaTest > 0 || m.transparent) {
              m.side = THREE.DoubleSide;
              if (m.transparent && (url.includes('thotnot') || url.includes('thot-not') || url.includes('tam-vong'))) {
                m.alphaTest = 0.45;
                m.transparent = false;
              }
            }
            textures.push(...collectTextures([{ material: m }]));
          }
          if (o.name?.includes('noShadow') || o.name?.includes('water') || o.name?.includes('lake')) {
            o.userData.noShadow = true;
          }
        });
        if (textures.length) await queueTextureUploads(textures, priority);
        applyShadowFlags(root);
        await warm(root, { batchSize: 1, priority: priority >= 2 ? 3 : 0 });
        return root;
      })
      .catch((e) => {
        console.warn('photo-spot GLB failed:', url, e);
        this.cache.delete(url);
        return null;
      });
    this.cache.set(url, p);
    return p;
  }

  _placeY(item, x, yN) {
    const ex = this.meta.vert_exag;
    if (item.ground === 'abs' || item.ground === 'water') {
      return (item.level ?? 0) * ex + (item.yOffset || 0);
    }
    return this.terrain.heightAt(x, yN) * ex + (item.yOffset || 0);
  }

  _buildInstanced(tpl, list, groundDefault, levelDefault) {
    const out = new THREE.Group();
    const dummy = new THREE.Object3D();
    tpl.updateMatrixWorld(true);
    const meshes = [];
    tpl.traverse((o) => { if (o.isMesh) meshes.push(o); });
    for (const src of meshes) {
      const im = new THREE.InstancedMesh(src.geometry, src.material, list.length);
      im.castShadow = src.castShadow;
      im.receiveShadow = src.receiveShadow;
      if (src.userData?.noShadow) { im.castShadow = false; im.userData.noShadow = true; }
      const localM = src.matrixWorld;
      const m4 = new THREE.Matrix4();
      for (let i = 0; i < list.length; i++) {
        const it = list[i];
        const ix = it.x, iyN = it.yN;
        const iy = this._placeY({ ground: it.ground || groundDefault || 'terrain', level: it.level ?? levelDefault, yOffset: it.yOffset || 0 }, ix, iyN);
        dummy.position.set(ix, iy, -iyN);
        dummy.rotation.set(it.rotX || 0, it.rotY || 0, it.rotZ || 0);
        const s = it.scale ?? 1;
        dummy.scale.set(it.sx ?? s, it.sy ?? s, it.sz ?? s);
        dummy.updateMatrix();
        m4.multiplyMatrices(dummy.matrix, localM);
        im.setMatrixAt(i, m4);
      }
      im.instanceMatrix.needsUpdate = true;
      im.computeBoundingSphere();
      out.add(im);
    }
    return out;
  }

  _ensureSpot(spot, priority = 2) {
    let st = this.active.get(spot.id);
    if (st) return st;
    const g = new THREE.Group();
    g.name = `photo-spot:${spot.id}`;
    g.visible = false;
    this.group.add(g);
    const nearG = new THREE.Group();
    const midG = new THREE.Group();
    nearG.name = 'near';
    midG.name = 'mid';
    g.add(nearG);
    g.add(midG);
    st = { group: g, nearG, midG, hasMid: !!(spot.midGlb || spot.instances?.some((i) => i.midGlb) || spot.instanced?.some((i) => i.midGlb)), ready: false, loading: true };
    this.active.set(spot.id, st);

    const tasks = [];
    const items = spot.instances?.length ? spot.instances : (spot.glb ? [{
      glb: spot.glb, midGlb: spot.midGlb, x: spot.x, yN: spot.yN, ground: spot.ground || 'terrain',
      level: spot.level, yOffset: spot.yOffset || 0, rotY: spot.rotY || 0, scale: spot.scale || 1,
      noShadow: !!spot.noShadow,
    }] : []);

    const placeClone = (tpl, item, targetG) => {
      if (!tpl) return;
      const clone = tpl.clone(true);
      const ix = item.x ?? spot.x;
      const iyN = item.yN ?? spot.yN;
      const iy = this._placeY(item, ix, iyN);
      clone.position.set(ix, iy, -iyN);
      if (item.rotY) clone.rotation.y = item.rotY;
      if (Array.isArray(item.scale)) clone.scale.set(item.scale[0], item.scale[1], item.scale[2]);
      else if (item.scale && item.scale !== 1) clone.scale.setScalar(item.scale);
      if (item.noShadow) {
        clone.userData.noShadow = true;
        clone.traverse((o) => { if (o.isMesh) { o.castShadow = false; o.userData.noShadow = true; } });
      }
      clone.updateMatrixWorld(true);
      targetG.add(clone);
    };

    for (const item of items) {
      tasks.push(this._loadGLB(item.glb, priority).then((tpl) => placeClone(tpl, item, item.midGlb ? nearG : g)));
      if (item.midGlb) {
        tasks.push(this._loadGLB(item.midGlb, priority).then((tpl) => placeClone(tpl, item, midG)));
      }
    }

    for (const batch of spot.instanced || []) {
      const list = typeof batch.transforms === 'function' ? batch.transforms(this.terrain) : (batch.transforms || []);
      if (!list.length) continue;
      tasks.push(this._loadGLB(batch.glb, priority).then((tpl) => {
        if (!tpl) return;
        const ig = this._buildInstanced(tpl, list, batch.ground || spot.ground, batch.level ?? spot.level);
        (batch.midGlb ? nearG : g).add(ig);
      }));
      if (batch.midGlb) {
        tasks.push(this._loadGLB(batch.midGlb, priority).then((tpl) => {
          if (!tpl) return;
          midG.add(this._buildInstanced(tpl, list, batch.ground || spot.ground, batch.level ?? spot.level));
        }));
      }
    }

    if (spot.trees?.length && this.trees?.placed) {
      const tg = this.trees.placed(spot.trees);
      tg.name = `photo-spot-trees:${spot.id}`;
      g.add(tg);
    }

    Promise.all(tasks).then(() => {
      st.loading = false;
      st.ready = true;
    });
    return st;
  }

  prefetch(pos) {
    if (!pos) return;
    const px = pos.x, pyN = -pos.z;
    for (let i = 0; i < PHOTO_SPOTS.length; i++) {
      const s = PHOTO_SPOTS[i];
      const r = (s.radius || 1600) + 300;
      if (Math.hypot(px - s.x, pyN - s.yN) <= r) {
        this._ensureSpot(s, 3);
      }
    }
  }

  update(camera, fastFly = false) {
    if (!PHOTO_SPOTS.length) return;
    this._applyHouseHides();
    if (fastFly && this._lastCam.distanceTo(camera.position) < 80) return;
    this._lastCam.copy(camera.position);
    const px = camera.position.x, pyN = -camera.position.z;
    const camGround = this.terrain.heightAt(px, pyN) * this.meta.vert_exag;
    const alt = camera.position.y - camGround;

    for (let i = 0; i < PHOTO_SPOTS.length; i++) {
      const s = PHOTO_SPOTS[i];
      const r = s.radius || 1600;
      const maxAlt = s.maxAlt || 1200;
      const d = Math.hypot(px - s.x, pyN - s.yN);
      const want = d <= r && alt <= maxAlt;
      const st = this.active.get(s.id);
      if (want) {
        const cur = st || this._ensureSpot(s, 2);
        if (cur.ready) {
          cur.group.visible = true;
          if (cur.hasMid) {
            const nearR = s.nearR || 450;
            const useNear = d <= nearR && alt <= Math.min(maxAlt, nearR);
            cur.nearG.visible = useNear;
            cur.midG.visible = !useNear;
          }
        }
      } else if (st) {
        if (d > r + 250 || alt > maxAlt + 250) st.group.visible = false;
      }
    }
  }
}
