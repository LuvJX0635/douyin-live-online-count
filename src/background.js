/* 抖音小助手 · 后台 Service Worker：处理视频/音频下载（chrome.downloads） */
'use strict';

const pending = new Map(); // downloadId -> { urls, index, filename, kind }

function setBadge(text, color) {
  try {
    chrome.action.setBadgeText({ text: text || '' });
    if (color) chrome.action.setBadgeBackgroundColor({ color });
  } catch (_) {
    /* ignore */
  }
}

async function fallbackViaOffscreen(job) {
  try {
    let contexts = [];
    try {
      if (chrome.runtime.getContexts) {
        contexts = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
      }
    } catch (_) {
      contexts = [];
    }
    if (!contexts || !contexts.length) {
      if (!chrome.offscreen || !chrome.offscreen.createDocument) {
        setBadge('!', '#d92d20');
        return false;
      }
      await chrome.offscreen.createDocument({
        url: 'offscreen.html',
        reasons: ['BLOBS'],
        justification: '带抖音页面 Referer 拉取视频/音频并交给浏览器下载保存',
      });
    }
    const res = await chrome.runtime.sendMessage({
      type: 'DY_OFFSCREEN_FETCH',
      urls: job.urls,
      filename: job.filename,
      kind: job.kind,
    });
    if (res && res.ok) {
      setBadge('✓', '#12b76a');
      setTimeout(() => {
        if (!pending.size) setBadge('', '');
      }, 4000);
      return true;
    }
  } catch (_) {
    /* ignore */
  }
  setBadge('!', '#d92d20');
  return false;
}

async function beginDownload(payload) {
  if (!payload || !payload.ok || !Array.isArray(payload.urls) || !payload.urls.length) {
    return { ok: false, error: '没有可用的下载地址。' };
  }
  const urls = payload.urls.filter((u) => typeof u === 'string' && /^https?:\/\//i.test(u));
  if (!urls.length) return { ok: false, error: '下载地址无效。' };
  setBadge('↓', '#fe2c55');
  const id = await chrome.downloads.download({
    url: urls[0],
    filename: payload.filename || undefined,
    conflictAction: 'uniquify',
    saveAs: false,
  });
  pending.set(id, { urls, index: 0, filename: payload.filename || '', kind: payload.kind || '' });
  return { ok: true, downloadId: id };
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.type !== 'DY_START_DOWNLOAD') return;
  beginDownload(msg.payload)
    .then((res) => sendResponse(res))
    .catch((err) => {
      setBadge('!', '#d92d20');
      sendResponse({ ok: false, error: '开始下载失败：' + ((err && err.message) || String(err)) });
    });
  return true;
});

if (chrome.downloads && chrome.downloads.onChanged) {
  chrome.downloads.onChanged.addListener(async (delta) => {
    if (!delta || delta.id == null) return;
    const job = pending.get(delta.id);
    if (!job) {
      if (delta.state && delta.state.current === 'complete') setBadge('', '');
      return;
    }
    if (delta.state && delta.state.current === 'complete') {
      pending.delete(delta.id);
      setBadge('✓', '#12b76a');
      setTimeout(() => {
        if (!pending.size) setBadge('', '');
      }, 4000);
      return;
    }
    if (delta.state && delta.state.current === 'interrupted') {
      pending.delete(delta.id);
      const nextIdx = job.index + 1;
      if (nextIdx < job.urls.length) {
        try {
          const nextId = await chrome.downloads.download({
            url: job.urls[nextIdx],
            filename: job.filename || undefined,
            conflictAction: 'uniquify',
            saveAs: false,
          });
          pending.set(nextId, { urls: job.urls, index: nextIdx, filename: job.filename, kind: job.kind });
          return;
        } catch (_) {
          /* fall through to offscreen fallback */
        }
      }
      // 直接下载失败（通常是 CDN 校验 Referer）：改用 Offscreen 文档带抖音 Referer 拉取后再保存
      await fallbackViaOffscreen(job);
    }
  });
}
