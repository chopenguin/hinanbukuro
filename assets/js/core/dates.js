/**
 * 日期工具：全部以「當地時區的 YYYY-MM-DD」字串為準，
 * 避免 new Date('2027-03-01') 被當成 UTC 而位移一天。
 */

const MS_DAY = 86400000;

export function pad2(n) {
  return String(n).padStart(2, '0');
}

export function toISO(date) {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

export function todayISO() {
  return toISO(new Date());
}

export function parseISO(iso) {
  if (typeof iso !== 'string') return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  if (!m) return null;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return Number.isNaN(d.getTime()) ? null : d;
}

export function isValidISO(iso) {
  const d = parseISO(iso);
  return !!d && toISO(d) === iso;
}

function utcDay(date) {
  return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate());
}

/** 距離今天還有幾天（負數代表已過期） */
export function daysLeft(iso, fromISO = todayISO()) {
  const a = parseISO(fromISO);
  const b = parseISO(iso);
  if (!a || !b) return null;
  return Math.round((utcDay(b) - utcDay(a)) / MS_DAY);
}

export function daysInMonth(year, month /* 1-12 */) {
  return new Date(year, month, 0).getDate();
}

export function addMonthsISO(iso, months) {
  const d = parseISO(iso);
  if (!d) return null;
  const y = d.getFullYear();
  const m = d.getMonth() + months;
  const target = new Date(y, m, 1);
  const day = Math.min(d.getDate(), daysInMonth(target.getFullYear(), target.getMonth() + 1));
  return toISO(new Date(target.getFullYear(), target.getMonth(), day));
}

export function addDaysISO(iso, days) {
  const d = parseISO(iso);
  if (!d) return null;
  const next = new Date(d.getFullYear(), d.getMonth(), d.getDate() + days);
  return toISO(next);
}

const WEEKDAYS = ['日', '一', '二', '三', '四', '五', '六'];

export function weekdayZh(iso = todayISO()) {
  const d = parseISO(iso);
  return d ? WEEKDAYS[d.getDay()] : '';
}

/** 2027.03.01 */
export function fmtDate(iso) {
  const d = parseISO(iso);
  if (!d) return '—';
  return `${d.getFullYear()}.${pad2(d.getMonth() + 1)}.${pad2(d.getDate())}`;
}

