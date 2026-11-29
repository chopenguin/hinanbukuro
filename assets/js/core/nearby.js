/**
 * 附近防災用品補給店家查詢與線上地圖載入工具。
 *
 * 設計原則：
 * - 完全線上即時取得：地圖程式庫（Leaflet）、圖磚與店家資料皆不下載、不存入本機儲存或離線快取。
 * - 台灣在地化分類：優先找出小北百貨、五金行、特力屋、生活百貨、全聯、家樂福、大賣場、藥局、藥妝、戶外露營店，
 *   並可按需顯示 24H 超商。
 * - 高可用雙引擎：台灣地區優先使用高速免金鑰的 QLever OSM Planet SPARQL 服務，
 *   並以多個 Overpass API 公開節點作為自動容錯備援；海外地區自動改以 Overpass 優先。
 * - 一鍵跳轉 Google Maps 導航（https://www.google.com/maps/dir/?api=1&destination=lat,lng）。
 */
import { distanceMeters, bearingZh } from './safety.js';

const LEAFLET_CDNS = [
  {
    css: 'https://cdn.jsdelivr.net/npm/leaflet@1.9.4/dist/leaflet.css',
    js: 'https://cdn.jsdelivr.net/npm/leaflet@1.9.4/dist/leaflet.js',
  },
  {
    css: 'https://unpkg.com/leaflet@1.9.4/dist/leaflet.css',
    js: 'https://unpkg.com/leaflet@1.9.4/dist/leaflet.js',
  },
];

const QLEVER_ENDPOINT = 'https://qlever.dev/api/osm-planet';
const OVERPASS_ENDPOINTS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
];
const NOMINATIM_ENDPOINT = 'https://nominatim.openstreetmap.org/search';
const ARCGIS_GEO_ENDPOINT =
  'https://geocode.arcgis.com/arcgis/rest/services/World/GeocodeServer/findAddressCandidates';
const PHOTON_ENDPOINT = 'https://photon.komoot.io/api/';

export const DEFAULT_CENTER = {
  lat: 25.0478,
  lng: 121.517,
  label: '台北車站（預設預覽位置）',
};

export const RADIUS_OPTIONS = [1000, 2000, 3000];

/** 台灣防災補給通路分類 */
export const STORE_GROUPS = [
  {
    id: 'hardware',
    label: '五金百貨',
    shortLabel: '五金百貨',
    icon: 'tools',
    tone: 'warn',
    color: '#d97706',
    supplies: '手電筒・電池・哨子・雨衣・暖暖包・工具',
    kitCats: ['light', 'tools', 'hygiene', 'food'],
    examples: '小北百貨、振宇五金、特力屋、生活百貨、寶雅、大創',
    gmKeyword: '小北百貨 五金百貨',
  },
  {
    id: 'market',
    label: '量販超市',
    shortLabel: '量販超市',
    icon: 'water',
    tone: 'info',
    color: '#168ae0',
    supplies: '瓶裝水・泡麵罐頭・營養口糧・濕紙巾・電池',
    kitCats: ['water', 'food', 'hygiene', 'light'],
    examples: '全聯、家樂福、大潤發、愛買、好市多、美廉社',
    gmKeyword: '全聯 家樂福 超市',
  },
  {
    id: 'pharmacy',
    label: '藥局藥妝',
    shortLabel: '藥局藥妝',
    icon: 'firstaid',
    tone: 'danger',
    color: '#d12b27',
    supplies: '急救包・OK繃・紗布優碘・口罩酒精・常備藥',
    kitCats: ['firstaid', 'hygiene'],
    examples: '屈臣氏、康是美、大樹藥局、杏一、維康、社區藥局',
    gmKeyword: '藥局 屈臣氏 康是美',
  },
  {
    id: 'outdoor',
    label: '戶外露營',
    shortLabel: '戶外露營',
    icon: 'light',
    tone: 'safe',
    color: '#107a57',
    supplies: '高流明頭燈・保暖毯・濾水壺・求生哨・多功能刀',
    kitCats: ['light', 'tools', 'water'],
    examples: '迪卡儂、城市綠洲、登山友、百岳、露營用品店',
    gmKeyword: '登山 露營 戶外用品',
  },
  {
    id: 'convenience',
    label: '24H 超商',
    shortLabel: '超商',
    icon: 'store',
    tone: 'slate',
    color: '#475569',
    supplies: '瓶裝水・行動糧・雨衣・電池・暖暖包（救急）',
    kitCats: ['water', 'food', 'tools', 'hygiene'],
    examples: '7-ELEVEN、全家、萊爾富、OK 超商',
    gmKeyword: '便利商店',
    onDemand: true,
  },
];

