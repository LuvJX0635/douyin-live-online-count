/* 抖音小助手（原名：抖音直播实时在线人数）扩展 —— 自动化测试（jsdom + 合成的直播推送帧） */
'use strict';

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const assert = require('assert');
const { JSDOM } = require('jsdom');

const EXT = require('path').join(__dirname, '..'); // 仓库根目录即扩展目录
const injectCode = fs.readFileSync(path.join(EXT, 'src/inject.js'), 'utf8');
const contentCode = fs.readFileSync(path.join(EXT, 'src/content.js'), 'utf8');

// ---------------------------------------------------------------------------
// 极简 protobuf 编码器（按抖音 webcast schema 合成测试帧）
// ---------------------------------------------------------------------------
function varint(n) {
  let v = BigInt(n);
  const out = [];
  do {
    let b = Number(v & 0x7fn);
    v >>= 7n;
    if (v > 0n) b |= 0x80;
    out.push(b);
  } while (v > 0n);
  return Buffer.from(out);
}
const fVarint = (no, n) => Buffer.concat([varint((no << 3) | 0), varint(n)]);
const fBytes = (no, buf) => Buffer.concat([varint((no << 3) | 2), varint(buf.length), buf]);
const fStr = (no, s) => fBytes(no, Buffer.from(s, 'utf8'));

function roomStatsPayload(o) {
  const p = [];
  if (o.short) p.push(fStr(2, o.short));
  if (o.middle) p.push(fStr(3, o.middle));
  if (o.long) p.push(fStr(4, o.long));
  p.push(fVarint(5, o.value));
  p.push(fVarint(6, o.version));
  if (o.incremental) p.push(fVarint(7, 1));
  if (o.hidden) p.push(fVarint(8, 1));
  if (o.total) p.push(fVarint(9, o.total));
  if (o.type) p.push(fVarint(10, o.type));
  return Buffer.concat(p);
}

function roomSeqPayload(o) {
  const p = [];
  if (o.total) p.push(fVarint(3, o.total));
  if (o.totalUser) p.push(fVarint(7, o.totalUser));
  if (o.totalUserStr) p.push(fStr(8, o.totalUserStr));
  if (o.totalStr) p.push(fStr(9, o.totalStr));
  return Buffer.concat(p);
}

function response(msgs) {
  return Buffer.concat(msgs.map((m) => fBytes(1, Buffer.concat([fStr(1, m.method), fBytes(2, m.payload)]))));
}

function pushFrame(respBuf, { gzip = true, payloadType = 'msg' } = {}) {
  const parts = [fVarint(4, 1)];
  if (gzip) parts.push(fBytes(5, Buffer.concat([fStr(1, 'compress_type'), fStr(2, 'gzip')])));
  parts.push(fStr(6, 'pb'));
  if (payloadType) parts.push(fStr(7, payloadType));
  parts.push(fBytes(8, gzip ? zlib.gzipSync(respBuf) : respBuf));
  return Buffer.concat(parts);
}

const statsMsg = (o) => ({ method: 'WebcastRoomStatsMessage', payload: roomStatsPayload(o) });
const seqMsg = (o) => ({ method: 'WebcastRoomUserSeqMessage', payload: roomSeqPayload(o) });

// ---------------------------------------------------------------------------
// 浏览器环境模拟
// ---------------------------------------------------------------------------
function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

class FakeWebSocket {
  constructor(url, protocols) {
    this.url = String(url);
    this.protocols = protocols;
    this.binaryType = 'blob';
    this.readyState = 1;
    this._listeners = Object.create(null);
    FakeWebSocket.all.push(this);
  }
  addEventListener(type, fn) {
    (this._listeners[type] || (this._listeners[type] = [])).push(fn);
  }
  removeEventListener(type, fn) {
    const arr = this._listeners[type];
    if (!arr) return;
    const i = arr.indexOf(fn);
    if (i >= 0) arr.splice(i, 1);
  }
  dispatchEvent(ev) {
    const arr = this._listeners[ev.type];
    if (!arr) return true;
    for (const fn of arr.slice()) fn.call(this, ev);
    return true;
  }
  send() {}
  close() {}
}
FakeWebSocket.all = [];
FakeWebSocket.CONNECTING = 0;
FakeWebSocket.OPEN = 1;
FakeWebSocket.CLOSING = 2;
FakeWebSocket.CLOSED = 3;

function fireFrame(win, ws, buf) {
  // 在 jsdom realm 里创建 ArrayBuffer，保证 instanceof ArrayBuffer 成立
  const ab = new win.ArrayBuffer(buf.length);
  new win.Uint8Array(ab).set(buf);
  ws.dispatchEvent({ type: 'message', data: ab });
}

// 极简假 XHR：供 inject.js 的 open/send 钩子包装，测试里可手动回填响应并触发 load
function FakeXHR() {
  this._listeners = Object.create(null);
  this.responseType = '';
  this.responseText = '';
  this.response = null;
  this.readyState = 0;
}
FakeXHR.prototype.open = function (method, url) {
  this.__url = String(url);
  this.readyState = 1;
};
FakeXHR.prototype.send = function () {
  this.readyState = 2;
};
FakeXHR.prototype.addEventListener = function (type, fn) {
  (this._listeners[type] || (this._listeners[type] = [])).push(fn);
};
FakeXHR.prototype.removeEventListener = function (type, fn) {
  const arr = this._listeners[type];
  if (!arr) return;
  const i = arr.indexOf(fn);
  if (i >= 0) arr.splice(i, 1);
};
FakeXHR.prototype.__fire = function (type) {
  const arr = this._listeners[type];
  if (!arr) return;
  for (const fn of arr.slice()) fn.call(this, { type });
};

function xhrRespond(win, url, body) {
  const xhr = new win.XMLHttpRequest();
  xhr.open('GET', url);
  xhr.send();
  const txt = typeof body === 'string' ? body : JSON.stringify(body);
  xhr.responseText = txt;
  if (xhr.responseType === 'json') xhr.response = JSON.parse(txt);
  xhr.__fire('load');
}

function makeDom(html, opts = {}) {
  const dom = new JSDOM(html, {
    url: opts.url || 'https://live.douyin.com/923724221556',
    runScripts: 'outside-only',
    pretendToBeVisual: true,
  });
  const win = dom.window;

  // polyfills (jsdom 不提供)
  win.DecompressionStream = globalThis.DecompressionStream;
  win.Response = globalThis.Response;
  win.Blob = globalThis.Blob;
  win.TextDecoder = globalThis.TextDecoder;
  win.TextEncoder = globalThis.TextEncoder;
  if (!win.queueMicrotask) win.queueMicrotask = (fn) => Promise.resolve().then(fn);

  // jsdom 无法布局：所有元素默认给一个“在视口内”的矩形
  win.Element.prototype.getBoundingClientRect = function () {
    return { left: 10, top: 10, right: 110, bottom: 40, width: 100, height: 30, x: 10, y: 10 };
  };

  // chrome.* stub
  const storageListeners = [];
  const runtimeListeners = [];
  const stored = {};
  win.chrome = {
    storage: {
      sync: {
        get(defaults, cb) {
          cb(Object.assign({}, defaults, stored));
        },
        set(patch) {
          Object.assign(stored, patch);
        },
      },
      onChanged: {
        addListener(fn) {
          storageListeners.push(fn);
        },
      },
    },
    runtime: {
      lastError: null,
      onMessage: {
        addListener(fn) {
          runtimeListeners.push(fn);
        },
      },
    },
  };

  // 用同步分发替代 jsdom 的异步 postMessage，保证 ev.source === window
  win.postMessage = (data) => {
    if (process.env.DBG) console.log('   [dbg postMessage]', JSON.stringify(data).slice(0, 140));
    const ev = new win.MessageEvent('message', { data });
    Object.defineProperty(ev, 'source', { value: win });
    win.dispatchEvent(ev);
  };

  FakeWebSocket.all = [];
  win.WebSocket = FakeWebSocket;
  win.XMLHttpRequest = FakeXHR;

  // 默认 fetch mock：测试可通过 win.__fetchRoutes[url] 注入响应体
  win.__fetchRoutes = {};
  win.fetch = function (input) {
    const url = typeof input === 'string' ? input : input && input.url;
    const body = win.__fetchRoutes[url] != null ? win.__fetchRoutes[url] : '';
    return Promise.resolve({
      ok: true,
      headers: { get: () => 'application/json' },
      clone: () => ({ text: () => Promise.resolve(body) }),
    });
  };

  win.eval(injectCode);
  win.eval(contentCode);

  return { dom, win, storageListeners, runtimeListeners, stored };
}

