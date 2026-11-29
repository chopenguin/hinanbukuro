import { stats, getMeetingPoints } from '../core/store.js';
import { locate, locateErrorMessage, formatDistance, coordsText } from '../core/safety.js';
import {
  DEFAULT_CENTER,
  RADIUS_OPTIONS,
  STORE_GROUPS,
  STORE_GROUP_MAP,
  loadLeaflet,
  findNearbySupplyStores,
  searchPlace,
  googleMapsNearbySearchUrl,
} from '../core/nearby.js';
import { esc, toast } from '../core/ui.js';
import { haptic } from '../core/haptics.js';
import { icon } from '../core/icons.js';

const OSM_TILE_URL = 'https://tile.openstreetmap.org/{z}/{x}/{y}.png';
const CARTO_FALLBACK_TILE_URL = 'https://{s}.basemaps.cartocdn.com/rastertiles/voyager/{z}/{x}/{y}{r}.png';

/** 依避難包目前缺口推斷最建議逛的補給通路 */
function buildKitNeedBanner() {
  const s = stats();
  const missing = (s.essential || []).filter((e) => !e.ok && e.id !== 'docs');
  if (!s.total) {
    return {
      text: '避難包尚未建置，建議先到「五金百貨」或「量販超市」一次備齊水、口糧、手電筒與工具。',
      groupId: 'hardware',
      cta: '先看五金百貨',
    };
  }
  if (s.expired > 0 || s.soon > 0) {
    return {
      text: `目前有 ${s.expired ? `${s.expired} 項已過期` : ''}${s.expired && s.soon ? '、' : ''}${
        s.soon ? `${s.soon} 項快到期` : ''
      }，可就近至賣場、藥局或小北百貨補齊新品。`,
      groupId: 'all',
      cta: '查看全部補給店',
    };
  }
  if (missing.length) {
    const names = missing.slice(0, 3).map((m) => m.name).join('、');
    let groupId = 'hardware';
    if (missing.some((m) => m.id === 'firstaid')) groupId = 'pharmacy';
    else if (missing.some((m) => m.id === 'water' || m.id === 'food')) groupId = 'market';
    const grp = STORE_GROUP_MAP[groupId];
    return {
      text: `避難包尚缺：${names} — 推薦優先搜尋「${grp.label}」補給。`,
      groupId,
      cta: `篩選${grp.shortLabel}`,
    };
  }
  return null;
}

function markerIconHTML(store, isSelected) {
  const cls = [
    'supply-pin',
    `supply-pin--${store.tone}`,
    store.featured ? 'is-featured' : '',
    isSelected ? 'is-selected' : '',
  ]
    .filter(Boolean)
    .join(' ');
  return `<div class="${cls}" aria-hidden="true">
    <span class="supply-pin-dot">${icon(store.icon)}</span>
    ${store.is24h ? '<span class="supply-pin-24h">24H</span>' : ''}
  </div>`;
}

function popupHTML(store) {
  const distText = formatDistance(store.distance);
  const locMeta = [distText, store.bearing].filter(Boolean).join('・');
  return `
    <div class="map-popup">
      <div class="map-popup-head">
        <span class="pill pill--${esc(store.tone === 'warn' ? 'soon' : store.tone === 'danger' ? 'expired' : store.tone === 'safe' ? 'ok' : 'accent')}">${esc(
          store.groupLabel
        )}</span>
        ${store.is24h ? '<span class="store-tag store-tag--24h">24H</span>' : ''}
        ${store.badge ? `<span class="store-tag">${esc(store.badge)}</span>` : ''}
      </div>
      <strong class="map-popup-name">${esc(store.name)}</strong>
      ${locMeta ? `<p class="map-popup-meta">${icon('compass')} ${esc(locMeta)}</p>` : ''}
      ${store.address ? `<p class="map-popup-addr">${esc(store.address)}</p>` : ''}
      ${store.hours ? `<p class="map-popup-hours">${icon('clock')} ${esc(store.hours)}</p>` : ''}
      <p class="map-popup-supplies">可補：${esc(store.supplies)}</p>
      <div class="map-popup-actions">
        <a class="btn btn--primary btn--sm btn--block" href="${esc(store.navUrl)}" target="_blank" rel="noopener noreferrer">
          ${icon('navigation')} Google Maps 導航
        </a>
      </div>
    </div>`;
}

