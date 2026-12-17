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

/** 依序嘗試幾組約束，愈前面愈好（連續對焦最關鍵）；可指定 deviceId 切換不同後鏡頭 */
async function openCameraStream(deviceId = '') {
  const baseVideo = deviceId
    ? { deviceId: { exact: deviceId }, width: { ideal: 1920 }, height: { ideal: 1080 } }
    : { ...BASE_VIDEO };

  const attempts = deviceId
    ? [
        { audio: false, video: { ...baseVideo, advanced: [{ focusMode: 'continuous' }] } },
        { audio: false, video: baseVideo },
        { audio: false, video: { deviceId: { exact: deviceId } } },
      ]
    : [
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
    this.decodingPaused = false;
    this.frameNo = 0;
    this.zoom = 1;
    this.digitalZoom = 1;
    this.nativeZoomRange = null;
    this.backCameras = [];
    this.currentDeviceId = '';
  }

  isRunning() {
    return this.running && !this.stopped;
  }

  isDecodingPaused() {
    return this.decodingPaused;
  }

  /** 暫停條碼解碼（保持相機串流與畫面持續開啟，切換到拍品名時零黑屏、免重開鏡頭） */
  pauseDecoding() {
    if (!this.isRunning()) return;
    this.decodingPaused = true;
    this.#clearTimers();
  }

  /** 恢復條碼解碼（從拍品名或確認卡切回掃條碼時 0ms 恢復掃描） */
  resumeDecoding() {
    if (!this.isRunning()) return;
    this.decodingPaused = false;
    this.lastCode = '';
    this.lastAt = 0;
    this.#clearTimers();
    if (this.mode === 'native' && this.detector) {
      this.timer = window.setInterval(() => this.#nativeTick(), NATIVE_INTERVAL);
    } else if (this.mode === 'zxing') {
      this.#scheduleZXing(30);
    }
  }

  /**
   * 從目前開啟中的相機畫面精準擷取中央框選區（考慮 object-fit: cover 與 digitalZoom），
   * 回傳適合送進 OCR 的 canvas（呼叫端用完應 release width=height=0）。
   */
  captureCenteredRegion(stageEl, { boxW = 0.94, boxH = 0.44, maxSide = 1088 } = {}) {
    const v = this.video;
    if (!v || !v.videoWidth || !v.videoHeight) return null;
    const vw = v.videoWidth;
    const vh = v.videoHeight;
    const cw = stageEl?.clientWidth || vw;
    const ch = stageEl?.clientHeight || vh;
    const dz = Math.max(1, this.digitalZoom || 1);

    const coverScale = Math.max(cw / vw, ch / vh);
    const totalScale = coverScale * dz;
    const visW = cw / totalScale;
    const visH = ch / totalScale;

    const sw = Math.max(60, Math.min(vw, Math.round(visW * boxW)));
    const sh = Math.max(40, Math.min(vh, Math.round(visH * boxH)));
    const sx = Math.max(0, Math.round((vw - sw) / 2));
    const sy = Math.max(0, Math.round((vh - sh) / 2));

    const outScale = Math.min(1, maxSide / Math.max(sw, sh));
    const dw = Math.max(60, Math.round(sw * outScale));
    const dh = Math.max(40, Math.round(sh * outScale));

    const canvas = document.createElement('canvas');
    canvas.width = dw;
    canvas.height = dh;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(v, sx, sy, sw, sh, 0, 0, dw, dh);
    return canvas;
  }

  getMode() {
    return this.mode;
  }

  getZoom() {
    return this.zoom;
  }

  hasMultipleBackCameras() {
    return this.backCameras.length > 1;
  }

  async #inspectTrackCapabilities() {
    this.nativeZoomRange = null;
    try {
      const track = this.stream?.getVideoTracks?.()[0];
      const settings = track?.getSettings?.() || {};
      if (settings.deviceId) this.currentDeviceId = settings.deviceId;
      const caps = track?.getCapabilities?.();
      if (caps?.zoom && typeof caps.zoom.min === 'number' && typeof caps.zoom.max === 'number' && caps.zoom.max > caps.zoom.min) {
        this.nativeZoomRange = {
          min: caps.zoom.min,
          max: caps.zoom.max,
          step: caps.zoom.step || 0.1,
        };
      }
    } catch {
      /* noop */
    }

    try {
      if (navigator.mediaDevices?.enumerateDevices) {
        const devices = await navigator.mediaDevices.enumerateDevices();
        const videos = devices.filter((d) => d.kind === 'videoinput');
        const backs = videos.filter((d) => !/front|user|前|facetime/i.test(d.label || ''));
        this.backCameras = backs.length >= 2 ? backs : [];
      }
    } catch {
      this.backCameras = [];
    }
  }

  /**
   * 設定相機放大倍率（1× ~ 3×）：
   * 優先使用鏡頭原生硬體／系統變焦（方便拉遠 20–30 公分清晰對焦小條碼），
   * 裝置不支援或超過原生上限時自動無縫補上 Full HD 數位裁切放大。
   */
  async setZoom(factor) {
    const target = Math.max(1, Math.min(3, Number(factor) || 1));
    this.zoom = target;
    let appliedNative = 1;

    if (this.nativeZoomRange) {
      const track = this.stream?.getVideoTracks?.()[0];
      const clamped = Math.max(this.nativeZoomRange.min, Math.min(this.nativeZoomRange.max, target));
      if (track) {
        try {
          await track.applyConstraints({ advanced: [{ zoom: clamped }] });
          appliedNative = clamped;
        } catch {
          appliedNative = 1;
        }
      }
    }

    this.digitalZoom = Math.max(1, target / Math.max(1, appliedNative));
    if (this.video) {
      this.video.style.transformOrigin = 'center center';
      this.video.style.transform = this.digitalZoom > 1.02 ? `scale(${this.digitalZoom.toFixed(3)})` : '';
    }
    return { zoom: this.zoom, native: appliedNative > 1.02, digitalZoom: this.digitalZoom };
  }

  /** 點擊取景畫面觸發重新對焦（支援的機型會重拉一次焦點再恢復連續對焦） */
  async refocus() {
    try {
      const track = this.stream?.getVideoTracks?.()[0];
      if (!track) return false;
      const caps = track.getCapabilities?.();
      const modes = caps?.focusMode;
      if (Array.isArray(modes) && modes.includes('single-shot')) {
        await track.applyConstraints({ advanced: [{ focusMode: 'single-shot' }] });
        if (modes.includes('continuous')) {
          setTimeout(() => {
            if (!this.stopped) {
              track.applyConstraints({ advanced: [{ focusMode: 'continuous' }] }).catch(() => {});
            }
          }, 450);
        }
        return true;
      }
      if (Array.isArray(modes) && modes.includes('continuous')) {
        await track.applyConstraints({ advanced: [{ focusMode: 'continuous' }] });
        return true;
      }
    } catch {
      /* noop */
    }
    return false;
  }

  /** 切換到下一顆後鏡頭（例如從主鏡頭切到超廣角微距或長焦鏡頭） */
  async switchNextCamera() {
    if (this.backCameras.length < 2 || this.stopped || !this.running) return false;
    const idx = this.backCameras.findIndex((d) => d.deviceId === this.currentDeviceId);
    const next = this.backCameras[(idx + 1) % this.backCameras.length];
    if (!next?.deviceId) return false;

    const prevZoom = this.zoom;
    const prevStream = this.stream;
    try {
      if (prevStream) prevStream.getTracks().forEach((t) => t.stop());
      const stream = await openCameraStream(next.deviceId);
      if (this.stopped) {
        stream.getTracks().forEach((t) => t.stop());
        return false;
      }
      this.stream = stream;
      this.currentDeviceId = next.deviceId;
      this.video.srcObject = stream;
      await this.video.play().catch(() => {});
      await this.#waitForFrame();
      await this.#inspectTrackCapabilities();
      await this.setZoom(prevZoom);
      return next.label || true;
    } catch {
      return false;
    }
  }

  async start({ initialZoom = 1, paused = false } = {}) {
    if (this.running) return;
    this.running = true;
    this.stopped = false;
    this.decodingPaused = Boolean(paused);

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

      await this.#inspectTrackCapabilities();
      if (initialZoom > 1) await this.setZoom(initialZoom);

      const nativeStarted = await this.#startNative();
      this.nativeAvailable = nativeStarted;
      if (!nativeStarted) await this.#startZXing();
      if (this.decodingPaused) this.#clearTimers();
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
    if (this.stopped || this.decodingPaused || !this.detector || !this.video.videoWidth) return;
    try {
      let target = this.video;
      if (this.digitalZoom > 1.05) {
        /* 數位放大時，只送中央放大後的清晰裁切畫布給原生 BarcodeDetector */
        this.#ensureCanvas();
        if (this.#drawCropToCanvas()) target = this.canvas;
      }
      const codes = await this.detector.detect(target);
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

  #drawCropToCanvas() {
    const v = this.video;
    const { ctx } = this;
    if (!v.videoWidth || !ctx) return false;

    const dz = Math.max(1, this.digitalZoom || 1);
    const cropW = CROP.w / dz;
    const cropH = CROP.h / dz;
    const cropX = (1 - cropW) / 2;
    const cropY = (1 - cropH) / 2;

    const sw = Math.max(40, Math.round(v.videoWidth * cropW));
    const sh = Math.max(40, Math.round(v.videoHeight * cropH));
    const sx = Math.round(v.videoWidth * cropX);
    const sy = Math.round(v.videoHeight * cropY);

    const scale = Math.min(1, DECODE_MAX_W / sw);
    const dw = Math.max(40, Math.round(sw * scale));
    const dh = Math.max(40, Math.round(sh * scale));

    if (this.canvas.width !== dw) this.canvas.width = dw;
    if (this.canvas.height !== dh) this.canvas.height = dh;

    ctx.drawImage(v, sx, sy, sw, sh, 0, 0, dw, dh);
    return true;
  }

  #captureCrop() {
    if (!this.#drawCropToCanvas()) return null;
    return this.ctx.getImageData(0, 0, this.canvas.width, this.canvas.height);
  }

  #zxingTick() {
    if (this.stopped || this.decodingPaused || this.mode !== 'zxing') return;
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
      this.video.style.transform = '';
      this.video.srcObject = null;
    }
    this.zoom = 1;
    this.digitalZoom = 1;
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