/** 3/1 */
export function fmtDateShort(iso) {
  const d = parseISO(iso);
  if (!d) return '—';
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

/** 2027 年 3 月 1 日（六） */
export function fmtDateLong(iso) {
  const d = parseISO(iso);
  if (!d) return '—';
  return `${d.getFullYear()} 年 ${d.getMonth() + 1} 月 ${d.getDate()} 日（${WEEKDAYS[d.getDay()]}）`;
}

export function relativeZh(days) {
  if (days === null) return '未設定';
  if (days === 0) return '今天到期';
  if (days === 1) return '明天到期';
  if (days === -1) return '昨天過期';
  if (days < 0) return `已過期 ${Math.abs(days)} 天`;
  return `還有 ${days} 天`;
}

/**
 * 依期限回傳狀態。
 * expired → 已過期 / soon → 快到期（warnSoon 天內）/ watch → 留意 / ok → 正常 / none → 未設定
 */
export function statusOf(iso, { warnSoon = 7, warnWatch = 30 } = {}) {
  const days = daysLeft(iso);
  if (days === null) return { key: 'none', days: null, text: '未設期限' };
  if (days < 0) return { key: 'expired', days, text: relativeZh(days) };
  if (days <= warnSoon) return { key: 'soon', days, text: relativeZh(days) };
  if (days <= warnWatch) return { key: 'watch', days, text: relativeZh(days) };
  return { key: 'ok', days, text: relativeZh(days) };
}

export const STATUS_ORDER = { expired: 0, soon: 1, watch: 2, none: 3, ok: 4 };

/* -------------------------------------------------------------------------
 * 有效期限文字解析（OCR 輔助）
 *
 * 包裝上的日期長相很雜，除了標準的 2027.03.01，還會遇到：
 *   - OCR 斷行：`2026.11` + 換行 + `13`（舊版會誤判成「年月」→ 取月底）
 *   - 日／月／年：`13/11/2026`
 *   - 沒有年份：`11/13`、`11月13日`
 *   - 數字之間被塞空白：`2 0 2 6 . 1 1 . 1 3`
 * 解析完會依「像不像有效期限」給分（賞味期限 > 製造日期）。
 * ---------------------------------------------------------------------- */

const FULLWIDTH = {
  '．': '.',
  '。': '.',
  '／': '/',
  '⁄': '/',
  '－': '-',
  '—': '-',
  '–': '-',
  '−': '-',
  '：': ':',
  '　': ' ',
};

const MONTH_MAP = {
  jan: 1,
  january: 1,
  feb: 2,
  february: 2,
  mar: 3,
  march: 3,
  apr: 4,
  april: 4,
  may: 5,
  jun: 6,
  june: 6,
  jul: 7,
  july: 7,
  aug: 8,
  august: 8,
  sep: 9,
  sept: 9,
  september: 9,
  oct: 10,
  october: 10,
  nov: 11,
  november: 11,
  dec: 12,
  december: 12,
};

function normalizeDateLine(line) {
  return String(line ?? '')
    .replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
    .replace(/[．。／⁄－—–−：　]/g, (c) => FULLWIDTH[c] || c)
    .replace(/[，,、]/g, ' ')
    /* OCR 偶爾把年份後的點辨識成冒號（如 2026:05 22），只修四碼年份後的冒號以免誤傷時間 12:53 */
    .replace(/((?:19|20)\d{2}):(?=\d{1,2}\b)/g, '$1.')
    .replace(/[ \t]+/g, ' ')
    .trim();
}

/** 保留換行結構的日期正規化，避免「製造2026.11.21」跨行誤扣下一行效期的分數 */
function normalizeDateText(text) {
  return String(text ?? '')
    .split(/\r?\n/)
    .map(normalizeDateLine)
    .filter(Boolean)
    .join('\n');
}

/** OCR 有時會在每個字元之間插空白，這裡把同一行內「數字 空白 數字」黏回去 */
function tightenDates(text) {
  let out = text;
  for (let i = 0; i < 3; i += 1) {
    const next = out.replace(/(\d) (?=\d)/g, '$1');
    if (next === out) break;
    out = next;
  }
  return out;
}

const EXPIRY_WORDS = /(賞味|期限|到期|有效|此日期前|EXP(?:IRY)?|BB|BBE|BEST\s*BEFORE|USE\s*BY)/i;
const MADE_WORDS = /(製造|制造|生產|生产|加工|造日期|[MN]F[GD6](?=\s*[:\d])|MANUFACTURED?|PACKED|PRD|PROD(?:UCTION)?)/i;
const UNIT_WORDS =
  /^\s*(個|入|枚|包|袋|本|支|片|粒|組|箱|杯|匙|大匙|小匙|人份|份|倍|公克|毫克|大卡|卡|公斤|公升|毫升|抽|張|顆|瓶|罐|盒|捲|條|件|kg|g|mg|ml|l|kcal|cal|oz|lb|%|cm|mm|度|±|~|～)/i;

function analyzeContext(source, start, prevDateEnd) {
  const lineStart = source.lastIndexOf('\n', start - 1) + 1;
  const sameLineFrom = Math.max(lineStart, prevDateEnd, start - 26);
  const sameLineBefore = source.slice(sameLineFrom, start);

  let isExpiry = EXPIRY_WORDS.test(sameLineBefore);
  let isMade = MADE_WORDS.test(sameLineBefore);

  /* 同行若同時有兩種詞，以距離日期較近者為準 */
  if (isExpiry && isMade) {
    const expIdx = sameLineBefore.search(EXPIRY_WORDS);
    const madeIdx = sameLineBefore.search(MADE_WORDS);
    if (expIdx > madeIdx) isMade = false;
    else isExpiry = false;
  }

  /* 同行沒有關鍵字時，才往上一行檢查（僅限上一行本身沒有日期，且不是「製造日期」標題行） */
  if (!isExpiry && !isMade && lineStart > 0) {
    const prevLineEnd = lineStart - 1;
    if (prevDateEnd <= prevLineEnd) {
      const prevLineStart = source.lastIndexOf('\n', prevLineEnd - 1) + 1;
      if (prevDateEnd <= prevLineStart) {
        const prevLine = source.slice(prevLineStart, prevLineEnd);
        if (EXPIRY_WORDS.test(prevLine) && !MADE_WORDS.test(prevLine)) {
          return { bonus: 14, isExpiry: true, isMade: false };
        }
        if (MADE_WORDS.test(prevLine) && !EXPIRY_WORDS.test(prevLine)) {
          return { bonus: -28, isExpiry: false, isMade: true };
        }
      }
    }
  }

  let bonus = 0;
  if (isExpiry) bonus += 28;
  if (isMade) bonus -= 42;
  return { bonus, isExpiry, isMade };
}

function yearPlausibilityBonus(year) {
  const now = thisYear();
  if (year >= now - 3 && year <= now + 12) return 4;
  if (year > now + 15 || year < now - 10) return -28;
  return 0;
}

function thisYear() {
  return new Date().getFullYear();
}

const DATE_PATTERNS = [
  {
    kind: 'ymd',
    /* 2026.11.13 / 2026年11月13日 / 2026 11 13（同一行或斷行皆支援） */
    re: /(?<!\d)((?:19|20)\d{2})[ \t]*(?:[.\-/_年][ \t]*|[ \t]+)(\d{1,2})[ \t]*(?:[.\-/_月][ \t]*|[ \t]+)(\d{1,2})[ \t]*日?(?!\d)/g,
    build: (y, m, d) => [{ y: +y, m: +m, d: +d, score: 100 }],
  },
  {
    kind: 'ymd8',
    re: /(?<!\d)((?:19|20)\d{2})(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])(?!\d)/g,
    build: (y, m, d) => [{ y: +y, m: +m, d: +d, score: 96 }],
  },
  {
    kind: 'ymd_semi',
    /* OCR 漏掉其中一個點：2027.0505 或 202705.05 */
    re: /(?<!\d)((?:19|20)\d{2})[ \t]*[.\-/_年][ \t]*(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])(?!\d)/g,
    build: (y, m, d) => [{ y: +y, m: +m, d: +d, score: 94 }],
  },
  {
    kind: 'ymd_semi2',
    re: /(?<!\d)((?:19|20)\d{2})(0[1-9]|1[0-2])[ \t]*[.\-/_月][ \t]*(\d{1,2})[ \t]*日?(?!\d)/g,
    build: (y, m, d) => [{ y: +y, m: +m, d: +d, score: 94 }],
  },
  {
    kind: 'roc',
    re: /(?:民國|民)[ \t]*(\d{2,3})[ \t]*[.\-/_年]?[ \t]*(\d{1,2})[ \t]*[.\-/_月]?[ \t]*(\d{1,2})[ \t]*日?/g,
    build: (y, m, d) => [{ y: +y + 1911, m: +m, d: +d, score: 94 }],
  },
  {
    kind: 'roc3',
    /* 台灣包裝常見的民國年：115.11.13 / 115年11月13日（100–199 → 2011–2110） */
    re: /(?<!\d)(1\d{2})[ \t]*[.\-/_年][ \t]*(\d{1,2})[ \t]*[.\-/_月][ \t]*(\d{1,2})[ \t]*日?(?!\d)/g,
    build: (y, m, d) => [{ y: +y + 1911, m: +m, d: +d, score: 92 }],
  },
  {
    kind: 'dmy8',
    /* 進口日用品常見的 8 碼無分隔格式：MFG:15072026（DDMMYYYY）或 07152026（MMDDYYYY） */
    re: /(?<!\d)(\d{2})(\d{2})((?:19|20)\d{2})(?!\d)/g,
    build: (a, b, y) => {
      const A = +a;
      const B = +b;
      const Y = +y;
      const dmyValid = B >= 1 && B <= 12 && A >= 1 && A <= daysInMonth(Y, B);
      const mdyValid = A >= 1 && A <= 12 && B >= 1 && B <= daysInMonth(Y, A);
      if (dmyValid && !mdyValid) return [{ y: Y, m: B, d: A, score: 92 }];
      if (mdyValid && !dmyValid) return [{ y: Y, m: A, d: B, score: 88 }];
      if (dmyValid && mdyValid) {
        if (A === B) return [{ y: Y, m: B, d: A, score: 90 }];
        /* 台灣／東南亞／歐洲標示以 DDMMYYYY 較常見 */
        return [
          { y: Y, m: B, d: A, score: 84 },
          { y: Y, m: A, d: B, score: 74, ambiguous: true },
        ];
      }
      return [];
    },
  },
  {
    kind: 'en_dmy',
    /* 15 JUL 2027 / 15-JUL-27 */
    re: /(?<!\d)(\d{1,2})[ \t.\-/_]+(JAN(?:UARY)?|FEB(?:RUARY)?|MAR(?:CH)?|APR(?:IL)?|MAY|JUN(?:E)?|JUL(?:Y)?|AUG(?:UST)?|SEPT?|SEPTEMBER|OCT(?:OBER)?|NOV(?:EMBER)?|DEC(?:EMBER)?)[ \t.\-/_]+((?:19|20)\d{2}|\d{2})(?!\d)/gi,
    build: (d, mon, y) => {
      const m = MONTH_MAP[String(mon).toLowerCase()];
      const Y = String(y).length === 2 ? 2000 + +y : +y;
      return m ? [{ y: Y, m, d: +d, score: 94 }] : [];
    },
  },
  {
    kind: 'en_mdy',
    /* JUL 15 2027 / 2027 JUL 15 */
    re: /(JAN(?:UARY)?|FEB(?:RUARY)?|MAR(?:CH)?|APR(?:IL)?|MAY|JUN(?:E)?|JUL(?:Y)?|AUG(?:UST)?|SEPT?|SEPTEMBER|OCT(?:OBER)?|NOV(?:EMBER)?|DEC(?:EMBER)?)[ \t.\-/_]+(\d{1,2})[ \t.\-/_]+((?:19|20)\d{2}|\d{2})(?!\d)/gi,
    build: (mon, d, y) => {
      const m = MONTH_MAP[String(mon).toLowerCase()];
      const Y = String(y).length === 2 ? 2000 + +y : +y;
      return m ? [{ y: Y, m, d: +d, score: 92 }] : [];
    },
  },
  {
    kind: 'en_ymd',
    re: /(?<!\d)((?:19|20)\d{2})[ \t.\-/_]+(JAN(?:UARY)?|FEB(?:RUARY)?|MAR(?:CH)?|APR(?:IL)?|MAY|JUN(?:E)?|JUL(?:Y)?|AUG(?:UST)?|SEPT?|SEPTEMBER|OCT(?:OBER)?|NOV(?:EMBER)?|DEC(?:EMBER)?)[ \t.\-/_]+(\d{1,2})(?!\d)/gi,
    build: (y, mon, d) => {
      const m = MONTH_MAP[String(mon).toLowerCase()];
      return m ? [{ y: +y, m, d: +d, score: 94 }] : [];
    },
  },
  {
    kind: 'compact',
    /* 台灣很常印「2028年5月31日」，OCR 把國字吃掉後只剩 2028531 / 20280531 */
    re: /(?<!\d)((?:19|20)\d{2})(\d{3,4})(?!\d)/g,
    build: (y, rest) => {
      const Y = +y;
      const out = [];
      for (let mlen = Math.min(2, rest.length - 1); mlen >= 1; mlen -= 1) {
        const m = +rest.slice(0, mlen);
        const d = +rest.slice(mlen);
        if (m < 1 || m > 12) continue;
        if (d < 1 || d > daysInMonth(Y, m)) continue;
        out.push({ y: Y, m, d, score: mlen === 2 ? 72 : 66 });
      }
      if (out.length > 1) for (const o of out) o.ambiguous = true;
      return out;
    },
  },
  {
    kind: 'dmy',
    /* 13/11/2026 或 11/13/2026：依數字大小判斷是日先還是月先 */
    re: /(?<!\d)(\d{1,2})[ \t]*[.\-/_][ \t]*(\d{1,2})[ \t]*[.\-/_][ \t]*((?:19|20)\d{2})(?!\d)/g,
    build: (a, b, y) => {
      const A = +a;
      const B = +b;
      const Y = +y;
      if (A > 12) return [{ y: Y, m: B, d: A, score: 86 }];
      if (B > 12) return [{ y: Y, m: A, d: B, score: 84 }];
      if (A === B) return [{ y: Y, m: A, d: B, score: 84 }];
      return [
        { y: Y, m: A, d: B, score: 74 },
        { y: Y, m: B, d: A, score: 66 },
      ];
    },
  },
  {
    kind: 'dmy2',
    /* 26.11.13（兩位年份）或 13.11.26（日.月.年） */
    re: /(?<!\d)(\d{1,2})[ \t]*[.\-/][ \t]*(\d{1,2})[ \t]*[.\-/][ \t]*(\d{2})(?!\d)/g,
    build: (a, b, yy) => {
      const A = +a;
      const B = +b;
      const C = +yy;
      if (A > 12 && C <= 12) return [{ y: 2000 + C, m: B, d: A, score: 78 }];
      if (B > 12 && A <= 12) return [{ y: 2000 + C, m: A, d: B, score: 78 }];
      if (A >= 20 && A <= 49) return [{ y: 2000 + A, m: B, d: C, score: 82 }];
      return [{ y: 2000 + C, m: A, d: B, score: 72 }];
    },
  },
  {
    kind: 'jp',
    /* 11月13日（沒有年份時用今年） */
    re: /(?<!\d)(\d{1,2})[ \t]*月[ \t]*(\d{1,2})[ \t]*日/g,
    build: (m, d) => [{ y: thisYear(), m: +m, d: +d, score: 62, guessedYear: true }],
  },
  {
    kind: 'ym',
    /* 2026.11：只有年月，取月底（分數刻意壓低，免得蓋掉真正的日期） */
    re: /(?<!\d)((?:19|20)\d{2})[ \t]*[.\-/_年][ \t]*(\d{1,2})[ \t]*月?(?!\d)/g,
    build: (y, m) => [{ y: +y, m: +m, d: 0, score: 45, noDay: true }],
  },
  {
    kind: 'en_my',
    /* JUL 2027 */
    re: /(JAN(?:UARY)?|FEB(?:RUARY)?|MAR(?:CH)?|APR(?:IL)?|MAY|JUN(?:E)?|JUL(?:Y)?|AUG(?:UST)?|SEPT?|SEPTEMBER|OCT(?:OBER)?|NOV(?:EMBER)?|DEC(?:EMBER)?)[ \t.\-/_]+((?:19|20)\d{2})(?!\d)/gi,
    build: (mon, y) => {
      const m = MONTH_MAP[String(mon).toLowerCase()];
      return m ? [{ y: +y, m, d: 0, score: 48, noDay: true }] : [];
    },
  },
  {
    kind: 'my',
    re: /(?<!\d)(\d{1,2})[ \t]*[.\-/][ \t]*((?:19|20)\d{2})(?!\d)/g,
    build: (m, y) => [{ y: +y, m: +m, d: 0, score: 42, noDay: true }],
  },
  {
    kind: 'md',
    /* 11/13、13/11：沒有年份，用今年（過濾掉營養標示小數如 11.8g、1.6公克、pH 7.3） */
    re: /(?<!\d)(\d{1,2})([.\-/])(\d{1,2})(?!\d)/g,
    build: (a, sep, b, offset, whole) => {
      const A = +a;
      const B = +b;
      const matchLen = String(a).length + String(sep).length + String(b).length;
      const tail = String(whole || '').slice(offset + matchLen);
      if (UNIT_WORDS.test(tail)) return [];
      /* 單點小數（如 11.8、7.3、60.6）若第二段只有 1 碼多半是小數點而非日期 */
      if (sep === '.' && String(b).length === 1) return [];
      const Y = thisYear();
      if (A > 12 && B <= 12) return [{ y: Y, m: B, d: A, score: 34, guessedYear: true }];
      if (B > 12 && A <= 12) return [{ y: Y, m: A, d: B, score: 34, guessedYear: true }];
      return [{ y: Y, m: A, d: B, score: 28, guessedYear: true }];
    },
  },
];

