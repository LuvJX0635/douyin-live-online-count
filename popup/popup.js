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
})();