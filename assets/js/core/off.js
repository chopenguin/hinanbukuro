/**
 * 條碼查詢與台灣商品分類／單位自動推斷。
 * 僅查詢自建離線商品庫（assets/data/barcodes.json），完全離線可用、不連線外部 API。
 */

const BUILTIN_DB_URL = new URL('../../data/barcodes.json', import.meta.url).href;

let builtinDbPromise = null;

const CATEGORY_RULES = [
  {
    id: 'water',
    unit: '瓶',
    keys: [
      '包裝飲用水',
      '礦泉水',
      '天然水',
      '純水',
      '竹炭水',
      '海洋水',
      '離子水',
      '氣泡水',
      '飲用水',
      '飲料水',
      '礦泉',
      '桶裝水',
      '舒跑',
      '寶礦力',
      '多喝水',
      'evian',
      'volvic',
      'mineral water',
      'drinking water',
      'spring water',
      'water',
    ],
  },
  {
    id: 'hygiene',
    unit: '包',
    keys: [
      '酒精濕紙巾',
      '濕紙巾',
      '柔濕巾',
      '潔膚巾',
      '濕巾',
      '乾洗手',
      '衛生紙',
      '面紙',
      '紙巾',
      '口罩',
      '香皂',
      '肥皂',
      '洗手乳',
      '洗手',
      '沐浴乳',
      '沐浴',
      '洗髮',
      '牙刷',
      '牙膏',
      '牙線',
      '衛生棉',
      '尿布',
      'mask',
      'tissue',
      'wipe',
      'soap',
      'shampoo',
      'toothpaste',
      'sanitary',
      'diaper',
      'hygiene',
    ],
  },
  {
    id: 'firstaid',
    unit: '盒',
    keys: [
      '棉花棒',
      'ok繃',
      '創可貼',
      '繃帶',
      '紗布',
      '優碘',
      '酒精棉',
      '藥用酒精',
      '酒精',
      '急救包',
      '急救箱',
      '食鹽水',
      '藥膏',
      '止痛',
      '成藥',
      'bandage',
      'plaster',
      'medicine',
      'pharmaceutical',
      'first-aid',
      'medical',
    ],
  },
  {
    id: 'light',
    unit: '顆',
    keys: ['電池', '手電筒', '頭燈', '行動電源', '蠟燭', '照明', 'battery', 'batteries', 'flashlight', 'lamp', 'bulb'],
  },
  {
    id: 'tools',
    unit: '個',
    keys: ['哨子', '口哨', '求生哨', '雨衣', '暖暖包', '刀', '繩', '手套', '膠帶', '剪刀', '打火機', '開罐器', 'tape', 'rope', 'knife', 'tool', 'glove'],
  },
  {
    id: 'docs',
    unit: '份',
    keys: ['現金', '證件', '身分證', '健保卡', '護照', '保單', '存摺', '影本'],
  },
  {
    id: 'food',
    unit: '包',
    keys: [
      '泡麵',
      '杯麵',
      '拉麵',
      '拌麵',
      '炸醬麵',
      '炸酱麵',
      '牛肉麵',
      '乾麵',
      '炒麵',
      '麵條',
      '湯麵',
      '脆麵',
      '科學麵',
      '炒面',
      '汤面',
      '冬粉',
      '餅乾',
      '蛋白餅',
      '蘇打餅',
      '小熊餅',
      '夾心餅',
      '威化餅',
      '脆餅',
      '煎餅',
      '米餅',
      '仙貝',
      '蛋捲',
      '泡芙',
      '洋芋片',
      '薯片',
      '堅果',
      '肉乾',
      '麥片',
      '八寶粥',
      '罐頭',
      '調理包',
      '花生醬',
      '能量棒',
      '口糧',
      '燕麥',
      '精鹽',
      '鹽',
      '巧克力',
      '糖果',
      '飲',
      '乳酸',
      '茶',
      '咖啡',
      '牛奶',
      '保久乳',
      '豆漿',
      'snack',
      'biscuit',
      'cracker',
      'cookie',
      'cereal',
      'canned',
      'noodle',
      'rice',
      'food',
      'bread',
      'chocolate',
      'candy',
      'jam',
      'coffee',
      'tea',
      'milk',
      'beverage',
    ],
  },
];

