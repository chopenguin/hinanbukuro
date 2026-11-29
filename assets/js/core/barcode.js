/**
 * 條碼掃描
 *
 * 設計重點：
 * 1. 相機串流只開一次，原生偵測與 ZXing 共用；切換模式時不重開相機。
 * 2. 原生 BarcodeDetector 可用時持續使用硬體加速（不再 3.5 秒自動淘汰）；
 *    不支援或需要橫豎相容掃描時，可切換至 Web Worker 裡的 ZXing 引擎。
 * 3. 影像檔案解碼優先試原生 BarcodeDetector，失敗才延遲載入 ZXing。
 */

const NATIVE_FORMATS = [
  'ean_13',
  'ean_8',
  'upc_a',
  'upc_e',
  'code_128',
  'code_39',
  'itf',
  'codabar',
];

const BASE_VIDEO = {
  facingMode: { ideal: 'environment' },
  width: { ideal: 1920 },
  height: { ideal: 1080 },
};

/* 解碼時取畫面中央區域（比例），和取景框對齊 */
const CROP = { x: 0.12, y: 0.19, w: 0.76, h: 0.62 };

const NATIVE_INTERVAL = 120;
const ZXING_GAP = 60;
const DECODE_MAX_W = 960;

let zxingPromise = null;

export function loadZXing() {
  if (window.ZXing) return Promise.resolve(window.ZXing);
  if (!zxingPromise) {
    zxingPromise = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = new URL('../../vendor/zxing.min.js', import.meta.url).href;
      script.async = true;
      script.onload = () => {
        if (window.ZXing) resolve(window.ZXing);
        else reject(new Error('掃碼元件載入失敗'));
      };
      script.onerror = () => reject(new Error('掃碼元件載入失敗'));
      document.head.appendChild(script);
    });
    zxingPromise.catch(() => {
      zxingPromise = null;
    });
  }
  return zxingPromise;
}

export async function cameraSupported() {
  if (!navigator.mediaDevices?.getUserMedia) return false;
  if (!window.isSecureContext) return false;
  return true;
}

export async function nativeBarcodeSupported() {
  if (!('BarcodeDetector' in window)) return false;
  try {
    const supported = await window.BarcodeDetector.getSupportedFormats();
    return NATIVE_FORMATS.some((f) => supported.includes(f));
  } catch {
    return true;
  }
}

function friendlyCameraError(err) {
  const name = err?.name || '';
  if (name === 'NotAllowedError' || name === 'SecurityError') {
    return '相機權限被拒絕。請在瀏覽器設定允許相機，或改用「手動輸入 / 上傳照片」。';
  }
  if (name === 'NotFoundError' || name === 'OverconstrainedError') {
    return '找不到可用的相機。可以改用「手動輸入 / 上傳照片」。';
  }
  if (name === 'NotReadableError' || name === 'AbortError') {
    return '相機被其他程式占用中，請關閉其他相機 App 再試。';
  }
  return '無法啟動相機：' + (err?.message || '未知錯誤');
}

/** 依序嘗試幾組約束，愈前面愈好（連續對焦最關鍵） */
async function openCameraStream() {
  const attempts = [
    { audio: false, video: { ...BASE_VIDEO, advanced: [{ focusMode: 'continuous' }] } },
    { audio: false, video: { ...BASE_VIDEO } },
    {
      audio: false,
      video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } },
    },
    { audio: false, video: { facingMode: { ideal: 'environment' } } },
    { audio: false, video: true },
  ];

  let lastError = null;
  for (const constraints of attempts) {
    try {
      return await navigator.mediaDevices.getUserMedia(constraints);
    } catch (err) {
      lastError = err;
      const name = err?.name;
      if (name === 'NotAllowedError' || name === 'SecurityError' || name === 'NotFoundError') {
        throw err;
      }
    }
  }
  throw lastError || new Error('無法啟動相機');
}

/** 把 RGBA 轉成灰階（ZXing 的 RGBLuminanceSource 在亮度陣列下才正確） */
function toLuminance(rgba, width, height) {
  const out = new Uint8ClampedArray(width * height);
  for (let i = 0, p = 0; p < out.length; i += 4, p += 1) {
    out[p] = (rgba[i] * 77 + rgba[i + 1] * 150 + rgba[i + 2] * 29) >> 8;
  }
  return out;
}

