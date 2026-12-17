/**
 * 品名／有效期限 OCR：延遲載入 PaddleOCR.js（PP-OCRv6 Small）。
 *
 * 優化重點：
 * 1. 移除模組級全域進度回呼，全面以參數傳遞 `onProgress`，徹底杜絕並發競態。
 * 2. `prepareImage` 支援 File / Blob（直接 `createImageBitmap`，免除雙重 JPEG 編解碼損失）、
 *    HTMLCanvasElement 與 Data URL 字串。
 * 3. 對齊 PP-OCRv6 實際校正的偵測參數（避免 SDK 預設的 PP-OCRv5 高閾值漏抓雷射／點陣字），
 *    並以 `limit_type: 'max'` 控制偵測尺度，兼顧速度與小字清晰度。
 * 4. 效期辨識採三階段漸進管線：原圖快速辨識 → 局部對比與暗部膨脹（連接點陣／填補空心字）
 *    → 形態學 Black-Hat 濾波（將大字距點陣效期自深色包裝與粗標題背景分離），並補齊未命中時的直向旋轉搜尋。
 * 5. 品名擷取加入欄位分欄切割、同行後續欄位截斷、跨行括號／斷字修補與簡轉繁正規化。
 */
import { findDates, pickExpiry } from './dates.js';

const SDK_URL = 'https://esm.sh/@paddleocr/paddleocr-js@0.4.2';
const MODEL_CACHE_NAME = 'hinanbukuro-ocr-models-v1';
const MODEL_TOTAL_BYTES = 30 * 1024 * 1024;
const IS_MOBILE =
  typeof navigator !== 'undefined' && /iPhone|iPad|iPod|Android|Mobile/i.test(navigator.userAgent || '');

/** rec 分數低於這個值就不當作「可信」日期，只列出來讓使用者挑 */
const TRUST_SCORE = 0.78;

const NAME_DET_PARAMS = {
  textDetLimitSideLen: IS_MOBILE ? 1088 : 1280,
  textDetLimitType: 'max',
  textDetThresh: 0.22,
  textDetBoxThresh: 0.42,
  textDetUnclipRatio: 1.65,
};

const EXPIRY_DET_PARAMS = {
  textDetLimitSideLen: 1280,
  textDetLimitType: 'max',
  textDetThresh: 0.2,
  textDetBoxThresh: 0.38,
  textDetUnclipRatio: 1.8,
};

const ENHANCED_DET_PARAMS = {
  textDetLimitSideLen: 960,
  textDetLimitType: 'max',
  textDetThresh: 0.2,
  textDetBoxThresh: 0.35,
  textDetUnclipRatio: 1.8,
};

let sdkPromise = null;
let ocrPromise = null;
const initSubscribers = new Set();
const downloads = new Map();

/* ---------------------------------------------------------------- 載入模型 */

function notifyInit(payload) {
  initSubscribers.forEach((fn) => {
    try {
      fn(payload);
    } catch {
      /* noop */
    }
  });
}

function loadSdk() {
  if (!sdkPromise) {
    sdkPromise = import(SDK_URL).catch((err) => {
      sdkPromise = null;
      throw new Error(`無法載入 OCR 元件，請確認網路連線後再試（${err?.message || '載入失敗'}）`);
    });
  }
  return sdkPromise;
}

function reportModelProgress() {
  if (!initSubscribers.size) return;
  let received = 0;
  let total = 0;
  for (const entry of downloads.values()) {
    received += entry.received;
    total += entry.total;
  }
  const expected = total || MODEL_TOTAL_BYTES;
  const ratio = Math.min(1, received / expected);
  notifyInit({ status: ratio >= 1 ? 'init' : 'models', progress: ratio, received, total: expected });
}

function isCacheableModelUrl(url) {
  return /\.(?:onnx|txt|json|wasm|bin|ort)(?:\?|$)/i.test(url) || /huggingface|jsdelivr|unpkg|esm\.sh|paddle/i.test(url);
}

async function openModelCache() {
  if (typeof caches === 'undefined') return null;
  try {
    return await caches.open(MODEL_CACHE_NAME);
  } catch {
    return null;
  }
}

/**
 * 包住 fetch：優先讀取本機 Cache Storage 永久快取（免重複下載 30MB 模型），
 * 沒命中才走網路並邊下載邊回報進度，下載成功後自動寫入本機快取。
 */
async function trackedFetch(input, init) {
  const key = typeof input === 'string' ? input : input?.url || String(input);
  const method = (init?.method || (typeof input === 'object' && input?.method) || 'GET').toUpperCase();
  const canCache = method === 'GET' && isCacheableModelUrl(key);

  if (canCache) {
    const cache = await openModelCache();
    if (cache) {
      try {
        const cached = await cache.match(key);
        if (cached && cached.ok) {
          notifyInit({ status: 'cached', progress: 1 });
          return cached;
        }
      } catch {
        /* 讀取快取失敗則走網路 */
      }
    }
  }

  const response = await fetch(input, init);
  if (!response.ok || !response.body) return response;

  const length = Number(response.headers.get('content-length')) || 0;
  const entry = { received: 0, total: length || MODEL_TOTAL_BYTES / 2 };
  downloads.set(key, entry);
  reportModelProgress();

  const reader = response.body.getReader();
  const chunks = canCache ? [] : null;
  const stream = new ReadableStream({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          controller.close();
          if (canCache && chunks) {
            const totalLen = chunks.reduce((s, c) => s + c.byteLength, 0);
            const merged = new Uint8Array(totalLen);
            let offset = 0;
            for (const c of chunks) {
              merged.set(c, offset);
              offset += c.byteLength;
            }
            const cacheHeaders = new Headers();
            const ct = response.headers.get('content-type');
            if (ct) cacheHeaders.set('content-type', ct);
            cacheHeaders.set('content-length', String(totalLen));
            openModelCache().then((cache) => {
              cache?.put(key, new Response(merged, { status: 200, headers: cacheHeaders })).catch(() => {});
            });
          }
          return;
        }
        if (chunks) chunks.push(value.slice());
        entry.received += value.byteLength;
        reportModelProgress();
        controller.enqueue(value);
      } catch (err) {
        controller.error(err);
      }
    },
    cancel(reason) {
      reader.cancel(reason).catch(() => {});
    },
  });

  const headers = new Headers(response.headers);
  headers.delete('content-encoding');
  headers.delete('content-length');
  return new Response(stream, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/**
 * 單一 OCR 實例，重複使用。
 * 行動裝置預設使用 WASM SIMD（避免部分手機瀏覽器 WebGPU 造成記憶體崩潰整頁重載），
 * 桌面裝置維持 auto（優先 WebGPU）。
 */
function getOcr(onProgress) {
  if (onProgress) initSubscribers.add(onProgress);

  if (ocrPromise) {
    return ocrPromise.finally(() => {
      if (onProgress) initSubscribers.delete(onProgress);
    });
  }

  notifyInit({ status: 'sdk', progress: 0 });

  ocrPromise = loadSdk()
    .then(({ PaddleOCR }) => {
      notifyInit({ status: 'models', progress: 0 });
      return PaddleOCR.create({
        lang: 'chinese_cht',
        ocrVersion: 'PP-OCRv6',
        textRecognitionBatchSize: IS_MOBILE ? 4 : 8,
        textDetThresh: 0.22,
        textDetBoxThresh: 0.42,
        textDetUnclipRatio: 1.7,
        ortOptions: { backend: IS_MOBILE ? 'wasm' : 'auto', numThreads: 1, simd: true },
        fetch: trackedFetch,
      });
    })
    .then((ocr) => {
      downloads.clear();
      notifyInit({ status: 'init', progress: 1 });
      return ocr;
    })
    .catch((err) => {
      ocrPromise = null;
      downloads.clear();
      throw new Error(friendlyOcrError(err));
    });

  return ocrPromise.finally(() => {
    if (onProgress) initSubscribers.delete(onProgress);
  });
}

function friendlyOcrError(err) {
  const raw = String(err?.message || err || '');
  if (/Failed to download|HTTP \d+|fetch/i.test(raw)) {
    return '辨識模型下載失敗，請確認網路連線後再試';
  }
  if (/WebGPU|GPU|adapter/i.test(raw)) {
    return '這台裝置的圖形加速無法使用，請改用其他瀏覽器或稍後再試';
  }
  return raw || 'OCR 無法使用';
}

/* ---------------------------------------------------------------- 影像前處理與強化 */

function loadImage(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('無法讀取照片'));
    img.src = src;
  });
}