function overlaps(spans, start, end) {
  return spans.some(([s, e]) => start < e && end > s);
}

function collect(text, { minYear, maxYear }) {
  const lined = normalizeDateText(text);
  const found = [];

  const sources = [lined];
  const tight = tightenDates(lined);
  if (tight !== lined) sources.push(tight);
  /* 跨行斷開的「2026.11\n13」也再掃一次單行合併版（降低分數避免跨行雜湊蓋過同行完整日期） */
  const flat = lined.replace(/\n+/g, ' ');
  if (flat !== lined) sources.push(flat);

  for (let sIdx = 0; sIdx < sources.length; sIdx += 1) {
    const source = sources[sIdx];
    const isFlatFallback = sIdx === sources.length - 1 && flat !== lined;
    const taken = [];
    for (const p of DATE_PATTERNS) {
      /* 跨行平坦版只用來撈完整 ymd（如 2026.11\n13），不重跑低精度規則避免噪音 */
      if (isFlatFallback && p.kind !== 'ymd') continue;
      p.re.lastIndex = 0;
      let m;
      while ((m = p.re.exec(source))) {
        const start = m.index;
        const end = start + m[0].length;
        if (overlaps(taken, start, end)) continue;

        const partsList = p.build(...m.slice(1), m.index, source);
        if (!partsList?.length) continue;

        /* 找這個日期之前最近一個已匹配日期的結尾位置，避免上一個日期的關鍵字洩漏 */
        let prevDateEnd = 0;
        for (const [, te] of taken) {
          if (te <= start && te > prevDateEnd) prevDateEnd = te;
        }
        taken.push([start, end]);

        const ctx = analyzeContext(source, start, prevDateEnd);
        for (const parts of partsList) {
          if (!parts?.y || !parts?.m) continue;
          if (parts.y < minYear || parts.y > maxYear) continue;
          if (parts.m < 1 || parts.m > 12) continue;

          const dim = daysInMonth(parts.y, parts.m);
          const day = parts.d === 0 ? dim : parts.d;
          if (day < 1 || day > dim) continue;

          const flatPenalty = isFlatFallback ? -18 : 0;
          found.push({
            iso: `${parts.y}-${pad2(parts.m)}-${pad2(day)}`,
            raw: m[0].trim(),
            kind: p.kind,
            score: (parts.score ?? 40) + ctx.bonus + yearPlausibilityBonus(parts.y) + flatPenalty,
            ambiguous: !!parts.ambiguous,
            isMade: ctx.isMade,
            isExpiry: ctx.isExpiry,
            guessedYear: !!parts.guessedYear,
            noDay: !!parts.noDay,
          });
        }
      }
    }
  }
  return found;
}