export class BarcodeScanner {
  constructor(video, { onDetect, onError, onStatus } = {}) {
    this.video = video;
    this.onDetect = onDetect || (() => {});
    this.onError = onError || (() => {});
    this.onStatus = onStatus || (() => {});
    this.running = false;
    this.stopped = false;
    this.lastCode = '';
    this.lastAt = 0;
    this.timer = 0;
    this.detector = null;
    this.reader = null;
    this.zxing = null;
    this.worker = null;
    this.workerFailed = false;
    this.workerBusy = false;
    this.workerMsgId = 0;
    this.canvas = null;
    this.ctx = null;
    this.stream = null;
    this.mode = null;
    this.nativeAvailable = false;
    this.frameNo = 0;
  }

  isRunning() {
    return this.running && !this.stopped;
  }

  getMode() {
    return this.mode;
  }

  async start() {
    if (this.running) return;
    this.running = true;
    this.stopped = false;

    try {
      const stream = await openCameraStream();
      if (this.stopped) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }

      this.stream = stream;
      this.video.srcObject = stream;
      this.video.muted = true;
      this.video.setAttribute('playsinline', 'true');
      this.video.setAttribute('autoplay', 'true');
      await this.video.play().catch(() => {});
      await this.#waitForFrame();
      if (this.stopped) return;

      const nativeStarted = await this.#startNative();
      this.nativeAvailable = nativeStarted;
      if (!nativeStarted) await this.#startZXing();
    } catch (err) {
      this.running = false;
      this.stop();
      throw new Error(friendlyCameraError(err));
    }
  }

  async switchMode(targetMode) {
    if (this.stopped || !this.running) return false;
    if (targetMode === this.mode) return true;

    this.#clearTimers();
    this.detector = null;

    if (targetMode === 'native') {
      const ok = await this.#startNative();
      if (ok) return true;
      await this.#startZXing();
      return false;
    }

    await this.#startZXing();
    return true;
  }

  #clearTimers() {
    clearInterval(this.timer);
    clearTimeout(this.timer);
    this.timer = 0;
  }

  #waitForFrame(timeout = 2000) {
    if (this.video.videoWidth) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.video.removeEventListener('loadedmetadata', done);
        this.video.removeEventListener('resize', done);
        resolve();
      };
      const timer = setTimeout(done, timeout);
      this.video.addEventListener('loadedmetadata', done, { once: true });
      this.video.addEventListener('resize', done);
    });
  }

  /* ------------------------------------------------------------ 原生 */

  async #startNative() {
    if (!('BarcodeDetector' in window)) return false;

    let formats = [];
    try {
      const supported = await window.BarcodeDetector.getSupportedFormats();
      formats = NATIVE_FORMATS.filter((f) => supported.includes(f));
    } catch {
      formats = NATIVE_FORMATS;
    }
    if (!formats.length) return false;

    try {
      this.detector = new window.BarcodeDetector({ formats });
    } catch {
      return false;
    }

    this.mode = 'native';
    this.onStatus({ mode: 'native', nativeAvailable: true });

    this.#clearTimers();
    this.timer = window.setInterval(() => this.#nativeTick(), NATIVE_INTERVAL);
    return true;
  }

  async #nativeTick() {
    if (this.stopped || !this.detector || !this.video.videoWidth) return;
    try {
      const codes = await this.detector.detect(this.video);
      const hit = codes.find((c) => c.rawValue);
      if (hit) this.#emit(hit.rawValue);
    } catch {
      this.nativeAvailable = false;
      this.switchMode('zxing');
    }
  }

  /* ------------------------------------------------------------ ZXing (Worker 優先) */

  #ensureCanvas() {
    if (!this.canvas) {
      this.canvas = document.createElement('canvas');
      this.ctx = this.canvas.getContext('2d', { willReadFrequently: true });
    }
  }

  #startWorker() {
    if (this.workerFailed || typeof Worker === 'undefined') return false;
    if (this.worker) return true;

    try {
      const workerUrl = new URL('./barcode.worker.js', import.meta.url);
      const worker = new Worker(workerUrl);
      worker.onmessage = (event) => {
        const { text, error } = event.data || {};
        this.workerBusy = false;
        if (error) {
          this.workerFailed = true;
          this.#terminateWorker();
          this.#ensureMainReader().then(() => {
            if (!this.stopped && this.mode === 'zxing') this.#scheduleZXing(ZXING_GAP);
          });
          return;
        }
        if (this.stopped || this.mode !== 'zxing') return;
        if (text) this.#emit(text);
        this.#scheduleZXing(ZXING_GAP);
      };
      worker.onerror = () => {
        this.workerBusy = false;
        this.workerFailed = true;
        this.#terminateWorker();
        if (!this.stopped && this.mode === 'zxing') {
          this.#ensureMainReader().then(() => this.#scheduleZXing(ZXING_GAP));
        }
      };
      this.worker = worker;
      return true;
    } catch {
      this.workerFailed = true;
      return false;
    }
  }

  #terminateWorker() {
    if (this.worker) {
      try {
        this.worker.terminate();
      } catch {
        /* noop */
      }
      this.worker = null;
    }
    this.workerBusy = false;
  }

  async #ensureMainReader() {
    if (this.reader) return;
    const ZXing = await loadZXing();
    if (this.stopped) return;
    this.zxing = ZXing;
    const hints = new Map();
    hints.set(ZXing.DecodeHintType.POSSIBLE_FORMATS, [
      ZXing.BarcodeFormat.EAN_13,
      ZXing.BarcodeFormat.EAN_8,
      ZXing.BarcodeFormat.UPC_A,
      ZXing.BarcodeFormat.UPC_E,
      ZXing.BarcodeFormat.CODE_128,
      ZXing.BarcodeFormat.CODE_39,
      ZXing.BarcodeFormat.ITF,
      ZXing.BarcodeFormat.CODABAR,
    ]);
    hints.set(ZXing.DecodeHintType.TRY_HARDER, true);

    this.reader = new ZXing.MultiFormatReader();
    this.reader.setHints(hints);
  }

  async #startZXing() {
    this.#ensureCanvas();
    const hasWorker = this.#startWorker();
    if (!hasWorker) {
      await this.#ensureMainReader();
      if (this.stopped) return;
    }

    this.mode = 'zxing';
    this.onStatus({
      mode: 'zxing',
      engine: hasWorker ? 'worker' : 'main',
      nativeAvailable: this.nativeAvailable,
    });
    this.#scheduleZXing(10);
  }

  #scheduleZXing(delay) {
    clearTimeout(this.timer);
    this.timer = window.setTimeout(() => this.#zxingTick(), Math.max(16, delay));
  }

  #captureCrop() {
    const v = this.video;
    const { ctx } = this;
    if (!v.videoWidth || !ctx) return null;

    const sw = Math.max(40, Math.round(v.videoWidth * CROP.w));
    const sh = Math.max(40, Math.round(v.videoHeight * CROP.h));
    const sx = Math.round(v.videoWidth * CROP.x);
    const sy = Math.round(v.videoHeight * CROP.y);

    const scale = Math.min(1, DECODE_MAX_W / sw);
    const dw = Math.max(40, Math.round(sw * scale));
    const dh = Math.max(40, Math.round(sh * scale));

    if (this.canvas.width !== dw) this.canvas.width = dw;
    if (this.canvas.height !== dh) this.canvas.height = dh;

    ctx.drawImage(v, sx, sy, sw, sh, 0, 0, dw, dh);
    return ctx.getImageData(0, 0, dw, dh);
  }

  #zxingTick() {
    if (this.stopped || this.mode !== 'zxing') return;
    if (this.worker && this.workerBusy) {
      this.#scheduleZXing(30);
      return;
    }

    const frame = this.#captureCrop();
    if (!frame) {
      this.#scheduleZXing(80);
      return;
    }

    this.frameNo = (this.frameNo || 0) + 1;
    const rotate = this.frameNo % 2 === 0;

    if (this.worker) {
      this.workerBusy = true;
      const id = ++this.workerMsgId;
      const buffer = frame.data.buffer;
      this.worker.postMessage(
        { id, buffer, width: frame.width, height: frame.height, rotate },
        [buffer]
      );
      return;
    }

    const started = performance.now();
    let text = null;
    try {
      text = decodePixels(frame.data, frame.width, frame.height, this.reader, this.zxing, { rotate });
    } catch {
      /* 跳過單幀錯誤 */
    }
    if (text) this.#emit(text);

    const spent = performance.now() - started;
    this.#scheduleZXing(Math.max(20, ZXING_GAP - spent));
  }

  /* ------------------------------------------------------------ 共用 */

  #emit(raw) {
    const code = String(raw || '').trim();
    if (!code) return;
    const now = Date.now();
    if (code === this.lastCode && now - this.lastAt < 2000) return;
    this.lastCode = code;
    this.lastAt = now;
    this.onDetect(code);
  }

  torchSupported() {
    try {
      const track = this.stream?.getVideoTracks?.()[0];
      return Boolean(track?.getCapabilities?.().torch);
    } catch {
      return false;
    }
  }

  async setTorch(on) {
    try {
      const track = this.stream?.getVideoTracks?.()[0];
      if (!track) return false;
      await track.applyConstraints({ advanced: [{ torch: Boolean(on) }] });
      return true;
    } catch {
      return false;
    }
  }

  stop() {
    this.stopped = true;
    this.running = false;
    this.#clearTimers();
    this.#terminateWorker();

    this.detector = null;
    this.reader = null;
    this.canvas = null;
    this.ctx = null;

    if (this.stream) {
      this.stream.getTracks().forEach((track) => {
        try {
          track.stop();
        } catch {
          /* noop */
        }
      });
      this.stream = null;
    }

    if (this.video) {
      try {
        this.video.pause();
      } catch {
        /* noop */
      }
      this.video.srcObject = null;
    }
  }
}

