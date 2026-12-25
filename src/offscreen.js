/* 抖音小助手 · Offscreen 文档：带页面 Referer 拉取媒体并交给 chrome.downloads 保存 */
'use strict';

const aliveBlobUrls = new Map(); // blobUrl -> timer

function scheduleRevoke(url, ms) {
  const old = aliveBlobUrls.get(url);
  if (old) clearTimeout(old);
  const t = setTimeout(() => {
    aliveBlobUrls.delete(url);
    try { URL.revokeObjectURL(url); } catch (_) { /* ignore */ }
  }, ms || 180000);
  aliveBlobUrls.set(url, t);
}

async function handleFetch(msg) {
  const urls = Array.isArray(msg.urls) ? msg.urls : [];
  if (!urls.length) return { ok: false, error: '没有可用的下载地址。' };
  let lastErr = '下载失败';
  for (const url of urls) {
    try {
      const resp = await fetch(url, { credentials: 'omit' });
      if (!resp.ok) {
        lastErr = 'HTTP ' + resp.status;
        continue;
      }
      const blob = await resp.blob();
      if (!blob || blob.size < 64) {
        lastErr = '返回内容为空或过小';
        continue;
      }
      const blobUrl = URL.createObjectURL(blob);
      scheduleRevoke(blobUrl, 180000);
      const filename = msg.filename || '抖音小助手下载.bin';
      let downloadId = null;
      try {
        if (chrome.downloads && typeof chrome.downloads.download === 'function') {
          downloadId = await chrome.downloads.download({
            url: blobUrl,
            filename,
            conflictAction: 'uniquify',
            saveAs: false,
          });
        }
      } catch (_) {
        downloadId = null;
      }
      if (downloadId == null) {
        const a = document.createElement('a');
        a.href = blobUrl;
        a.download = String(filename).split('/').pop() || '抖音小助手下载.bin';
        document.body.appendChild(a);
        a.click();
        a.remove();
      }
      // 保持 Blob URL 存活够久，确保下载读取完成
      scheduleRevoke(blobUrl, 300000);
      return { ok: true, via: 'offscreen', size: blob.size };
    } catch (err) {
      lastErr = (err && err.message) || String(err);
    }
  }
  return { ok: false, error: lastErr };
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.type !== 'DY_OFFSCREEN_FETCH') return;
  handleFetch(msg)
    .then((r) => sendResponse(r))
    .catch((err) => sendResponse({ ok: false, error: (err && err.message) || String(err) }));
  return true;
});
