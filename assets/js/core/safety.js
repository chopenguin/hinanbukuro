/* 定位與距離方位共用工具（供補給地圖與附近店家查詢使用） */

export const SAFE_POSITION_TIMEOUT = 30000;

/**
 * 取得目前位置。室內或訊號較弱時 GNSS 冷啟動可能較慢，
 * 所以預設給到 30 秒，讓手機有機會抓到衛星。
 * @returns {Promise<{lat:number, lng:number, accuracy:number|null, at:number}>}
 */
export function locate({ timeout = SAFE_POSITION_TIMEOUT, maximumAge = 0 } = {}) {
  return new Promise((resolve, reject) => {
    if (!('geolocation' in navigator)) {
      reject(Object.assign(new Error('這個瀏覽器不支援定位'), { code: -1 }));
      return;
    }
    if (!window.isSecureContext) {
      reject(Object.assign(new Error('定位需要 HTTPS 或 localhost 環境'), { code: -2 }));
      return;
    }
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        resolve({
          lat: pos.coords.latitude,
          lng: pos.coords.longitude,
          accuracy: Number.isFinite(pos.coords.accuracy) ? pos.coords.accuracy : null,
          at: pos.timestamp || Date.now(),
        });
      },
      reject,
      { enableHighAccuracy: true, timeout, maximumAge }
    );
  });
}

export function locateErrorMessage(err) {
  switch (err?.code) {
    case 1:
      return '沒有取得定位權限。請到瀏覽器設定允許這個網站使用位置。';
    case 2:
      return '目前抓不到位置。請移到窗邊或空曠處，再試一次。';
    case 3:
      return '30 秒內沒有收到衛星訊號。請靠近窗邊或空曠處再試一次。';
    case -2:
      return '定位需要 HTTPS 或 localhost 環境。';
    default:
      return err?.message || '取得位置失敗，請再試一次。';
  }
}

export function coordsText(lat, lng, digits = 5) {
  return `${Number(lat).toFixed(digits)}, ${Number(lng).toFixed(digits)}`;
}

/** Haversine 直線距離（公尺） */
export function distanceMeters(lat1, lng1, lat2, lng2) {
  if (
    !Number.isFinite(lat1) ||
    !Number.isFinite(lng1) ||
    !Number.isFinite(lat2) ||
    !Number.isFinite(lng2)
  ) {
    return null;
  }
  const R = 6371000;
  const toRad = (deg) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

export function formatDistance(meters) {
  if (!Number.isFinite(meters) || meters < 0) return '';
  if (meters < 1000) return `約 ${Math.round(meters)} 公尺`;
  return `約 ${(meters / 1000).toFixed(1)} 公里`;
}

const COMPASS_ZH = ['北方', '東北方', '東方', '東南方', '南方', '西南方', '西方', '西北方'];

/** 從起點到終點的 8 方位中文方向 */
export function bearingZh(lat1, lng1, lat2, lng2) {
  if (
    !Number.isFinite(lat1) ||
    !Number.isFinite(lng1) ||
    !Number.isFinite(lat2) ||
    !Number.isFinite(lng2)
  ) {
    return '';
  }
  const toRad = (deg) => (deg * Math.PI) / 180;
  const phi1 = toRad(lat1);
  const phi2 = toRad(lat2);
  const dLambda = toRad(lng2 - lng1);
  const y = Math.sin(dLambda) * Math.cos(phi2);
  const x = Math.cos(phi1) * Math.sin(phi2) - Math.sin(phi1) * Math.cos(phi2) * Math.cos(dLambda);
  const deg = ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
  return COMPASS_ZH[Math.round(deg / 45) % 8];
}