function drawScaled(source, naturalW, naturalH, maxSide) {
  const scale = Math.min(1, maxSide / Math.max(naturalW, naturalH));
  const width = Math.max(1, Math.round(naturalW * scale));
  const height = Math.max(1, Math.round(naturalH * scale));

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(source, 0, 0, width, height);
  return canvas;
}

function scaleCanvas(source, maxSide) {
  if (Math.max(source.width, source.height) <= maxSide) return source;
  return drawScaled(source, source.width, source.height, maxSide);
}

/** 縮圖並保留原始色彩。支援 Blob/File、HTMLCanvasElement 與 Data URL。 */
async function prepareImage(input, { maxSide = 1440 } = {}) {
  if (typeof HTMLCanvasElement !== 'undefined' && input instanceof HTMLCanvasElement) {
    return scaleCanvas(input, maxSide);
  }

  if (typeof Blob !== 'undefined' && input instanceof Blob) {
    if ('createImageBitmap' in window) {
      try {
        const bitmap = await createImageBitmap(input);
        const canvas = drawScaled(bitmap, Math.max(bitmap.width, 1), Math.max(bitmap.height, 1), maxSide);
        bitmap.close?.();
        return canvas;
      } catch {
        /* 退回 URL.createObjectURL */
      }
    }
    const url = URL.createObjectURL(input);
    try {
      const img = await loadImage(url);
      return drawScaled(
        img,
        Math.max(img.naturalWidth || img.width, 1),
        Math.max(img.naturalHeight || img.height, 1),
        maxSide
      );
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  const img = await loadImage(input);
  return drawScaled(
    img,
    Math.max(img.naturalWidth || img.width, 1),
    Math.max(img.naturalHeight || img.height, 1),
    maxSide
  );
}

function canvasToGray(canvas) {
  const { width: w, height: h } = canvas;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  const { data } = ctx.getImageData(0, 0, w, h);
  const gray = new Uint8Array(w * h);
  for (let i = 0, p = 0; p < gray.length; i += 4, p += 1) {
    gray[p] = (data[i] * 77 + data[i + 1] * 150 + data[i + 2] * 29) >> 8;
  }
  return gray;
}

function grayToCanvas(gray, w, h) {
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  const img = ctx.createImageData(w, h);
  const d = img.data;
  for (let i = 0, p = 0; p < gray.length; i += 4, p += 1) {
    const v = gray[p];
    d[i] = v;
    d[i + 1] = v;
    d[i + 2] = v;
    d[i + 3] = 255;
  }
  ctx.putImageData(img, 0, 0);
  return canvas;
}

/** O(W*H) 可分離盒狀模糊（滑動總和） */
function boxBlurGray(src, w, h, r) {
  if (r <= 0) return src;
  const tmp = new Float32Array(w * h);
  const out = new Uint8Array(w * h);
  const inv = 1 / (r * 2 + 1);

  for (let y = 0; y < h; y += 1) {
    const row = y * w;
    let sum = 0;
    for (let dx = -r; dx <= r; dx += 1) {
      sum += src[row + (dx < 0 ? 0 : dx >= w ? w - 1 : dx)];
    }
    for (let x = 0; x < w; x += 1) {
      tmp[row + x] = sum * inv;
      const addX = x + r + 1 < w ? x + r + 1 : w - 1;
      const subX = x - r > 0 ? x - r : 0;
      sum += src[row + addX] - src[row + subX];
    }
  }

  for (let x = 0; x < w; x += 1) {
    let sum = 0;
    for (let dy = -r; dy <= r; dy += 1) {
      sum += tmp[(dy < 0 ? 0 : dy >= h ? h - 1 : dy) * w + x];
    }
    for (let y = 0; y < h; y += 1) {
      out[y * w + x] = Math.round(sum * inv);
      const addY = y + r + 1 < h ? y + r + 1 : h - 1;
      const subY = y - r > 0 ? y - r : 0;
      sum += tmp[addY * w + x] - tmp[subY * w + x];
    }
  }
  return out;
}

/** 可分離暗部膨脹（Min Filter）：連接點陣噴墨點、填補空心雷射字體 */
function minFilterGray(src, w, h, r) {
  if (r <= 0) return src;
  const tmp = new Uint8Array(w * h);
  const out = new Uint8Array(w * h);

  for (let y = 0; y < h; y += 1) {
    const row = y * w;
    for (let x = 0; x < w; x += 1) {
      let m = 255;
      const x0 = x > r ? x - r : 0;
      const x1 = x + r < w ? x + r : w - 1;
      for (let xx = x0; xx <= x1; xx += 1) {
        const v = src[row + xx];
        if (v < m) m = v;
      }
      tmp[row + x] = m;
    }
  }

  for (let y = 0; y < h; y += 1) {
    const y0 = y > r ? y - r : 0;
    const y1 = y + r < h ? y + r : h - 1;
    const row = y * w;
    for (let x = 0; x < w; x += 1) {
      let m = 255;
      for (let yy = y0; yy <= y1; yy += 1) {
        const v = tmp[yy * w + x];
        if (v < m) m = v;
      }
      out[row + x] = m;
    }
  }
  return out;
}

/** 可分離亮部膨脹（Max Filter） */
function maxFilterGray(src, w, h, r) {
  if (r <= 0) return src;
  const tmp = new Uint8Array(w * h);
  const out = new Uint8Array(w * h);

  for (let y = 0; y < h; y += 1) {
    const row = y * w;
    for (let x = 0; x < w; x += 1) {
      let m = 0;
      const x0 = x > r ? x - r : 0;
      const x1 = x + r < w ? x + r : w - 1;
      for (let xx = x0; xx <= x1; xx += 1) {
        const v = src[row + xx];
        if (v > m) m = v;
      }
      tmp[row + x] = m;
    }
  }

  for (let y = 0; y < h; y += 1) {
    const y0 = y > r ? y - r : 0;
    const y1 = y + r < h ? y + r : h - 1;
    const row = y * w;
    for (let x = 0; x < w; x += 1) {
      let m = 0;
      for (let yy = y0; yy <= y1; yy += 1) {
        const v = tmp[yy * w + x];
        if (v > m) m = v;
      }
      out[row + x] = m;
    }
  }
  return out;
}

/**
 * 強化模式一（點陣連接＋反光局部對比）：
 * 透過局部均值正規化壓平反光與陰影，再以暗部膨脹把噴墨點陣／空心字連成實心筆畫。
 */
function enhanceDotConnect(canvas) {
  const { width: w, height: h } = canvas;
  const gray = canvasToGray(canvas);
  const mean = boxBlurGray(gray, w, h, 20);
  const lc = new Uint8Array(w * h);
  for (let i = 0; i < gray.length; i += 1) {
    const v = 185 + (gray[i] - mean[i]) * 2.5;
    lc[i] = v < 0 ? 0 : v > 255 ? 255 : v;
  }
  const connected = boxBlurGray(minFilterGray(lc, w, h, 2), w, h, 1);
  return grayToCanvas(connected, w, h);
}

/**
 * 強化模式二（形態學 Black-Hat 細點隔離）：
 * 利用小半徑閉運算消除粗體印刷標題與深色包裝塊，只保留細小噴墨點陣並平滑連接成實線，
 * 專治「大字距點陣效期緊貼粗體中文標題或深色封口」的難題。
 */
function enhanceBlackHatDots(canvas) {
  const { width: w, height: h } = canvas;
  const gray = canvasToGray(canvas);
  const closed = minFilterGray(maxFilterGray(gray, w, h, 2), w, h, 2);
  const bh = new Uint8Array(w * h);
  for (let i = 0; i < gray.length; i += 1) {
    const diff = closed[i] - gray[i];
    if (diff < 18) {
      bh[i] = 255;
    } else {
      const v = 255 - diff * 3.0;
      bh[i] = v < 0 ? 0 : v > 255 ? 255 : v;
    }
  }
  const connected = boxBlurGray(minFilterGray(bh, w, h, 3), w, h, 2);
  return grayToCanvas(connected, w, h);
}

/* ---------------------------------------------------------------- 排版整理 */

function pointOf(p) {
  if (Array.isArray(p)) return { x: Number(p[0]) || 0, y: Number(p[1]) || 0 };
  return { x: Number(p?.x) || 0, y: Number(p?.y) || 0 };
}

function bboxOf(poly) {
  const points = poly.map(pointOf);
  const xs = points.map((p) => p.x);
  const ys = points.map((p) => p.y);
  const x0 = Math.min(...xs);
  const x1 = Math.max(...xs);
  const y0 = Math.min(...ys);
  const y1 = Math.max(...ys);
  const w = x1 - x0;
  const h = y1 - y0;

  /* 依四頂點取左右端點中線與真實字高（不受斜放文字的外接矩形膨脹影響） */
  const byX = points.slice().sort((a, b) => a.x - b.x);
  const leftPts = byX.slice(0, 2);
  const rightPts = byX.slice(-2);
  const leftY = (leftPts[0].y + leftPts[leftPts.length - 1].y) / 2;
  const rightY = (rightPts[0].y + rightPts[rightPts.length - 1].y) / 2;
  const leftH = Math.hypot(leftPts[leftPts.length - 1].x - leftPts[0].x, leftPts[leftPts.length - 1].y - leftPts[0].y);
  const rightH = Math.hypot(rightPts[rightPts.length - 1].x - rightPts[0].x, rightPts[rightPts.length - 1].y - rightPts[0].y);
  const edgeH = (leftH + rightH) / 2;
  const textH = edgeH > 1 ? Math.min(h, edgeH) : h;

  return { x0, x1, y0, y1, w, h, textH, cy: (y0 + y1) / 2, leftY, rightY };
}

function horizontalOverlap(a, b) {
  const overlap = Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0);
  const minW = Math.min(a.w, b.w);
  return minW > 0 ? overlap / minW : 0;
}

function verticalOverlap(a, b) {
  const overlap = Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0);
  const minH = Math.min(a.textH || a.h, b.textH || b.h);
  return minH > 0 ? overlap / minH : 0;
}

