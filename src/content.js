/**
 * 抖音小助手（原名：抖音直播实时在线人数）—— 内容脚本（运行在 ISOLATED world，document_start）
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
  const DATA_ATTR = 'data-dy-stat-replaced';
  const DEFAULTS = {
    enabled: true,
    format: 'exact', // format: exact | compact | unit
    videoLike: true, // 视频实际点赞数
    videoCollect: true, // 视频实际收藏数
    profileLikes: true, // 主页完整获赞量
    profileFans: true, // 主页完整粉丝数
  };
  const TICK_MS = 700;
  const FALLBACK_EVERY = 5; // 每 5 个 tick 才做一次全页文案兜底匹配

  // data-e2e 标记：抖音「在线观众」栏里显示人数的那个 div
  const PRIMARY_SELECTOR = '[data-e2e="live-room-audience"]';

  // 视频 / 主页数据节点
  const VIDEO_DIGG_SEL = '[data-e2e="video-player-digg"]';
  const VIDEO_COLLECT_SEL = '[data-e2e="video-player-collect"]';
  const PROFILE_LIKE_SEL = '[data-e2e="user-info-like"]';
  const PROFILE_FANS_SEL = '[data-e2e="user-info-fans"]';
  const ACTIVE_VIDEO_SEL = '[data-e2e="feed-active-video"]';
  // 搜索结果卡片 / 精选信息流卡片上的点赞数（抖音设计系统 InfoBar 组件）
  const CARD_LIKE_SEL = '.cs-image-info-bar-like-count, [class*="cs-image-info-bar-like-count"]';
  const STAT_TEXT_RE = /^(?:约\s*)?\d[\d.,]*\s*[万亿wW]?\s*\+?$/;

  const DATA_LABELS = {
    videoLike: '实际点赞数',
    videoCollect: '实际收藏数',
    profileLikes: '实际获赞量',
    profileFans: '实际粉丝数',
  };

  const state = {
    settings: Object.assign({}, DEFAULTS),
    stats: null, // { displayValue, displayMiddle, displayShort, displayLong, displayVersion, incremental, isHidden, ts }
    awemeStats: new Map(), // aweme_id -> { digg, collect, comment, share }
    userStats: new Map(), // sec_uid -> { follower, totalFavorited, following, awemeCount, nickname }
    media: new Map(), // aweme_id -> { desc, author, duration, video:[候选画质], audio:[音频地址] }
    lastCardId: null, // 最近点击/悬停过的搜索结果卡片对应的 aweme_id
    lastUserId: null,
    lastHref: location.href,
    tick: 0,
  };

  /** @type {Map<Element, {el:Element, origText:string, ownText:string|null, origTitle:string|null, weSetTitle:boolean, observer:MutationObserver}>} */
  const tracked = new Map();

  /** @type {Map<Element, {el:Element, type:string, origText:string, ownText:string|null, origTitle:string|null, weSetTitle:boolean, observer:MutationObserver|null}>} */
  const dataTracked = new Map();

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

  // ---------------------------------------------------------------------------
  // 视频点赞 / 收藏 与 主页获赞 / 粉丝：用接口返回的真实数值替换原显示
  // ---------------------------------------------------------------------------

  function isNonNegInt(v) {
    return typeof v === 'number' && isFinite(v) && v >= 0 && Math.floor(v) === v;
  }

  function visibleInViewport(el) {
    try {
      if (!el || typeof el.getBoundingClientRect !== 'function') return false;
      const r = el.getBoundingClientRect();
      if (!r || r.width < 2 || r.height < 2) return false;
      const vw = window.innerWidth || document.documentElement.clientWidth || 0;
      const vh = window.innerHeight || document.documentElement.clientHeight || 0;
      if (!vw || !vh) return false;
      const cx = r.left + r.width / 2;
      const cy = r.top + r.height / 2;
      return cx >= 0 && cx <= vw && cy >= 0 && cy <= vh;
    } catch (_) {
      return false;
    }
  }

  // 返回当前激活视频的上下文；不在激活视频里（如弹窗里预加载的相邻视频）返回 null
  function videoContextFor(el) {
    let roots = [];
    try {
      roots = Array.from(document.querySelectorAll(ACTIVE_VIDEO_SEL));
    } catch (_) {
      roots = [];
    }
    if (roots.length) {
      const root = el.closest ? el.closest(ACTIVE_VIDEO_SEL) : null;
      if (root) return { root };
    }
    // 没有 feed-active-video（如视频详情页 /video/<id>），或该节点不在被标记的激活容器内
    //（如 feed 里标记滞后 / 结构不同）：只要按钮在视口内，就视为当前正在看的视频
    if (!visibleInViewport(el)) return null;
    return { root: null };
  }

  function awemeIdFromNode(node) {
    if (!node || !node.getAttribute) return null;
    // 详情页 / 播放器用 data-e2e-vid；搜索弹窗的 video-info 等节点用 data-e2e-aweme-id
    const attrs = ['data-e2e-vid', 'data-e2e-aweme-id', 'data-aweme-id', 'data-awemeid', 'data-vid'];
    for (let i = 0; i < attrs.length; i++) {
      const v = node.getAttribute(attrs[i]);
      if (v && /^\d{6,}$/.test(v)) return v;
    }
    const cn = typeof node.className === 'string' ? node.className : '';
    const m = cn.match(/(?:^|\s)video_(\d+)(?:\s|$)/);
    return m ? m[1] : null;
  }

  function awemeIdFromHref(href) {
    if (!href || typeof href !== 'string') return null;
    let m = href.match(/\/video\/(\d{6,})/);
    if (m) return m[1];
    m = href.match(/\/note\/(\d{6,})/);
    if (m) return m[1];
    m = href.match(/[?&](?:modal_id|aweme_id|awemeId|vid)=(\d{6,})/);
    return m ? m[1] : null;
  }

  // 在元素自身及祖先链上查找 aweme_id（属性 / class / 链接 href）
  function awemeIdFromChain(el, maxDepth) {
    let p = el;
    const limit = maxDepth || 25;
    for (let i = 0; p && i < limit; i++, p = p.parentElement) {
      const id = awemeIdFromNode(p);
      if (id) return id;
      if (p.getAttribute) {
        const href = p.getAttribute('href');
        if (href) {
          const hid = awemeIdFromHref(href);
          if (hid) return hid;
        }
      }
    }
    return null;
  }

  // 搜索弹窗等场景：id 挂在同容器内的 [data-e2e="video-info"][data-e2e-aweme-id] 上，
  // 不在点赞/收藏按钮的祖先链上。逐级向上找，只接受“唯一 id”的容器，避免误用相邻视频的 id。
  function awemeIdFromNearby(el, maxDepth) {
    let p = el;
    for (let i = 0; p && i < (maxDepth || 14); i++, p = p.parentElement) {
      let nodes;
      try {
        nodes = p.querySelectorAll('[data-e2e-aweme-id]');
      } catch (_) {
        nodes = null;
      }
      if (!nodes || !nodes.length) continue;
      let id = null;
      for (let j = 0; j < nodes.length; j++) {
        const v = awemeIdFromNode(nodes[j]);
        if (!v) continue;
        if (id && id !== v) {
          id = null;
          break; // 该容器里有多个不同视频（如整个列表），不猜
        }
        id = v;
      }
      if (id) return id;
    }
    return null;
  }

  function resolveAwemeId(el, root) {
    if (root) {
      const id = awemeIdFromNode(root);
      if (id) return id;
    }
    const chain = awemeIdFromChain(el, 25);
    if (chain) return chain;
    const near = awemeIdFromNearby(el, 14);
    if (near) return near;
    const m = location.pathname.match(/\/video\/(\d+)/);
    if (m) return m[1];
    try {
      const sp = new URLSearchParams(location.search);
      for (const k of ['modal_id', 'aweme_id', 'vid']) {
        const mid = sp.get(k);
        if (mid && /^\d{6,}$/.test(mid)) return mid;
      }
    } catch (_) {
      /* ignore */
    }
    return null;
  }

  // 搜索结果卡片：只从卡片自身的祖先链（含 <a href="/video/<id>">）解析，绝不回退到页面 URL，
  // 否则弹窗打开时会把所有卡片都当成弹窗里的视频。
  function resolveCardAwemeId(el) {
    const id = awemeIdFromChain(el, 18);
    if (id) return id;
    return awemeIdFromNearby(el, 10);
  }

  // ---------------------------------------------------------------------------
  // 视频/音频下载：解析当前浏览的视频，挑最高画质与音频地址
  // ---------------------------------------------------------------------------

  function mediaUrlLooksMp3(url, mime) {
    if (mime && /mpeg|mp3/i.test(mime)) return true;
    try {
      const p = new URL(url, location.href).pathname.toLowerCase();
      if (/\.mp3$/.test(p)) return true;
    } catch (_) {
      /* ignore */
    }
    return false;
  }

  function mediaUrlLooksNonMp3(url) {
    try {
      const p = new URL(url, location.href).pathname.toLowerCase();
      return /\.(m4a|mp4|aac|ogg|opus|wav|flac|webm)$/.test(p);
    } catch (_) {
      return false;
    }
  }

  function videoCandidateScore(c) {
    const w = c.width || 0;
    const h = c.height || 0;
    const minDim = w && h ? Math.min(w, h) : 0;
    const res = minDim || c.ratio || 0;
    return { res, bitrate: c.bitrate || 0, size: c.dataSize || 0 };
  }

  function sortVideoCandidates(list) {
    return (list || []).slice().sort((a, b) => {
      const sa = videoCandidateScore(a);
      const sb = videoCandidateScore(b);
      if (sb.res !== sa.res) return sb.res - sa.res;
      if (sb.bitrate !== sa.bitrate) return sb.bitrate - sa.bitrate;
      return sb.size - sa.size;
    });
  }

  function qualityLabel(c) {
    if (!c) return '';
    const sc = videoCandidateScore(c);
    const parts = [];
    if (sc.res) parts.push(sc.res + 'P');
    else if (c.gear) parts.push(c.gear);
    else parts.push('默认画质');
    if (c.codec) parts.push(c.codec);
    if (c.bitrate) parts.push((c.bitrate / 1000000).toFixed(1) + ' Mbps');
    return parts.join(' · ');
  }

  function sortAudioCandidates(list) {
    return (list || []).slice().sort((a, b) => {
      const am = (a.urls || []).some((u) => mediaUrlLooksMp3(u, a.mime)) ? 1 : 0;
      const bm = (b.urls || []).some((u) => mediaUrlLooksMp3(u, b.mime)) ? 1 : 0;
      return bm - am;
    });
  }

  function bestVideoOf(media) {
    if (!media || !Array.isArray(media.video) || !media.video.length) return null;
    return sortVideoCandidates(media.video)[0] || null;
  }

  function bestAudioOf(media) {
    if (!media || !Array.isArray(media.audio) || !media.audio.length) return null;
    return sortAudioCandidates(media.audio)[0] || null;
  }

  // 当前正在看的视频：优先播放器（激活视频 / 可见的点赞收藏按钮 / 弹窗 video-info / URL），
  // 其次当前点击或悬停过的搜索结果卡片，最后是视口内第一张可见卡片。
  function resolveCurrentAwemeId() {
    const seen = Object.create(null);
    const tryAdd = (id) => {
      if (id && /^\d{6,}$/.test(id) && !seen[id]) {
        seen[id] = 1;
        return id;
      }
      return null;
    };
    try {
      const roots = Array.from(document.querySelectorAll(ACTIVE_VIDEO_SEL));
      for (const root of roots) {
        const anchor = root.querySelector ? (root.querySelector(VIDEO_DIGG_SEL) || root.querySelector(VIDEO_COLLECT_SEL) || root) : root;
        if (!visibleInViewport(anchor)) continue;
        const id = tryAdd(resolveAwemeId(root, root));
        if (id) return id;
      }
    } catch (_) {
      /* ignore */
    }
    const playerSels = [VIDEO_DIGG_SEL, VIDEO_COLLECT_SEL];
    for (const sel of playerSels) {
      try {
        const els = Array.from(document.querySelectorAll(sel));
        for (const el of els) {
          if (!visibleInViewport(el)) continue;
          const id = tryAdd(resolveAwemeId(el, el.closest ? el.closest(ACTIVE_VIDEO_SEL) : null));
          if (id) return id;
        }
      } catch (_) {
        /* ignore */
      }
    }
    // 视频详情页 / 弹窗 URL
    try {
      const m = location.pathname.match(/\/video\/(\d{6,})/);
      if (m && tryAdd(m[1])) return m[1];
      const sp = new URLSearchParams(location.search);
      for (const k of ['modal_id', 'aweme_id', 'vid']) {
        const mid = sp.get(k);
        if (mid && tryAdd(mid)) return mid;
      }
    } catch (_) {
      /* ignore */
    }
    // 搜索/精选结果卡片：最近点击或悬停过的卡片
    if (state.lastCardId && tryAdd(state.lastCardId)) {
      const stillThere = document.querySelector
        ? document.querySelector('a[href*="/video/' + state.lastCardId + '"]')
        : null;
      if (stillThere || state.media.has(state.lastCardId) || state.awemeStats.has(state.lastCardId)) return state.lastCardId;
    }
    // 视口内第一张可见的搜索结果卡片
    try {
      const boxes = Array.from(document.querySelectorAll(CARD_LIKE_SEL));
      for (const box of boxes) {
        if (!visibleInViewport(box)) continue;
        const id = tryAdd(resolveCardAwemeId(box));
        if (id) return id;
      }
    } catch (_) {
      /* ignore */
    }
    // 页面里正在播放的 <video> 所在容器也带 video_<id>
    try {
      const vids = Array.from(document.querySelectorAll('video'));
      for (const v of vids) {
        if (!visibleInViewport(v)) continue;
        const id = tryAdd(awemeIdFromChain(v, 14));
        if (id) return id;
      }
    } catch (_) {
      /* ignore */
    }
    return null;
  }

  function sanitizeFilenamePart(str, fallback) {
    let s = String(str == null ? '' : str)
      .replace(/[\u0000-\u001f\u007f]/g, '')
      .replace(/[\\/:*?"<>|]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (s.length > 42) s = s.slice(0, 42).trim();
    return s || fallback || 'douyin';
  }

  function buildMediaStatus() {
    const id = resolveCurrentAwemeId();
    const m = id ? state.media.get(id) : null;
    const bestV = m ? bestVideoOf(m) : null;
    const bestA = m ? bestAudioOf(m) : null;
    const audioUrls = bestA ? (bestA.urls || []) : [];
    const audioIsMp3 = audioUrls.some((u) => mediaUrlLooksMp3(u, bestA && bestA.mime));
    return {
      id: id || null,
      title: m && m.desc ? m.desc : '',
      author: m && m.author ? m.author : '',
      hasMedia: !!m,
      hasVideo: !!bestV,
      hasAudio: !!bestA,
      quality: bestV ? qualityLabel(bestV) : '',
      audioNeedsConvert: !!(bestA && !audioIsMp3 && audioUrls.some((u) => mediaUrlLooksNonMp3(u))),
      audioTitle: bestA && bestA.title ? bestA.title : '',
    };
  }

  function buildDownloadPayload(kind) {
    const id = resolveCurrentAwemeId();
    if (!id) {
      return { ok: false, error: '未检测到当前正在浏览的视频，请先打开/播放一个视频后再试。' };
    }
    const m = state.media.get(id);
    if (!m) {
      return { ok: false, error: '还没有解析到该视频的媒体信息，请先播放几秒或刷新页面后再试。' };
    }
    const safeTitle = sanitizeFilenamePart(m.desc || m.author || '', '抖音视频_' + id);
    if (kind === 'video') {
      const sorted = sortVideoCandidates(m.video);
      if (!sorted.length) {
        return { ok: false, error: '当前内容没有可下载的视频流（可能是图文作品）。' };
      }
      const best = sorted[0];
      const urls = [];
      const seen = Object.create(null);
      for (const c of sorted) {
        for (const u of c.urls || []) {
          if (!u || seen[u]) continue;
          seen[u] = 1;
          urls.push(u);
          if (urls.length >= 8) break;
        }
        if (urls.length >= 8) break;
      }
      if (!urls.length) return { ok: false, error: '视频地址为空，请刷新页面后再试。' };
      return {
        ok: true,
        kind: 'video',
        id,
        mode: 'direct',
        urls,
        filename: '抖音小助手/' + safeTitle + '_' + id + '_' + (videoCandidateScore(best).res ? videoCandidateScore(best).res + 'P' : '最高画质') + '.mp4',
        meta: { quality: qualityLabel(best), size: best.dataSize || 0 },
      };
    }
    // audio
    const sorted = sortAudioCandidates(m.audio);
    if (!sorted.length) {
      return { ok: false, error: '没有解析到该视频的音频地址（可能是纯音乐/无音频作品），请刷新页面或换个视频再试。' };
    }
    const urls = [];
    let isMp3 = false;
    let isNonMp3 = false;
    const seen = Object.create(null);
    for (const a of sorted) {
      const candMp3 = (a.urls || []).some((u) => mediaUrlLooksMp3(u, a.mime));
      for (const u of a.urls || []) {
        if (!u || seen[u]) continue;
        seen[u] = 1;
        urls.push(u);
        if (mediaUrlLooksMp3(u, a.mime)) isMp3 = true;
        else if (mediaUrlLooksNonMp3(u)) isNonMp3 = true;
      }
    }
    if (!urls.length) return { ok: false, error: '音频地址为空，请刷新页面后再试。' };
    const baseName = '抖音小助手/' + safeTitle + '_' + id + '_音频';
    if (!isMp3 && isNonMp3) {
      return {
        ok: true,
        kind: 'audio',
        id,
        mode: 'convert',
        urls,
        sourceUrl: urls[0],
        filename: baseName + '.mp3',
        meta: { title: bestAudioOf(m) ? bestAudioOf(m).title : '' },
      };
    }
    return {
      ok: true,
      kind: 'audio',
      id,
      mode: 'direct',
      urls,
      filename: baseName + '.mp3',
      meta: { title: bestAudioOf(m) ? bestAudioOf(m).title : '' },
    };
  }

  function onAwemeMedia(data) {
    if (!data || typeof data !== 'object') return;
    for (const id of Object.keys(data)) {
      const item = data[id];
      if (!/^\d{6,}$/.test(id) || !item || typeof item !== 'object') continue;
      const prev = state.media.get(id) || {};
      const next = Object.assign({}, prev);
      const v = Array.isArray(item.video) ? item.video : [];
      if (v.length && (!Array.isArray(prev.video) || v.length >= prev.video.length)) next.video = v;
      const a = Array.isArray(item.audio) ? item.audio : [];
      if (a.length && (!Array.isArray(prev.audio) || !prev.audio.length)) next.audio = a;
      if (typeof item.desc === 'string' && item.desc && !next.desc) next.desc = item.desc;
      if (typeof item.author === 'string' && item.author && !next.author) next.author = item.author;
      if (isNonNegInt(item.duration) && item.duration && !next.duration) next.duration = item.duration;
      state.media.set(id, next);
    }
    while (state.media.size > 1000) {
      const first = state.media.keys().next().value;
      state.media.delete(first);
    }
  }

  // 主页数据：优先按 URL 里的 sec_uid 精确匹配（避免把上一个用户的数据写到新用户主页上）
  function resolveProfileUser() {
    let uid = '';
    try {
      const m = location.pathname.match(/\/user\/([^\/?#]+)/);
      if (m) uid = decodeURIComponent(m[1]);
    } catch (_) {
      uid = '';
    }
    if (uid && uid !== 'self') {
      return state.userStats.get(uid) || null;
    }
    if (state.lastUserId) {
      const u = state.userStats.get(state.lastUserId);
      if (u) return u;
    }
    if (state.userStats.size === 1) return state.userStats.values().next().value;
    return null;
  }

  // 在按钮/信息块里找到显示数字的叶子节点
  function findCountLeaf(root, numericOnly) {
    if (!root || root.nodeType !== 1) return null;
    const leaves = [];
    const walk = (el, depth) => {
      if (depth > 4) return;
      const kids = el.children || [];
      for (let i = 0; i < kids.length; i++) {
        const k = kids[i];
        if (k.childElementCount === 0) {
          const t = (k.textContent || '').trim();
          if (t) leaves.push(k);
        } else {
          walk(k, depth + 1);
        }
      }
    };
    walk(root, 0);
    for (let i = leaves.length - 1; i >= 0; i--) {
      if (STAT_TEXT_RE.test((leaves[i].textContent || '').trim())) return leaves[i];
    }
    if (numericOnly) return null;
    return leaves.length ? leaves[leaves.length - 1] : null;
  }

  function computeDataText(rec) {
    const s = state.settings;
    const orig = rec.origText || '';

    if (rec.type === 'videoLike' || rec.type === 'videoCollect') {
      if (rec.type === 'videoLike' ? !s.videoLike : !s.videoCollect) return null;
      let id;
      if (rec.card) {
        // 搜索结果 / 信息流卡片：仅按卡片自身关联的 aweme_id 替换点赞数（不受视口与当前播放视频限制）
        id = resolveCardAwemeId(rec.el);
      } else {
        const ctx = videoContextFor(rec.el);
        if (!ctx) return null;
        id = resolveAwemeId(rec.el, ctx.root);
      }
      if (!id) return null;
      const st = state.awemeStats.get(id);
      if (!st) return null;
      const v = rec.type === 'videoLike' ? st.digg : st.collect;
      if (!isNonNegInt(v)) return null;
      if (v === 0 && !/\d/.test(orig)) return null; // 原显示是“赞/收藏”占位文案且实际为 0 时，保留原样
      return fmtExact(v);
    }

    if (rec.type === 'profileLikes' || rec.type === 'profileFans') {
      if (rec.type === 'profileLikes' ? !s.profileLikes : !s.profileFans) return null;
      const u = resolveProfileUser();
      if (!u) return null;
      const v = rec.type === 'profileLikes' ? u.totalFavorited : u.follower;
      if (!isNonNegInt(v)) return null;
      if (v === 0 && !/\d/.test(orig)) return null;
      return fmtExact(v);
    }

    return null;
  }

  function buildDataTitle(rec, text) {
    const label = DATA_LABELS[rec.type] || '实际数值';
    const parts = [`${label}：${text}`];
    const orig = rec.origText || '';
    if (orig && orig.replace(/\s/g, '') !== text.replace(/\s/g, '')) {
      parts.push(`抖音原显示：${orig}`);
    }
    return parts.join(' · ');
  }

  function restoreDataTitle(rec) {
    if (!rec.weSetTitle) return;
    try {
      if (rec.origTitle == null) rec.el.removeAttribute('title');
      else rec.el.setAttribute('title', rec.origTitle);
    } catch (_) {
      /* ignore */
    }
    rec.weSetTitle = false;
  }

  function applyDataTo(rec) {
    const el = rec.el;
    if (!el.isConnected) {
      untrackData(rec);
      return;
    }
    const raw = el.textContent || '';
    if (raw !== rec.ownText) {
      // 页面写入了新的原始文案，记录下来
      rec.origText = raw.trim();
    }

    const next = computeDataText(rec);

    if (next == null) {
      if (rec.ownText != null && raw === rec.ownText) {
        setRawText(el, rec.origText);
      }
      rec.ownText = null;
      if (el.getAttribute(DATA_ATTR) === '1') el.removeAttribute(DATA_ATTR);
      restoreDataTitle(rec);
      return;
    }

    if (raw !== next) setRawText(el, next);
    rec.ownText = next;
    if (el.getAttribute(DATA_ATTR) !== '1') el.setAttribute(DATA_ATTR, '1');
    try {
      const title = buildDataTitle(rec, next);
      if (el.getAttribute('title') !== title) el.setAttribute('title', title);
      rec.weSetTitle = true;
    } catch (_) {
      /* ignore */
    }
  }

  function scheduleDataApply(rec) {
    queueMicrotask(() => {
      if (dataTracked.get(rec.el) === rec) applyDataTo(rec);
    });
  }

  function trackData(el, type) {
    const rec = {
      el,
      type,
      origText: (el.textContent || '').trim(),
      ownText: null,
      origTitle: el.getAttribute('title'),
      weSetTitle: false,
      observer: null,
    };
    try {
      rec.observer = new MutationObserver(() => scheduleDataApply(rec));
      rec.observer.observe(el, { childList: true, characterData: true, subtree: true });
    } catch (_) {
      rec.observer = null;
    }
    dataTracked.set(el, rec);
    return rec;
  }

  function untrackData(rec) {
    try {
      if (rec.observer) rec.observer.disconnect();
    } catch (_) {
      /* ignore */
    }
    dataTracked.delete(rec.el);
  }

  function scanStatButton(sel, type) {
    let btns;
    try {
      btns = Array.from(document.querySelectorAll(sel));
    } catch (_) {
      return;
    }
    for (const btn of btns) {
      const leaf = findCountLeaf(btn, false);
      if (!leaf) continue;
      let rec = dataTracked.get(leaf);
      if (!rec) rec = trackData(leaf, type);
      applyDataTo(rec);
    }
  }

  function scanProfileStat(sel, type) {
    let roots;
    try {
      roots = Array.from(document.querySelectorAll(sel));
    } catch (_) {
      return;
    }
    for (const root of roots) {
      const leaf = findCountLeaf(root, true);
      if (!leaf) continue;
      let rec = dataTracked.get(leaf);
      if (!rec) rec = trackData(leaf, type);
      applyDataTo(rec);
    }
  }

  // 搜索页 / 精选页的结果卡片：点赞数显示在 InfoBar 的 like-count 容器里
  function scanCardLikes() {
    let cards;
    try {
      cards = Array.from(document.querySelectorAll(CARD_LIKE_SEL));
    } catch (_) {
      return;
    }
    for (const box of cards) {
      if (box.closest && box.closest(VIDEO_DIGG_SEL)) continue;
      const leaf = findCountLeaf(box, false);
      if (!leaf) continue;
      let rec = dataTracked.get(leaf);
      if (!rec) rec = trackData(leaf, 'videoLike');
      rec.card = true;
      applyDataTo(rec);
    }
  }

  function discoverData() {
    try {
      scanStatButton(VIDEO_DIGG_SEL, 'videoLike');
      scanStatButton(VIDEO_COLLECT_SEL, 'videoCollect');
      scanProfileStat(PROFILE_LIKE_SEL, 'profileLikes');
      scanProfileStat(PROFILE_FANS_SEL, 'profileFans');
      scanCardLikes();
    } catch (_) {
      /* ignore */
    }
    for (const rec of Array.from(dataTracked.values())) {
      if (!rec.el.isConnected) untrackData(rec);
    }
  }

  function applyDataAll() {
    for (const rec of Array.from(dataTracked.values())) applyDataTo(rec);
    discoverData();
  }

  // 除了 700ms 定时巡检，再加一组“事件驱动”的触发：DOM 变化 / 滚动 / 切换视频时立刻重新扫描，
  // 避免刷视频、切弹窗、SPA 切换后要等定时器或手动操作才生效
  let dataScanTimer = null;
  function scheduleDataScan(delay) {
    if (dataScanTimer != null) return;
    try {
      dataScanTimer = setTimeout(() => {
        dataScanTimer = null;
        try {
          applyDataAll();
        } catch (_) {
          /* ignore */
        }
      }, delay == null ? 220 : delay);
    } catch (_) {
      dataScanTimer = null;
    }
  }

  function initDataObservers() {
    try {
      const mo = new MutationObserver(() => scheduleDataScan(220));
      mo.observe(document.documentElement || document, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['data-e2e', 'data-e2e-vid', 'data-e2e-aweme-id'],
      });
    } catch (_) {
      /* ignore */
    }
    try {
      const onAct = () => scheduleDataScan(160);
      window.addEventListener('scroll', onAct, true);
      window.addEventListener('wheel', onAct, { passive: true, capture: true });
      window.addEventListener('touchmove', onAct, { passive: true, capture: true });
      window.addEventListener('touchend', onAct, { passive: true, capture: true });
      window.addEventListener('keydown', onAct, true);
      window.addEventListener('click', onAct, true);
      window.addEventListener('focus', onAct, true);
      // 记录最近点击/悬停的搜索结果卡片，供“下载当前浏览视频”定位
      const rememberCard = (ev) => {
        try {
          let t = ev.target;
          if (t && t.nodeType === 3) t = t.parentElement;
          if (!t || !t.closest) return;
          const box = t.closest(CARD_LIKE_SEL);
          const anchor = box ? box.closest('a[href]') : (t.closest('a[href*="/video/"]') || t.closest('a[href*="/note/"]'));
          if (!anchor) return;
          const id = resolveCardAwemeId(anchor) || awemeIdFromHref(anchor.getAttribute('href') || '');
          if (id) state.lastCardId = id;
        } catch (_) {
          /* ignore */
        }
      };
      document.addEventListener('click', rememberCard, true);
      document.addEventListener('mouseover', rememberCard, true);
      document.addEventListener('visibilitychange', () => {
        if (!document.hidden) scheduleDataScan(120);
      });
    } catch (_) {
      /* ignore */
    }
  }

  // ---------------------------------------------------------------------------
  // 网页接口数据类型（视频统计 / 用户主页数据）
  // ---------------------------------------------------------------------------

  function onAwemeStats(data) {
    if (!data || typeof data !== 'object') return;
    let changed = false;
    for (const id of Object.keys(data)) {
      const item = data[id];
      if (!/^\d+$/.test(id) || !item || typeof item !== 'object') continue;
      const prev = state.awemeStats.get(id);
      const next = Object.assign({}, prev || {});
      if (isNonNegInt(item.digg)) next.digg = item.digg;
      if (isNonNegInt(item.collect)) next.collect = item.collect;
      if (isNonNegInt(item.comment)) next.comment = item.comment;
      if (isNonNegInt(item.share)) next.share = item.share;
      state.awemeStats.set(id, next);
      changed = true;
    }
    while (state.awemeStats.size > 4000) {
      const first = state.awemeStats.keys().next().value;
      state.awemeStats.delete(first);
    }
    if (changed) applyDataAll();
  }

  function onUserStats(data) {
    if (!data || typeof data !== 'object') return;
    let changed = false;
    let last = null;
    for (const sec of Object.keys(data)) {
      const item = data[sec];
      if (typeof sec !== 'string' || sec.length < 10 || !item || typeof item !== 'object') continue;
      const prev = state.userStats.get(sec);
      const next = Object.assign({}, prev || {});
      if (isNonNegInt(item.follower)) next.follower = item.follower;
      if (isNonNegInt(item.totalFavorited)) next.totalFavorited = item.totalFavorited;
      if (isNonNegInt(item.following)) next.following = item.following;
      if (typeof item.nickname === 'string' && item.nickname) next.nickname = item.nickname;
      state.userStats.set(sec, next);
      last = sec;
      changed = true;
    }
    while (state.userStats.size > 2000) {
      const first = state.userStats.keys().next().value;
      state.userStats.delete(first);
    }
    if (last) state.lastUserId = last;
    if (changed) applyDataAll();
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
    } else if (d.kind === 'awemeStats' && d.data) {
      try {
        onAwemeStats(d.data);
      } catch (_) {
        /* ignore */
      }
    } else if (d.kind === 'userStats' && d.data) {
      try {
        onUserStats(d.data);
      } catch (_) {
        /* ignore */
      }
    } else if (d.kind === 'awemeMedia' && d.data) {
      try {
        onAwemeMedia(d.data);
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
          applyDataAll();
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
      if (changed) {
        applyAll();
        applyDataAll();
      }
    });
  } catch (_) {
    /* ignore */
  }

  try {
    chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
      if (!msg) return;
      if (msg.type === 'DY_DOWNLOAD_CURRENT') {
        try {
          sendResponse(buildDownloadPayload(msg.kind));
        } catch (_) {
          sendResponse({ ok: false, error: '解析下载地址失败，请刷新页面后重试。' });
        }
        return;
      }
      if (msg.type !== 'DY_LIVE_ONLINE_STATUS') return;
      const values = [];
      for (const rec of tracked.values()) {
        if (!rec.el.isConnected) continue;
        const v = usableValue(state.stats);
        values.push({ value: v, text: rec.el.textContent, orig: rec.origText });
      }
      const dataTargets = [];
      for (const rec of dataTracked.values()) {
        if (!rec.el.isConnected) continue;
        if (rec.ownText == null) continue; // 仅统计已生效（已替换）的节点
        dataTargets.push({ type: rec.type, text: rec.el.textContent, orig: rec.origText });
      }
      sendResponse({
        ok: true,
        href: location.href,
        enabled: state.settings.enabled,
        format: state.settings.format,
        hasStats: !!state.stats,
        stats: state.stats,
        targets: values,
        dataTargets,
        media: buildMediaStatus(),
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
    let hrefChanged = false;
    try {
      if (location.href !== state.lastHref) {
        state.lastHref = location.href;
        hrefChanged = true;
        resetRoomState();
      }
    } catch (_) {
      /* ignore */
    }
    // 直播与视频/主页两部分各自独立 try：任何一部分出错都不影响另一部分
    try {
      discover(false);
    } catch (_) {
      /* ignore */
    }
    try {
      if (hrefChanged) applyDataAll();
      discoverData();
    } catch (_) {
      /* ignore */
    }
  }

  loadSettings();
  discover(true);
  discoverData();
  initDataObservers();
  setInterval(onTick, TICK_MS);
  window.addEventListener('popstate', () => {
    state.lastHref = location.href;
    try {
      resetRoomState();
    } catch (_) {
      /* ignore */
    }
    try {
      discover(true);
    } catch (_) {
      /* ignore */
    }
    try {
      applyDataAll();
    } catch (_) {
      /* ignore */
    }
  });
})();