/** 把灰階影像旋轉 90 度（直式條碼用） */
function rotateLuminance(lum, width, height) {
  const out = new Uint8ClampedArray(width * height);
  for (let y = 0; y < height; y += 1) {
    const row = y * width;
    for (let x = 0; x < width; x += 1) out[x * height + (height - 1 - y)] = lum[row + x];
  }
  return out;
}

/**
 * 單張影格解碼（純函式，方便測試）：失敗回傳 null。
 * 預設使用 HybridBinarizer；若 `tryGlobal` 為 true，會在失敗時補試 GlobalHistogramBinarizer（抗反光與低對比）。
 */
export function decodePixels(rgba, width, height, reader, ZXing, { rotate = false, tryGlobal = false, stretch = false } = {}) {
  if (!reader || !ZXing) return null;

  let lum = toLuminance(rgba, width, height);
  if (stretch) {
    let min = 255;
    let max = 0;
    for (let i = 0; i < lum.length; i += 4) {
      const v = lum[i];
      if (v < min) min = v;
      if (v > max) max = v;
    }
    const span = max - min;
    if (span >= 12 && span < 210) {
      const scale = 255 / span;
      for (let i = 0; i < lum.length; i += 1) {
        const v = (lum[i] - min) * scale;
        lum[i] = v < 0 ? 0 : v > 255 ? 255 : v;
      }
    }
  }
  let w = width;
  let h = height;
  if (rotate) {
    lum = rotateLuminance(lum, w, h);
    const swap = w;
    w = h;
    h = swap;
  }

  const source = new ZXing.RGBLuminanceSource(lum, w, h);
  const frames = [source, new ZXing.InvertedLuminanceSource(source)];
  const binarizers =
    tryGlobal && ZXing.GlobalHistogramBinarizer
      ? [ZXing.HybridBinarizer, ZXing.GlobalHistogramBinarizer]
      : [ZXing.HybridBinarizer];

  for (const Binarizer of binarizers) {
    for (const frame of frames) {
      try {
        const bitmap = new ZXing.BinaryBitmap(new Binarizer(frame));
        const result = reader.decode(bitmap);
        const text = result?.getText?.();
        if (text) return text;
      } catch {
        /* NotFoundException */
      }
    }
  }
  return null;
}