function cleanLineText(text) {
  return String(text || '')
    .replace(/\u3000/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** 判斷兩個框是否在同一行（禁止上下重疊的框互黏，並以端點連線高度對齊曲面與傾斜包裝） */
function sameVisualLine(group, item) {
  /* 若與群組內任一框水平重疊超過 30%，代表上下分行而非同行左右並排 */
  for (const existing of group.items) {
    if (horizontalOverlap(existing.box, item.box) > 0.3) return false;
  }

  /* 找水平距離最近的框比較左右端點高度 */
  let ref = group.items[0];
  let bestDist = Infinity;
  for (const cur of group.items) {
    const dist =
      cur.box.x1 <= item.box.x0
        ? item.box.x0 - cur.box.x1
        : item.box.x1 <= cur.box.x0
          ? cur.box.x0 - item.box.x1
          : 0;
    if (dist < bestDist) {
      bestDist = dist;
      ref = cur;
    }
  }

  const minH = Math.min(ref.box.textH || ref.box.h, item.box.textH || item.box.h);
  const maxH = Math.max(ref.box.textH || ref.box.h, item.box.textH || item.box.h);
  if (minH <= 0 || maxH / minH > 2.4) return false;

  const [left, right] = ref.box.x0 <= item.box.x0 ? [ref.box, item.box] : [item.box, ref.box];
  const edgeDy = Math.abs(left.rightY - right.leftY);
  if (edgeDy <= minH * 0.65) return true;

  return verticalOverlap(ref.box, item.box) > 0.55 && Math.abs(ref.box.cy - item.box.cy) <= minH * 0.45;
}

function buildLineFromParts(parts) {
  const score = parts.reduce((sum, item) => sum + item.score, 0) / parts.length;
  const x0 = Math.min(...parts.map((p) => p.box.x0));
  const x1 = Math.max(...parts.map((p) => p.box.x1));
  const y0 = Math.min(...parts.map((p) => p.box.y0));
  const y1 = Math.max(...parts.map((p) => p.box.y1));
  const textH = parts.reduce((sum, item) => sum + (item.box.textH || item.box.h), 0) / parts.length;
  return {
    text: cleanLineText(parts.map((item) => item.text).join(' ')),
    score,
    x: x0,
    y: y0,
    w: x1 - x0,
    h: textH || y1 - y0,
    parts,
  };
}

function groupLines(items, { minScore = 0.25, columnGapRatio = 0 } = {}) {
  const boxes = (items || [])
    .filter((item) => item && item.text && Array.isArray(item.poly) && item.poly.length)
    .map((item) => ({ text: cleanLineText(item.text), score: Number(item.score) || 0, box: bboxOf(item.poly) }))
    .filter((item) => item.text && item.score >= minScore);

  boxes.sort((a, b) => a.box.y0 - b.box.y0 || a.box.x0 - b.box.x0);

  const groups = [];
  for (const item of boxes) {
    let target = null;
    for (const group of groups) {
      if (sameVisualLine(group, item)) {
        target = group;
        break;
      }
    }
    if (!target) {
      groups.push({ items: [item] });
    } else {
      target.items.push(item);
    }
  }

  const lines = [];
  for (const group of groups) {
    const sorted = group.items.slice().sort((a, b) => a.box.x0 - b.box.x0);
    if (columnGapRatio > 0 && sorted.length > 1) {
      let segment = [sorted[0]];
      for (let i = 1; i < sorted.length; i += 1) {
        const prev = sorted[i - 1];
        const curr = sorted[i];
        const gap = curr.box.x0 - prev.box.x1;
        const refH = Math.max(prev.box.textH || prev.box.h, curr.box.textH || curr.box.h, 1);
        if (gap > refH * columnGapRatio) {
          lines.push(buildLineFromParts(segment));
          segment = [curr];
        } else {
          segment.push(curr);
        }
      }
      lines.push(buildLineFromParts(segment));
    } else {
      lines.push(buildLineFromParts(sorted));
    }
  }

  return lines.filter((line) => line.text).sort((a, b) => a.y - b.y || a.x - b.x);
}

async function recognizeItems(canvas, onProgress, detParams = undefined) {
  const ocr = await getOcr(onProgress);
  onProgress?.({ status: 'recognizing', progress: 0 });
  const [result] = await ocr.predict(canvas, detParams);
  return result?.items || [];
}

/* ---------------------------------------------------------------- 方向與評分 */

function rotateCanvas(source, degrees) {
  if (!degrees) return source;
  const swap = degrees % 180 !== 0;
  const canvas = document.createElement('canvas');
  canvas.width = swap ? source.height : source.width;
  canvas.height = swap ? source.width : source.height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.translate(canvas.width / 2, canvas.height / 2);
  ctx.rotate((degrees * Math.PI) / 180);
  ctx.drawImage(source, -source.width / 2, -source.height / 2);
  return canvas;
}

function orientationStats(lines) {
  const lineCount = lines.length;
  let totalChars = 0;
  let trustedChars = 0;
  let quality = 0;
  let shortLines = 0;
  for (const line of lines) {
    const length = [...line.text].length;
    totalChars += length;
    if (line.score >= 0.72) trustedChars += length;
    quality += line.score * Math.min(length, 24);
    if (length <= 2) shortLines += 1;
  }
  return {
    lineCount,
    totalChars,
    trustedChars,
    quality,
    shortRatio: lineCount ? shortLines / lineCount : 0,
    avgLength: lineCount ? totalChars / lineCount : 0,
  };
}

function releaseCanvas(canvas) {
  if (!canvas || typeof HTMLCanvasElement === 'undefined' || !(canvas instanceof HTMLCanvasElement)) return;
  try {
    canvas.width = 0;
    canvas.height = 0;
  } catch {
    /* noop */
  }
}

async function analyzeOrientation(canvas, angle, onProgress, { detParams, columnGapRatio = 0, minScore = 0.25 } = {}) {
  const input = angle ? rotateCanvas(canvas, angle) : canvas;
  try {
    const items = await recognizeItems(input, onProgress, detParams);
    const lines = groupLines(items, { minScore, columnGapRatio });
    const boxes = (items || [])
      .filter((item) => item && Array.isArray(item.poly) && item.poly.length)
      .map((item) => bboxOf(item.poly));
    const tallRatio = boxes.length
      ? boxes.filter((box) => box.h > box.w * 1.15).length / boxes.length
      : 0;
    return {
      angle,
      items,
      lines,
      text: lines.map((line) => line.text).join('\n'),
      tallRatio,
      ...orientationStats(lines),
    };
  } finally {
    if (angle && input !== canvas) releaseCanvas(input);
  }
}

function looksRotated(result, { hasKey = false } = {}) {
  if (result.tallRatio >= (hasKey ? 0.5 : 0.35)) return true;
  if (result.lineCount < 8) return false;
  return result.shortRatio >= 0.4 || result.avgLength < 3.2;
}

function isLikelyUpright(result) {
  return result.tallRatio < 0.35 && result.trustedChars >= 6 && result.lineCount >= 2;
}

async function pickOrientation(canvas, keyCheck, onProgress, analyzeOpts = {}) {
  let best = await analyzeOrientation(canvas, 0, onProgress, analyzeOpts);
  best.hasKey = keyCheck(best);
  if (best.hasKey && !looksRotated(best, { hasKey: true })) return best;
  if (!looksRotated(best, { hasKey: best.hasKey }) && isLikelyUpright(best)) return best;

  for (const angle of [90, -90, 180]) {
    onProgress?.({ status: 'rotating', angle });
    const candidate = await analyzeOrientation(canvas, angle, onProgress, analyzeOpts);
    candidate.hasKey = keyCheck(candidate);

    if (candidate.hasKey && !best.hasKey) best = candidate;
    else if (candidate.hasKey === best.hasKey && candidate.quality > best.quality) best = candidate;

    if (best.hasKey && !looksRotated(best, { hasKey: true })) break;
  }
  return best;
}

/* ---------------------------------------------------------------- 有效期限 */

function isStrongExpiryCandidate(cand) {
  return Boolean(cand && cand.trusted && !cand.ambiguous && !cand.isMade && !cand.guessedYear && !cand.noDay);
}

function mergeCandidates(text, trustedText) {
  const trustedIsos = new Set(findDates(trustedText).map((item) => item.iso));
  const byIso = new Map();

  for (const item of findDates(text)) {
    const cand = {
      iso: item.iso,
      raw: item.raw,
      kind: item.kind,
      score: item.score,
      trusted: trustedIsos.has(item.iso),
      ambiguous: !!item.ambiguous,
      isMade: !!item.isMade,
      isExpiry: !!item.isExpiry,
      guessedYear: !!item.guessedYear,
      noDay: !!item.noDay,
    };
    const prev = byIso.get(cand.iso);
    if (!prev) {
      byIso.set(cand.iso, cand);
      continue;
    }
    if (cand.trusted && !prev.trusted) byIso.set(cand.iso, cand);
    else if (cand.trusted === prev.trusted && prev.ambiguous && !cand.ambiguous) byIso.set(cand.iso, cand);
    else if (cand.trusted === prev.trusted && cand.score > prev.score) byIso.set(cand.iso, cand);
  }

  return rankDateCandidates([...byIso.values()]);
}

function rankDateCandidates(candidates) {
  const list = candidates.slice().sort((a, b) => {
    if (Boolean(a.isMade) !== Boolean(b.isMade)) return Number(a.isMade) - Number(b.isMade);
    if (Number(b.trusted) !== Number(a.trusted)) return Number(b.trusted) - Number(a.trusted);
    if (Boolean(a.guessedYear) !== Boolean(b.guessedYear)) return Number(a.guessedYear) - Number(b.guessedYear);
    if (Boolean(a.noDay) !== Boolean(b.noDay)) return Number(a.noDay) - Number(b.noDay);
    if (b.score !== a.score) return b.score - a.score;
    return b.iso.localeCompare(a.iso);
  });

  const nonMadeStrong = list.some((c) => !c.isMade && c.score >= 55);
  const filtered = nonMadeStrong ? list.filter((c) => c.isMade || c.score >= 42) : list;

  /* 讓最推薦的候選固定排第一，與 pickExpiry 保持一致 */
  const preferredIso = pickExpiry(filtered);
  if (preferredIso) {
    const idx = filtered.findIndex((c) => c.iso === preferredIso);
    if (idx > 0) {
      const [picked] = filtered.splice(idx, 1);
      filtered.unshift(picked);
    }
  }
  return filtered;
}

function combineCandidateLists(lists) {
  const byIso = new Map();
  for (const list of lists) {
    for (const cand of list || []) {
      const prev = byIso.get(cand.iso);
      if (!prev) {
        byIso.set(cand.iso, { ...cand });
        continue;
      }
      const better =
        (cand.trusted && !prev.trusted) ||
        (!cand.isMade && prev.isMade) ||
        (cand.trusted === prev.trusted &&
          cand.isMade === prev.isMade &&
          ((!cand.guessedYear && prev.guessedYear) ||
            (!cand.noDay && prev.noDay) ||
            cand.score > prev.score));
      if (better) byIso.set(cand.iso, { ...cand });
    }
  }
  return rankDateCandidates([...byIso.values()]);
}

function extractDateCandidates(result) {
  const trustedText = result.lines
    .filter((line) => line.score >= TRUST_SCORE)
    .map((line) => line.text)
    .join('\n');
  return mergeCandidates(result.text, trustedText);
}

function candidateQualityRank(candidates) {
  if (!candidates.length) return 0;
  const best = candidates[0];
  let rank = 10;
  if (isStrongExpiryCandidate(best)) rank += 100;
  else if (best.trusted && !best.isMade && !best.guessedYear) rank += 60;
  else if (best.trusted && !best.ambiguous) rank += 40;
  return rank + Math.max(0, best.score || 0) * 0.25;
}

/**
 * 讀取照片中的日期文字，回傳候選日期。
 * @returns {Promise<{text:string, candidates:Array, pass:number, rotation:number}>}
 */
export async function recognizeExpiry(input, { onProgress } = {}) {
  onProgress?.({ status: 'preparing', progress: 0 });
  const canvas = await prepareImage(input, { maxSide: 1280 });

  const allCandidateLists = [];
  let bestRun = null;

  const recordRun = (result, candidates, pass) => {
    allCandidateLists.push(candidates);
    const rank = candidateQualityRank(candidates);
    if (!bestRun || rank > bestRun.rank) {
      bestRun = { result, candidates, pass, rank };
    }
    return candidates.some(isStrongExpiryCandidate);
  };

  /* 階段一：原圖快速辨識（0° 優先，若明顯直向則補試旋轉） */
  const raw0 = await analyzeOrientation(canvas, 0, onProgress, { detParams: EXPIRY_DET_PARAMS });
  const cands0 = extractDateCandidates(raw0);
  if (recordRun(raw0, cands0, 1)) {
    return { text: raw0.text, candidates: cands0, pass: 1, rotation: 0 };
  }

  const upright = isLikelyUpright(raw0);
  const rotatedHint = looksRotated(raw0, { hasKey: false });

  if (rotatedHint) {
    for (const angle of [90, -90, 180]) {
      onProgress?.({ status: 'rotating', angle });
      const res = await analyzeOrientation(canvas, angle, onProgress, { detParams: EXPIRY_DET_PARAMS });
      const cands = extractDateCandidates(res);
      if (recordRun(res, cands, 1)) {
        return { text: res.text, candidates: cands, pass: 1, rotation: angle };
      }
    }
  }

  /* 階段二：960px 局部對比＋暗部膨脹（專治點陣噴印、空心雷射字、反光日期） */
  onProgress?.({ status: 'enhancing', progress: 0 });
  const small = scaleCanvas(canvas, 960);
  const dotAngles = upright ? [0] : rotatedHint ? [90, -90, 0, 180] : [90, -90, 0, 180];

  for (const angle of dotAngles) {
    if (angle !== 0) onProgress?.({ status: 'rotating', angle });
    const enhanced = enhanceDotConnect(rotateCanvas(small, angle));
    const res = await analyzeOrientation(enhanced, 0, onProgress, { detParams: ENHANCED_DET_PARAMS });
    res.angle = angle;
    const cands = extractDateCandidates(res);
    if (recordRun(res, cands, 2)) {
      return { text: res.text, candidates: cands, pass: 2, rotation: angle };
    }
  }

  /* 階段三：960px 形態學 Black-Hat 細點隔離（專治大字距點陣緊貼粗標題／深色封口） */
  onProgress?.({ status: 'enhancing', progress: 0.5 });
  const bhAngles = upright ? [0] : [bestRun?.result?.angle ?? 0, 0, 90, -90].filter((v, i, a) => a.indexOf(v) === i).slice(0, 3);
  for (const angle of bhAngles) {
    const enhanced = enhanceBlackHatDots(rotateCanvas(small, angle));
    const res = await analyzeOrientation(enhanced, 0, onProgress, { detParams: ENHANCED_DET_PARAMS });
    res.angle = angle;
    const cands = extractDateCandidates(res);
    if (recordRun(res, cands, 3)) {
      return { text: res.text, candidates: cands, pass: 3, rotation: angle };
    }
  }

  /* 若看似正向卻完全沒抓到任何日期（包含 MFG），最後補轉 90 / -90 度確認 */
  const mergedSoFar = combineCandidateLists(allCandidateLists);
  if (upright && !mergedSoFar.length) {
    for (const angle of [90, -90]) {
      onProgress?.({ status: 'rotating', angle });
      const enhanced = enhanceDotConnect(rotateCanvas(small, angle));
      const res = await analyzeOrientation(enhanced, 0, onProgress, { detParams: ENHANCED_DET_PARAMS });
      res.angle = angle;
      const cands = extractDateCandidates(res);
      if (recordRun(res, cands, 2)) {
        return { text: res.text, candidates: cands, pass: 2, rotation: angle };
      }
    }
  }

  const finalCandidates = combineCandidateLists(allCandidateLists);
  return {
    text: bestRun?.result?.text || raw0.text,
    candidates: finalCandidates,
    pass: bestRun?.pass || 1,
    rotation: bestRun?.result?.angle || 0,
  };
}

/* ---------------------------------------------------------------- 品名 */

/** 常見 OCR 簡體輸出 → 繁體正規化（僅收錄無歧義的一對一簡體字形） */
const S2T_MAP = {
  酱: '醬',
  装: '裝',
  内: '內',
  盐: '鹽',
  麦: '麥',
  饼: '餅',
  净: '淨',
  产: '產',
  数: '數',
  热: '熱',
  维: '維',
  苏: '蘇',
  葱: '蔥',
  风: '風',
  湿: '濕',
  纸: '紙',
  卫: '衛',
  洁: '潔',
  医: '醫',
  药: '藥',
  电: '電',
  饮: '飲',
  汤: '湯',
  红: '紅',
  绿: '綠',
  蓝: '藍',
  鲜: '鮮',
  优: '優',
  乐: '樂',
  无: '無',
  营: '營',
  养: '養',
  粮: '糧',
  条: '條',
  块: '塊',
  张: '張',
  个: '個',
  纯: '純',
  浓: '濃',
  润: '潤',
  护: '護',
  碱: '鹼',
  规: '規',
  质: '質',
  剂: '劑',
  钠: '鈉',
  钙: '鈣',
  铁: '鐵',
  镁: '鎂',
  钾: '鉀',
  鸡: '雞',
  调: '調',
  头: '頭',
  标: '標',
  专: '專',
  国: '國',
  厂: '廠',
  线: '線',
  灯: '燈',
  带: '帶',
  绳: '繩',
  胶: '膠',
  铝: '鋁',
  氢: '氫',
  缩: '縮',
  纤: '纖',
  淀: '澱',
  类: '類',
  级: '級',
  选: '選',
  双: '雙',
  单: '單',
  长: '長',
  轻: '輕',
  软: '軟',
  强: '強',
  肤: '膚',
  实: '實',
  经: '經',
  过: '過',
  适: '適',
  温: '溫',
  凉: '涼',
  阳: '陽',
  晒: '曬',
  离: '離',
  储: '儲',
  进: '進',
  运: '運',
  动: '動',
  机: '機',
  关: '關',
  对: '對',
  与: '與',
  为: '為',
  从: '從',
  仅: '僅',
  请: '請',
  体: '體',
  总: '總',
  称: '稱',
  号: '號',
  码: '碼',
  颗: '顆',
  馅: '餡',
  卤: '滷',
  烧: '燒',
  制: '製',
};

const S2T_RE = new RegExp(`[${Object.keys(S2T_MAP).join('')}]`, 'g');

function normalizeTraditional(text) {
  return String(text || '').replace(S2T_RE, (ch) => S2T_MAP[ch] || ch);
}

const NAME_LABEL_RE = /(品名|商品名|商品名稱|產品名稱|品稱|名稱|名(?=\s*[:：]))\s*[:：]?\s*(.*)$/i;
const NAME_NOISE_RE =
  /(有效日期|有效期限|有效期間|賞味期限|保存期限|製造日期|製造|生產|保存方法|使用方法|注意事項|注意|警告|成分|原料|材質|原產地|產地|地址|電話|客服|網址|批號|LOT|EXP|MFG|保存|請勿|請輕拉|避免|遠離|攝氏|℃|營養標示|每一份量|本包裝含)/i;
const FIELD_LABEL_RE = /^([^\s:：]{1,6})\s*[:：]\s*(.+)$/;
const NAME_FIELD_LABELS = /^(品名|商品名|商品名稱|產品名稱|品稱|名稱|品項|品牌)$/;

/** 同行出現下一個標籤欄位時，於該欄位前截斷 */
const INLINE_NEXT_FIELD_RE =
  /(?:\s*[|｜■□●◆★※]\s*(?:主?成[分份]|原料|用途|用法|內容物|內容量|容量|淨重|重量|規格|數量|原?產地|有效|保存|製造|注意|過敏原|營養|每)|(?:\s+|(?<=[)）\]】]))(?:主?成[分份]|原料|用途|用法|內容物|內容量|容量|淨重|重量|規格|數量|原?產地|有效日期|有效期限|保存期限|保存方法|製造日期|注意事項|過敏原|營養標示|每一份量|本包裝含|每份|熱量|酸鹼值|委製商|製造商|負責廠商|地址|電話|客服|網址)(?:\s*[:：]|(?=\s*\d|\s|$))|\s+[\u3400-\u9fff]{2,5}\s*[:：])/;

