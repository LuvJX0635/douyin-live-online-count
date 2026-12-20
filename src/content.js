/**
 * 抖音直播实时在线人数 —— 内容脚本（运行在 ISOLATED world，document_start）
 *
 * 职责：
 *   1. 接收 inject.js 解析出来的直播间统计消息（display_value = 精确在线人数）；
 *   2. 在直播间「在线观众」栏找到原来显示人数的节点（[data-e2e="live-room-audience"]，
 *      找不到时退化为按文案匹配），把它显示的文字替换为实时在线人数；
 *   3. 用 MutationObserver 盯住被替换的节点，React 重渲染覆盖后立刻重新写回；
 *   4. 支持弹窗里的设置：开关、显示格式。
 */
(() => {
  'use strict';

  const MSG_KEY = '__dy_live_online__';
  const ATTR = 'data-dy-live-online';
  const DEFAULTS = { enabled: true, format: 'exact' }; // format: exact | compact | unit
  const TICK_MS = 700;
  const FALLBACK_EVERY = 5; // 每 5 个 tick 才做一次全页文案兜底匹配

  // data-e2e 标记：抖音「在线观众」栏里显示人数的那个 div
  const PRIMARY_SELECTOR = '[data-e2e="live-room-audience"]';

  const state = {
    settings: Object.assign({}, DEFAULTS),
    stats: null, // { displayValue, displayMiddle, displayShort, displayLong, displayVersion, incremental, isHidden, ts }
    lastHref: location.href,
    tick: 0,
  };

  /** @type {Map<Element, {el:Element, origText:string, ownText:string|null, origTitle:string|null, weSetTitle:boolean, observer:MutationObserver}>} */
  const tracked = new Map();

  // ---------------------------------------------------------------------------
  // 数字格式化
  // ---------------------------------------------------------------------------

  const exactFormatter = (() => {
    try {
      return new Intl.NumberFormat('en-US');
    } catch (_) {
      return null;
    }
  })();

  function fmtExact(n) {
    if (exactFormatter) {
      try {
        return exactFormatter.format(n);
      } catch (_) {
        /* ignore */
      }
    }
    return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  }

  function trimZero(s) {
    return s.replace(/\.0+$/, '').replace(/(\.\d*?)0+$/, '$1');
  }

  function fmtCompact(n) {
    if (n >= 1e8) return trimZero((n / 1e8).toFixed(1)) + '亿';
    if (n >= 1e4) return trimZero((n / 1e4).toFixed(1)) + '万';
    return fmtExact(n);
  }

  function hhmmss(ts) {
    try {
      const d = new Date(ts);
      const p = (x) => String(x).padStart(2, '0');
      return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
    } catch (_) {
      return '';
    }
  }

  // ---------------------------------------------------------------------------
  // 把抖音的展示文案（如 "1.2万"、"1234"、"10万+"）换算成一个大致数值区间，
  // 用于校验 display_value 是否与官方展示一致。
  // ---------------------------------------------------------------------------

  function parseDisplayRange(text) {
    let t = String(text || '').trim();
    if (!t) return null;
    const plus = /\+/.test(t);
    t = t.replace(/[\s,+]/g, '');
    const m = t.match(/^(\d+(?:\.\d+)?)(万|亿|w|W)?/);
    if (!m) return null;
    const num = parseFloat(m[1]);
    if (!isFinite(num)) return null;
    const unit = m[2] === '亿' ? 1e8 : m[2] ? 1e4 : 1;
    const decimals = (m[1].split('.')[1] || '').length;
    const step = unit / Math.pow(10, decimals);
    let lo = num * unit - step / 2;
    let hi = num * unit + step / 2;
    if (plus) {
      lo = Math.max(0, num * unit - step / 2);
      hi = Infinity;
    }
    return { lo, hi };
  }

  // 估算值不应与官方展示文案冲突；冲突则视为异常数据，不采用
  function plausible(value, displayText) {
    if (typeof value !== 'number' || !isFinite(value) || value < 0) return false;
    const range = parseDisplayRange(displayText);
    if (!range) return true;
    const pad = 1;
    return value >= range.lo - pad && value <= range.hi + pad;
  }

  /** 返回可用的精确在线人数（number）或 null */
  function usableValue(st) {
    if (!st || st.isHidden) return null;
    const v = st.displayValue;
    if (typeof v !== 'number' || !isFinite(v) || v < 0) return null;
    const official = st.displayMiddle || st.displayShort || st.displayLong || '';
    if (official && !plausible(v, official)) return null;
    return Math.round(v);
  }

  // ---------------------------------------------------------------------------
  // 目标节点识别
  // ---------------------------------------------------------------------------

  const COUNT_TEXT_RE = /^(?:约\s*)?\d[\d.,]*\s*[万亿wW]?\s*\+?\s*(?:人(?:看过|在线|观看|在看)?)?$/;

  function looksLikeAudienceCount(el) {
    if (!el || el.nodeType !== 1) return false;
    if (el.childElementCount > 0) return false;
    const t = (el.textContent || '').trim();
    if (!t || t.length > 16 || !COUNT_TEXT_RE.test(t)) return false;
    let p = el.parentElement;
    for (let i = 0; p && i < 3; i++, p = p.parentElement) {
      const pt = (p.textContent || '').replace(/\s+/g, '');
      if (pt.length > 40) break;
      if (/^在线观众[·•]/.test(pt)) return true;
      if (/人看过/.test(t) && pt.length <= 20) return true;
    }
    return false;
  }

  function fallbackFind() {
    const out = [];
    // 1) 找写着“在线观众”的标题节点，再取其后面的数字兄弟节点
    let titles = [];
    try {
      const xp = document.evaluate(
        "//*[normalize-space(text())='在线观众']",
        document,
        null,
        XPathResult.ORDERED_NODE_SNAPSHOT_TYPE,
        null
      );
      for (let i = 0; i < xp.snapshotLength; i++) titles.push(xp.snapshotItem(i));
    } catch (_) {
      titles = [];
    }
    for (const title of titles) {
      const parent = title.parentElement;
      if (!parent) continue;
      for (const child of parent.children) {
        if (child === title) continue;
        const t = (child.textContent || '').trim();
        if (child.childElementCount === 0 && t && COUNT_TEXT_RE.test(t) && t.length <= 16) {
          out.push(child);
        }
      }
    }
    if (out.length) return out;

    // 2) 通用兜底：叶子节点是数字文案，且 3 层内祖先包含“在线观众”
    const candidates = document.querySelectorAll('div,span,p');
    for (const el of candidates) {
      if (looksLikeAudienceCount(el)) out.push(el);
      if (out.length >= 4) break;
    }
    return out;
  }

  function findTargets(force) {
    let els = [];
    try {
      els = Array.from(document.querySelectorAll(PRIMARY_SELECTOR));
    } catch (_) {
      els = [];
    }
    if (els.length) return els;
    if (force || state.tick % FALLBACK_EVERY === 0) return fallbackFind();
    return [];
  }

  // ---------------------------------------------------------------------------
  // 写入 / 还原
  // ---------------------------------------------------------------------------

  function setRawText(el, text) {
    const first = el.firstChild;
    if (first && first.nodeType === 3 && !first.nextSibling) {
      // 尽量只改文本节点的值，保留 React 对文本节点的引用，减少重渲染抖动
      if (first.nodeValue !== text) first.nodeValue = text;
    } else if (el.textContent !== text) {
      el.textContent = text;
    }
  }

  function computeText(rec) {
    const s = state.settings;
    if (!s.enabled) return null;

    const orig = rec.origText || '';
    const viewedMode = /看过|观看/.test(orig);
    const value = usableValue(state.stats);

    if (value != null) {
      if (s.format === 'compact') return fmtCompact(value);
      if (s.format === 'unit') return fmtExact(value) + ' 人在线';
      return viewedMode ? fmtExact(value) + ' 人在线' : fmtExact(value);
    }

    // 还没收到统计推送时：仅对“纯数字”的原始文案做千分位美化，不臆测
    if (s.format === 'compact') return null;
    const m = orig.match(/^([\d,]+)$/);
    if (m) {
      const n = Number(m[1].replace(/,/g, ''));
      if (Number.isSafeInteger(n)) {
        const base = fmtExact(n);
        return viewedMode || s.format === 'unit' ? base + ' 人在线' : base;
      }
    }
    return null;
  }

  function buildTitle(st, value) {
    const parts = [`实时在线人数：${fmtExact(value)}`];
    const official = st && (st.displayMiddle || st.displayShort || '');
    if (official && official.replace(/\s/g, '') !== fmtExact(value).replace(/\s/g, '')) {
      parts.push(`抖音原显示：${official}`);
    }
    if (st && st.ts) parts.push(`数据更新于 ${hhmmss(st.ts)}`);
    return parts.join(' · ');
  }

  function restoreTitle(rec) {
    if (!rec.weSetTitle) return;
    try {
      if (rec.origTitle == null) rec.el.removeAttribute('title');
      else rec.el.setAttribute('title', rec.origTitle);
    } catch (_) {
      /* ignore */
    }
    rec.weSetTitle = false;
  }

  function applyTo(rec) {
    const el = rec.el;
    if (!el.isConnected) {
      untrack(rec);
      return;
    }
    const raw = el.textContent || '';
    if (raw !== rec.ownText) {
      // 页面写入了新的原始文案，记录下来
      rec.origText = raw.trim();
    }

    const next = computeText(rec);

    if (next == null) {
      if (rec.ownText != null && raw === rec.ownText) {
        setRawText(el, rec.origText);
      }
      rec.ownText = null;
      if (el.getAttribute(ATTR) === '1') el.removeAttribute(ATTR);
      restoreTitle(rec);
      return;
    }

    if (raw !== next) setRawText(el, next);
    rec.ownText = next;
    if (el.getAttribute(ATTR) !== '1') el.setAttribute(ATTR, '1');

    const st = state.stats;
    const value = usableValue(st);
    if (value != null && state.settings.enabled) {
      try {
        const title = buildTitle(st, value);
        if (el.getAttribute('title') !== title) el.setAttribute('title', title);
        rec.weSetTitle = true;
      } catch (_) {
        /* ignore */
      }
    } else {
      restoreTitle(rec);
    }
  }

  function scheduleApply(rec) {
    queueMicrotask(() => {
      if (tracked.get(rec.el) === rec) applyTo(rec);
    });
  }

  function track(el) {
    const rec = {
      el,
      origText: (el.textContent || '').trim(),
      ownText: null,
      origTitle: el.getAttribute('title'),
      weSetTitle: false,
      observer: null,
    };
    try {
      rec.observer = new MutationObserver(() => scheduleApply(rec));
      rec.observer.observe(el, { childList: true, characterData: true, subtree: true });
    } catch (_) {
      rec.observer = null;
    }
    tracked.set(el, rec);
    return rec;
  }

  function untrack(rec) {
    try {
      if (rec.observer) rec.observer.disconnect();
    } catch (_) {
      /* ignore */
    }
    tracked.delete(rec.el);
  }

  function discover(force) {
    const els = findTargets(!!force);
    for (const el of els) {
      let rec = tracked.get(el);
      if (!rec) rec = track(el);
      applyTo(rec);
    }
    for (const rec of Array.from(tracked.values())) {
      if (!rec.el.isConnected) untrack(rec);
    }
  }

  function applyAll() {
    for (const rec of Array.from(tracked.values())) applyTo(rec);
    discover(false);
  }

  // ---------------------------------------------------------------------------
  // 统计数据处理
  // ---------------------------------------------------------------------------

  function shouldAccept(prev, next) {
    if (!next || typeof next !== 'object') return false;
    const nv = typeof next.displayVersion === 'number' ? next.displayVersion : 0;
    const nd = typeof next.displayValue === 'number' ? next.displayValue : null;
    if (!prev) return true;
    const pv = typeof prev.displayVersion === 'number' ? prev.displayVersion : 0;
    if (nv < pv) return false;
    if (next.incremental && nd != null) {
      const pd = typeof prev.displayValue === 'number' ? prev.displayValue : 0;
      if (nd <= pd) return false;
    }
    return true;
  }

  function onStatsMessage(data) {
    if (!shouldAccept(state.stats, data)) return;
    state.stats = Object.assign({}, data, { ts: Date.now() });
    applyAll();
  }

  function resetRoomState() {
    state.stats = null;
    for (const rec of Array.from(tracked.values())) {
      const raw = rec.el.textContent || '';
      if (rec.ownText != null && raw === rec.ownText) {
        setRawText(rec.el, rec.origText);
      }
      rec.ownText = null;
      if (rec.el.getAttribute(ATTR) === '1') rec.el.removeAttribute(ATTR);
      restoreTitle(rec);
    }
  }

  window.addEventListener('message', (ev) => {
    if (ev.source !== window) return;
    const d = ev.data;
    if (!d || typeof d !== 'object' || d[MSG_KEY] !== 1) return;
    if (d.kind === 'stats' && d.data) {
      try {
        onStatsMessage(d.data);
      } catch (_) {
        /* ignore */
      }
    }
  });

  // ---------------------------------------------------------------------------
  // 设置
  // ---------------------------------------------------------------------------

  function loadSettings() {
    try {
      chrome.storage.sync.get(DEFAULTS, (v) => {
        if (chrome.runtime && chrome.runtime.lastError) return;
        if (v && typeof v === 'object') {
          state.settings = Object.assign({}, DEFAULTS, v);
          applyAll();
        }
      });
    } catch (_) {
      /* 扩展上下文失效时忽略 */
    }
  }

  try {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'sync') return;
      let changed = false;
      for (const k of Object.keys(DEFAULTS)) {
        if (changes[k]) {
          state.settings[k] = changes[k].newValue;
          changed = true;
        }
      }
      if (changed) applyAll();
    });
  } catch (_) {
    /* ignore */
  }

  try {
    chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
      if (!msg || msg.type !== 'DY_LIVE_ONLINE_STATUS') return;
      const values = [];
      for (const rec of tracked.values()) {
        if (!rec.el.isConnected) continue;
        const v = usableValue(state.stats);
        values.push({ value: v, text: rec.el.textContent, orig: rec.origText });
      }
      sendResponse({
        ok: true,
        href: location.href,
        enabled: state.settings.enabled,
        format: state.settings.format,
        hasStats: !!state.stats,
        stats: state.stats,
        targets: values,
      });
    });
  } catch (_) {
    /* ignore */
  }

  // ---------------------------------------------------------------------------
  // 启动
  // ---------------------------------------------------------------------------

  function onTick() {
    state.tick++;
    try {
      if (location.href !== state.lastHref) {
        state.lastHref = location.href;
        resetRoomState();
      }
      discover(false);
    } catch (_) {
      /* ignore */
    }
  }

  loadSettings();
  discover(true);
  setInterval(onTick, TICK_MS);
  window.addEventListener('popstate', () => {
    try {
      if (location.href !== state.lastHref) {
        state.lastHref = location.href;
        resetRoomState();
        discover(true);
      }
    } catch (_) {
      /* ignore */
    }
  });
})();