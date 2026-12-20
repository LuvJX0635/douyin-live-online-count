/* 弹窗逻辑：读写 chrome.storage.sync 里的设置，并展示当前标签页状态 */
(() => {
  'use strict';

  const DEFAULTS = { enabled: true, format: 'exact' };
  const $ = (sel) => document.querySelector(sel);

  let settings = Object.assign({}, DEFAULTS);

  function render() {
    $('#enabled').checked = !!settings.enabled;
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

  $('#enabled').addEventListener('change', (e) => {
    save({ enabled: !!e.target.checked });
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
      if (!targets.length) {
        setStatus('', '当前页面没有检测到「在线观众」栏：请进入抖音直播间（live.douyin.com/房间号）后再试。');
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
      setStatus('', '当前标签页不是抖音直播间，或页面尚未加载完成。');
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