const WRAPPED_NEXT_FIELD_PREFIX_RE =
  /^(內容物|內容量|成分|成份|容量|淨重|原產地|產地|有效日期|有效期限|保存期限|保存方法|製造日期|用途|用法|規格|數量|過敏原|注意事項)\s*[:：]?/;

/** 右側包裝封口反光產生的短假名／亂碼尾巴（如 " 7イA"） */
const TRAILING_GLARE_JUNK_RE = /\s+(?=[^\s]*[\u30a0-\u30ff\u3040-\u309f])[^\s\u3400-\u9fff]{1,6}$/;

function cleanProductName(text) {
  return normalizeTraditional(text)
    .replace(/\u3000/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[■□●◆★※•·|｜]+\s*/, '')
    .replace(/^(品名|商品名|商品名稱|產品名稱|品稱|名稱|名)\s*[:：]\s*/i, '')
    .replace(/^(品名|商品名|商品名稱|產品名稱|品稱|名稱)\s*/i, '')
    .replace(TRAILING_GLARE_JUNK_RE, '')
    .replace(/^[\s:：\-—・,，.。|｜■□●◆★※]+|[\s:：\-—・,，.。|｜■□●◆★※]+$/g, '')
    .replace(/([\u3400-\u9fff])\s+(?=[\u3400-\u9fff])/g, '$1')
    .replace(/\s+([，。、；：)）\]】])/g, '$1')
    .replace(/([(（\[【])\s+/g, '$1')
    .trim();
}

/** 截斷「品名：…」同行後面黏到的其他欄位，並修補跨行括號或跨行下一個欄位的孤字 */
function refineLabeledName(rawValue, nextLines = []) {
  let value = normalizeTraditional(rawValue);
  const upcoming = (Array.isArray(nextLines) ? nextLines : [nextLines])
    .map((s) => normalizeTraditional(s).trim())
    .filter(Boolean);

  /* 1. 先切掉管線／符號分隔的右側欄位（如 "棉花棒 | 用途：個人"） */
  const pipeCut = value.search(/\s*[|｜■□●◆★※]\s*/);
  if (pipeCut >= 2) value = value.slice(0, pipeCut);

  /* 2. 若同行後續出現其他已知欄位（如 "成分：麵粉"、"內容物:水"、"本包裝含5份"），在該處截斷 */
  const fieldCut = value.search(INLINE_NEXT_FIELD_RE);
  if (fieldCut >= 2) value = value.slice(0, fieldCut);

  /* 3. 若有未閉合的括號（如 "味丹【多喝水】（包裝飲"），向下一行補完至閉合括號 */
  const openParen = Math.max(value.lastIndexOf('('), value.lastIndexOf('（'));
  const closeParen = Math.max(value.lastIndexOf(')'), value.lastIndexOf('）'));
  if (openParen >= 2 && openParen > closeParen) {
    let closed = false;
    for (const nextLine of upcoming) {
      const closeMatch = nextLine.match(/^([^()（）\s:：]{1,10}[)）])/);
      if (closeMatch) {
        value = `${value}${closeMatch[1]}`;
        closed = true;
        break;
      }
    }
    if (!closed) {
      /* 無法安全補齊時，避免留下殘破的半截括號 */
      value = value.slice(0, openParen);
    }
  }

  /* 4. 若行尾黏到下一個跨行欄位的開頭 1～2 字（如 "（包裝飲用水）內" + "容物：水"），剝除孤字 */
  if (upcoming.length) {
    const trimmed = value.trimEnd();
    let stripped = false;
    for (const nextLine of upcoming) {
      for (const tailLen of [2, 1]) {
        if (trimmed.length <= tailLen + 2) continue;
        const tail = trimmed.slice(-tailLen);
        if (!/^[\u3400-\u9fff]+$/.test(tail)) continue;
        if (WRAPPED_NEXT_FIELD_PREFIX_RE.test(tail + nextLine.slice(0, 10))) {
          value = trimmed.slice(0, -tailLen);
          stripped = true;
          break;
        }
      }
      if (stripped) break;
    }
  }

  return cleanProductName(value);
}