export const STORE_GROUP_MAP = Object.fromEntries(STORE_GROUPS.map((g) => [g.id, g]));

/** 台灣熱門防災補給重點通路關鍵字（優先加權與推薦標記） */
const FEATURED_BRANDS = [
  { re: /小北百貨|小北/i, group: 'hardware', badge: '24H 熱門補給', is24hHint: true },
  { re: /振宇五金/i, group: 'hardware', badge: '專業五金' },
  { re: /特力屋|B&Q/i, group: 'hardware', badge: '居家防災五金' },
  { re: /寶家|POYA\s*HOME/i, group: 'hardware', badge: '五金百貨' },
  { re: /勝立|金興發|光南|九乘九|大創|DAISO|生活百貨|五金百貨|百貨行/i, group: 'hardware', badge: '生活百貨' },
  { re: /寶雅|POYA/i, group: 'hardware', badge: '生活日用' },
  { re: /宜得利|NITORI|無印良品|MUJI/i, group: 'hardware', badge: '居家日用' },
  { re: /全聯|PX\s*Mart/i, group: 'market', badge: '民生補貨' },
  { re: /家樂福|Carrefour/i, group: 'market', badge: '大型量販' },
  { re: /大潤發|RT-?Mart|大全聯/i, group: 'market', badge: '大型量販' },
  { re: /愛買|a\.mart/i, group: 'market', badge: '大型量販' },
  { re: /好市多|Costco/i, group: 'market', badge: '大包裝囤貨' },
  { re: /美廉社|Simple\s*Mart|楓康|喜互惠/i, group: 'market', badge: '社區超市' },
  { re: /屈臣氏|Watsons/i, group: 'pharmacy', badge: '急救藥妝' },
  { re: /康是美|COSMED/i, group: 'pharmacy', badge: '急救藥妝' },
  { re: /杏一|維康/i, group: 'pharmacy', badge: '醫療器材' },
  { re: /大樹藥局|丁丁藥局|啄木鳥藥局|佑全|躍獅|日藥本舖|松本清|Tomod/i, group: 'pharmacy', badge: '連鎖藥局' },
  { re: /迪卡儂|Decathlon/i, group: 'outdoor', badge: '戶外裝備' },
  { re: /城市綠洲|登山友|百岳|早點名|野遊風|歐都納|Atunas|Snow\s*Peak|Coleman/i, group: 'outdoor', badge: '登山露營' },
  { re: /7-?ELEVEN|7-?11|統一超商|全家|FamilyMart|萊爾富|Hi-?Life|OK\s*mart|OK超商/i, group: 'convenience', badge: '24H 救急', is24hHint: true },
];

/** 排除與防災物資採買無關的精品百貨、服飾、球具、非零售批發 */
const EXCLUDE_NAME_RE =
  /遠東百貨|大遠百|新光三越|SOGO|太平洋崇光|誠品|微風廣場|微風南山|微風信義|微風南京|微風台北|漢神|夢時代|京站|統一時代|美麗華|板橋大遠百|環球購物|Global\s*Mall|BELLAVITA|ATT\s*4\s*FUN|MITSUI|三井|高爾夫|羽球|網球|桌球|撞球|泳衣|比基尼|釣具|腳踏車|自行車|單車|美甲|美睫|美容|紋繡|婚紗|珠寶|銀樓|花藝|花店|寵物美容/i;