function emitStorage(storageListeners, patch) {
  const changes = {};
  for (const k of Object.keys(patch)) changes[k] = { newValue: patch[k], oldValue: undefined };
  storageListeners.forEach((fn) => fn(changes, 'sync'));
}

// ---------------------------------------------------------------------------
// 测试
// ---------------------------------------------------------------------------
const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push(['PASS', name]);
    console.log('  PASS ', name);
  } catch (e) {
    results.push(['FAIL', name]);
    console.log('  FAIL ', name, '\n       ', e && e.stack ? e.stack.split('\n').slice(0, 3).join('\n        ') : e);
  }
}

const ROOM_HTML = `<!doctype html><html><body>
<div id="chat-panel">
  <div class="P3Zz1HOZ AtTqY65T">
    <div class="NnJ6E5cr">
      <div class="Nl4Sl0Of"></div>
      <div class="tH8cE78G">在线观众</div>
      <div class="_K3UD9OM">·</div>
      <div class="dfUO7idl" data-e2e="live-room-audience">1.2万</div>
    </div>
    <div class="chat-list"><div class="chat-item"><span>路人甲：在线观众有多少 666</span></div></div>
  </div>
</div>
</body></html>`;

(async () => {
  console.log('\n[1] 主流程：data-e2e 目标节点 + WebSocket 统计推送');
  {
    const { win } = makeDom(ROOM_HTML);
    const countEl = win.document.querySelector('[data-e2e="live-room-audience"]');
    const chatEl = win.document.querySelector('.chat-item span');
    assert.strictEqual(countEl.textContent, '1.2万', '初始显示应为页面原文');

    // 不相关的 WebSocket 不应被处理
    const otherWs = new win.WebSocket('wss://example.com/chat/ws');
    fireFrame(win, otherWs, pushFrame(response([statsMsg({ short: '9.9万', middle: '9.9万', value: 99999, version: 50 })])));
    await sleep(80);
    assert.strictEqual(countEl.textContent, '1.2万', '非 IM WebSocket 的帧不应影响显示');

    const ws = new win.WebSocket('wss://webcast5-ws-web-lf.douyin.com/webcast/im/push/v2/?app_name=douyin_web&compress=gzip');

    await test('收到第一条统计推送 → 替换为精确人数（带千分位）', async () => {
      fireFrame(win, ws, pushFrame(response([
        seqMsg({ total: 12345, totalUserStr: '12.3万' }),
        statsMsg({ short: '1.2万', middle: '1.2万', long: '1.2万人看过', value: 12345, version: 10, total: 12345 }),
      ])));
      await sleep(100);
      assert.strictEqual(countEl.textContent, '12,345');
      assert.strictEqual(countEl.getAttribute('data-dy-live-online'), '1');
      assert.match(countEl.getAttribute('title'), /实时在线人数：12,345/);
      assert.match(countEl.getAttribute('title'), /抖音原显示：1\.2万/);
      assert.strictEqual(chatEl.textContent, '路人甲：在线观众有多少 666', '聊天消息不能被误改');
    });

    await test('ack / hb 帧被跳过', async () => {
      fireFrame(win, ws, pushFrame(response([statsMsg({ middle: '7.7万', value: 77777, version: 99 })]), { payloadType: 'ack' }));
      await sleep(80);
      assert.strictEqual(countEl.textContent, '12,345');
    });

    await test('React 重渲染覆盖文案后，同步到达的新推送立即生效', async () => {
      countEl.textContent = '1.3万'; // 模拟 React 更新
      fireFrame(win, ws, pushFrame(response([statsMsg({ short: '1.3万', middle: '1.3万', value: 13012, version: 11 })])));
      await sleep(100);
      assert.strictEqual(countEl.textContent, '13,012');
    });

    await test('旧版本号（乱序）推送被忽略', async () => {
      fireFrame(win, ws, pushFrame(response([statsMsg({ middle: '9.9万', value: 99999, version: 9 })])));
      await sleep(80);
      assert.strictEqual(countEl.textContent, '13,012');
    });

    await test('React 用相同/不同原文重渲染后，MutationObserver 立刻写回', async () => {
      countEl.textContent = '1.3万';
      await sleep(20);
      assert.strictEqual(countEl.textContent, '13,012');
      countEl.firstChild.nodeValue = '1.3万'; // 原地改文本节点
      await sleep(20);
      assert.strictEqual(countEl.textContent, '13,012');
    });

    await test('隐藏在线人数（is_hidden）→ 还原页面原文', async () => {
      fireFrame(win, ws, pushFrame(response([statsMsg({ middle: '1.3万', value: 13012, version: 12, hidden: true })])));
      await sleep(100);
      assert.strictEqual(countEl.textContent, '1.3万');
    });

    await test('恢复显示 → 再次替换', async () => {
      fireFrame(win, ws, pushFrame(response([statsMsg({ middle: '1.3万', value: 13050, version: 13 })])));
      await sleep(100);
      assert.strictEqual(countEl.textContent, '13,050');
    });

    await test('裸 Response（HTTP 轮询降级）也能解析', async () => {
      fireFrame(win, ws, response([statsMsg({ middle: '1.3万', value: 13051, version: 14 })]));
      await sleep(80);
      assert.strictEqual(countEl.textContent, '13,051');
    });

    await test('与官方展示明显矛盾的 display_value 不采用（防脏数据）', async () => {
      fireFrame(win, ws, pushFrame(response([statsMsg({ middle: '1.3万', value: 55555, version: 99 })])));
      await sleep(100);
      assert.strictEqual(countEl.textContent, '1.3万');
      fireFrame(win, ws, pushFrame(response([statsMsg({ middle: '1.3万', value: 13100, version: 100 })])));
      await sleep(100);
      assert.strictEqual(countEl.textContent, '13,100');
    });

    await test('SPA 切换房间（URL 变化）→ 清除旧房间数值', async () => {
      win.history.pushState({}, '', '/14460290332');
      await sleep(850);
      assert.strictEqual(countEl.textContent, '1.3万', '切换房间后应还原为页面原显示');
      fireFrame(win, ws, pushFrame(response([statsMsg({ middle: '7234', value: 7234, version: 3 })])));
      await sleep(100);
      assert.strictEqual(countEl.textContent, '7,234', '新房间的统计推送应生效');
    });

    win.close();
  }

  console.log('\n[2] 显示格式 & 开关（chrome.storage 变更）');
  {
    const { win, storageListeners } = makeDom(ROOM_HTML);
    const countEl = win.document.querySelector('[data-e2e="live-room-audience"]');
    const ws = new win.WebSocket('wss://webcast5-ws-web-lf.douyin.com/webcast/im/push/v2/?x=1');
    fireFrame(win, ws, pushFrame(response([statsMsg({ short: '1.2万', middle: '1.2万', value: 12345, version: 10 })])));
    await sleep(100);
    if (process.env.DBG) console.log('   [dbg2] listeners=', ws._listeners && Object.keys(ws._listeners), 'text=', countEl.textContent, 'html=', countEl.outerHTML);
    assert.strictEqual(countEl.textContent, '12,345');

    await test('format=compact → 1.2万', async () => {
      emitStorage(storageListeners, { format: 'compact' });
      assert.strictEqual(countEl.textContent, '1.2万');
    });

    await test('format=unit → 12,345 人在线', async () => {
      emitStorage(storageListeners, { format: 'unit' });
      assert.strictEqual(countEl.textContent, '12,345 人在线');
    });

    await test('format=exact → 12,345', async () => {
      emitStorage(storageListeners, { format: 'exact' });
      assert.strictEqual(countEl.textContent, '12,345');
    });

    await test('enabled=false → 还原页面原文；重新开启 → 恢复替换', async () => {
      emitStorage(storageListeners, { enabled: false });
      assert.strictEqual(countEl.textContent, '1.2万');
      assert.strictEqual(countEl.getAttribute('data-dy-live-online'), null);
      emitStorage(storageListeners, { enabled: true });
      assert.strictEqual(countEl.textContent, '12,345');
    });

    await test('未收到统计推送时：纯数字原文只做千分位美化，不臆测', async () => {
      const html = ROOM_HTML.replace('>1.2万<', '>1234<');
      const ctx = makeDom(html);
      const el = ctx.win.document.querySelector('[data-e2e="live-room-audience"]');
      assert.strictEqual(el.textContent, '1,234');
      ctx.win.close();
    });

    win.close();
  }

  console.log('\n[3] 兜底匹配：没有 data-e2e 标记的在线观众栏');
  {
    const html = `<!doctype html><html><body>
      <div class="chat-panel">
        <div class="onlineBox">
          <div class="icon"></div>
          <div class="title">在线观众</div>
          <div class="gap">·</div>
          <div class="count">1.2万</div>
        </div>
        <div class="chat-list"><div class="chat-item"><span>路人甲：666</span></div></div>
      </div>
    </body></html>`;
    const { win } = makeDom(html);
    const countEl = win.document.querySelector('.onlineBox .count');
    const chatEl = win.document.querySelector('.chat-item span');
    const ws = new win.WebSocket('wss://webcast5-ws-web-lf.douyin.com/webcast/im/push/v2/?x=1');
    fireFrame(win, ws, pushFrame(response([statsMsg({ middle: '1.2万', value: 12345, version: 5 })])));
    await sleep(100);
    await test('按“在线观众”标题 → 兄弟节点兜底匹配并替换', async () => {
      assert.strictEqual(countEl.textContent, '12,345');
      assert.strictEqual(chatEl.textContent, '路人甲：666', '“666”聊天消息不能被误改');
    });
    win.close();
  }

  console.log('\n[4] 非在线模式：「1.2万人看过」→ 自动补上“人在线”');
  {
    const html = `<!doctype html><html><body>
      <div class="chat-panel">
        <div class="onlineBox">
          <div class="icon"></div>
          <div class="count">1.2万人看过</div>
        </div>
      </div>
    </body></html>`;
    const { win } = makeDom(html);
    const countEl = win.document.querySelector('.onlineBox .count');
    assert.strictEqual(countEl.textContent, '1.2万人看过');
    const ws = new win.WebSocket('wss://webcast5-ws-web-lf.douyin.com/webcast/im/push/v2/?x=1');
    fireFrame(win, ws, pushFrame(response([statsMsg({ middle: '1.2万', short: '1.2万', value: 12345, version: 5 })])));
    await sleep(100);
    await test('“人看过”模式替换为 “12,345 人在线”', async () => {
      assert.strictEqual(countEl.textContent, '12,345 人在线');
    });
    win.close();
  }

  console.log('\n[5] 弹窗状态接口');
  {
    const { win, runtimeListeners } = makeDom(ROOM_HTML);
    const countEl = win.document.querySelector('[data-e2e="live-room-audience"]');
    const ws = new win.WebSocket('wss://webcast5-ws-web-lf.douyin.com/webcast/im/push/v2/?x=1');
    fireFrame(win, ws, pushFrame(response([statsMsg({ middle: '1.2万', value: 12345, version: 10 })])));
    await sleep(100);
    await test('content script 响应 DY_LIVE_ONLINE_STATUS 查询', async () => {
      assert.strictEqual(runtimeListeners.length, 1);
      let resp = null;
      runtimeListeners[0]({ type: 'DY_LIVE_ONLINE_STATUS' }, {}, (r) => { resp = r; });
      assert.ok(resp && resp.ok);
      assert.strictEqual(resp.hasStats, true);
      assert.strictEqual(resp.targets.length, 1);
      assert.strictEqual(resp.targets[0].value, 12345);
      assert.strictEqual(countEl.textContent, '12,345');
    });
    win.close();
  }

  console.log('\n[6] 弹窗页：作者信息与版本号');
  {
    const manifest = JSON.parse(fs.readFileSync(path.join(EXT, 'manifest.json'), 'utf8'));
    const html = fs.readFileSync(path.join(EXT, 'popup/popup.html'), 'utf8')
      .replace('<script src="popup.js"></script>', '');
    const dom = new JSDOM(html, { runScripts: 'outside-only', url: 'chrome-extension://test/popup/popup.html' });
    const win = dom.window;
    win.chrome = {
      runtime: { getManifest: () => ({ version: manifest.version }) },
      storage: { sync: { get: (d, cb) => cb(d), set: () => {} } },
      tabs: { query: async () => [{ id: 1 }], sendMessage: async () => ({ ok: true, targets: [], stats: {} }) }
    };
    win.eval(fs.readFileSync(path.join(EXT, 'popup/popup.js'), 'utf8'));
    await sleep(50);
    await test('弹窗页显示作者信息「酷安：TheStar635」', async () => {
      const author = win.document.querySelector('.foot .author');
      assert.ok(author && author.textContent.includes('酷安：TheStar635'), '作者信息缺失：' + (author && author.textContent));
    });
    await test(`弹窗页版本号与 manifest 一致（v${manifest.version}）`, async () => {
      assert.strictEqual(win.document.querySelector('#version').textContent, 'v' + manifest.version);
    });
    win.close();
  }

  // -------------------------------------------------------------------------
  // v1.0.2 新增功能：视频实际点赞/收藏数、主页完整获赞/粉丝数
  // -------------------------------------------------------------------------

  const VIDEO_HTML = `<!doctype html><html><body>
  <div data-e2e="video-detail">
    <div data-e2e="player-container" class="wgoQOERl dfr1ZVT2 video_7706598533595499819 video-detail-container">
      <div class="action-bar">
        <div class="wn9Oh5bX" data-e2e-state="video-player-no-digged" data-e2e="video-player-digg">
          <div class="nugcmtg3"><span role="img" class="semi-icon"><svg></svg></span></div>
          <div class="Lr3l3ZEc wR7Bvky5 n1ekR9OB">2.8万</div>
        </div>
        <div class="EThJy8ra" data-e2e="video-player-collect">
          <div class="gBYrMC0K"><span role="img" class="semi-icon"><svg></svg></span></div>
          <div class="urITFwDq yGT9Bs63">9106</div>
        </div>
        <div class="shareBtn" data-e2e="video-player-share"><div class="ic"><svg></svg></div><div class="tx">4635</div></div>
      </div>
    </div>
  </div></body></html>`;

  console.log('\n[7] 视频页：实际点赞数 / 收藏数替换原显示（/video/<id> 详情页）');
  {
    const VIDEO_URL = 'https://www.douyin.com/video/7706598533595499819';
    const VID = '7706598533595499819';
    const DETAIL_API = `https://www.douyin.com/aweme/v1/web/aweme/detail/?device_platform=webapp&aweme_id=${VID}`;
    const { win, storageListeners, runtimeListeners } = makeDom(VIDEO_HTML, { url: VIDEO_URL });
    const diggEl = win.document.querySelector('[data-e2e="video-player-digg"] .Lr3l3ZEc');
    const collEl = win.document.querySelector('[data-e2e="video-player-collect"] .urITFwDq');
    const shareEl = win.document.querySelector('[data-e2e="video-player-share"] .tx');

    await test('未收到接口数据时保留页面原显示', async () => {
      assert.strictEqual(diggEl.textContent, '2.8万');
      assert.strictEqual(collEl.textContent, '9106');
      assert.strictEqual(diggEl.getAttribute('data-dy-stat-replaced'), null);
    });

    xhrRespond(win, DETAIL_API, {
      status_code: 0,
      aweme_detail: {
        aweme_id: VID,
        statistics: { digg_count: 28324, collect_count: 9106, comment_count: 632, share_count: 4635 },
      },
    });
    await sleep(30);

    await test('aweme/detail 接口 → 点赞 “2.8万” 替换为 28,324，收藏 “9106” 替换为 9,106', async () => {
      assert.strictEqual(diggEl.textContent, '28,324');
      assert.strictEqual(collEl.textContent, '9,106');
      assert.strictEqual(diggEl.getAttribute('data-dy-stat-replaced'), '1');
      assert.strictEqual(collEl.getAttribute('data-dy-stat-replaced'), '1');
      assert.match(diggEl.getAttribute('title'), /实际点赞数：28,324/);
      assert.match(diggEl.getAttribute('title'), /抖音原显示：2\.8万/);
      assert.match(collEl.getAttribute('title'), /实际收藏数：9,106/);
      assert.strictEqual(shareEl.textContent, '4635', '分享按钮不在本次替换范围，不能误改');
    });

    await test('接口里的其他 aweme_id 不会串到当前视频', async () => {
      xhrRespond(win, DETAIL_API, {
        aweme_list: [{ aweme_id: '9999999999999999999', statistics: { digg_count: 777, collect_count: 888 } }],
      });
      await sleep(30);
      assert.strictEqual(diggEl.textContent, '28,324');
      assert.strictEqual(collEl.textContent, '9,106');
    });

    await test('videoLike=false → 只还原本地点赞，收藏保持替换', async () => {
      emitStorage(storageListeners, { videoLike: false });
      assert.strictEqual(diggEl.textContent, '2.8万');
      assert.strictEqual(diggEl.getAttribute('data-dy-stat-replaced'), null);
      assert.strictEqual(collEl.textContent, '9,106');
      emitStorage(storageListeners, { videoLike: true });
      assert.strictEqual(diggEl.textContent, '28,324');
    });

    await test('videoCollect=false → 只还原本地收藏，点赞保持替换', async () => {
      emitStorage(storageListeners, { videoCollect: false });
      assert.strictEqual(collEl.textContent, '9106');
      assert.strictEqual(collEl.getAttribute('data-dy-stat-replaced'), null);
      assert.strictEqual(diggEl.textContent, '28,324');
      emitStorage(storageListeners, { videoCollect: true });
      assert.strictEqual(collEl.textContent, '9,106');
    });

    await test('React 重渲染覆盖文案后，MutationObserver 立即写回', async () => {
      diggEl.textContent = '2.9万';
      await sleep(20);
      assert.strictEqual(diggEl.textContent, '28,324');
    });

    await test('弹窗状态接口返回已生效的 dataTargets', async () => {
      let resp = null;
      runtimeListeners[0]({ type: 'DY_LIVE_ONLINE_STATUS' }, {}, (r) => {
        resp = r;
      });
      assert.ok(resp && resp.ok);
      const types = Array.from(resp.dataTargets || [], (t) => t.type).sort();
      assert.deepStrictEqual(types, ['videoCollect', 'videoLike']);
      const like = resp.dataTargets.find((t) => t.type === 'videoLike');
      assert.strictEqual(like.text, '28,324');
      assert.strictEqual(like.orig, '2.9万'); // 上一个用例模拟了页面重渲染后的原文
    });

    win.close();
  }

  console.log('\n[8] 弹窗多视频：只替换当前激活视频（feed-active-video）');
  {
    const MODAL_HTML = `<!doctype html><html><body>
    <div data-e2e="modal-video-container">
      <div data-e2e="slideList" data-active="true">
        <div class="_huFFrGs dySwiperSlide" data-e2e="feed-item">
          <div class="NhEiLku8 video_1111111111111111111 slide" data-e2e="feed-active-video" data-e2e-vid="1111111111111111111">
            <div data-e2e="video-player-digg"><div class="nugcmtg3"><span><svg></svg></span></div><div class="Lr3l3ZEc">1.2万</div></div>
            <div data-e2e="video-player-collect"><div class="gBYrMC0K"><span><svg></svg></span></div><div class="urITFwDq">1333</div></div>
          </div>
        </div>
        <div class="_huFFrGs dySwiperSlide" data-e2e="feed-item">
          <div class="NhEiLku8 video_2222222222222222222 slide">
            <div data-e2e="video-player-digg"><div class="nugcmtg3"><span><svg></svg></span></div><div class="Lr3l3ZEc">5.6万</div></div>
            <div data-e2e="video-player-collect"><div class="gBYrMC0K"><span><svg></svg></span></div><div class="urITFwDq">444</div></div>
          </div>
        </div>
      </div>
    </div></body></html>`;
    const url =
      'https://www.douyin.com/user/MS4wLjABAAAAyEUZRiSXLoeLItvzXLoPjLu32p6M-WBLuThj_DNNJfA?from_tab_name=main&modal_id=1111111111111111111';
    const { win } = makeDom(MODAL_HTML, { url });
    const active = win.document.querySelector('[data-e2e="feed-active-video"]');
    const slides = win.document.querySelectorAll('[data-e2e="feed-item"]');
    // 模拟真实布局：只有当前激活的 slide 在视口内，其它 slide 都在视口外
    win.__activeIdx = 0;
    win.Element.prototype.getBoundingClientRect = function () {
      const item = this.closest ? this.closest('[data-e2e="feed-item"]') : null;
      if (!item) return { left: 10, top: 10, right: 110, bottom: 40, width: 100, height: 30 };
      const all = win.document.querySelectorAll('[data-e2e="feed-item"]');
      const idx = Array.prototype.indexOf.call(all, item);
      if (win.__activeIdx === 'new' && idx === all.length - 1) return { left: 10, top: 10, right: 110, bottom: 40, width: 100, height: 30 };
      if (idx === win.__activeIdx) return { left: 10, top: 10, right: 110, bottom: 40, width: 100, height: 30 };
      return { left: 10, top: 2000, right: 110, bottom: 2030, width: 100, height: 30 };
    };
    const s1Digg = slides[0].querySelector('[data-e2e="video-player-digg"] .Lr3l3ZEc');
    const s1Coll = slides[0].querySelector('[data-e2e="video-player-collect"] .urITFwDq');
    const s2Digg = slides[1].querySelector('[data-e2e="video-player-digg"] .Lr3l3ZEc');
    const s2Coll = slides[1].querySelector('[data-e2e="video-player-collect"] .urITFwDq');

    xhrRespond(win, 'https://www.douyin.com/aweme/v1/web/aweme/post/?sec_user_id=MS4wLjABAAAAyEUZRiSXLoeLItvzXLoPjLu32p6M-WBLuThj_DNNJfA&max_cursor=0', {
      status_code: 0,
      aweme_list: [
        { aweme_id: '1111111111111111111', statistics: { digg_count: 12345, collect_count: 1333 } },
        { aweme_id: '2222222222222222222', statistics: { digg_count: 56789, collect_count: 444 } },
      ],
    });
    await sleep(30);

    await test('激活视频的点赞/收藏被替换；预加载的相邻视频保持不变', async () => {
      assert.strictEqual(s1Digg.textContent, '12,345');
      assert.strictEqual(s1Coll.textContent, '1,333');
      assert.strictEqual(s2Digg.textContent, '5.6万');
      assert.strictEqual(s2Coll.textContent, '444');
      assert.strictEqual(s2Digg.getAttribute('data-dy-stat-replaced'), null);
    });

    await test('滑动切换到下一个视频 → 新激活视频被替换，旧视频还原', async () => {
      active.removeAttribute('data-e2e');
      active.removeAttribute('data-e2e-vid');
      const next = slides[1].querySelector('.slide');
      next.setAttribute('data-e2e', 'feed-active-video');
      next.setAttribute('data-e2e-vid', '2222222222222222222');
      win.__activeIdx = 1;
      await sleep(850); // 等待一次定时扫描
      assert.strictEqual(s2Digg.textContent, '56,789');
      assert.strictEqual(s2Coll.textContent, '444');
      assert.strictEqual(s1Digg.textContent, '1.2万');
      assert.strictEqual(s1Coll.textContent, '1333');
    });

    await test('激活标记缺失/滞后时按“视口内可见”兜底：当前可见视频仍被替换，视口外的还原', async () => {
      // 去掉 data-e2e 标记，只靠 id 类名 + 视口可见性
      const next = slides[1].querySelector('.slide');
      next.removeAttribute('data-e2e');
      next.removeAttribute('data-e2e-vid');
      await sleep(450); // MutationObserver（220ms 防抖）应已触发扫描
      assert.strictEqual(s2Digg.textContent, '56,789');
      assert.strictEqual(s2Coll.textContent, '444');
      assert.strictEqual(s1Digg.textContent, '1.2万');
      assert.strictEqual(s1Coll.textContent, '1333');
    });

    await test('DOM 新插入的视频节点（数据早已缓存）会自动被替换', async () => {
      const holder = win.document.createElement('div');
      holder.setAttribute('data-e2e', 'feed-item');
      holder.innerHTML =
        '<div class="NhEiLku8 video_3333333333333333333 slide">' +
        '<div data-e2e="video-player-digg"><div class="nugcmtg3"><span><svg></svg></span></div><div class="Lr3l3ZEc">7.8万</div></div>' +
        '<div data-e2e="video-player-collect"><div class="gBYrMC0K"><span><svg></svg></span></div><div class="urITFwDq">555</div></div>' +
        '</div>';
      // 先把数据灌进去（模拟 feed 预加载时已拿到该视频数据）
      xhrRespond(win, 'https://www.douyin.com/aweme/v1/web/aweme/related/?aweme_id=3333333333333333333', {
        aweme_list: [{ aweme_id: '3333333333333333333', statistics: { digg_count: 78901, collect_count: 555 } }],
      });
      win.document.querySelector('[data-e2e="slideList"]').appendChild(holder);
      win.__activeIdx = 'new'; // 新节点在视口内
      await sleep(450);
      assert.strictEqual(holder.querySelector('.Lr3l3ZEc').textContent, '78,901');
      assert.strictEqual(holder.querySelector('.urITFwDq').textContent, '555');
    });

    win.close();
  }

  console.log('\n[9] 用户主页：完整获赞量 / 粉丝数替换原显示');
  {
    const SEC = 'MS4wLjABAAAAyEUZRiSXLoeLItvzXLoPjLu32p6M-WBLuThj_DNNJfA';
    const PROFILE_HTML = `<!doctype html><html><body>
    <div data-e2e="user-detail">
      <div data-e2e="user-info">
        <div class="A_gLREDy" data-e2e="user-info-like"><div class="p72EEHtu">获赞</div><div class="xKUM7x_h">2248.9万</div></div>
        <div class="A_gLREDy tfxaETAB" data-e2e="user-info-fans"><div class="p72EEHtu">粉丝</div><div class="xKUM7x_h">130.0万</div></div>
        <div class="A_gLREDy" data-e2e="user-info-follow"><div class="p72EEHtu">关注</div><div class="xKUM7x_h">1514</div></div>
      </div>
    </div></body></html>`;
    const { win, storageListeners } = makeDom(PROFILE_HTML, { url: 'https://www.douyin.com/user/' + SEC });
    const likeEl = win.document.querySelector('[data-e2e="user-info-like"] .xKUM7x_h');
    const fansEl = win.document.querySelector('[data-e2e="user-info-fans"] .xKUM7x_h');
    const followEl = win.document.querySelector('[data-e2e="user-info-follow"] .xKUM7x_h');

    xhrRespond(win, `https://www.douyin.com/aweme/v1/web/user/profile/other/?sec_user_id=${SEC}`, {
      status_code: 0,
      user: {
        sec_uid: SEC,
        nickname: '与墨映像',
        follower_count: 1276902,
        total_favorited: 22489042,
        following_count: 1514,
        aweme_count: 53,
      },
    });
    await sleep(30);

    await test('profile/other 接口 → 获赞 2248.9万 → 22,489,042；粉丝 130.0万 → 1,276,902', async () => {
      assert.strictEqual(likeEl.textContent, '22,489,042');
      assert.strictEqual(fansEl.textContent, '1,276,902');
      assert.strictEqual(likeEl.getAttribute('data-dy-stat-replaced'), '1');
      assert.strictEqual(fansEl.getAttribute('data-dy-stat-replaced'), '1');
      assert.match(likeEl.getAttribute('title'), /实际获赞量：22,489,042/);
      assert.match(fansEl.getAttribute('title'), /实际粉丝数：1,276,902/);
      assert.strictEqual(followEl.textContent, '1514', '关注数不在本次替换范围，不能误改');
    });

    await test('profileLikes=false → 只还原本地获赞，粉丝保持替换', async () => {
      emitStorage(storageListeners, { profileLikes: false });
      assert.strictEqual(likeEl.textContent, '2248.9万');
      assert.strictEqual(likeEl.getAttribute('data-dy-stat-replaced'), null);
      assert.strictEqual(fansEl.textContent, '1,276,902');
      emitStorage(storageListeners, { profileLikes: true });
      assert.strictEqual(likeEl.textContent, '22,489,042');
    });

    await test('profileFans=false → 只还原本地粉丝，获赞保持替换', async () => {
      emitStorage(storageListeners, { profileFans: false });
      assert.strictEqual(fansEl.textContent, '130.0万');
      assert.strictEqual(fansEl.getAttribute('data-dy-stat-replaced'), null);
      assert.strictEqual(likeEl.textContent, '22,489,042');
      emitStorage(storageListeners, { profileFans: true });
      assert.strictEqual(fansEl.textContent, '1,276,902');
    });

    await test('SPA 进入另一个用户主页（无该用户数据）→ 不用上一个用户的数据，还原原显示', async () => {
      win.history.pushState({}, '', '/user/MS4wLjABAAAAOtherUserXXXXXXXXXXXX');
      await sleep(850);
      assert.strictEqual(likeEl.textContent, '2248.9万');
      assert.strictEqual(fansEl.textContent, '130.0万');
    });

    await test('切回原用户主页 → 重新生效', async () => {
      win.history.pushState({}, '', '/user/' + SEC);
      await sleep(850);
      assert.strictEqual(likeEl.textContent, '22,489,042');
      assert.strictEqual(fansEl.textContent, '1,276,902');
    });

    win.close();
  }

  console.log('\n[10] fetch 旁听（部分接口走 fetch 时也能拿到数据）');
  {
    const VID = '7706598533595499819';
    const { win } = makeDom(VIDEO_HTML, { url: 'https://www.douyin.com/video/' + VID });
    const diggEl = win.document.querySelector('[data-e2e="video-player-digg"] .Lr3l3ZEc');
    const collEl = win.document.querySelector('[data-e2e="video-player-collect"] .urITFwDq');
    const url = `https://www.douyin.com/aweme/v1/web/aweme/related/?aweme_id=${VID}`;
    win.__fetchRoutes[url] = JSON.stringify({
      aweme_list: [{ aweme_id: VID, statistics: { digg_count: 28324, collect_count: 9106 } }],
    });
    await win.fetch(url);
    await sleep(60);
    await test('fetch 返回的 aweme_list 同样能触发替换', async () => {
      assert.strictEqual(diggEl.textContent, '28,324');
      assert.strictEqual(collEl.textContent, '9,106');
    });
    win.close();
  }

  console.log('\n[11] 弹窗页：新功能独立开关与状态显示');
  {
    const manifest = JSON.parse(fs.readFileSync(path.join(EXT, 'manifest.json'), 'utf8'));
    const html = fs.readFileSync(path.join(EXT, 'popup/popup.html'), 'utf8')
      .replace('<script src="popup.js"></script>', '');
    const dom = new JSDOM(html, { runScripts: 'outside-only', url: 'chrome-extension://test/popup/popup.html' });
    const win = dom.window;
    const setCalls = [];
    win.chrome = {
      runtime: { getManifest: () => ({ version: manifest.version }) },
      storage: { sync: { get: (d, cb) => cb(d), set: (p) => setCalls.push(p) } },
      tabs: {
        query: async () => [{ id: 1 }],
        sendMessage: async () => ({
          ok: true,
          targets: [],
          stats: null,
          dataTargets: [
            { type: 'videoLike', text: '28,324', orig: '2.8万' },
            { type: 'videoCollect', text: '9,106', orig: '9106' },
          ],
        }),
      },
    };
    win.eval(fs.readFileSync(path.join(EXT, 'popup/popup.js'), 'utf8'));
    await sleep(60);

    await test('四个新功能开关默认开启', async () => {
      for (const id of ['videoLike', 'videoCollect', 'profileLikes', 'profileFans']) {
        const el = win.document.getElementById(id);
        assert.ok(el, '缺少开关 #' + id);
        assert.strictEqual(el.checked, true, id + ' 应默认开启');
      }
    });

    await test('切换 videoLike 开关只写入对应键（独立开关）', async () => {
      const el = win.document.getElementById('videoLike');
      el.checked = false;
      el.dispatchEvent(new win.Event('change', { bubbles: true }));
      assert.deepStrictEqual(JSON.parse(JSON.stringify(setCalls[setCalls.length - 1])), { videoLike: false });
      assert.strictEqual(win.document.getElementById('videoCollect').checked, true);
      assert.strictEqual(win.document.getElementById('profileLikes').checked, true);
    });

    await test('状态栏显示当前页面已生效的视频数据', async () => {
      const t = win.document.getElementById('statusText').textContent;
      assert.match(t, /点赞 28,324/);
      assert.match(t, /收藏 9,106/);
    });
    win.close();
  }

  // -------------------------------------------------------------------------
  // v1.0.4 修复：搜索页视频适配（搜索结果卡片 + 搜索弹窗播放器）
  // -------------------------------------------------------------------------

  console.log('\n[12] 搜索结果卡片：点赞数替换为实际点赞数');
  {
    const CARD_A = '7123456789012345678';
    const CARD_B = '7199999999999999999';
    const SEARCH_HTML = `<!doctype html><html><body>
    <div data-e2e="scroll-list">
      <li data-e2e="scroll-item">
        <a href="/video/${CARD_A}?from=search&extra=abc">
          <div class="cs-image-info-bar cs-image-info-bar-wrapper abs-bottom w-full">
            <div class="cs-image-info-bar-duration">01:12</div>
            <div class="cs-image-info-bar-like-count flex items-center"><svg></svg><span>2.8万</span></div>
          </div>
          <div class="card-title">搜索测试视频 A</div>
        </a>
      </li>
      <li data-e2e="scroll-item">
        <a href="/video/${CARD_B}?from=search">
          <div class="cs-image-info-bar cs-image-info-bar-wrapper abs-bottom w-full">
            <div class="cs-image-info-bar-like-count flex items-center"><svg></svg><span>1.2万</span></div>
          </div>
          <div class="card-title">未知数据卡片 B</div>
        </a>
      </li>
    </div></body></html>`;
    const { win, storageListeners } = makeDom(SEARCH_HTML, { url: 'https://www.douyin.com/search/%E6%B5%8B%E8%AF%95?type=video' });
    const likeA = win.document.querySelector(`a[href*="${CARD_A}"] .cs-image-info-bar-like-count span`);
    const likeB = win.document.querySelector(`a[href*="${CARD_B}"] .cs-image-info-bar-like-count span`);
    const searchApi = 'https://www.douyin.com/aweme/v1/web/search/item/?device_platform=webapp&search_channel=aweme_video_web&keyword=test';

    await test('未收到接口数据时卡片保留原显示', async () => {
      assert.strictEqual(likeA.textContent, '2.8万');
      assert.strictEqual(likeA.getAttribute('data-dy-stat-replaced'), null);
    });

    xhrRespond(win, searchApi, {
      status_code: 0,
      data: [
        { type: 1, aweme_info: { aweme_id: CARD_A, statistics: { digg_count: 28324, collect_count: 9106 } } },
      ],
    });
    await sleep(40);

    await test('search/item 接口 → 卡片 A 点赞 “2.8万” 替换为 28,324，未命中数据的卡片 B 保持不变', async () => {
      assert.strictEqual(likeA.textContent, '28,324');
      assert.strictEqual(likeA.getAttribute('data-dy-stat-replaced'), '1');
      assert.match(likeA.getAttribute('title'), /实际点赞数：28,324/);
      assert.match(likeA.getAttribute('title'), /抖音原显示：2\.8万/);
      assert.strictEqual(likeB.textContent, '1.2万');
      assert.strictEqual(likeB.getAttribute('data-dy-stat-replaced'), null);
    });

    await test('关闭 videoLike 开关 → 卡片还原为 “2.8万”', async () => {
      emitStorage(storageListeners, { videoLike: false });
      assert.strictEqual(likeA.textContent, '2.8万');
      assert.strictEqual(likeA.getAttribute('data-dy-stat-replaced'), null);
      emitStorage(storageListeners, { videoLike: true });
      assert.strictEqual(likeA.textContent, '28,324');
    });

    await test('搜索结果里新插入的卡片（数据已缓存）也会自动替换', async () => {
      const li = win.document.createElement('li');
      li.innerHTML =
        `<a href="/video/${CARD_A}?from=search"><div class="cs-image-info-bar-like-count"><svg></svg><span>2.9万</span></div></a>`;
      win.document.querySelector('[data-e2e="scroll-list"]').appendChild(li);
      await sleep(450);
      assert.strictEqual(li.querySelector('span').textContent, '28,324');
    });

    win.close();
  }

  console.log('\n[13] 搜索弹窗播放器：按 data-e2e-aweme-id 关联，点赞/收藏原位替换');
  {
    const VID = '7123456789012345678';
    const MODAL_HTML = `<!doctype html><html><body>
    <div class="search-modal-shell">
      <div class="modal-player-wrapper">
        <div class="action-bar">
          <div class="wn9Oh5bX" data-e2e-state="video-player-no-digged" data-e2e="video-player-digg">
            <div class="nugcmtg3"><span role="img" class="semi-icon"><svg></svg></span></div>
            <div class="Lr3l3ZEc">2.8万</div>
          </div>
          <div class="EThJy8ra" data-e2e="video-player-collect">
            <div class="gBYrMC0K"><span role="img" class="semi-icon"><svg></svg></span></div>
            <div class="urITFwDq">9106</div>
          </div>
        </div>
      </div>
      <div class="info-area">
        <div data-e2e="video-info" data-e2e-aweme-id="${VID}">
          <div data-e2e="feed-video-nickname">搜索测试作者</div>
          <div data-e2e="video-desc">搜索弹窗里的视频</div>
        </div>
      </div>
    </div></body></html>`;
    // 注意：URL 里没有 modal_id，DOM 上也没有 data-e2e-vid / video_<id>，只能靠 data-e2e-aweme-id 关联
    const { win } = makeDom(MODAL_HTML, { url: 'https://www.douyin.com/search/%E6%B5%8B%E8%AF%95?type=video' });
    const diggEl = win.document.querySelector('[data-e2e="video-player-digg"] .Lr3l3ZEc');
    const collEl = win.document.querySelector('[data-e2e="video-player-collect"] .urITFwDq');

    xhrRespond(win, 'https://www.douyin.com/aweme/v1/web/search/item/?device_platform=webapp&keyword=test', {
      status_code: 0,
      data: [
        { type: 1, aweme_info: { aweme_id: VID, statistics: { digg_count: 28324, collect_count: 9106 } } },
      ],
    });
    await sleep(40);

    await test('搜索弹窗：通过 data-e2e-aweme-id 关联 → 点赞 28,324、收藏 9,106', async () => {
      assert.strictEqual(diggEl.textContent, '28,324');
      assert.strictEqual(collEl.textContent, '9,106');
      assert.strictEqual(diggEl.getAttribute('data-dy-stat-replaced'), '1');
      assert.strictEqual(collEl.getAttribute('data-dy-stat-replaced'), '1');
    });
    win.close();
  }

  console.log('\n[14] 搜索前端驼峰数据 / 多段响应兼容');
  {
    const VID = '7706598533595499819';
    const { win } = makeDom(VIDEO_HTML, { url: 'https://www.douyin.com/video/' + VID });
    const diggEl = win.document.querySelector('[data-e2e="video-player-digg"] .Lr3l3ZEc');
    const collEl = win.document.querySelector('[data-e2e="video-player-collect"] .urITFwDq');
    // 两段 JSON 拼接（流式响应常见格式），且使用 camelCase 的 stats
    const text = JSON.stringify({ data: [{ awemeId: VID, stats: { diggCount: 43210, collectCount: 888 } }] }) +
      '\n' + JSON.stringify({ data: [{ awemeId: '7000000000000000001', stats: { diggCount: 1, collectCount: 2 } }] });
    win.__fetchRoutes['https://www.douyin.com/aweme/v1/web/general/search/stream/?keyword=test'] = text;
    await win.fetch('https://www.douyin.com/aweme/v1/web/general/search/stream/?keyword=test');
    await sleep(60);
    await test('多段 JSON + stats.diggCount/collectCount → 点赞 43,210、收藏 888', async () => {
      assert.strictEqual(diggEl.textContent, '43,210');
      assert.strictEqual(collEl.textContent, '888');
    });
    win.close();
  }

  // -------------------------------------------------------------------------
  // v1.0.5：下载当前视频（MP4 最高画质）与音频（MP3）
  // -------------------------------------------------------------------------

  console.log('\n[15] 视频/音频解析：挑选最高画质 MP4 与音频地址');
  {
    const VID = '7706598533595499819';
    const DETAIL_URL = `https://www.douyin.com/aweme/v1/web/aweme/detail/?aweme_id=${VID}`;
    const LOW = 'https://v3-web.douyinvod.com/low-720.mp4?a=1';
    const HIGH_H264 = 'https://v3-web.douyinvod.com/high-1080-h264.mp4?a=1';
    const HIGH_H265 = 'https://v3-web.douyinvod.com/high-1080-h265.mp4?a=1';
    const AUDIO_MP3 = 'https://sf3-cdn-tos.douyinstatic.com/obj/ies-music/test-bgm.mp3';
    const { win, runtimeListeners } = makeDom(VIDEO_HTML, { url: 'https://www.douyin.com/video/' + VID });

    xhrRespond(win, DETAIL_URL, {
      status_code: 0,
      aweme_detail: {
        aweme_id: VID,
        desc: '测试视频标题/带*特殊字符?',
        author: { nickname: '测试作者' },
        video: {
          duration: 15000,
          width: 1080,
          height: 1920,
          play_addr: { url_list: ['https://www.douyin.com/aweme/v1/play/?video_id=plain&ratio=720p'] },
          bit_rate: [
            {
              gear_name: 'adapt_720_0', bit_rate: 1500000, is_h265: 0,
              play_addr: { url_list: [LOW], width: 720, height: 1280, data_size: 2500000 },
            },
            {
              gear_name: 'adapt_1080_0', bit_rate: 4500000, is_h265: 0,
              play_addr: { url_list: [HIGH_H264], width: 1080, height: 1920, data_size: 8500000 },
            },
            {
              gear_name: 'adapt_1080_1', bit_rate: 3800000, is_h265: 1,
              play_addr: { url_list: [HIGH_H265], width: 1080, height: 1920, data_size: 7200000 },
            },
          ],
        },
        music: {
          title: '测试背景音乐',
          author: '测试歌手',
          play_url: { uri: AUDIO_MP3, url_list: [AUDIO_MP3], mime_type: 'audio/mpeg' },
        },
      },
    });
    await sleep(40);

    let statusResp = null;
    runtimeListeners[0]({ type: 'DY_LIVE_ONLINE_STATUS' }, {}, (r) => { statusResp = r; });
    let videoResp = null;
    runtimeListeners[0]({ type: 'DY_DOWNLOAD_CURRENT', kind: 'video' }, {}, (r) => { videoResp = r; });
    let audioResp = null;
    runtimeListeners[0]({ type: 'DY_DOWNLOAD_CURRENT', kind: 'audio' }, {}, (r) => { audioResp = r; });

    await test('状态接口返回当前视频媒体摘要（最高画质 1080P H.264 H.264 4.5Mbps，含 MP3）', async () => {
      assert.ok(statusResp && statusResp.media);
      assert.strictEqual(statusResp.media.id, VID);
      assert.strictEqual(statusResp.media.hasVideo, true);
      assert.strictEqual(statusResp.media.hasAudio, true);
      assert.match(statusResp.media.quality, /1080P/);
      assert.match(statusResp.media.quality, /H\.264/);
      assert.match(statusResp.media.quality, /4\.5 Mbps/);
      assert.strictEqual(statusResp.media.audioNeedsConvert, false);
    });

    await test('视频下载：选择分辨率最高+码率最高的 1080P H.264 MP4，文件名已清洗特殊字符', async () => {
      assert.ok(videoResp && videoResp.ok, JSON.stringify(videoResp));
      assert.strictEqual(videoResp.mode, 'direct');
      assert.strictEqual(videoResp.urls[0], HIGH_H264, '首选应为 1080P 4.5Mbps H.264');
      assert.ok(videoResp.urls.includes(LOW) || videoResp.urls.includes(HIGH_H265), '其他地址作为备用');
      assert.ok(/\.mp4$/.test(videoResp.filename));
      assert.ok(videoResp.filename.startsWith('抖音小助手/'));
      assert.match(videoResp.filename, /_1080P\.mp4$/);
      assert.ok(!/[\\/:*?"<>|]/.test(videoResp.filename.replace(/^抖音小助手\//, '')), '文件名不能有非法字符');
    });

    await test('音频下载：识别 MP3 源并直接下载为 .mp3', async () => {
      assert.ok(audioResp && audioResp.ok, JSON.stringify(audioResp));
      assert.strictEqual(audioResp.mode, 'direct');
      assert.strictEqual(audioResp.urls[0], AUDIO_MP3);
      assert.ok(/\.mp3$/.test(audioResp.filename));
    });
    win.close();
  }

  console.log('\n[16] 非 MP3 音频源：标记为需转码为 MP3；无 bit_rate 时回退 play_addr');
  {
    const VID = '7706598533595499819';
    const { win, runtimeListeners } = makeDom(VIDEO_HTML, { url: 'https://www.douyin.com/video/' + VID });
    const M4A = 'https://sf3-cdn-tos.douyinstatic.com/obj/ies-music/test-bgm.m4a';
    const PLAIN = 'https://www.douyin.com/aweme/v1/play/?video_id=plain&ratio=1080p';
    xhrRespond(win, `https://www.douyin.com/aweme/v1/web/aweme/detail/?aweme_id=${VID}`, {
      aweme_detail: {
        aweme_id: VID,
        desc: '纯 fallback 视频',
        video: { play_addr: { url_list: [PLAIN] } },
        music: { play_url: { url_list: [M4A], mime_type: 'audio/mp4' } },
      },
    });
    await sleep(40);
    let videoResp = null;
    runtimeListeners[0]({ type: 'DY_DOWNLOAD_CURRENT', kind: 'video' }, {}, (r) => { videoResp = r; });
    let audioResp = null;
    runtimeListeners[0]({ type: 'DY_DOWNLOAD_CURRENT', kind: 'audio' }, {}, (r) => { audioResp = r; });
    await test('无 bit_rate 时回退视频 play_addr，并输出 .mp4', async () => {
      assert.ok(videoResp && videoResp.ok);
      assert.strictEqual(videoResp.urls[0], PLAIN);
      assert.ok(/\.mp4$/.test(videoResp.filename));
    });
    await test('m4a 音频源标记 mode=convert 并给出 .mp3 文件名（由弹窗转码）', async () => {
      assert.ok(audioResp && audioResp.ok, JSON.stringify(audioResp));
      assert.strictEqual(audioResp.mode, 'convert');
      assert.strictEqual(audioResp.sourceUrl, M4A);
      assert.ok(/\.mp3$/.test(audioResp.filename));
      assert.ok(audioResp.urls.length >= 1);
    });
    win.close();
  }

  console.log('\n[17] 弹窗下载 UI 与后台下载消息');
  {
    const manifest = JSON.parse(fs.readFileSync(path.join(EXT, 'manifest.json'), 'utf8'));
    assert.ok(manifest.permissions.includes('downloads'), 'manifest 应包含 downloads 权限');
    assert.ok(manifest.background && manifest.background.service_worker === 'src/background.js');
    assert.ok(fs.existsSync(path.join(EXT, 'rules/media_referer.json')));

    const html = fs.readFileSync(path.join(EXT, 'popup/popup.html'), 'utf8')
      .replace(/<script src="[^"]*"><\/script>/g, '');
    const dom = new JSDOM(html, { runScripts: 'outside-only', url: 'chrome-extension://test/popup/popup.html' });
    const win = dom.window;
    const bgMessages = [];
    const mediaPayload = {
      id: '7706598533595499819',
      title: '测试视频标题',
      author: '测试作者',
      hasMedia: true,
      hasVideo: true,
      hasAudio: true,
      quality: '1080P · H.264 · 4.5 Mbps',
      audioNeedsConvert: false,
      audioTitle: '测试背景音乐',
    };
    win.chrome = {
      runtime: {
        getManifest: () => ({ version: manifest.version }),
        sendMessage: async (msg) => { bgMessages.push(msg); return { ok: true, downloadId: 7 }; },
      },
      storage: { sync: { get: (d, cb) => cb(d), set: () => {} }, onChanged: { addListener: () => {} } },
      tabs: {
        query: async () => [{ id: 1 }],
        sendMessage: async (tabId, msg) => {
          if (msg.type === 'DY_DOWNLOAD_CURRENT') {
            return {
              ok: true, kind: msg.kind, mode: 'direct', id: '7706598533595499819',
              urls: ['https://v3-web.douyinvod.com/a.mp4'],
              filename: '抖音小助手/测试视频_7706598533595499819_1080P.mp4',
            };
          }
          return { ok: true, targets: [], stats: {}, dataTargets: [], media: mediaPayload };
        },
      },
    };
    win.eval(fs.readFileSync(path.join(EXT, 'popup/popup.js'), 'utf8'));
    await sleep(60);

    await test('弹窗显示当前视频画质，并启用 MP4 / MP3 下载按钮', async () => {
      assert.strictEqual(win.document.querySelector('#dlQuality').textContent, '1080P · H.264 · 4.5 Mbps');
      assert.strictEqual(win.document.querySelector('#btnDownloadVideo').disabled, false);
      assert.strictEqual(win.document.querySelector('#btnDownloadAudio').disabled, false);
    });

    await test('点击「下载视频 MP4」→ 向后台发送 DY_START_DOWNLOAD 消息并提示已开始下载', async () => {
      win.document.querySelector('#btnDownloadVideo').click();
      await sleep(80);
      const m = bgMessages.find((x) => x.type === 'DY_START_DOWNLOAD');
      assert.ok(m, '应发送后台下载消息');
      assert.strictEqual(m.payload.filename.endsWith('_1080P.mp4'), true);
      assert.match(win.document.querySelector('#dlMsg').textContent, /已开始下载/);
    });
    win.close();
  }

  console.log('\n[18] 后台下载：chrome.downloads 调用与失败切换备用地址');
  {
    const vm = require('vm');
    const code = fs.readFileSync(path.join(EXT, 'src/background.js'), 'utf8');
    let onMessage = null;
    let onChanged = null;
    const calls = [];
    let nextId = 10;
    const context = {
      console,
      setTimeout,
      clearTimeout,
      chrome: {
        action: { setBadgeText: () => {}, setBadgeBackgroundColor: () => {} },
        runtime: { onMessage: { addListener: (fn) => { onMessage = fn; } } },
        downloads: {
          download: (opts, cb) => {
            calls.push(opts);
            const id = nextId++;
            if (cb) cb(id);
            return Promise.resolve(id);
          },
          onChanged: { addListener: (fn) => { onChanged = fn; } },
        },
      },
    };
    vm.runInNewContext(code, context);
    const reply = await new Promise((resolve) => {
      onMessage({ type: 'DY_START_DOWNLOAD', payload: { ok: true, kind: 'video', filename: '抖音小助手/a.mp4', urls: ['https://a/1.mp4', 'https://b/2.mp4'] } }, {}, resolve);
    });
    await sleep(20);
    await test('后台收到消息后调用 chrome.downloads.download 下载第一个地址', async () => {
      assert.ok(reply && reply.ok);
      assert.strictEqual(calls.length, 1);
      assert.strictEqual(calls[0].url, 'https://a/1.mp4');
      assert.strictEqual(calls[0].filename, '抖音小助手/a.mp4');
      assert.strictEqual(calls[0].conflictAction, 'uniquify');
    });
    await test('下载中断时自动切换下一个备用地址重试', async () => {
      onChanged({ id: reply.downloadId, state: { current: 'interrupted' } });
      await sleep(30);
      assert.strictEqual(calls.length, 2);
      assert.strictEqual(calls[1].url, 'https://b/2.mp4');
    });
  }

  console.log('\n[19] 后台下载兜底：所有直链失败后改用 Offscreen 带 Referer 拉取');
  {
    const vm = require('vm');
    const code = fs.readFileSync(path.join(EXT, 'src/background.js'), 'utf8');
    let onMessage = null;
    let onChanged = null;
    const calls = [];
    const offscreenMsgs = [];
    let nextId = 20;
    const context = {
      console,
      setTimeout,
      clearTimeout,
      chrome: {
        action: { setBadgeText: () => {}, setBadgeBackgroundColor: () => {} },
        runtime: {
          onMessage: { addListener: (fn) => { onMessage = fn; } },
          getContexts: async () => [],
          sendMessage: async (msg) => { offscreenMsgs.push(msg); return { ok: true }; },
        },
        offscreen: { createDocument: async () => {} },
        downloads: {
          download: (opts) => { calls.push(opts); return Promise.resolve(nextId++); },
          onChanged: { addListener: (fn) => { onChanged = fn; } },
        },
      },
    };
    vm.runInNewContext(code, context);
    const reply = await new Promise((resolve) => {
      onMessage({ type: 'DY_START_DOWNLOAD', payload: { ok: true, kind: 'audio', filename: '抖音小助手/a.mp3', urls: ['https://a/1.mp3'] } }, {}, resolve);
    });
    await sleep(20);
    onChanged({ id: reply.downloadId, state: { current: 'interrupted' } });
    await sleep(50);
    await test('唯一地址直链失败 → 自动调用 Offscreen 拉取（携带全部候选地址与文件名）', async () => {
      assert.strictEqual(calls.length, 1, '不应再重复直链下载');
      const m = offscreenMsgs.find((x) => x.type === 'DY_OFFSCREEN_FETCH');
      assert.ok(m, '应发送 DY_OFFSCREEN_FETCH');
      assert.deepStrictEqual(Array.from(m.urls), ['https://a/1.mp3']);
      assert.strictEqual(m.filename, '抖音小助手/a.mp3');
    });
  }

  const failed = results.filter(([s]) => s === 'FAIL').length;
  console.log(`\n====== 测试完成：${results.length - failed} 通过 / ${failed} 失败 ======`);
  process.exit(failed ? 1 : 0);
})();