/** 移除同行尾部低信心、疑似封口反光的離群框（如 01_維力炸醬麵右側 "7イA"） */
function lineTextWithoutTrailingNoise(line) {
  if (!line?.parts?.length || line.parts.length === 1) return line?.text || '';
  const parts = line.parts.slice();
  while (parts.length > 1) {
    const last = parts[parts.length - 1];
    const hasCjk = /[\u3400-\u9fff]/.test(last.text);
    const hasKana = /[\u3040-\u30ff]/.test(last.text);
    const prev = parts[parts.length - 2];
    const gap = last.box.x0 - prev.box.x1;
    const lowConfNoise = (!hasCjk && last.score < 0.85 && (hasKana || gap > prev.box.h * 0.6)) || last.score < 0.55;
    if (lowConfNoise) parts.pop();
    else break;
  }
  return cleanLineText(parts.map((p) => p.text).join(' '));
}

function isPlausibleName(name) {
  const compact = name.replace(/\s+/g, '');
  if (compact.length < 2 || compact.length > 40) return false;
  if (/^[\d\s.\-/:：年月日()（）]+$/.test(compact)) return false;
  if (/^(exp|mfg|lot|bb|use\s*by|best\s*before)\b/i.test(compact)) return false;
  if (/^[a-z]{1,2}$/i.test(compact)) return false;
  return true;
}