function storeCardHTML(store, index, isSelected) {
  const distText = formatDistance(store.distance);
  const distLabel = [distText, store.bearing].filter(Boolean).join('・');

  return `
    <article class="store-card stagger-in${isSelected ? ' is-selected' : ''}" data-store-id="${esc(store.id)}" style="--i:${Math.min(
      index,
      10
    )}">
      <div class="store-card-top">
        <span class="cat-badge cat-badge--sm tone--${esc(store.tone)}" aria-hidden="true">${icon(store.icon)}</span>
        <div class="store-card-main">
          <div class="store-card-title-row">
            <h3 class="store-name">${esc(store.name)}</h3>
            ${store.is24h ? '<span class="store-tag store-tag--24h">24H</span>' : ''}
          </div>
          <div class="store-card-badges">
            <span class="store-group-pill tone--${esc(store.tone)}">${esc(store.groupLabel)}</span>
            ${store.badge ? `<span class="store-tag">${esc(store.badge)}</span>` : ''}
            ${distLabel ? `<span class="store-dist">${icon('compass')} ${esc(distLabel)}</span>` : ''}
          </div>
        </div>
      </div>

      <div class="store-card-info">
        ${store.address ? `<p class="store-meta-line">${icon('pin')} <span>${esc(store.address)}</span></p>` : ''}
        ${store.hours ? `<p class="store-meta-line">${icon('clock')} <span>${esc(store.hours)}</span></p>` : ''}
        <p class="store-supplies-line">常見防災品：${esc(store.supplies)}</p>
      </div>

      <div class="store-card-actions">
        <a class="btn btn--primary btn--sm store-nav-btn" href="${esc(store.navUrl)}" target="_blank" rel="noopener noreferrer" data-nav-link>
          ${icon('navigation')} Google Maps 導航
        </a>
        <button type="button" class="btn btn--ghost btn--sm" data-focus-store="${esc(store.id)}" aria-label="在地圖上查看 ${esc(
          store.name
        )}">
          ${icon('map')} 位置
        </button>
        ${
          store.phone
            ? `<a class="btn btn--ghost btn--sm store-icon-btn" href="tel:${esc(
                store.phone.replace(/[^\d+]/g, '')
              )}" aria-label="撥打電話 ${esc(store.phone)}" title="撥打電話">${icon('phone')}</a>`
            : ''
        }
      </div>
    </article>`;
}

function quickGoogleShortcutsHTML(center) {
  const picks = [
    { label: '小北百貨', q: '小北百貨' },
    { label: '五金生活百貨', q: '五金百貨' },
    { label: '全聯／大賣場', q: '全聯 家樂福 大賣場' },
    { label: '附近藥局', q: '藥局' },
    { label: '戶外登山店', q: '登山露營用品' },
  ];
  return `
    <div class="map-gm-fallback">
      <div class="map-gm-head">
        <span class="kicker">GOOGLE MAPS 快捷搜尋</span>
        <span class="hint">若地圖未收錄新開幕分店，可直接開啟 Google Maps 查即時營業狀態</span>
      </div>
      <div class="chip-row map-gm-chips">
        ${picks
          .map(
            (p) => `
          <a class="chip chip--sm" href="${esc(googleMapsNearbySearchUrl(p.q, center))}" target="_blank" rel="noopener noreferrer">
            ${icon('external')} ${esc(p.label)}
          </a>`
          )
          .join('')}
      </div>
    </div>`;
}

export function renderMap(view, ctx) {
  ctx.setSubtitle('即時搜尋附近防災補給店家，一鍵跳轉 Google Maps 導航');
  ctx.setStamp('ONLINE');

  const params = ctx.params || new URLSearchParams();
  let alive = true;
  let L = null;
  let map = null;
  let tileLayer = null;
  let userLayer = null;
  let radiusCircle = null;
  let markerLayer = null;
  const markerById = new Map();

  let center = null;
  let centerMode = 'init'; // 'gps' | 'search' | 'meeting' | 'pan' | 'default'
  let centerLabel = '';
  let userGps = null;
  let radiusMeters = 2000;
  let activeGroup = params.get('group') && STORE_GROUP_MAP[params.get('group')] ? params.get('group') : 'all';
  let coreStores = [];
  let convStores = [];
  let convLoadedKey = '';
  let selectedId = '';
  let loading = false;
  let locating = false;
  let convLoading = false;
  let loadError = '';
  let dataSource = '';
  let mapDirty = false;
  let searchSeq = 0;
  let activeAbort = null;
  let placeSuggestions = [];

  const isOnline = () => navigator.onLine !== false;

  const currentCenterKey = () =>
    center ? `${center.lat.toFixed(4)},${center.lng.toFixed(4)}:${radiusMeters}` : '';

  const allLoadedStores = () => (activeGroup === 'convenience' ? convStores : coreStores);

  const visibleStores = () => {
    if (activeGroup === 'all') return coreStores;
    if (activeGroup === 'convenience') return convStores;
    return coreStores.filter((s) => s.groupId === activeGroup);
  };

  /* -------------------------------------------------------------- 離線畫面 */

  function renderOffline() {
    destroyMapInstance();
    view.innerHTML = `
      <section class="panel map-offline-panel">
        <div class="empty">
          <div class="empty-mark" aria-hidden="true">${icon('wifiOff')}</div>
          <h3>補給地圖需要網路連線</h3>
          <p>此功能採即時線上查詢附近小北百貨、五金行、量販超市與藥局，不會下載地圖或店家資料庫到本機儲存空間。</p>
          <p class="faint" style="margin-top:4px">離線期間仍可正常使用「避難包」清單與「平安」頁集合點定位。</p>
          <div class="btn-row" style="margin-top:16px">
            <button type="button" class="btn btn--primary" data-retry-online>${icon('refresh')} 重新偵測連線</button>
            <a class="btn btn--ghost" href="#/items">${icon('bag')} 回到避難包</a>
          </div>
        </div>
      </section>`;

    view.querySelector('[data-retry-online]')?.addEventListener('click', () => {
      if (!isOnline()) {
        haptic('warn');
        toast('目前仍處於離線狀態', { type: 'warn' });
        return;
      }
      haptic('success');
      bootOnline();
    });
  }

  /* ------------------------------------------------------------ 線上主框架 */

  function renderShell() {
    const need = buildKitNeedBanner();
    const meetingPoints = getMeetingPoints().filter(
      (p) => Number.isFinite(p.lat) && Number.isFinite(p.lng)
    );

    view.innerHTML = `
      ${
        need
          ? `<div class="map-need-banner" data-need-banner>
               <span class="map-need-icon" aria-hidden="true">${icon('sparkles')}</span>
               <span class="map-need-text">${esc(need.text)}</span>
               <button type="button" class="btn btn--quiet btn--sm" data-apply-need="${esc(need.groupId)}">${esc(
                 need.cta
               )}</button>
             </div>`
          : ''
      }

      <section class="map-controls">
        <div class="map-search-bar">
          <form class="map-place-form" data-place-form>
            <label class="search">
              <span class="search-ico" aria-hidden="true">${icon('search')}</span>
              <input class="input" type="search" name="place" placeholder="輸入地址、地標或區域（如：板橋車站、逢甲）" autocomplete="off">
              <button type="button" class="search-clear" data-place-clear aria-label="清除地點搜尋" hidden>${icon('x')}</button>
            </label>
            <button type="submit" class="btn btn--ghost map-search-submit">查詢</button>
          </form>

          <button type="button" class="btn btn--primary map-gps-btn" data-gps-btn>
            ${icon('locate')} <span>定位附近</span>
          </button>
        </div>

        <div class="place-suggest" data-place-suggest hidden></div>

        <div class="map-toolbar-row">
          <div class="map-status-line" data-status-line>
            <span class="map-status-dot" aria-hidden="true"></span>
            <span data-status-text>正在準備線上地圖…</span>
          </div>

          <div class="map-radius-group" role="group" aria-label="搜尋半徑">
            ${RADIUS_OPTIONS.map(
              (r) =>
                `<button type="button" class="radius-pill${r === radiusMeters ? ' is-active' : ''}" data-radius="${r}" aria-pressed="${
                  r === radiusMeters
                }">${r / 1000} km</button>`
            ).join('')}
          </div>
        </div>

        ${
          meetingPoints.length
            ? `<div class="map-mp-quick">
                 <span class="hint">快速定位集合點：</span>
                 ${meetingPoints
                   .map(
                     (pt) =>
                       `<button type="button" class="chip chip--sm" data-jump-mp="${esc(pt.id)}">${icon('pin')} ${esc(
                         pt.name
                       )}</button>`
                   )
                   .join('')}
               </div>`
            : ''
        }

        <div class="chip-row" data-group-chips role="group" aria-label="店家通路分類"></div>
      </section>

      <section class="map-workspace">
        <div class="map-canvas-card">
          <div class="map-canvas" id="supply-map" role="region" aria-label="附近防災補給店家互動地圖"></div>

          <div class="map-canvas-overlay" data-map-overlay>
            <span class="spinner"></span>
            <span data-overlay-text>載入線上地圖中…</span>
          </div>

          <button type="button" class="map-recenter-btn" data-recenter-btn hidden aria-label="移回搜尋中心" title="移回搜尋中心">
            ${icon('locate')}
          </button>

          <button type="button" class="btn btn--primary btn--sm map-search-area-btn" data-search-area hidden>
            ${icon('refresh')} 搜尋此區域的防災店家
          </button>
        </div>

        <div class="map-list-col">
          <div class="section-head">
            <h2 data-list-title>附近防災補給店家</h2>
            <span class="hint" data-list-count>準備中</span>
          </div>
          <div class="store-list" id="store-list"></div>
        </div>
      </section>

      <div data-gm-fallback></div>

      <div class="notice">
        <span class="notice-mark">${icon('info')}</span>
        <span>地圖圖磚與附近店家均透過 OpenStreetMap 公開介面即時線上查詢，不會下載或快取至本機；點擊任一店家即可直接開啟 Google Maps 導航。</span>
      </div>
    `;

    bindShellEvents();
    paintGroupChips();
    paintGoogleShortcuts();
  }

  function bindShellEvents() {
    view.querySelector('[data-apply-need]')?.addEventListener('click', (event) => {
      const targetGroup = event.currentTarget.dataset.applyNeed;
      if (targetGroup) {
        haptic('select');
        selectGroup(targetGroup);
      }
    });

    const form = view.querySelector('[data-place-form]');
    const input = form?.querySelector('input[name="place"]');
    const clearBtn = view.querySelector('[data-place-clear]');
    const suggestBox = view.querySelector('[data-place-suggest]');

    input?.addEventListener('input', () => {
      if (clearBtn) clearBtn.hidden = !input.value;
      if (!input.value.trim() && suggestBox) {
        suggestBox.hidden = true;
        suggestBox.innerHTML = '';
      }
    });

    clearBtn?.addEventListener('click', () => {
      if (input) {
        input.value = '';
        input.focus();
      }
      clearBtn.hidden = true;
      if (suggestBox) {
        suggestBox.hidden = true;
        suggestBox.innerHTML = '';
      }
    });

    form?.addEventListener('submit', async (event) => {
      event.preventDefault();
      const q = String(input?.value || '').trim();
      if (!q) {
        input?.focus();
        return;
      }
      if (!isOnline()) {
        toast('目前離線，無法搜尋地點', { type: 'warn' });
        return;
      }
      haptic('light');
      const btn = form.querySelector('.map-search-submit');
      if (btn) btn.disabled = true;
      try {
        placeSuggestions = await searchPlace(q);
        if (!alive) return;
        if (!placeSuggestions.length) {
          toast(`找不到「${q}」，試試加上縣市或路名`, { type: 'warn' });
          if (suggestBox) {
            suggestBox.hidden = true;
            suggestBox.innerHTML = '';
          }
          return;
        }
        if (placeSuggestions.length === 1) {
          applySearchedPlace(placeSuggestions[0]);
          return;
        }
        renderPlaceSuggestions(placeSuggestions);
      } catch {
        if (!alive) return;
        toast('地點搜尋逾時，請稍後再試', { type: 'warn' });
      } finally {
        if (btn && alive) btn.disabled = false;
      }
    });

    suggestBox?.addEventListener('click', (event) => {
      const btn = event.target.closest('[data-pick-place]');
      if (!btn) return;
      const idx = Number(btn.dataset.pickPlace);
      const picked = placeSuggestions[idx];
      if (picked) {
        haptic('select');
        applySearchedPlace(picked);
      }
    });

    view.querySelector('[data-gps-btn]')?.addEventListener('click', () => {
      haptic('light');
      requestGpsAndSearch({ explicit: true });
    });

    view.querySelectorAll('[data-radius]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const next = Number(btn.dataset.radius) || 2000;
        if (next === radiusMeters) return;
        radiusMeters = next;
        view.querySelectorAll('[data-radius]').forEach((node) => {
          const on = node === btn;
          node.classList.toggle('is-active', on);
          node.setAttribute('aria-pressed', String(on));
        });
        haptic('select');
        if (center) {
          updateMapCenterVisuals({ fitRadius: true });
          runStoreSearch();
        }
      });
    });

    view.querySelectorAll('[data-jump-mp]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const pt = getMeetingPoints().find((p) => p.id === btn.dataset.jumpMp);
        if (!pt || !Number.isFinite(pt.lat) || !Number.isFinite(pt.lng)) return;
        haptic('select');
        center = { lat: pt.lat, lng: pt.lng };
        centerMode = 'meeting';
        centerLabel = `集合點：${pt.name}`;
        mapDirty = false;
        updateMapCenterVisuals({ fitRadius: true });
        runStoreSearch();
      });
    });

    view.querySelector('[data-group-chips]')?.addEventListener('click', (event) => {
      const btn = event.target.closest('[data-group]');
      if (!btn) return;
      haptic('select');
      selectGroup(btn.dataset.group);
    });

    view.querySelector('[data-recenter-btn]')?.addEventListener('click', () => {
      if (!map || !center) return;
      haptic('light');
      map.flyTo([center.lat, center.lng], zoomForRadius(radiusMeters), { duration: 0.45 });
      mapDirty = false;
      syncSearchAreaBtn();
    });

    view.querySelector('[data-search-area]')?.addEventListener('click', () => {
      if (!map) return;
      haptic('select');
      const c = map.getCenter();
      center = { lat: c.lat, lng: c.lng };
      centerMode = 'pan';
      centerLabel = `地圖中心（${coordsText(c.lat, c.lng, 4)}）`;
      mapDirty = false;
      syncSearchAreaBtn();
      updateMapCenterVisuals({ fitRadius: false });
      runStoreSearch();
    });

    view.querySelector('#store-list')?.addEventListener('click', (event) => {
      if (event.target.closest('[data-nav-link]')) {
        haptic('light');
        return;
      }
      const focusBtn = event.target.closest('[data-focus-store]');
      if (focusBtn) {
        haptic('select');
        focusStoreOnMap(focusBtn.dataset.focusStore, { scrollToMap: true });
        return;
      }
      const retryBtn = event.target.closest('[data-retry-search]');
      if (retryBtn) {
        haptic('light');
        runStoreSearch();
        return;
      }
      const expandBtn = event.target.closest('[data-expand-radius]');
      if (expandBtn) {
        haptic('select');
        const nextRadius = Number(expandBtn.dataset.expandRadius) || 3000;
        radiusMeters = nextRadius;
        view.querySelectorAll('[data-radius]').forEach((node) => {
          const on = Number(node.dataset.radius) === radiusMeters;
          node.classList.toggle('is-active', on);
          node.setAttribute('aria-pressed', String(on));
        });
        updateMapCenterVisuals({ fitRadius: true });
        runStoreSearch();
        return;
      }
      const card = event.target.closest('[data-store-id]');
      if (card && !event.target.closest('a, button')) {
        haptic('select');
        focusStoreOnMap(card.dataset.storeId, { scrollToMap: false });
      }
    });
  }

  function renderPlaceSuggestions(list) {
    const box = view.querySelector('[data-place-suggest]');
    if (!box) return;
    box.hidden = false;
    box.innerHTML = list
      .map(
        (item, i) => `
        <button type="button" class="place-suggest-item" data-pick-place="${i}">
          <span class="place-suggest-ico" aria-hidden="true">${icon('pin')}</span>
          <span class="place-suggest-main">
            <strong>${esc(item.label)}</strong>
            ${item.sub ? `<span>${esc(item.sub)}</span>` : ''}
          </span>
        </button>`
      )
      .join('');
  }

  function applySearchedPlace(place) {
    const suggestBox = view.querySelector('[data-place-suggest]');
    if (suggestBox) {
      suggestBox.hidden = true;
      suggestBox.innerHTML = '';
    }
    const input = view.querySelector('input[name="place"]');
    if (input) input.value = place.label;
    const clearBtn = view.querySelector('[data-place-clear]');
    if (clearBtn) clearBtn.hidden = false;

    center = { lat: place.lat, lng: place.lng };
    centerMode = 'search';
    centerLabel = place.label;
    mapDirty = false;
    updateMapCenterVisuals({ fitRadius: true });
    runStoreSearch();
  }

  /* ---------------------------------------------------------- Leaflet 地圖 */

  function zoomForRadius(r) {
    if (r <= 1000) return 15;
    if (r <= 2000) return 14;
    return 13;
  }

  function destroyMapInstance() {
    markerById.clear();
    if (map) {
      try {
        map.remove();
      } catch {
        /* ignore */
      }
      map = null;
      tileLayer = null;
      userLayer = null;
      radiusCircle = null;
      markerLayer = null;
    }
  }

  function initMap(initialCenter) {
    if (!L || map) return;
    const host = view.querySelector('#supply-map');
    if (!host) return;

    map = L.map(host, {
      center: [initialCenter.lat, initialCenter.lng],
      zoom: zoomForRadius(radiusMeters),
      zoomControl: true,
      attributionControl: true,
    });

    let switchedToFallback = false;
    tileLayer = L.tileLayer(OSM_TILE_URL, {
      maxZoom: 19,
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a>',
    });

    tileLayer.on('tileerror', () => {
      if (switchedToFallback || !map) return;
      switchedToFallback = true;
      map.removeLayer(tileLayer);
      tileLayer = L.tileLayer(CARTO_FALLBACK_TILE_URL, {
        maxZoom: 19,
        subdomains: 'abcd',
        attribution: '&copy; OpenStreetMap &copy; CARTO',
      }).addTo(map);
    });

    tileLayer.addTo(map);
    markerLayer = L.layerGroup().addTo(map);
    userLayer = L.layerGroup().addTo(map);

    map.on('dragend', () => {
      if (!center || !map) return;
      const c = map.getCenter();
      const moved = L.latLng(center.lat, center.lng).distanceTo(c);
      mapDirty = moved > Math.max(250, radiusMeters * 0.25);
      syncSearchAreaBtn();
    });

    const overlay = view.querySelector('[data-map-overlay]');
    if (overlay) overlay.hidden = true;
    const recenterBtn = view.querySelector('[data-recenter-btn]');
    if (recenterBtn) recenterBtn.hidden = false;

    updateMapCenterVisuals({ fitRadius: false });
  }

  function updateMapCenterVisuals({ fitRadius = true } = {}) {
    if (!L || !map || !center) return;
    userLayer?.clearLayers();

    /* 搜尋範圍虛線圓 */
    radiusCircle = L.circle([center.lat, center.lng], {
      radius: radiusMeters,
      color: '#e4431d',
      weight: 1.5,
      opacity: 0.45,
      dashArray: '6 6',
      fillColor: '#e4431d',
      fillOpacity: 0.05,
      interactive: false,
    }).addTo(userLayer);

    /* 目前定位點（若有真實 GPS） */
    if (userGps) {
      const gpsIcon = L.divIcon({
        className: 'user-loc-marker',
        html: '<span class="user-loc-pulse"></span><span class="user-loc-core"></span>',
        iconSize: [22, 22],
        iconAnchor: [11, 11],
      });
      L.marker([userGps.lat, userGps.lng], { icon: gpsIcon, interactive: false, zIndexOffset: 900 }).addTo(userLayer);
    }

    /* 若搜尋中心不同於 GPS，標出中心十字 */
    if (!userGps || Math.abs(center.lat - userGps.lat) > 0.0005 || Math.abs(center.lng - userGps.lng) > 0.0005) {
      const pinIcon = L.divIcon({
        className: 'center-loc-marker',
        html: '<span class="center-loc-dot"></span>',
        iconSize: [16, 16],
        iconAnchor: [8, 8],
      });
      L.marker([center.lat, center.lng], { icon: pinIcon, interactive: false, zIndexOffset: 850 }).addTo(userLayer);
    }

    if (fitRadius) {
      map.setView([center.lat, center.lng], zoomForRadius(radiusMeters), { animate: true });
    }
    paintGoogleShortcuts();
  }

  function paintMarkers() {
    if (!L || !map || !markerLayer) return;
    markerLayer.clearLayers();
    markerById.clear();

    const list = visibleStores();
    /* 最多渲染最近 80 個標記避免畫面擁擠 */
    list.slice(0, 80).forEach((store) => {
      const isSelected = store.id === selectedId;
      const divIcon = L.divIcon({
        className: 'supply-pin-wrap',
        html: markerIconHTML(store, isSelected),
        iconSize: [34, 34],
        iconAnchor: [17, 32],
        popupAnchor: [0, -30],
      });

      const marker = L.marker([store.lat, store.lng], {
        icon: divIcon,
        zIndexOffset: isSelected ? 800 : store.featured ? 400 : 100,
      });

      marker.bindPopup(popupHTML(store), {
        maxWidth: 280,
        minWidth: 220,
        className: 'supply-leaflet-popup',
      });

      marker.on('click', () => {
        selectedId = store.id;
        highlightSelectedCard(store.id, { scroll: true });
      });

      marker.addTo(markerLayer);
      markerById.set(store.id, marker);
    });
  }

  function focusStoreOnMap(storeId, { scrollToMap = false } = {}) {
    const store = allLoadedStores().find((s) => s.id === storeId);
    if (!store) return;
    selectedId = storeId;
    highlightSelectedCard(storeId, { scroll: false });

    if (map) {
      if (scrollToMap && window.innerWidth < 960) {
        view.querySelector('.map-canvas-card')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      }
      map.flyTo([store.lat, store.lng], Math.max(map.getZoom(), 16), { duration: 0.45 });
      const marker = markerById.get(storeId);
      if (marker) {
        setTimeout(() => {
          if (alive && markerById.get(storeId)) marker.openPopup();
        }, 280);
      }
    }
  }

  function highlightSelectedCard(storeId, { scroll = false } = {}) {
    view.querySelectorAll('.store-card').forEach((node) => {
      const on = node.dataset.storeId === storeId;
      node.classList.toggle('is-selected', on);
      if (on && scroll) {
        node.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      }
    });
  }

  /* -------------------------------------------------------------- UI 狀態 */

  function syncSearchAreaBtn() {
    const btn = view.querySelector('[data-search-area]');
    if (btn) btn.hidden = !mapDirty || loading;
  }

  function setStatus(text, tone = 'idle') {
    const line = view.querySelector('[data-status-line]');
    const label = view.querySelector('[data-status-text]');
    if (line) line.dataset.tone = tone;
    if (label) label.textContent = text;
  }

  function paintGroupChips() {
    const box = view.querySelector('[data-group-chips]');
    if (!box) return;

    const counts = {};
    for (const s of coreStores) {
      counts[s.groupId] = (counts[s.groupId] || 0) + 1;
    }

    const chips = [
      `<button type="button" class="chip${activeGroup === 'all' ? ' is-active' : ''}" data-group="all" aria-pressed="${
        activeGroup === 'all'
      }">${icon('map')} 全部補給 <span class="chip-count">${coreStores.length}</span></button>`,
      ...STORE_GROUPS.map((g) => {
        const isActive = activeGroup === g.id;
        let countHTML = '';
        if (g.id === 'convenience') {
          if (convLoading) countHTML = '<span class="chip-count">…</span>';
          else if (convLoadedKey === currentCenterKey()) {
            countHTML = `<span class="chip-count">${convStores.length}</span>`;
          } else {
            countHTML = '<span class="chip-count">按需</span>';
          }
        } else {
          countHTML = `<span class="chip-count">${counts[g.id] || 0}</span>`;
        }
        return `<button type="button" class="chip${isActive ? ' is-active' : ''}" data-group="${esc(
          g.id
        )}" aria-pressed="${isActive}">${icon(g.icon)} ${esc(g.shortLabel)} ${countHTML}</button>`;
      }),
    ];

    box.innerHTML = chips.join('');
  }

  function paintGoogleShortcuts() {
    const host = view.querySelector('[data-gm-fallback]');
    if (!host) return;
    host.innerHTML = quickGoogleShortcutsHTML(center);
  }

  function paintStoreList() {
    const listEl = view.querySelector('#store-list');
    const titleEl = view.querySelector('[data-list-title]');
    const countEl = view.querySelector('[data-list-count]');
    if (!listEl) return;

    const grp = activeGroup === 'all' ? null : STORE_GROUP_MAP[activeGroup];
    if (titleEl) {
      titleEl.textContent = grp ? `附近${grp.label}` : '附近防災補給店家';
    }

    if (loading || (activeGroup === 'convenience' && convLoading)) {
      if (countEl) countEl.textContent = '查詢中…';
      listEl.innerHTML = `
        <div class="group">
          <div class="empty empty--calm">
            <div class="loading-row"><span class="spinner"></span> 正在搜尋半徑 ${radiusMeters / 1000} 公里內的${
              grp ? esc(grp.label) : '防災補給店家（小北百貨、五金行、量販超市、藥局）'
            }…</div>
          </div>
        </div>`;
      return;
    }

    if (loadError) {
      if (countEl) countEl.textContent = '連線異常';
      listEl.innerHTML = `
        <div class="group">
          <div class="empty">
            <div class="empty-mark" aria-hidden="true">${icon('alert')}</div>
            <h3>暫時無法取得附近店家</h3>
            <p>${esc(loadError)}</p>
            <div class="btn-row" style="margin-top:14px">
              <button type="button" class="btn btn--primary btn--sm" data-retry-search>${icon('refresh')} 重試查詢</button>
              <a class="btn btn--ghost btn--sm" href="${esc(
                googleMapsNearbySearchUrl('小北百貨 五金百貨', center)
              )}" target="_blank" rel="noopener noreferrer">${icon('external')} 改用 Google Maps 搜尋</a>
            </div>
          </div>
        </div>`;
      return;
    }

    const list = visibleStores();
    if (countEl) {
      countEl.textContent = `${list.length} 間${dataSource ? `・${dataSource}` : ''}`;
    }

    if (!list.length) {
      const canExpand = radiusMeters < 3000;
      listEl.innerHTML = `
        <div class="group">
          <div class="empty">
            <div class="empty-mark" aria-hidden="true">${icon('search')}</div>
            <h3>半徑 ${radiusMeters / 1000} 公里內暫無${grp ? esc(grp.label) : '相符店家'}</h3>
            <p>OpenStreetMap 在此區域標註較少，可嘗試擴大搜尋半徑，或直接用 Google Maps 搜尋附近店家。</p>
            <div class="btn-row" style="margin-top:14px">
              ${
                canExpand
                  ? `<button type="button" class="btn btn--primary btn--sm" data-expand-radius="3000">擴大至 3 公里</button>`
                  : ''
              }
              <a class="btn btn--ghost btn--sm" href="${esc(
                googleMapsNearbySearchUrl(grp ? grp.gmKeyword : '小北百貨 五金百貨', center)
              )}" target="_blank" rel="noopener noreferrer">${icon('external')} 開啟 Google Maps 搜尋</a>
            </div>
          </div>
        </div>`;
      return;
    }

    listEl.innerHTML = list.slice(0, 60).map((store, idx) => storeCardHTML(store, idx, store.id === selectedId)).join('');
  }

  /* ---------------------------------------------------------- 搜尋與切換 */

  async function selectGroup(groupId) {
    activeGroup = groupId;
    selectedId = '';
    paintGroupChips();

    if (groupId === 'convenience' && center && convLoadedKey !== currentCenterKey()) {
      await loadConvenienceStores();
      return;
    }

    paintMarkers();
    paintStoreList();
  }

  async function loadConvenienceStores() {
    if (!center || !isOnline()) return;
    convLoading = true;
    loadError = '';
    paintGroupChips();
    paintStoreList();

    const myCenterKey = currentCenterKey();
    const convRadius = Math.min(radiusMeters, 1500);
    try {
      const res = await findNearbySupplyStores(center, {
        radiusMeters: convRadius,
        includeConvenience: true,
      });
      if (!alive || currentCenterKey() !== myCenterKey) return;
      convStores = res.stores;
      convLoadedKey = myCenterKey;
    } catch (err) {
      if (!alive) return;
      loadError = err?.message || '超商資料載入失敗';
    } finally {
      if (!alive) return;
      convLoading = false;
      paintGroupChips();
      paintMarkers();
      paintStoreList();
    }
  }

  async function runStoreSearch() {
    if (!center) return;
    if (!isOnline()) {
      renderOffline();
      return;
    }

    activeAbort?.abort();
    const controller = new AbortController();
    activeAbort = controller;
    const mySeq = ++searchSeq;

    loading = true;
    loadError = '';
    selectedId = '';
    convStores = [];
    convLoadedKey = '';
    syncSearchAreaBtn();
    setStatus(`正在搜尋「${centerLabel}」附近 ${radiusMeters / 1000} 公里內的防災店家…`, 'busy');
    paintGroupChips();
    paintStoreList();

    try {
      const res = await findNearbySupplyStores(center, {
        radiusMeters,
        includeConvenience: false,
        signal: controller.signal,
      });
      if (!alive || mySeq !== searchSeq) return;
      coreStores = res.stores;
      dataSource = res.source;
      loading = false;

      const summary = coreStores.length
        ? `${centerLabel}・找到 ${coreStores.length} 間防災補給店家`
        : `${centerLabel}・此範圍內未找到標註店家`;
      setStatus(summary, coreStores.length ? 'ok' : 'warn');

      if (activeGroup === 'convenience') {
        paintGroupChips();
        await loadConvenienceStores();
        return;
      }

      paintGroupChips();
      paintMarkers();
      paintStoreList();
      syncSearchAreaBtn();
    } catch (err) {
      if (!alive || mySeq !== searchSeq || err?.name === 'AbortError') return;
      loading = false;
      loadError = err?.message || '查詢失敗，請稍後再試';
      setStatus('附近店家查詢失敗，請重試或使用 Google Maps 快捷搜尋', 'error');
      paintGroupChips();
      paintStoreList();
      syncSearchAreaBtn();
    }
  }

  async function requestGpsAndSearch({ explicit = false } = {}) {
    if (locating) return;
    const gpsBtn = view.querySelector('[data-gps-btn]');
    locating = true;
    if (gpsBtn) {
      gpsBtn.disabled = true;
      gpsBtn.innerHTML = '<span class="spinner"></span> <span>定位中…</span>';
    }
    setStatus('正在取得目前 GPS 位置…', 'busy');

    try {
      const fix = await locate({ timeout: explicit ? 18000 : 10000, maximumAge: 60000 });
      if (!alive) return;
      userGps = { lat: fix.lat, lng: fix.lng };
      center = { lat: fix.lat, lng: fix.lng };
      centerMode = 'gps';
      centerLabel = '目前位置附近';
      mapDirty = false;

      if (L && !map) initMap(center);
      else updateMapCenterVisuals({ fitRadius: true });

      if (explicit) haptic('success');
      await runStoreSearch();
    } catch (err) {
      if (!alive) return;
      const msg = locateErrorMessage(err);
      if (explicit) {
        haptic('warn');
        toast(msg, { type: 'warn' });
      }
      if (!center) {
        /* 無法取得 GPS 時：優先退回平安頁第一個集合點，再退回台北車站示範點，讓地圖依然立即可用 */
        const mp = getMeetingPoints().find((p) => Number.isFinite(p.lat) && Number.isFinite(p.lng));
        if (mp) {
          center = { lat: mp.lat, lng: mp.lng };
          centerMode = 'meeting';
          centerLabel = `集合點：${mp.name}`;
        } else {
          center = { lat: DEFAULT_CENTER.lat, lng: DEFAULT_CENTER.lng };
          centerMode = 'default';
          centerLabel = DEFAULT_CENTER.label;
        }
        if (L && !map) initMap(center);
        else updateMapCenterVisuals({ fitRadius: true });
        setStatus(`未取得 GPS，先顯示${centerLabel}（可輸入地址或按「定位附近」）`, 'warn');
        await runStoreSearch();
      } else {
        setStatus(`${centerLabel}（GPS 定位失敗，維持原搜尋位置）`, 'warn');
      }
    } finally {
      if (alive) {
        locating = false;
        if (gpsBtn) {
          gpsBtn.disabled = false;
          gpsBtn.innerHTML = `${icon('locate')} <span>定位附近</span>`;
        }
      }
    }
  }

  /* --------------------------------------------------------------- 啟動流程 */

  async function bootOnline() {
    renderShell();

    /* 同時啟動 Leaflet 載入與 GPS 定位，大幅縮短等待時間 */
    const leafletTask = loadLeaflet()
      .then((lib) => {
        if (!alive) return;
        L = lib;
        if (center && !map) {
          initMap(center);
          paintMarkers();
        }
      })
      .catch((err) => {
        if (!alive) return;
        const overlay = view.querySelector('[data-map-overlay]');
        if (overlay) {
          overlay.innerHTML = `<span>${esc(err?.message || '線上地圖載入失敗，下方仍可查看附近店家清單')}</span>`;
        }
      });

    await requestGpsAndSearch({ explicit: false });
    await leafletTask;
    if (alive && L && center && !map) {
      initMap(center);
      paintMarkers();
    }
  }

  const onOnline = () => {
    if (!alive) return;
    if (view.querySelector('.map-offline-panel')) {
      bootOnline();
    }
  };

  const onOffline = () => {
    if (!alive) return;
    activeAbort?.abort();
    renderOffline();
  };

  window.addEventListener('online', onOnline);
  window.addEventListener('offline', onOffline);

  if (isOnline()) {
    bootOnline();
  } else {
    renderOffline();
  }

  return {
    refresh(_state, detail) {
      if (!alive || !isOnline()) return;
      /* 避難包物品變更時，僅輕量更新頂部補貨建議列，不重繪地圖 */
      if (detail?.type && detail.type !== 'settings') {
        const banner = view.querySelector('[data-need-banner]');
        const need = buildKitNeedBanner();
        if (banner && need) {
          const textEl = banner.querySelector('.map-need-text');
          const btnEl = banner.querySelector('[data-apply-need]');
          if (textEl) textEl.textContent = need.text;
          if (btnEl) {
            btnEl.dataset.applyNeed = need.groupId;
            btnEl.textContent = need.cta;
          }
        }
      }
    },
    destroy() {
      alive = false;
      activeAbort?.abort();
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
      destroyMapInstance();
    },
  };
}
