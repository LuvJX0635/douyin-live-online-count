/**
 * 抖音直播实时在线人数 —— 页面注入脚本（运行在 MAIN world，document_start）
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
  // 2) 旁听 XHR（IM 轮询降级接口 /webcast/im/fetch/）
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
      } catch (_) {
        /* ignore */
      }
      return nativeSend.apply(this, arguments);
    };
  }
})();