function isNoiseLine(text) {
  return NAME_NOISE_RE.test(text) || /^(www\.|https?:)/i.test(text);
}

function extractProductNames(lines) {
  const found = [];
  const seen = new Set();
  const add = (raw, score) => {
    const name = cleanProductName(raw);
    if (!isPlausibleName(name)) return;
    const key = name.toLowerCase();
    const existing = seen.has(key) ? found.find((c) => c.name.toLowerCase() === key) : null;
    if (existing) {
      existing.score = Math.max(existing.score, score);
      return;
    }
    seen.add(key);
    found.push({ name, score });
  };

  const heights = lines.map((line) => line.h).sort((a, b) => a - b);
  const medianH = heights[Math.floor(heights.length / 2)] || 1;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const text = normalizeTraditional(lineTextWithoutTrailingNoise(line));
    const match = text.match(NAME_LABEL_RE);

    if (match) {
      const upcoming = lines.slice(i + 1, i + 4).map((l) => l.text);
      const refined = refineLabeledName(match[2], upcoming);
      if (isPlausibleName(refined)) {
        add(refined, 125 + line.score * 20);
      } else if (lines[i + 1]) {
        const nextRefined = refineLabeledName(lines[i + 1].text, lines.slice(i + 2, i + 4).map((l) => l.text));
        if (isPlausibleName(nextRefined)) {
          add(nextRefined, 108 + lines[i + 1].score * 20);
        }
      }
    }
  }

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const rawText = normalizeTraditional(lineTextWithoutTrailingNoise(line));
    if (NAME_LABEL_RE.test(rawText)) continue;

    const field = rawText.match(FIELD_LABEL_RE);
    if (field && !NAME_FIELD_LABELS.test(field[1])) continue;

    const name = cleanProductName(rawText);
    if (!isPlausibleName(name)) continue;

    let score = line.score * 40;
    if (i === 0) score += 20;
    else if (i === 1) score += 14;
    else if (i === 2) score += 7;
    else if (i > 8) score -= 8;

    const relH = line.h / medianH;
    if (relH >= 1.25) score += 16;
    else if (relH <= 0.72) score -= 8;

    const len = [...name].length;
    if (len >= 3 && len <= 22) score += 10;
    else if (len > 30) score -= 18;

    if (/[\u3400-\u9fff]/.test(name)) score += 6;
    if (/[，。！？；]/.test(name)) score -= 20;
    if (/^(請|不可|無|避免|使用|存放|並|或|且|於|再)/.test(name)) score -= 12;
    if (isNoiseLine(name)) score -= 45;
    if (/(有限公司|股份有限公司|地址|電話|網址)/.test(name)) score -= 60;

    add(name, score);
  }

  const sorted = found.sort((a, b) => b.score - a.score);
  const top = sorted[0]?.score ?? 0;
  return sorted.filter((c, i) => i === 0 || c.score >= top * 0.68).slice(0, 4);
}