/**
 * 從任意文字中抓出可能的有效期限。
 * @returns {Array<{iso:string, raw:string, kind:string, score:number, ambiguous:boolean, isMade:boolean, isExpiry:boolean, guessedYear:boolean, noDay:boolean}>}
 */
export function findDates(text, { minYear = 1995, maxYear = 2100 } = {}) {
  if (!text) return [];

  const merged = new Map();
  for (const item of collect(text, { minYear, maxYear })) {
    const prev = merged.get(item.iso);
    if (!prev) {
      merged.set(item.iso, item);
      continue;
    }
    /* 偏好明確非歧義、非猜年、分數更高的解析結果 */
    const better =
      (prev.guessedYear && !item.guessedYear) ||
      (prev.noDay && !item.noDay) ||
      (prev.guessedYear === item.guessedYear && prev.noDay === item.noDay && item.score > prev.score);
    if (better) {
      merged.set(item.iso, {
        ...item,
        isMade: item.isMade || (prev.isMade && !item.isExpiry),
        isExpiry: item.isExpiry || prev.isExpiry,
      });
    } else if (item.isMade && !prev.isExpiry) {
      prev.isMade = true;
      prev.score = Math.min(prev.score, item.score);
    }
  }

  return [...merged.values()].sort((a, b) => {
    if (Boolean(a.isMade) !== Boolean(b.isMade)) return Number(a.isMade) - Number(b.isMade);
    if (b.score !== a.score) return b.score - a.score;
    return (daysLeft(b.iso) ?? 0) - (daysLeft(a.iso) ?? 0);
  });
}

