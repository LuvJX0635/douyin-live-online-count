/* 弹窗逻辑：读写 chrome.storage.sync 里的设置，并展示当前标签页状态 */
(() => {
  'use strict';

  const DEFAULTS = {
    enabled: true,
    format: 'exact',
    videoLike: true,
    videoCollect: true,
    profileLikes: true,
    profileFans: true,
  };
  const SWITCH_KEYS = ['enabled', 'videoLike', 'videoCollect', 'profileLikes', 'profileFans'];
  const DATA_NAMES = {
    videoLike: '点赞',
    videoCollect: '收藏',
    profileLikes: '获赞',
    profileFans: '粉丝',
  };
  const $ = (sel) => document.querySelector(sel);

  let settings = Object.assign({}, DEFAULTS);

  function render() {
    SWITCH_KEYS.forEach((k) => {
      const el = document.getElementById(k);
      if (el) el.checked = !!settings[k];
    });
    document.querySelectorAll('.seg-item').forEach((btn) => {
      const on = btn.dataset.format === settings.format;
      btn.classList.toggle('active', on);
      btn.setAttribute('aria-checked', on ? 'true' : 'false');
    });
    document.body.classList.toggle('disabled', !settings.enabled);
  }

  function save(patch) {
    Object.assign(settings, patch);
    try {
      chrome.storage.sync.set(patch);
    } catch (_) {
      /* ignore */
    }
    render();
  }

  try {
    chrome.storage.sync.get(DEFAULTS, (v) => {
      settings = Object.assign({}, DEFAULTS, v || {});
      render();
    });
  } catch (_) {
    render();
  }

  SWITCH_KEYS.forEach((k) => {
    const el = document.getElementById(k);
    if (!el) return;
    el.addEventListener('change', (e) => {
      const patch = {};
      patch[k] = !!e.target.checked;
      save(patch);
    });
  });

  document.querySelectorAll('.seg-item').forEach((btn) => {
    btn.addEventListener('click', () => {
      save({ format: btn.dataset.format });
    });
  });

  // ---- 当前标签页状态 ----
  const statusBox = $('#statusBox');
  const statusText = $('#statusText');

  function setStatus(kind, text) {
    statusBox.classList.remove('ok', 'warn');
    if (kind) statusBox.classList.add(kind);
    statusText.textContent = text;
  }

  function fmt(n) {
    try {
      return new Intl.NumberFormat('en-US').format(n);
    } catch (_) {
      return String(n);
    }
  }

  // ---- 下载当前视频 / 音频 ----
  const dlQuality = $('#dlQuality');
  const dlInfo = $('#dlInfo');
  const dlMsg = $('#dlMsg');
  const btnDownloadVideo = $('#btnDownloadVideo');
  const btnDownloadAudio = $('#btnDownloadAudio');
  let currentMedia = null;

  function setDlMsg(kind, text) {
    if (!dlMsg) return;
    dlMsg.classList.remove('ok', 'err', 'warn');
    if (kind) dlMsg.classList.add(kind);
    dlMsg.textContent = text || '';
  }

  function renderMedia(media) {
    currentMedia = media || null;
    const m = media || {};
    const hasId = !!m.id;
    if (dlQuality) {
      if (m.hasVideo && m.quality) dlQuality.textContent = m.quality;
      else if (hasId) dlQuality.textContent = '未解析到视频流';
      else dlQuality.textContent = '未检测到视频';
    }
    if (dlInfo) {
      if (!hasId) {
        dlInfo.textContent = '请先打开一个视频（播放页、搜索弹窗或推荐流）后再试。';
      } else {
        const title = (m.title || '').trim();
        const author = (m.author || '').trim();
        const bits = [];
        if (author) bits.push('@' + author);
        if (title) bits.push(title.length > 48 ? title.slice(0, 48) + '…' : title);
        const line1 = bits.length ? bits.join(' · ') : '视频 ID：' + m.id;
        const line2 = '视频：' + (m.hasVideo ? 'MP4 最高画质 ' + (m.quality || '') : '未解析到') +
          ' ｜ 音频：' + (m.hasAudio ? (m.audioNeedsConvert ? 'MP3（需转码）' : 'MP3') : '未解析到');
        dlInfo.textContent = line1 + '\n' + line2;
        dlInfo.style.whiteSpace = 'pre-line';
      }
    }
    if (btnDownloadVideo) btnDownloadVideo.disabled = !(hasId && m.hasVideo);
    if (btnDownloadAudio) btnDownloadAudio.disabled = !(hasId && m.hasAudio);
  }

  function blobDownload(filename, blob) {
    const shortName = String(filename || 'audio.mp3').split('/').pop();
    const url = URL.createObjectURL(blob);
    try {
      if (chrome.downloads && typeof chrome.downloads.download === 'function') {
        chrome.downloads.download({ url, filename: '抖音小助手/' + shortName, conflictAction: 'uniquify', saveAs: false }, () => {
          setTimeout(() => URL.revokeObjectURL(url), 120000);
        });
        return;
      }
    } catch (_) {
      /* fallback below */
    }
    const a = document.createElement('a');
    a.href = url;
    a.download = shortName;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 120000);
  }

  function encodeMp3Chunks(audioBuffer) {
    const lame = typeof lamejs !== 'undefined' ? lamejs : (window.lamejs || null);
    if (!lame || !lame.Mp3Encoder) throw new Error('MP3 编码器未加载');
    const channels = Math.min(2, audioBuffer.numberOfChannels || 1);
    const sampleRate = audioBuffer.sampleRate;
    const encoder = new lame.Mp3Encoder(channels, sampleRate, 192);
    const left = audioBuffer.getChannelData(0);
    const right = channels > 1 ? audioBuffer.getChannelData(1) : null;
    const total = left.length;
    const block = 1152;
    const chunks = [];
    const toInt16 = (src, start, len) => {
      const out = new Int16Array(len);
      for (let i = 0; i < len; i++) {
        let s = src[start + i];
        if (s > 1) s = 1;
        else if (s < -1) s = -1;
        out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
      }
      return out;
    };
    return (async () => {
      let percent = 0;
      for (let i = 0; i < total; i += block) {
        const len = Math.min(block, total - i);
        const l = toInt16(left, i, len);
        const r = right ? toInt16(right, i, len) : undefined;
        const encoded = channels > 1 ? encoder.encodeBuffer(l, r) : encoder.encodeBuffer(l);
        if (encoded && encoded.length) chunks.push(new Int8Array(encoded));
        if (i % (block * 200) === 0) {
          const p = Math.min(99, Math.round((i / total) * 100));
          if (p !== percent) {
            percent = p;
            setDlMsg('', `正在转码为 MP3（${percent}%），请保持弹窗打开…`);
            await sleep(0);
          }
        }
      }
      const end = encoder.flush();
      if (end && end.length) chunks.push(new Int8Array(end));
      return chunks;
    })();
  }

  function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
  }

  async function transcodeAndDownload(payload) {
    setDlMsg('', '正在下载音频源并解码，请保持弹窗打开…');
    const resp = await fetch(payload.sourceUrl);
    if (!resp.ok) throw new Error('音频源下载失败（HTTP ' + resp.status + '）');
    const ab = await resp.arrayBuffer();
    let ctx;
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      try {
        ctx = new AC({ sampleRate: 44100 });
      } catch (_) {
        ctx = new AC();
      }
      const audioBuf = await ctx.decodeAudioData(ab.slice(0));
      const chunks = await encodeMp3Chunks(audioBuf);
      const blob = new Blob(chunks, { type: 'audio/mpeg' });
      blobDownload(payload.filename, blob);
      setDlMsg('ok', '已开始下载 MP3：' + String(payload.filename || '').split('/').pop());
    } finally {
      try {
        if (ctx && ctx.close) await ctx.close();
      } catch (_) {
        /* ignore */
      }
    }
  }

  async function downloadCurrent(kind) {
    const btn = kind === 'video' ? btnDownloadVideo : btnDownloadAudio;
    const origLabel = btn ? btn.textContent : '';
    setDlMsg('', kind === 'video' ? '正在准备视频下载…' : '正在准备音频下载…');
    if (btn) btn.disabled = true;
    try {
      const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
      const tab = tabs && tabs[0];
      if (!tab || tab.id == null) throw new Error('未找到当前标签页');
      const res = await chrome.tabs.sendMessage(tab.id, { type: 'DY_DOWNLOAD_CURRENT', kind });
      if (!res || !res.ok) throw new Error((res && res.error) || '解析下载地址失败');
      if (res.mode === 'convert') {
        await transcodeAndDownload(res);
        return;
      }
      let started = null;
      try {
        started = await chrome.runtime.sendMessage({ type: 'DY_START_DOWNLOAD', payload: res });
      } catch (err) {
        throw new Error('后台下载服务未响应，请重新加载扩展后再试');
      }
      if (!started || !started.ok) throw new Error((started && started.error) || '开始下载失败');
      const name = String(res.filename || '').split('/').pop();
      setDlMsg('ok', '已开始下载：' + name + '（可在浏览器下载列表查看进度）');
    } catch (err) {
      setDlMsg('err', (err && err.message) || '下载失败');
    } finally {
      if (btn) {
        btn.textContent = origLabel;
        // 重新读取状态以恢复按钮可用性
        refreshMediaStatus();
      }
    }
  }

  if (btnDownloadVideo) btnDownloadVideo.addEventListener('click', () => downloadCurrent('video'));
  if (btnDownloadAudio) btnDownloadAudio.addEventListener('click', () => downloadCurrent('audio'));

  async function refreshMediaStatus() {
    try {
      const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
      const tab = tabs && tabs[0];
      if (!tab || tab.id == null) return;
      const res = await chrome.tabs.sendMessage(tab.id, { type: 'DY_LIVE_ONLINE_STATUS' });
      if (res && res.ok) {
        renderMedia(res.media);
        const busy = btnDownloadVideo && btnDownloadVideo.disabled && btnDownloadAudio && btnDownloadAudio.disabled;
        if (busy && res.media) {
          if (btnDownloadVideo) btnDownloadVideo.disabled = !(res.media.id && res.media.hasVideo);
          if (btnDownloadAudio) btnDownloadAudio.disabled = !(res.media.id && res.media.hasAudio);
        }
      }
    } catch (_) {
      /* ignore */
    }
  }

  async function refreshStatus() {
    try {
      const params = new URLSearchParams(location.search);
      if (params.get('tabId')) {
        // 预留：允许外部指定 tabId
      }
      const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
      const tab = tabs && tabs[0];
      if (!tab || tab.id == null) throw new Error('no tab');
      const res = await chrome.tabs.sendMessage(tab.id, { type: 'DY_LIVE_ONLINE_STATUS' });
      if (!res || !res.ok) throw new Error('no res');
      renderMedia(res.media);

      const targets = Array.isArray(res.targets) ? res.targets : [];
      const dataTargets = Array.isArray(res.dataTargets) ? res.dataTargets : [];
      if (!targets.length) {
        if (dataTargets.length) {
          const parts = [];
          const seen = {};
          dataTargets.forEach((t) => {
            if (seen[t.type]) return;
            seen[t.type] = true;
            parts.push(`${DATA_NAMES[t.type] || t.type} ${t.text}`);
          });
          setStatus('ok', `已生效：${parts.join(' · ')}（已替换页面原显示）。`);
          return;
        }
        setStatus('', '当前页面没有检测到直播间在线观众、视频点赞/收藏或主页数据：请进入抖音直播间、视频页或用户主页后再试。');
        return;
      }
      const first = targets.find((t) => t.value != null);
      if (first) {
        setStatus('ok', `已生效：当前直播间实时在线 ${fmt(first.value)} 人（显示为“${first.text}”）。`);
      } else if (res.stats && res.stats.isHidden) {
        setStatus('warn', '直播间已隐藏在线人数，保持页面原始显示。');
      } else {
        setStatus('warn', '已找到「在线观众」栏，正在等待直播间的统计推送…');
      }
    } catch (_) {
      renderMedia(null);
      setStatus('', '当前标签页不是抖音页面，或页面尚未加载完成。');
    }
  }

  // ---- 版本号（读取 manifest，随版本自动更新） ----
  try {
    const ver = chrome.runtime.getManifest().version;
    const verEl = $('#version');
    if (verEl && ver) verEl.textContent = 'v' + ver;
  } catch (_) {
    /* ignore */
  }

  refreshStatus();
  try {
    setInterval(refreshMediaStatus, 2500);
  } catch (_) {
    /* ignore */
  }
})();