/**
 * 從照片裡挑出最像「品名」的幾個候選。
 * @param {object} [opts]
 * @param {Function} [opts.onProgress]
 * @param {boolean} [opts.skipRotation] 內建橫向取景框已對準水平品名時可跳過 90/-90/180 旋轉重跑，大幅提速省記憶體
 */
export async function recognizeProductName(input, { onProgress, skipRotation = false } = {}) {
  onProgress?.({ status: 'preparing', progress: 0 });
  const canvas = await prepareImage(input, { maxSide: IS_MOBILE ? 1088 : 1280 });
  try {
    const analyzeOpts = { detParams: NAME_DET_PARAMS, columnGapRatio: 2.2, minScore: 0.35 };
    const result = skipRotation
      ? await analyzeOrientation(canvas, 0, onProgress, analyzeOpts)
      : await pickOrientation(
          canvas,
          (item) => item.lines.some((line) => NAME_LABEL_RE.test(normalizeTraditional(line.text))),
          onProgress,
          analyzeOpts
        );
    const candidates = extractProductNames(result.lines);
    if (skipRotation && result.lines.length >= 2 && result.lines.length <= 3) {
      const joined = cleanProductName(
        result.lines
          .map((l) => normalizeTraditional(l.text))
          .filter((t) => !NAME_LABEL_RE.test(t) && !isNoiseLine(t))
          .join(' ')
      );
      if (joined && isPlausibleName(joined) && !candidates.some((c) => c.name === joined)) {
        candidates.unshift({ name: joined, score: 999 });
      }
    }
    return {
      text: result.text,
      rotation: result.angle,
      candidates: candidates.slice(0, 5),
    };
  } finally {
    if (canvas !== input) releaseCanvas(canvas);
  }
}