const UNIT_PATTERNS = [
  [/(杯麵|桶麵|碗麵|杯)/i, '碗'],
  [/(罐頭|罐裝|易開罐|罐)/i, '罐'],
  [/(盒裝|盒|棉花棒|口罩)/i, '盒'],
  [/(捲)/i, '捲'],
  [/(支|手電筒|牙刷)/i, '支'],
  [/(條|能量棒|繩)/i, '條'],
  [/(件|雨衣)/i, '件'],
  [/(顆|電池|行動電源)/i, '顆'],
  [/(香皂|肥皂)/i, '個'],
  [/(\d+\s*(?:抽|入|包))|袋裝|重量包|(?<!外)包(?!裝)/i, '包'],
  [/(瓶|包裝飲用水|礦泉水|竹炭水|天然水|純水|離子水|氣泡水|ml|l\b)/i, '瓶'],
];

export function normalizeBarcode(raw) {
  const digits = String(raw || '').replace(/\D/g, '');
  return digits.length >= 8 && digits.length <= 14 ? digits : '';
}

/**
 * 依商品名稱、分類標籤與包裝容量字串推斷分類與建議單位。
 * 採用最長關鍵字優先匹配，避免「酒精濕紙巾」誤判成急救酒精。
 * @returns {{ category: string, unit: string }}
 */
export function inferItemMeta(name = '', tags = [], quantity = '') {
  const text = String(name || '');
  const haystack = [text, ...(tags || []), String(quantity || '')].join(' ').toLowerCase();

  let category = 'other';
  let defaultUnit = '個';
  let bestLen = 0;

  for (const rule of CATEGORY_RULES) {
    for (const k of rule.keys) {
      if (haystack.includes(k) && k.length > bestLen) {
        bestLen = k.length;
        category = rule.id;
        defaultUnit = rule.unit;
      }
    }
  }

  let unit = defaultUnit;
  const unitHaystack = `${text} ${quantity || ''}`;
  if (category === 'water') {
    if (/(箱)/i.test(unitHaystack)) unit = '箱';
    else if (/(罐)/i.test(unitHaystack)) unit = '罐';
    else unit = '瓶';
    return { category, unit };
  }

  for (const [re, candidate] of UNIT_PATTERNS) {
    if (re.test(unitHaystack)) {
      /* 非液體食物或急救品出現 "ml" 或 "支" 避免誤判 */
      if (candidate === '瓶' && category === 'firstaid') continue;
      if (candidate === '支' && /棉花棒/.test(unitHaystack)) continue;
      unit = candidate;
      break;
    }
  }

  return { category, unit };
}

/** 載入並快取內建自建商品條碼庫（assets/data/barcodes.json），離線亦可查詢。 */
async function loadBuiltinMap() {
  if (!builtinDbPromise) {
    builtinDbPromise = fetch(BUILTIN_DB_URL, { headers: { Accept: 'application/json' } })
      .then((res) => (res.ok ? res.json() : null))
      .then((json) => (json && typeof json.items === 'object' && json.items ? json.items : {}))
      .catch(() => ({}));
  }
  return builtinDbPromise;
}

/**
 * 查詢自建內建條碼庫（純本地靜態 JSON，不連外部網路）。
 * @returns {Promise<null|{name:string, brand:string, quantity:string, category:string, unit:string, source:string}>}
 */
export async function lookupBuiltinBarcode(barcode) {
  const code = normalizeBarcode(barcode);
  if (!code) return null;

  const map = await loadBuiltinMap();
  const entry = map[code];
  if (!entry) return null;

  const rawName = Array.isArray(entry) ? entry[0] : typeof entry === 'string' ? entry : entry?.name;
  const name = String(rawName || '').trim();
  if (!name) return null;

  const inferred = inferItemMeta(name);
  const overrideCat = Array.isArray(entry) ? entry[1] : entry?.category;
  const overrideUnit = Array.isArray(entry) ? entry[2] : entry?.unit;
  const rawVol = Array.isArray(entry) ? entry[3] : entry?.volumeMl;
  const parsedVol = Math.round(Number(rawVol));
  const volumeMl = Number.isFinite(parsedVol) && parsedVol > 0 && parsedVol <= 50000 ? parsedVol : null;
  const category = overrideCat || (volumeMl ? 'water' : inferred.category);

  return {
    name,
    brand: '',
    quantity: '',
    category,
    unit: overrideUnit || inferred.unit,
    ...(category === 'water' && volumeMl ? { volumeMl } : {}),
    source: 'builtin',
  };
}

/**
 * 主站預設查詢：查詢自建離線條碼庫（assets/data/barcodes.json）。
 * @returns {Promise<null|{name:string, brand:string, quantity:string, category:string, unit:string, source:string}>}
 */
export async function lookupBarcode(barcode) {
  return lookupBuiltinBarcode(barcode);
}