function tryDecodeRegion(ctx, x, y, w, h, reader, ZXing, opts = {}) {
  const { data } = ctx.getImageData(x, y, w, h);
  return (
    decodePixels(data, w, h, reader, ZXing, opts) ||
    decodePixels(data, w, h, reader, ZXing, { ...opts, rotate: true })
  );
}

/** 從照片檔解碼條碼：先試原生 BarcodeDetector，失敗才載入 ZXing（含高反光與偏心裁切補救） */
export async function decodeImageFile(file) {
  if (!file) return null;

  if ('BarcodeDetector' in window) {
    try {
      const supported = await window.BarcodeDetector.getSupportedFormats();
      const formats = NATIVE_FORMATS.filter((f) => supported.includes(f));
      if (formats.length) {
        const bitmap = await createImageBitmap(file);
        const detector = new window.BarcodeDetector({ formats });
        const codes = await detector.detect(bitmap);
        bitmap.close?.();
        const hit = codes.find((c) => c.rawValue);
        if (hit) return hit.rawValue;
      }
    } catch {
      /* 換 ZXing */
    }
  }

  const ZXing = await loadZXing();
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise((resolve, reject) => {
      const image = new Image();
      image.onload = () => resolve(image);
      image.onerror = () => reject(new Error('無法讀取照片'));
      image.src = url;
    });

    const scale = Math.min(1, 1600 / Math.max(img.naturalWidth, img.naturalHeight));
    const w = Math.max(1, Math.round(img.naturalWidth * scale));
    const h = Math.max(1, Math.round(img.naturalHeight * scale));
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(img, 0, 0, w, h);

    const hints = new Map();
    hints.set(ZXing.DecodeHintType.POSSIBLE_FORMATS, [
      ZXing.BarcodeFormat.EAN_13,
      ZXing.BarcodeFormat.EAN_8,
      ZXing.BarcodeFormat.UPC_A,
      ZXing.BarcodeFormat.UPC_E,
      ZXing.BarcodeFormat.CODE_128,
      ZXing.BarcodeFormat.CODE_39,
      ZXing.BarcodeFormat.ITF,
      ZXing.BarcodeFormat.CODABAR,
    ]);
    hints.set(ZXing.DecodeHintType.TRY_HARDER, true);
    const reader = new ZXing.MultiFormatReader();
    reader.setHints(hints);

    /* 第一輪：全圖與中央裁切高速解碼（水平 + 垂直） */
    const fast = tryDecodeRegion(ctx, 0, 0, w, h, reader, ZXing);
    if (fast) return fast;

    const cw = Math.round(w * 0.86);
    const ch = Math.round(h * 0.86);
    const cx = Math.round((w - cw) / 2);
    const cy = Math.round((h - ch) / 2);
    const fastCrop = tryDecodeRegion(ctx, cx, cy, cw, ch, reader, ZXing);
    if (fastCrop) return fastCrop;

    /* 第二輪：全圖補試 GlobalHistogramBinarizer + 對比拉伸（抗強烈反光與深藍條碼） */
    const enhanced = tryDecodeRegion(ctx, 0, 0, w, h, reader, ZXing, { tryGlobal: true, stretch: true });
    if (enhanced) return enhanced;

    /* 第三輪：中央與上下分區裁切（救偏心或邊緣雜訊較多的照片） */
    const regions = [
      [cx, cy, cw, ch],
      [0, Math.round(h * 0.35), w, Math.round(h * 0.65)],
      [0, 0, w, Math.round(h * 0.65)],
    ];
    for (const [rx, ry, rw, rh] of regions) {
      if (rw < 40 || rh < 40) continue;
      const hit = tryDecodeRegion(ctx, rx, ry, rw, rh, reader, ZXing, { tryGlobal: true, stretch: true });
      if (hit) return hit;
    }

    return null;
  } catch {
    return null;
  } finally {
    URL.revokeObjectURL(url);
  }
}