/**
 * 單拍同時辨識「品名」與「有效期限」：優先只執行一次推論，若未抓到明確效期才補跑快速點陣強化。
 */
export async function recognizeLabel(input, { onProgress } = {}) {
  onProgress?.({ status: 'preparing', progress: 0 });
  const canvas = await prepareImage(input, { maxSide: IS_MOBILE ? 1152 : 1440 });
  try {
    const result = await pickOrientation(
      canvas,
      (item) =>
        item.lines.some((line) => NAME_LABEL_RE.test(normalizeTraditional(line.text))) ||
        findDates(item.text).length > 0,
      onProgress,
      { detParams: NAME_DET_PARAMS, columnGapRatio: 2.2, minScore: 0.3 }
    );

    const nameCandidates = extractProductNames(result.lines);
    let dateCandidates = extractDateCandidates(result);

    if (!dateCandidates.some(isStrongExpiryCandidate)) {
      onProgress?.({ status: 'enhancing', progress: 0 });
      const small = scaleCanvas(canvas, 960);
      const rotated = result.angle ? rotateCanvas(small, result.angle) : small;
      const enhanced = enhanceDotConnect(rotated);
      try {
        const enhRes = await analyzeOrientation(enhanced, 0, onProgress, { detParams: ENHANCED_DET_PARAMS });
        dateCandidates = combineCandidateLists([dateCandidates, extractDateCandidates(enhRes)]);
      } finally {
        releaseCanvas(enhanced);
        if (rotated !== small) releaseCanvas(rotated);
        if (small !== canvas) releaseCanvas(small);
      }
    }

    return {
      text: result.text,
      rotation: result.angle,
      nameCandidates,
      dateCandidates,
    };
  } finally {
    if (canvas !== input) releaseCanvas(canvas);
  }
}

/* ---------------------------------------------------------------- 對外狀態 */

export async function terminateOCR() {
  if (!ocrPromise) return;
  try {
    const ocr = await ocrPromise;
    await ocr.dispose?.();
  } catch {
    /* noop */
  }
  ocrPromise = null;
  downloads.clear();
}

export function ocrStatusText(msg) {
  if (!msg) return '準備中…';
  switch (msg.status) {
    case 'sdk':
      return '載入 OCR 元件…';
    case 'cached':
      return '從本機快取秒讀模型…';
    case 'models': {
      const pct = Math.round((msg.progress || 0) * 100);
      return pct > 0
        ? `下載辨識模型（第一次約 30 MB）… ${pct}%`
        : '下載辨識模型（第一次約 30 MB）…';
    }
    case 'init':
      return '初始化辨識引擎…';
    case 'preparing':
      return '準備照片…';
    case 'rotating':
      return '照片可能是橫的，嘗試旋轉後再辨識…';
    case 'enhancing':
      return '加強對比與點陣字體再辨識…';
    case 'recognizing':
      return '辨識中，請稍候…';
    default:
      return msg.status || '處理中…';
  }
}