/**
 * 給定一批日期，選出最像「有效期限」的那一個：
 * 1. 先排除明確標記為「製造日期（MFG）」的日期（若全部皆為製造日才保留）
 * 2. 有「有效／賞味期限」等明確字樣或完整年月的分數最高
 * 3. 在合理範圍內（距今 12 年內）的未過期候選中，取最晚者（同包裝常同時印製造日與效期，效期必晚於製造日）
 * 4. 若全數已過期，同樣取最晚者
 */
export function pickExpiry(candidates) {
  if (!candidates.length) return null;
  const list = candidates.map((c) => (typeof c === 'string' ? { iso: c, score: 0 } : c));

  const nonMade = list.filter((c) => !c.isMade);
  const pool = nonMade.length ? nonMade : list;

  const fullDates = pool.filter((c) => !c.guessedYear && !c.noDay);
  const typedPool = fullDates.length ? fullDates : pool;

  const top = Math.max(...typedPool.map((c) => c.score ?? 0));
  const strong = typedPool.filter((c) => (c.score ?? 0) >= top - 16);

  const maxFutureDays = 365 * 12;
  const plausibleFuture = strong.filter((c) => {
    const d = daysLeft(c.iso);
    return d !== null && d >= 0 && d <= maxFutureDays;
  });
  if (plausibleFuture.length) {
    /* 若只有一筆帶明確「有效」標記，優先採納；否則取最晚的合理未來日期 */
    const explicit = plausibleFuture.filter((c) => c.isExpiry);
    const finalists = explicit.length ? explicit : plausibleFuture;
    return finalists.sort((a, b) => (daysLeft(b.iso) ?? 0) - (daysLeft(a.iso) ?? 0))[0].iso;
  }

  const anyFuture = strong.filter((c) => (daysLeft(c.iso) ?? 0) >= 0);
  if (anyFuture.length) {
    return anyFuture.sort((a, b) => (daysLeft(a.iso) ?? 0) - (daysLeft(b.iso) ?? 0))[0].iso;
  }

  /* 全部都過期了：取最晚的那一個（通常才是最末效期，而不是製造日） */
  return strong.sort((a, b) => (daysLeft(b.iso) ?? 0) - (daysLeft(a.iso) ?? 0))[0].iso;
}