const OUTDOOR_SPORTS_RE = /迪卡儂|Decathlon|登山|露營|戶外|野營|山野|百岳|城市綠洲|早點名|歐都納|野遊|探險|裝備/i;
const HARDWARE_MISC_EXCLUDE_RE = /鋁門窗|鐵捲門|捲門|玻璃行|裝潢|油漆工程|冷氣空調|大理石|磁磚|衛浴設備|廚具行|鎖印|配鎖|刻印|薄片/i;

/** 本次分頁記憶體暫存（不寫入 localStorage 或 Cache Storage，重新整理即清空） */
const sessionCache = new Map();

/* ------------------------------------------------------ Google Maps URLs */

/** 產生 Google Maps 一鍵導航連結（精準座標，讓手機直接進入導航模式） */
export function googleMapsNavUrl(lat, lng) {
  const y = Number(lat).toFixed(6);
  const x = Number(lng).toFixed(6);
  return `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(`${y},${x}`)}`;
}

/** 在 Google Maps 查看該店家詳情（看即時營業與街景） */
export function googleMapsPlaceUrl(store) {
  const q = store.address ? `${store.name} ${store.address}` : store.name;
  return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(q)}`;
}

/** 備援：直接在 Google Maps 搜尋附近特定防災關鍵字 */
export function googleMapsNearbySearchUrl(keyword, center = null) {
  if (center && Number.isFinite(center.lat) && Number.isFinite(center.lng)) {
    const y = Number(center.lat).toFixed(5);
    const x = Number(center.lng).toFixed(5);
    return `https://www.google.com/maps/search/${encodeURIComponent(keyword)}/@${y},${x},15z`;
  }
  return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(`附近 ${keyword}`)}`;
}

/* ----------------------------------------------------- 動態載入 Leaflet */

let leafletPromise = null;

function injectStylesheet(href) {
  return new Promise((resolve, reject) => {
    const existing = document.querySelector(`link[data-leaflet-css="${href}"]`);
    if (existing) {
      resolve();
      return;
    }
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = href;
    link.crossOrigin = 'anonymous';
    link.dataset.leafletCss = href;
    link.onload = () => resolve();
    link.onerror = () => {
      link.remove();
      reject(new Error('Leaflet CSS 載入失敗'));
    };
    document.head.appendChild(link);
  });
}

function injectScript(src) {
  return new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = src;
    script.async = true;
    script.crossOrigin = 'anonymous';
    script.onload = () => {
      if (window.L) resolve(window.L);
      else reject(new Error('Leaflet 初始化失敗'));
    };
    script.onerror = () => {
      script.remove();
      reject(new Error('Leaflet JS 載入失敗'));
    };
    document.head.appendChild(script);
  });
}

/** 線上動態載入 Leaflet 程式庫（不下載至本機專案） */
export function loadLeaflet() {
  if (window.L) return Promise.resolve(window.L);
  if (!leafletPromise) {
    leafletPromise = (async () => {
      let lastErr = null;
      for (const cdn of LEAFLET_CDNS) {
        try {
          await injectStylesheet(cdn.css);
          const L = await injectScript(cdn.js);
          return L;
        } catch (err) {
          lastErr = err;
        }
      }
      throw lastErr || new Error('無法載入線上地圖元件，請確認網路連線');
    })().catch((err) => {
      leafletPromise = null;
      throw err;
    });
  }
  return leafletPromise;
}

/* ------------------------------------------------------- 座標與分類處理 */

function isInTaiwan(lat, lng) {
  return lat >= 21.5 && lat <= 26.5 && lng >= 118.0 && lng <= 123.0;
}

function boundingBox(lat, lng, radiusMeters) {
  const dLat = radiusMeters / 111320;
  const dLng = radiusMeters / (111320 * Math.max(0.2, Math.cos((lat * Math.PI) / 180)));
  return {
    south: lat - dLat,
    north: lat + dLat,
    west: lng - dLng,
    east: lng + dLng,
  };
}

function parseWktPoint(wkt) {
  const m = String(wkt || '').match(/POINT\s*\(\s*([-\d.]+)\s+([-\d.]+)\s*\)/i);
  if (!m) return null;
  const lng = Number(m[1]);
  const lat = Number(m[2]);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  return { lat, lng };
}

function is24Hours(hoursStr) {
  const s = String(hoursStr || '').trim().toLowerCase();
  if (!s) return false;
  return s === '24/7' || s.includes('24/7') || s.includes('00:00-24:00') || s.includes('24小時');
}

export function formatOpeningHours(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (is24Hours(s)) return '24 小時營業';
  return s
    .replace(/Mo-Su/gi, '每日')
    .replace(/Mo-Fr/gi, '週一至五')
    .replace(/Sa-Su/gi, '週末')
    .replace(/Su-Th/gi, '週日至四')
    .replace(/Fr-Sa/gi, '週五六')
    .replace(/;\s*/g, '・');
}

function buildAddress({ street = '', housenumber = '', full = '' } = {}) {
  const cleanFull = String(full || '').trim();
  if (cleanFull) return cleanFull;
  const st = String(street || '').trim();
  const num = String(housenumber || '').trim();
  if (st && num) {
    const suffix = /[號樓室]$/.test(num) ? '' : '號';
    return `${st}${num}${suffix}`;
  }
  return st || '';
}

function defaultNameForTag(shop, amenity) {
  if (amenity === 'pharmacy') return '社區藥局';
  const labels = {
    hardware: '五金行',
    variety_store: '生活百貨',
    doityourself: '居家五金賣場',
    supermarket: '生鮮超市',
    hypermarket: '量販大賣場',
    wholesale: '量販批發賣場',
    chemist: '藥妝店',
    medical_supply: '醫療器材行',
    outdoor: '戶外登山用品店',
    camping: '露營用品店',
    houseware: '生活用品店',
    general: '日用雜貨店',
    convenience: '便利商店',
  };
  return labels[shop] || '';
}

function classifyStore(raw) {
  const name = String(raw.name || raw.brand || '').trim();
  const shop = String(raw.shop || '').trim().toLowerCase();
  const amenity = String(raw.amenity || '').trim().toLowerCase();
  const combined = `${name} ${raw.brand || ''}`.trim();

  if (combined && EXCLUDE_NAME_RE.test(combined)) return null;

  /* 1. 優先比對台灣知名防災補給品牌 */
  for (const rule of FEATURED_BRANDS) {
    if (rule.re.test(combined)) {
      const hoursText = formatOpeningHours(raw.hours);
      return {
        groupId: rule.group,
        featured: true,
        badge: rule.badge,
        is24h: is24Hours(raw.hours) || Boolean(rule.is24hHint && !hoursText),
        hoursText: hoursText || (rule.is24hHint ? '多為 24 小時（請以現場為準）' : ''),
      };
    }
  }

  /* 2. 一般 OSM 類別規則 */
  if (amenity === 'pharmacy' || shop === 'chemist' || shop === 'medical_supply') {
    return {
      groupId: 'pharmacy',
      featured: shop === 'medical_supply',
      badge: shop === 'medical_supply' ? '醫療器材' : '',
      is24h: is24Hours(raw.hours),
      hoursText: formatOpeningHours(raw.hours),
    };
  }

  if (shop === 'outdoor' || shop === 'camping') {
    return {
      groupId: 'outdoor',
      featured: true,
      badge: '戶外裝備',
      is24h: is24Hours(raw.hours),
      hoursText: formatOpeningHours(raw.hours),
    };
  }

  if (shop === 'sports') {
    if (!OUTDOOR_SPORTS_RE.test(combined)) return null;
    return {
      groupId: 'outdoor',
      featured: true,
      badge: '戶外裝備',
      is24h: is24Hours(raw.hours),
      hoursText: formatOpeningHours(raw.hours),
    };
  }

  if (shop === 'supermarket' || shop === 'hypermarket' || shop === 'wholesale') {
    return {
      groupId: 'market',
      featured: shop === 'hypermarket' || shop === 'wholesale',
      badge: shop === 'hypermarket' ? '量販賣場' : '',
      is24h: is24Hours(raw.hours),
      hoursText: formatOpeningHours(raw.hours),
    };
  }

  if (
    shop === 'hardware' ||
    shop === 'variety_store' ||
    shop === 'doityourself' ||
    shop === 'houseware' ||
    shop === 'general'
  ) {
    if (HARDWARE_MISC_EXCLUDE_RE.test(combined)) return null;
    const isVariety = shop === 'variety_store' || /百貨|五金賣場|五金行/i.test(combined);
    return {
      groupId: 'hardware',
      featured: shop === 'variety_store' || shop === 'doityourself',
      badge: isVariety ? '五金百貨' : '',
      is24h: is24Hours(raw.hours),
      hoursText: formatOpeningHours(raw.hours),
    };
  }

  if (shop === 'convenience') {
    return {
      groupId: 'convenience',
      featured: false,
      badge: '',
      is24h: is24Hours(raw.hours),
      hoursText: formatOpeningHours(raw.hours),
    };
  }

  /* department_store 只有在上面 FEATURED_BRANDS 命中時才收錄，其餘精品百貨忽略 */
  return null;
}

function normalizeAndRank(rawList, center, radiusMeters) {
  const dedup = new Map();

  for (const raw of rawList) {
    if (!Number.isFinite(raw.lat) || !Number.isFinite(raw.lng)) continue;
    const dist = distanceMeters(center.lat, center.lng, raw.lat, raw.lng);
    if (dist === null || dist > radiusMeters + 120) continue;

    const classified = classifyStore(raw);
    if (!classified) continue;

    const name = String(raw.name || raw.brand || '').trim() || defaultNameForTag(raw.shop, raw.amenity);
    if (!name) continue;

    /* 同名且座標極接近（< 35m）視為同一店面去重（例如 node 與 building polygon 重複標記） */
    const bucketKey = `${classified.groupId}:${name}:${Math.round(raw.lat * 2500)}:${Math.round(raw.lng * 2500)}`;
    const prev = dedup.get(bucketKey);

    const address = buildAddress(raw);
    const group = STORE_GROUP_MAP[classified.groupId];
    const item = {
      id: raw.id || bucketKey,
      name,
      groupId: classified.groupId,
      groupLabel: group.label,
      tone: group.tone,
      icon: group.icon,
      color: group.color,
      supplies: group.supplies,
      kitCats: group.kitCats,
      badge: classified.badge,
      featured: classified.featured,
      is24h: classified.is24h,
      hours: classified.hoursText,
      phone: String(raw.phone || '').trim(),
      address,
      lat: raw.lat,
      lng: raw.lng,
      distance: dist,
      bearing: bearingZh(center.lat, center.lng, raw.lat, raw.lng),
      navUrl: googleMapsNavUrl(raw.lat, raw.lng),
      placeUrl: googleMapsPlaceUrl({ name, address }),
    };

    if (!prev || (item.address.length + item.hours.length > prev.address.length + prev.hours.length)) {
      dedup.set(bucketKey, item);
    }
  }

  return [...dedup.values()].sort((a, b) => a.distance - b.distance);
}

/* ----------------------------------------------------- 引擎 1：QLever OSM */

async function queryQLever(center, radiusMeters, { includeConvenience = false, signal } = {}) {
  const box = boundingBox(center.lat, center.lng, radiusMeters);
  const shopValues = includeConvenience
    ? '"convenience"'
    : '"hardware" "variety_store" "doityourself" "supermarket" "hypermarket" "chemist" "medical_supply" "outdoor" "camping" "houseware" "general" "wholesale" "department_store" "sports"';

  const corePattern = includeConvenience
    ? `?item osmkey:shop ?shop . VALUES ?shop { ${shopValues} }`
    : `{
        ?item osmkey:shop ?shop .
        VALUES ?shop { ${shopValues} }
      }
      UNION
      {
        ?item osmkey:amenity "pharmacy" .
        BIND("pharmacy" AS ?amenity)
      }`;

  const sparql = `
