/* eslint-env worker */
/* Classic Worker：把耗 CPU 的 ZXing 一維條碼解碼移出主執行緒 */

let reader = null;
let initError = null;

try {
  importScripts('../../vendor/zxing.min.js');
  const ZXing = self.ZXing;
  if (!ZXing) throw new Error('ZXing unavailable in worker');

  const hints = new Map();
  /* 聚焦零售商品條碼格式，避免 ITF / CODABAR 在罐頭曲面或泡麵反光上誤讀成亂碼 */
  hints.set(ZXing.DecodeHintType.POSSIBLE_FORMATS, [
    ZXing.BarcodeFormat.EAN_13,
    ZXing.BarcodeFormat.EAN_8,
    ZXing.BarcodeFormat.UPC_A,
    ZXing.BarcodeFormat.UPC_E,
  ]);
  hints.set(ZXing.DecodeHintType.TRY_HARDER, true);

  reader = new ZXing.MultiFormatReader();
  reader.setHints(hints);
} catch (err) {
  initError = err?.message || 'Worker init failed';
}

function toLuminance(rgba, width, height) {
  const out = new Uint8ClampedArray(width * height);
  for (let i = 0, p = 0; p < out.length; i += 4, p += 1) {
    out[p] = (rgba[i] * 77 + rgba[i + 1] * 150 + rgba[i + 2] * 29) >> 8;
  }
  return out;
}

function rotateLuminance(lum, width, height) {
  const out = new Uint8ClampedArray(width * height);
  for (let y = 0; y < height; y += 1) {
    const row = y * width;
    for (let x = 0; x < width; x += 1) {
      out[x * height + (height - 1 - y)] = lum[row + x];
    }
  }
  return out;
}

let frameCounter = 0;

function stretchLuminance(lum) {
  let min = 255;
  let max = 0;
  for (let i = 0; i < lum.length; i += 4) {
    const v = lum[i];
    if (v < min) min = v;
    if (v > max) max = v;
  }
  const span = max - min;
  if (span < 12 || span >= 210) return lum;
  const out = new Uint8ClampedArray(lum.length);
  const scale = 255 / span;
  for (let i = 0; i < lum.length; i += 1) {
    const v = (lum[i] - min) * scale;
    out[i] = v < 0 ? 0 : v > 255 ? 255 : v;
  }
  return out;
}

function decodeBuffer(buffer, width, height, rotate) {
  const ZXing = self.ZXing;
  if (!reader || !ZXing || !buffer) return null;

  frameCounter += 1;
  const rgba = new Uint8ClampedArray(buffer);
  let lum = toLuminance(rgba, width, height);
  /* 每 3 幀啟用一次對比拉伸＋GlobalHistogramBinarizer，專治亮面泡麵袋反光與深底條碼 */
  const antiGlare = frameCounter % 3 === 0;
  if (antiGlare) lum = stretchLuminance(lum);

  let w = width;
  let h = height;

  if (rotate) {
    lum = rotateLuminance(lum, w, h);
    const swap = w;
    w = h;
    h = swap;
  }

  const source = new ZXing.RGBLuminanceSource(lum, w, h);
  const binarizers =
    antiGlare && ZXing.GlobalHistogramBinarizer
      ? [ZXing.GlobalHistogramBinarizer, ZXing.HybridBinarizer]
      : [ZXing.HybridBinarizer];

  for (const Binarizer of binarizers) {
    for (const frame of [source, new ZXing.InvertedLuminanceSource(source)]) {
      try {
        const bitmap = new ZXing.BinaryBitmap(new Binarizer(frame));
        const result = reader.decode(bitmap);
        const text = result?.getText?.();
        if (text) return text;
      } catch {
        /* NotFoundException：此影格沒有條碼 */
      }
    }
  }
  return null;
}

self.onmessage = (event) => {
  const { id, buffer, width, height, rotate } = event.data || {};
  if (initError) {
    self.postMessage({ id, text: null, error: initError });
    return;
  }
  try {
    const text = decodeBuffer(buffer, width, height, Boolean(rotate));
    self.postMessage({ id, text });
  } catch {
    self.postMessage({ id, text: null });
  }
};
