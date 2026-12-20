/* 抖音直播实时在线人数扩展 —— 自动化测试（jsdom + 合成的直播推送帧） */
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

function makeDom(html) {
  const dom = new JSDOM(html, {
    url: 'https://live.douyin.com/923724221556',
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

  const failed = results.filter(([s]) => s === 'FAIL').length;
  console.log(`\n====== 测试完成：${results.length - failed} 通过 / ${failed} 失败 ======`);
  process.exit(failed ? 1 : 0);
})();