PREFIX geo: <http://www.opengis.net/ont/geosparql#>
PREFIX geof: <http://www.opengis.net/def/function/geosparql/>
PREFIX osmkey: <https://www.openstreetmap.org/wiki/Key:>
PREFIX ogc: <http://www.opengis.net/rdf#>
PREFIX osmrel: <https://www.openstreetmap.org/relation/>

SELECT ?item ?name ?shop ?amenity ?hours ?phone ?brand ?street ?housenumber (geof:centroid(?geom) AS ?pt) WHERE {
  osmrel:449220 ogc:sfContains ?item .
  ${corePattern}
  ?item geo:hasGeometry/geo:asWKT ?geom .
  FILTER(
    geof:latitude(?geom) >= ${box.south.toFixed(5)} &&
    geof:latitude(?geom) <= ${box.north.toFixed(5)} &&
    geof:longitude(?geom) >= ${box.west.toFixed(5)} &&
    geof:longitude(?geom) <= ${box.east.toFixed(5)}
  )
  OPTIONAL { ?item osmkey:name ?name }
  OPTIONAL { ?item osmkey:brand ?brand }
  OPTIONAL { ?item osmkey:opening_hours ?hours }
  OPTIONAL { ?item osmkey:phone ?phone }
  OPTIONAL { ?item <https://www.openstreetmap.org/wiki/Key:addr:street> ?street }
  OPTIONAL { ?item <https://www.openstreetmap.org/wiki/Key:addr:housenumber> ?housenumber }
}
LIMIT ${includeConvenience ? 80 : 220}`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 14000);
  const onAbort = () => controller.abort();
  signal?.addEventListener('abort', onAbort, { once: true });

  try {
    const res = await fetch(QLEVER_ENDPOINT, {
      method: 'POST',
      signal: controller.signal,
      headers: {
        Accept: 'application/sparql-results+json',
        'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
      },
      body: new URLSearchParams({ query: sparql }),
    });
    if (!res.ok) throw new Error(`QLever HTTP ${res.status}`);
    const data = await res.json();
    const rows = data?.results?.bindings || [];

    return rows
      .map((row) => {
        const val = (k) => row?.[k]?.value || '';
        const pt = parseWktPoint(val('pt'));
        if (!pt) return null;
        return {
          id: val('item'),
          name: val('name'),
          brand: val('brand'),
          shop: val('shop'),
          amenity: val('amenity'),
          hours: val('hours'),
          phone: val('phone'),
          street: val('street'),
          housenumber: val('housenumber'),
          lat: pt.lat,
          lng: pt.lng,
        };
      })
      .filter(Boolean);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

/* --------------------------------------------------- 引擎 2：Overpass 備援 */

async function queryOverpass(center, radiusMeters, { includeConvenience = false, signal } = {}) {
  const box = boundingBox(center.lat, center.lng, radiusMeters);
  const bboxStr = `${box.south.toFixed(5)},${box.west.toFixed(5)},${box.north.toFixed(5)},${box.east.toFixed(5)}`;
  const ql = includeConvenience
    ? `[out:json][timeout:10][bbox:${bboxStr}];(nw["shop"="convenience"];);out center tags 80;`
    : `[out:json][timeout:10][bbox:${bboxStr}];(
        nw["shop"~"^(hardware|variety_store|doityourself|supermarket|hypermarket|chemist|medical_supply|outdoor|camping|houseware|general|wholesale|department_store|sports)$"];
        nw["amenity"="pharmacy"];
      );out center tags 200;`;

  let lastErr = null;
  for (const endpoint of OVERPASS_ENDPOINTS) {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 9000);
    const onAbort = () => controller.abort();
    signal?.addEventListener('abort', onAbort, { once: true });

    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        signal: controller.signal,
        headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
        body: new URLSearchParams({ data: ql }),
      });
      if (!res.ok) throw new Error(`Overpass HTTP ${res.status}`);
      const data = await res.json();
      const els = data?.elements || [];

      return els
        .map((e) => {
          const lat = e.lat ?? e.center?.lat;
          const lng = e.lon ?? e.center?.lon;
          const t = e.tags || {};
          if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
          return {
            id: `${e.type}/${e.id}`,
            name: t['name:zh-Hant'] || t['name:zh'] || t.name || '',
            brand: t.brand || '',
            shop: t.shop || '',
            amenity: t.amenity || '',
            hours: t.opening_hours || '',
            phone: t.phone || t['contact:phone'] || '',
            street: t['addr:street'] || '',
            housenumber: t['addr:housenumber'] || '',
            full: t['addr:full'] || '',
            lat,
            lng,
          };
        })
        .filter(Boolean);
    } catch (err) {
      if (signal?.aborted) throw err;
      lastErr = err;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
  }

  throw lastErr || new Error('附近店家查詢逾時');
}

/* ----------------------------------------------------- 對外主要查詢函式 */

function cacheKeyOf(center, radiusMeters, kind) {
  return `${kind}:${center.lat.toFixed(3)},${center.lng.toFixed(3)}:${radiusMeters}`;
}

/**
 * 即時線上查詢附近可能販售防災用品的店家（不下載、不存本機儲存）。
 * @returns {Promise<{ stores: Array, source: string }>}
 */
export async function findNearbySupplyStores(
  center,
  { radiusMeters = 2000, includeConvenience = false, signal } = {}
) {
  const kind = includeConvenience ? 'conv' : 'core';
  const key = cacheKeyOf(center, radiusMeters, kind);
  if (sessionCache.has(key)) {
    return sessionCache.get(key);
  }

  const inTW = isInTaiwan(center.lat, center.lng);
  let rawList = null;
  let source = '';

  const runners = inTW
    ? [
        { name: 'OSM 空間索引', fn: () => queryQLever(center, radiusMeters, { includeConvenience, signal }) },
        {
          name: 'OSM 空間索引',
          fn: async () => {
            await new Promise((r) => setTimeout(r, 500));
            return queryQLever(center, radiusMeters, { includeConvenience, signal });
          },
        },
        { name: 'OSM Overpass', fn: () => queryOverpass(center, radiusMeters, { includeConvenience, signal }) },
      ]
    : [
        { name: 'OSM Overpass', fn: () => queryOverpass(center, radiusMeters, { includeConvenience, signal }) },
      ];

  let lastErr = null;
  for (const runner of runners) {
    try {
      rawList = await runner.fn();
      source = runner.name;
      break;
    } catch (err) {
      if (signal?.aborted) throw err;
      lastErr = err;
    }
  }

  if (!rawList) {
    throw lastErr || new Error('暫時無法連線至地圖店家資料庫，請稍後再試或改用 Google Maps 搜尋');
  }

  const stores = normalizeAndRank(rawList, center, radiusMeters);
  const result = { stores, source };

  /* 記憶體暫存最多保留 12 筆，避免佔用記憶體 */
  if (sessionCache.size >= 12) {
    const firstKey = sessionCache.keys().next().value;
    sessionCache.delete(firstKey);
  }
  sessionCache.set(key, result);
  return result;
}

async function searchPlaceNominatim(q, controller) {
  const params = new URLSearchParams({
    format: 'jsonv2',
    q,
    limit: '5',
    countrycodes: 'tw',
    'accept-language': 'zh-TW,zh-Hant,zh',
  });

  let res = await fetch(`${NOMINATIM_ENDPOINT}?${params}`, {
    signal: controller.signal,
    headers: { Accept: 'application/json' },
  });
  if (!res.ok) throw new Error(`Nominatim HTTP ${res.status}`);
  let rows = await res.json();

  if (!Array.isArray(rows) || !rows.length) {
    params.delete('countrycodes');
    res = await fetch(`${NOMINATIM_ENDPOINT}?${params}`, {
      signal: controller.signal,
      headers: { Accept: 'application/json' },
    });
    if (res.ok) rows = await res.json();
  }

  return (Array.isArray(rows) ? rows : [])
    .map((r) => {
      const lat = Number(r.lat);
      const lng = Number(r.lon);
      if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
      const parts = String(r.display_name || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      const label = String(r.name || parts[0] || q).trim();
      const sub = parts.slice(1, 4).join('・');
      return { label, sub, lat, lng };
    })
    .filter(Boolean);
}

async function searchPlaceArcGIS(q, signal) {
  const params = new URLSearchParams({
    SingleLine: q,
    f: 'json',
    maxLocations: '5',
    outFields: 'PlaceName,Place_addr',
    countryCode: 'TWN',
  });
  let res = await fetch(`${ARCGIS_GEO_ENDPOINT}?${params}`, {
    signal,
    headers: { Accept: 'application/json' },
  });
  if (!res.ok) throw new Error(`ArcGIS HTTP ${res.status}`);
  let data = await res.json();
  let list = data?.candidates || [];

  if (!list.length) {
    params.delete('countryCode');
    res = await fetch(`${ARCGIS_GEO_ENDPOINT}?${params}`, {
      signal,
      headers: { Accept: 'application/json' },
    });
    if (res.ok) {
      data = await res.json();
      list = data?.candidates || [];
    }
  }

  return list
    .map((c) => {
      const lat = Number(c?.location?.y);
      const lng = Number(c?.location?.x);
      if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
      const label = String(c?.attributes?.PlaceName || c?.address || q).trim();
      const sub = String(c?.attributes?.Place_addr || c?.address || '').trim();
      return { label, sub: sub === label ? '' : sub, lat, lng };
    })
    .filter(Boolean);
}

async function searchPlacePhoton(q, signal) {
  const params = new URLSearchParams({
    q,
    limit: '5',
    lat: '23.9738',
    lon: '120.982',
  });
  const res = await fetch(`${PHOTON_ENDPOINT}?${params}`, {
    signal,
    headers: { Accept: 'application/json' },
  });
  if (!res.ok) throw new Error(`Photon HTTP ${res.status}`);
  const data = await res.json();
  return (data?.features || [])
    .map((f) => {
      const coords = f?.geometry?.coordinates;
      const p = f?.properties || {};
      const lng = Number(coords?.[0]);
      const lat = Number(coords?.[1]);
      if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
      const label = String(p.name || p.street || p.city || q).trim();
      const sub = [p.city, p.district, p.street, p.country].filter(Boolean).join('・');
      return { label, sub, lat, lng };
    })
    .filter(Boolean);
}

/**
 * 線上地點／地址搜尋（Nominatim → ArcGIS → Photon 獨立逾時自動備援，免金鑰、不存本機）。
 * @returns {Promise<Array<{ label: string, sub: string, lat: number, lng: number }>>}
 */
export async function searchPlace(query, { signal } = {}) {
  const q = String(query || '').trim();
  if (!q) return [];

  const providers = [
    (sig) => searchPlaceNominatim(q, { signal: sig }),
    (sig) => searchPlaceArcGIS(q, sig),
    (sig) => searchPlacePhoton(q, sig),
  ];

  let lastErr = null;
  for (const run of providers) {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4500);
    const onAbort = () => controller.abort();
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      const list = await run(controller.signal);
      if (list.length) return list;
    } catch (err) {
      if (signal?.aborted) throw err;
      lastErr = err;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
  }
  if (lastErr) throw lastErr;
  return [];
}
