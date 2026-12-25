/**
 * 抖音小助手（原名：抖音直播实时在线人数）—— 页面注入脚本（运行在 MAIN world，document_start）
 *
 * 作用：被动监听抖音直播间 IM 的 WebSocket 推送帧，解析出
 *       WebcastRoomStatsMessage（直播间统计消息），把其中的
 *       display_value（精确在线人数）通过 window.postMessage 交给隔离世界的 content.js。
 *
 * 设计原则：
 *   1. 只“旁听”，不修改、不拦截、不延迟页面自身的任何数据；
 *   2. 只在帧内容里确实出现目标消息时才做解析，避免给页面增加明显开销；
 *   3. 所有解析都在 try/catch 中进行，任何异常都不影响抖音页面本身。
 */
(() => {
  'use strict';

  const FLAG = '__dyLiveOnlineInjected__';
  if (window[FLAG]) return;
  window[FLAG] = true;

  const MSG_KEY = '__dy_live_online__';
  const decoder = new TextDecoder('utf-8');

  // ---------------------------------------------------------------------------
  // 基础工具
  // ---------------------------------------------------------------------------

  function toStr(u8) {
    try {
      return decoder.decode(u8);
    } catch (_) {
      return '';
    }
  }

  function asciiBytes(str) {
    const out = new Uint8Array(str.length);
    for (let i = 0; i < str.length; i++) out[i] = str.charCodeAt(i) & 0x7f;
    return out;
  }

  const NEEDLE_STATS = asciiBytes('RoomStatsMessage');
  const NEEDLE_SEQ = asciiBytes('RoomUserSeqMessage');

  function indexOfBytes(hay, needle) {
    const n = hay.length;
    const m = needle.length;
    if (m === 0 || n < m) return -1;
    const first = needle[0];
    const limit = n - m;
    for (let i = 0; i <= limit; i++) {
      if (hay[i] !== first) continue;
      let j = 1;
      while (j < m && hay[i + j] === needle[j]) j++;
      if (j === m) return i;
    }
    return -1;
  }

  // ---------------------------------------------------------------------------
  // Protobuf 线格式读取（只读需要的字段）
  // 返回 { no: 字段号, wire: 线类型, v: BigInt | Uint8Array }
  // ---------------------------------------------------------------------------

  function readVarint(buf, st) {
    let result = 0n;
    let shift = 0n;
    for (let i = 0; i < 10; i++) {
      if (st.p >= buf.length) throw new Error('varint eof');
      const b = buf[st.p++];
      result |= BigInt(b & 0x7f) << shift;
      if ((b & 0x80) === 0) return result;
      shift += 7n;
    }
    throw new Error('varint too long');
  }

  function* iterFields(buf) {
    const st = { p: 0 };
    const len = buf.length;
    while (st.p < len) {
      const tag = readVarint(buf, st);
      const no = Number(tag >> 3n);
      const wire = Number(tag & 7n);
      if (no <= 0) throw new Error('bad tag');
      if (wire === 0) {
        yield { no, wire, v: readVarint(buf, st) };
      } else if (wire === 2) {
        const size = Number(readVarint(buf, st));
        if (size < 0 || st.p + size > len) throw new Error('bad length');
        const v = buf.subarray(st.p, st.p + size);
        st.p += size;
        yield { no, wire, v };
      } else if (wire === 1) {
        if (st.p + 8 > len) throw new Error('eof fixed64');
        st.p += 8;
      } else if (wire === 5) {
        if (st.p + 4 > len) throw new Error('eof fixed32');
        st.p += 4;
      } else {
        throw new Error('unsupported wire ' + wire);
      }
    }
  }

  function toNum(big) {
    if (typeof big !== 'bigint') return null;
    const n = Number(big);
    return Number.isSafeInteger(n) ? n : null;
  }

  // ---------------------------------------------------------------------------
  // 协议结构（来自抖音直播 web 端 schema）
  //
  // PushFrame:  4=method(int32) 5=headers(repeated PushHeader{1:key,2:value})
  //             6=payload_encoding 7=payload_type("msg") 8=payload(bytes)
  // Response:   1=messages(repeated Message)
  // Message:    1=method(string) 2=payload(bytes) 3=msg_id ...
  //
  // webcast.im.RoomStatsMessage（method = "WebcastRoomStatsMessage"）
  //   2=display_short  3=display_middle  4=display_long
  //   5=display_value  6=display_version 7=incremental
  //   8=is_hidden      9=total           10=display_type
  // ---------------------------------------------------------------------------

  function decodePushFrame(buf) {
    let payloadType = '';
    let payloadEncoding = '';
    let payload = null;
    let gzipped = false;
    for (const f of iterFields(buf)) {
      if (f.no === 5 && f.wire === 2) {
        let k = '';
        let v = '';
        for (const h of iterFields(f.v)) {
          if (h.no === 1 && h.wire === 2) k = toStr(h.v);
          else if (h.no === 2 && h.wire === 2) v = toStr(h.v);
        }
        if (k === 'compress_type' && /gzip/i.test(v)) gzipped = true;
      } else if (f.no === 6 && f.wire === 2) {
        payloadEncoding = toStr(f.v);
      } else if (f.no === 7 && f.wire === 2) {
        payloadType = toStr(f.v);
      } else if (f.no === 8 && f.wire === 2) {
        payload = f.v;
      }
    }
    if (!payloadType) return null; // 不是 PushFrame（可能是直接的 Response）
    if (/gzip/i.test(payloadEncoding)) gzipped = true;
    return { payloadType, payloadEncoding, payload, gzipped };
  }

  function decodeRoomStats(payload) {
    const out = {
      displayShort: '',
      displayMiddle: '',
      displayLong: '',
      displayValue: null,
      displayVersion: null,
      incremental: false,
      isHidden: false,
      total: null,
      displayType: null,
    };
    for (const f of iterFields(payload)) {
      switch (f.no) {
        case 2:
          if (f.wire === 2) out.displayShort = toStr(f.v);
          break;
        case 3:
          if (f.wire === 2) out.displayMiddle = toStr(f.v);
          break;
        case 4:
          if (f.wire === 2) out.displayLong = toStr(f.v);
          break;
        case 5:
          if (f.wire === 0) out.displayValue = toNum(f.v);
          break;
        case 6:
          if (f.wire === 0) out.displayVersion = toNum(f.v);
          break;
        case 7:
          if (f.wire === 0) out.incremental = f.v !== 0n;
          break;
        case 8:
          if (f.wire === 0) out.isHidden = f.v !== 0n;
          break;
        case 9:
          if (f.wire === 0) out.total = toNum(f.v);
          break;
        case 10:
          if (f.wire === 0) out.displayType = toNum(f.v);
          break;
        default:
          break;
      }
    }
    return out;
  }

  // 预留：在线观众列表序列消息（含 total / total_str 等），当前版本仅解析不展示
  function decodeRoomUserSeq(payload) {
    const out = {
      total: null,
      popularity: null,
      totalUser: null,
      totalUserStr: '',
      totalStr: '',
      onlineUserForAnchor: '',
      totalPvForAnchor: '',
    };
    for (const f of iterFields(payload)) {
      switch (f.no) {
        case 3:
          if (f.wire === 0) out.total = toNum(f.v);
          break;
        case 6:
          if (f.wire === 0) out.popularity = toNum(f.v);
          break;
        case 7:
          if (f.wire === 0) out.totalUser = toNum(f.v);
          break;
        case 8:
          if (f.wire === 2) out.totalUserStr = toStr(f.v);
          break;
        case 9:
          if (f.wire === 2) out.totalStr = toStr(f.v);
          break;
        case 10:
          if (f.wire === 2) out.onlineUserForAnchor = toStr(f.v);
          break;
        case 11:
          if (f.wire === 2) out.totalPvForAnchor = toStr(f.v);
          break;
        default:
          break;
      }
    }
    return out;
  }

  function post(kind, data) {
    try {
      const msg = { [MSG_KEY]: 1, kind, data };
      window.postMessage(msg, '*');
    } catch (_) {
      /* ignore */
    }
  }

  function scanResponse(respBytes) {
    const hasStats = indexOfBytes(respBytes, NEEDLE_STATS) >= 0;
    const hasSeq = !hasStats && indexOfBytes(respBytes, NEEDLE_SEQ) >= 0;
    if (!hasStats && !hasSeq) return;

    for (const f of iterFields(respBytes)) {
      if (f.no !== 1 || f.wire !== 2) continue; // Response.messages
      let method = '';
      let payload = null;
      for (const mf of iterFields(f.v)) {
        if (mf.no === 1 && mf.wire === 2) method = toStr(mf.v);
        else if (mf.no === 2 && mf.wire === 2) payload = mf.v;
      }
      if (!payload) continue;
      if (method === 'WebcastRoomStatsMessage' || method === 'RoomStatsMessage') {
        try {
          post('stats', decodeRoomStats(payload));
        } catch (_) {
          /* ignore one bad message */
        }
      } else if (method === 'WebcastRoomUserSeqMessage' || method === 'RoomUserSeqMessage') {
        try {
          post('seq', decodeRoomUserSeq(payload));
        } catch (_) {
          /* ignore */
        }
      }
    }
  }

  async function gunzipIfNeeded(payload, gzipped) {
    if (!gzipped) return payload;
    if (typeof DecompressionStream === 'undefined') return null;
    const stream = new Blob([payload]).stream().pipeThrough(new DecompressionStream('gzip'));
    const ab = await new Response(stream).arrayBuffer();
    return new Uint8Array(ab);
  }

  async function processFrame(data) {
    let buf;
    if (data instanceof ArrayBuffer) {
      buf = new Uint8Array(data);
    } else if (ArrayBuffer.isView(data)) {
      buf = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    } else if (typeof Blob !== 'undefined' && data instanceof Blob) {
      buf = new Uint8Array(await data.arrayBuffer());
    } else {
      return;
    }
    if (buf.length < 2) return;

    let frame = null;
    try {
      frame = decodePushFrame(buf);
    } catch (_) {
      frame = null;
    }

    let respBytes = null;
    if (frame) {
      // 只关心服务端下发的业务消息帧（ack / hb / close / reconnect 全部跳过）
      if (frame.payloadType !== 'msg') return;
      if (!frame.payload || frame.payload.length === 0) return;
      try {
        respBytes = await gunzipIfNeeded(frame.payload, frame.gzipped);
      } catch (_) {
        return; // 解压失败：忽略这一帧
      }
    } else {
      // 可能是 HTTP 轮询降级时返回的裸 Response
      respBytes = buf;
    }
    if (!respBytes || respBytes.length === 0) return;

    try {
      scanResponse(respBytes);
    } catch (_) {
      /* ignore malformed frame */
    }
  }

  // 串行处理，避免同一时刻大量解压任务堆积；积压过多时丢弃新帧（统计消息会周期性重发）
  let chain = Promise.resolve();
  let pending = 0;
  function onFrame(data) {
    if (pending > 60) return;
    pending++;
    chain = chain.then(async () => {
      try {
        await processFrame(data);
      } catch (_) {
        /* ignore */
      } finally {
        pending--;
      }
    });
  }

  // ---------------------------------------------------------------------------
  // 3) 旁听抖音网页版数据接口：视频统计（点赞 / 收藏）与用户主页（获赞 / 粉丝）
  //
  //   抖音网页版的数据来自若干 /aweme/vN/web/... 接口（aweme/detail、aweme/post、
  //   aweme/related、module/feed、user/profile/other 等）。这里只“旁听”：
  //   在 XHR / fetch 拿到响应后读取 JSON，把其中的
  //     aweme_id → statistics{digg_count, collect_count, ...}
  //     sec_uid  → {follower_count, total_favorited, ...}
  //   通过 window.postMessage 交给 content.js。不修改、不延迟页面自身的请求。
  // ---------------------------------------------------------------------------

  const AWEME_API_RE = /\/aweme\/v\d+\/web\//i;
  const seenAweme = Object.create(null);
  const seenUser = Object.create(null);
  const seenMedia = Object.create(null);

  function numOrNull(v) {
    if (typeof v === 'number' && isFinite(v) && v >= 0) return Math.floor(v);
    if (typeof v === 'string' && /^\d{1,15}$/.test(v)) {
      const n = Number(v);
      if (isFinite(n)) return n;
    }
    return null;
  }

  function getObj(v) {
    return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
  }

  function toInt(v) {
    const n = numOrNull(v);
    return n == null ? 0 : n;
  }

  function pickMediaUrls(addr) {
    const out = [];
    const seen = Object.create(null);
    const push = (u) => {
      if (typeof u !== 'string') return;
      u = u.trim();
      if (!/^https?:\/\//i.test(u)) return;
      if (u.indexOf('http://') === 0) u = 'https://' + u.slice(7);
      if (seen[u]) return;
      seen[u] = 1;
      out.push(u);
    };
    const obj = getObj(addr);
    if (!obj) {
      if (typeof addr === 'string') push(addr);
      return out;
    }
    const list = Array.isArray(obj.url_list) ? obj.url_list : (Array.isArray(obj.urlList) ? obj.urlList : []);
    for (let i = 0; i < list.length && out.length < 3; i++) push(list[i]);
    if (!out.length && typeof obj.uri === 'string') push(obj.uri);
    return out;
  }

  function collectVideoCandidates(video) {
    const v = getObj(video);
    if (!v) return [];
    const cands = [];
    const seen = Object.create(null);
    const add = (addr, info) => {
      const urls = pickMediaUrls(addr);
      if (!urls.length) return;
      const key = urls[0];
      const a = getObj(addr) || {};
      const item = {
        urls,
        bitrate: toInt(info && info.bitrate),
        width: toInt(a.width) || toInt(info && info.width),
        height: toInt(a.height) || toInt(info && info.height),
        dataSize: toInt(a.data_size) || toInt(a.dataSize),
        gear: (info && info.gear) || '',
        codec: (info && info.codec) || '',
        isH265: !!(info && info.isH265),
        ratio: 0,
      };
      try {
        const u = new URL(urls[0]);
        const r = parseInt(u.searchParams.get('ratio') || '', 10);
        if (r > 0 && r <= 8640) item.ratio = r;
      } catch (_) {
        /* ignore */
      }
      if (seen[key]) {
        // 同一地址重复出现时保留信息更全（码率更高）的那条
        const old = seen[key];
        if (item.bitrate > old.bitrate) Object.assign(old, item);
        return;
      }
      seen[key] = item;
      cands.push(item);
    };

    const rates = Array.isArray(v.bit_rate) ? v.bit_rate : (Array.isArray(v.bitRate) ? v.bitRate : []);
    for (let i = 0; i < rates.length; i++) {
      const br = getObj(rates[i]);
      if (!br) continue;
      const isH265 = !!(br.is_h265 || br.isH265 || br.codec === 'h265' || br.codec === 'hevc');
      let codec = br.is_h265 || br.isH265 ? 'H.265' : '';
      if (!codec && typeof br.format === 'string' && /hevc|h265/i.test(br.format)) codec = 'H.265';
      if (!codec && typeof br.format === 'string' && /av1/i.test(br.format)) codec = 'AV1';
      if (!codec) codec = isH265 ? 'H.265' : 'H.264';
      add(br.play_addr || br.playAddr || br.play_addr_265 || br.playAddr265, {
        bitrate: br.bit_rate != null ? br.bit_rate : br.bitRate,
        gear: br.gear_name || br.gearName || '',
        codec,
        isH265,
        width: br.width,
        height: br.height,
      });
    }
    add(v.play_addr_h264 || v.playAddrH264, { codec: 'H.264' });
    add(v.play_addr, { codec: 'H.264' });
    add(v.play_addr_265 || v.playAddr265, { codec: 'H.265', isH265: true });
    add(v.download_addr || v.downloadAddr, { codec: 'H.264' });
    for (let i = 0; i < cands.length && i < 12; i++) cands[i].urls = cands[i].urls.slice(0, 3);
    return cands;
  }

  function collectAudioCandidates(music) {
    const m = getObj(music);
    if (!m) return [];
    const out = [];
    const seen = Object.create(null);
    const pushUrl = (urls, info) => {
      if (!urls || !urls.length) return;
      const key = urls[0];
      if (seen[key]) return;
      seen[key] = 1;
      out.push({
        urls,
        mime: (info && info.mime) || '',
        title: (info && info.title) || '',
        author: (info && info.author) || '',
      });
    };
    const addAddr = (addr, info) => {
      const urls = pickMediaUrls(addr);
      if (urls.length) pushUrl(urls, info);
    };
    const base = {
      title: typeof m.title === 'string' ? m.title : '',
      author: typeof m.author === 'string' ? m.author : '',
    };
    const play = getObj(m.play_url) || getObj(m.playUrl);
    if (play) {
      base.mime = typeof play.mime_type === 'string' ? play.mime_type : (typeof play.mimeType === 'string' ? play.mimeType : '');
    }
    addAddr(play, base);
    addAddr(getObj(m.play_url_harmony) || getObj(m.playUrlHarmony), base);
    addAddr(getObj(m.play_url_mp3) || getObj(m.playUrlMp3), base);
    const rates = Array.isArray(m.bit_rate) ? m.bit_rate : (Array.isArray(m.bitRate) ? m.bitRate : []);
    for (let i = 0; i < rates.length; i++) {
      const br = getObj(rates[i]);
      if (br) addAddr(br.play_addr || br.playAddr, base);
    }
    return out;
  }

  function collectMediaItem(cur) {
    const video = getObj(cur.video);
    const music = getObj(cur.music);
    if (!video && !music) return null;
    const idRaw = cur.aweme_id != null ? cur.aweme_id : (cur.awemeId != null ? cur.awemeId : cur.aweme_id_str);
    const id = idRaw != null ? String(idRaw) : '';
    if (!/^\d{6,}$/.test(id)) return null;
    const vcs = collectVideoCandidates(video);
    const auds = collectAudioCandidates(music);
    if (!vcs.length && !auds.length) return null;
    const author = getObj(cur.author) || getObj(cur.authorInfo);
    let desc = '';
    if (typeof cur.desc === 'string') desc = cur.desc;
    else if (typeof cur.preview_title === 'string') desc = cur.preview_title;
    else if (typeof cur.previewTitle === 'string') desc = cur.previewTitle;
    return {
      id,
      desc: desc.slice(0, 200),
      author: author && typeof author.nickname === 'string' ? author.nickname : '',
      duration: video ? toInt(video.duration) : 0,
      video: vcs,
      audio: auds,
    };
  }

  // 递归扫描 JSON：找出所有带 statistics 的 aweme，以及带 follower_count / total_favorited 的用户对象
  function collectWebData(root) {
    const stats = Object.create(null);
    const users = Object.create(null);
    const media = Object.create(null);
    let visited = 0;
    const stack = [root];
    while (stack.length && visited < 80000) {
      const cur = stack.pop();
      visited++;
      if (!cur || typeof cur !== 'object') continue;
      if (Array.isArray(cur)) {
        for (let i = cur.length - 1; i >= 0; i--) {
          const v = cur[i];
          if (v && typeof v === 'object') stack.push(v);
        }
        continue;
      }
      try {
        // 视频详情/列表接口的统计数据在 statistics 里（snake_case）；
        // 搜索页等前端数据模型用的是 stats 里 camelCase（diggCount/collectCount…），一并兼容
        const st = (cur.statistics && typeof cur.statistics === 'object' && cur.statistics) ||
          (cur.stats && typeof cur.stats === 'object' && cur.stats);
        if (st) {
          const idRaw = cur.aweme_id != null ? cur.aweme_id
            : (cur.awemeId != null ? cur.awemeId : cur.aweme_id_str);
          const id = idRaw != null ? String(idRaw) : '';
          if (/^\d{6,}$/.test(id)) {
            const rec = stats[id] || (stats[id] = {});
            const d = numOrNull(st.digg_count != null ? st.digg_count : st.diggCount);
            if (d != null) rec.digg = d;
            const c = numOrNull(st.collect_count != null ? st.collect_count : st.collectCount);
            if (c != null) rec.collect = c;
            const cm = numOrNull(st.comment_count != null ? st.comment_count : st.commentCount);
            if (cm != null) rec.comment = cm;
            const sh = numOrNull(st.share_count != null ? st.share_count : st.shareCount);
            if (sh != null) rec.share = sh;
          }
        }
        try {
          const mi = collectMediaItem(cur);
          if (mi) {
            const prev = media[mi.id];
            // 同一个视频可能出现在多个接口里（列表里精简、详情里完整）：合并保留更完整的一份
            if (!prev) media[mi.id] = mi;
            else {
              if (mi.video && mi.video.length) {
                if (!prev.video || !prev.video.length || mi.video.length >= prev.video.length) prev.video = mi.video;
              }
              if (mi.audio && mi.audio.length && (!prev.audio || !prev.audio.length)) prev.audio = mi.audio;
              if (mi.desc && !prev.desc) prev.desc = mi.desc;
              if (mi.author && !prev.author) prev.author = mi.author;
              if (mi.duration && !prev.duration) prev.duration = mi.duration;
            }
          }
        } catch (_) {
          /* ignore media extraction for one weird node */
        }
        const sec = cur.sec_uid || cur.secUid;
        if (typeof sec === 'string' && sec.length >= 10) {
          const f = numOrNull(cur.follower_count != null ? cur.follower_count : cur.followerCount);
          const tf = numOrNull(cur.total_favorited != null ? cur.total_favorited : cur.totalFavorited);
          const fg = numOrNull(cur.following_count != null ? cur.following_count : cur.followingCount);
          const ac = numOrNull(cur.aweme_count != null ? cur.aweme_count : cur.awemeCount);
          if (f != null || tf != null || fg != null) {
            const u = users[sec] || (users[sec] = {});
            if (f != null) u.follower = f;
            if (tf != null) u.totalFavorited = tf;
            if (fg != null) u.following = fg;
            if (ac != null) u.awemeCount = ac;
            if (typeof cur.nickname === 'string' && cur.nickname) u.nickname = cur.nickname;
          }
        }
      } catch (_) {
        /* ignore one weird node */
      }
      let keys;
      try {
        keys = Object.keys(cur);
      } catch (_) {
        continue;
      }
      for (let i = 0; i < keys.length; i++) {
        const v = cur[keys[i]];
        if (v && typeof v === 'object') stack.push(v);
      }
    }
    return { stats, users, media };
  }

  function handleWebJson(json) {
    if (!json || typeof json !== 'object') return;
    let res;
    try {
      res = collectWebData(json);
    } catch (_) {
      return;
    }

    const outStats = {};
    let hasStats = false;
    for (const id in res.stats) {
      const rec = res.stats[id];
      if (rec.digg == null && rec.collect == null && rec.comment == null && rec.share == null) continue;
      const sig = rec.digg + '|' + rec.collect + '|' + rec.comment + '|' + rec.share;
      if (seenAweme[id] === sig) continue;
      seenAweme[id] = sig;
      outStats[id] = Object.assign({ id }, rec);
      hasStats = true;
    }
    if (hasStats) post('awemeStats', outStats);

    const outUsers = {};
    let hasUsers = false;
    for (const sec in res.users) {
      const rec = res.users[sec];
      const sig =
        rec.follower + '|' + rec.totalFavorited + '|' + rec.following + '|' + rec.awemeCount + '|' + (rec.nickname || '');
      if (seenUser[sec] === sig) continue;
      seenUser[sec] = sig;
      outUsers[sec] = Object.assign({ secUid: sec }, rec);
      hasUsers = true;
    }
    if (hasUsers) post('userStats', outUsers);

    const outMedia = {};
    let hasMedia = false;
    for (const id in res.media) {
      const mi = res.media[id];
      const sigParts = [];
      if (mi.video) for (let i = 0; i < mi.video.length; i++) sigParts.push((mi.video[i].urls && mi.video[i].urls[0]) || '');
      if (mi.audio) for (let i = 0; i < mi.audio.length; i++) sigParts.push((mi.audio[i].urls && mi.audio[i].urls[0]) || '');
      sigParts.push(mi.desc || '', mi.author || '');
      const sig = sigParts.join('|');
      if (seenMedia[id] === sig) continue;
      seenMedia[id] = sig;
      // 只保留最近 1000 条去重记录，避免内存无限增长
      if (Object.keys(seenMedia).length > 1000) {
        for (const k in seenMedia) {
          delete seenMedia[k];
          break;
        }
      }
      outMedia[id] = mi;
      hasMedia = true;
    }
    if (hasMedia) post('awemeMedia', outMedia);
  }

  function handleWebText(txt) {
    if (typeof txt !== 'string' || txt.length < 2 || txt.length > 8000000) return;
    if (
      txt.indexOf('aweme_id') < 0 && txt.indexOf('awemeId') < 0 &&
      txt.indexOf('sec_uid') < 0 && txt.indexOf('secUid') < 0 &&
      txt.indexOf('follower_count') < 0 && txt.indexOf('followerCount') < 0
    ) return;
    let json;
    try {
      json = JSON.parse(txt);
    } catch (_) {
      // 搜索流式接口 / 多条拼接的响应：按行拆开逐个尝试
      const lines = txt.split(/\r?\n/);
      let ok = 0;
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i].trim();
        if (!line || line[0] !== '{' || line[line.length - 1] !== '}') continue;
        try {
          handleWebJson(JSON.parse(line));
          ok++;
        } catch (_e) {
          /* ignore one bad line */
        }
      }
      if (!ok) return;
      return;
    }
    handleWebJson(json);
  }

  // ---------------------------------------------------------------------------
  // 1) 旁听 WebSocket
  // ---------------------------------------------------------------------------

  function isImSocketUrl(url) {
    if (typeof url !== 'string') return false;
    return /webcast/i.test(url) && /(push|\/im\/)/i.test(url);
  }

  const NativeWS = window.WebSocket;
  if (typeof NativeWS === 'function') {
    const WrappedWS = new Proxy(NativeWS, {
      construct(target, args) {
        const ws = Reflect.construct(target, args, target);
        try {
          const url = String(args[0]);
          if (isImSocketUrl(url)) {
            ws.addEventListener('message', (ev) => {
              try {
                onFrame(ev.data);
              } catch (_) {
                /* ignore */
              }
            });
          }
        } catch (_) {
          /* ignore */
        }
        return ws;
      },
    });
    try {
      Object.defineProperty(window, 'WebSocket', {
        value: WrappedWS,
        configurable: true,
        writable: true,
      });
    } catch (_) {
      try {
        window.WebSocket = WrappedWS;
      } catch (_) {
        /* ignore */
      }
    }
  }

  // ---------------------------------------------------------------------------
  // 2) 旁听 XHR（IM 轮询降级接口 /webcast/im/fetch/，以及 /aweme/vN/web/... 数据接口）
  // ---------------------------------------------------------------------------

  const NativeXHR = window.XMLHttpRequest;
  if (typeof NativeXHR === 'function' && NativeXHR.prototype) {
    const nativeOpen = NativeXHR.prototype.open;
    const nativeSend = NativeXHR.prototype.send;
    NativeXHR.prototype.open = function (method, url) {
      try {
        this.__dyLiveOnlineUrl = typeof url === 'string' ? url : String(url);
      } catch (_) {
        /* ignore */
      }
      return nativeOpen.apply(this, arguments);
    };
    NativeXHR.prototype.send = function () {
      try {
        const url = this.__dyLiveOnlineUrl || '';
        if (!this.__dyLiveOnlineHooked && /webcast\/im\/fetch/i.test(url)) {
          this.__dyLiveOnlineHooked = true;
          this.addEventListener('load', () => {
            try {
              const rt = this.responseType;
              if ((rt === 'arraybuffer' || rt === 'blob') && this.response) {
                onFrame(this.response);
              }
            } catch (_) {
              /* ignore */
            }
          });
        }
        if (!this.__dyWebApiHooked && AWEME_API_RE.test(url)) {
          this.__dyWebApiHooked = true;
          this.addEventListener('load', () => {
            try {
              const rt = this.responseType;
              if (rt === 'json') {
                handleWebJson(this.response);
              } else if (rt === '' || rt === 'text') {
                handleWebText(this.responseText);
              }
            } catch (_) {
              /* ignore */
            }
          });
        }
      } catch (_) {
        /* ignore */
      }
      return nativeSend.apply(this, arguments);
    };
  }

  // ---------------------------------------------------------------------------
  // 2.1) 旁听 fetch（部分接口走 fetch）
  // ---------------------------------------------------------------------------

  const nativeFetch = window.fetch;
  if (typeof nativeFetch === 'function') {
    try {
      window.fetch = function (input, init) {
        const p = nativeFetch.apply(this || window, arguments);
        try {
          const url =
            typeof input === 'string' ? input : input && typeof input.url === 'string' ? input.url : '';
          if (AWEME_API_RE.test(url) && p && typeof p.then === 'function') {
            p.then((resp) => {
              try {
                if (!resp || resp.ok === false) return;
                const headers = resp.headers;
                const ct = headers && typeof headers.get === 'function' ? headers.get('content-type') || '' : '';
                if (ct && !/json|text\//i.test(ct)) return;
                if (typeof resp.clone !== 'function') return;
                const copy = resp.clone();
                copy
                  .text()
                  .then(handleWebText)
                  .catch(() => {});
              } catch (_) {
                /* ignore */
              }
            }).catch(() => {});
          }
        } catch (_) {
          /* ignore */
        }
        return p;
      };
    } catch (_) {
      /* ignore */
    }
  }
})();