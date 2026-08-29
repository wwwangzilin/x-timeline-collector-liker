// popup.js
const STORAGE_KEY = 'collectedLinks';
const DEFAULT_CONFIG = {
  autoCollect: true,
  autoLike: false,
  skipAds: true,
  likeMinDelay: 1500,
  likeMaxDelay: 4000,
};

const autoCollectCheckbox = document.getElementById('autoCollect');
const autoLikeCheckbox = document.getElementById('autoLike');
const skipAdsCheckbox = document.getElementById('skipAds');
const countText = document.getElementById('countText');
const copyBtn = document.getElementById('copyBtn');
const exportBtn = document.getElementById('exportBtn');
const clearBtn = document.getElementById('clearBtn');

let config = { ...DEFAULT_CONFIG };

function updateCount() {
  chrome.storage.local.get({ [STORAGE_KEY]: [] }, (data) => {
    const links = data[STORAGE_KEY] || [];
    countText.textContent = `已收集：${links.length} 条链接`;
  });
}

function loadConfig() {
  chrome.storage.sync.get({ config: DEFAULT_CONFIG }, (data) => {
    config = { ...DEFAULT_CONFIG, ...(data.config || {}) };
    autoCollectCheckbox.checked = config.autoCollect;
    autoLikeCheckbox.checked = config.autoLike;
    skipAdsCheckbox.checked = config.skipAds;
  });
}

function saveConfig() {
  config.autoCollect = autoCollectCheckbox.checked;
  config.autoLike = autoLikeCheckbox.checked;
  config.skipAds = skipAdsCheckbox.checked;
  chrome.storage.sync.set({ config });
}

autoCollectCheckbox.addEventListener('change', saveConfig);
autoLikeCheckbox.addEventListener('change', saveConfig);
skipAdsCheckbox.addEventListener('change', saveConfig);

copyBtn.addEventListener('click', async () => {
  chrome.storage.local.get({ [STORAGE_KEY]: [] }, async (data) => {
    const links = data[STORAGE_KEY] || [];
    if (links.length === 0) {
      countText.textContent = '喵，还没有收集到链接呢';
      return;
    }
    try {
      await navigator.clipboard.writeText(links.join('\n'));
      countText.textContent = `已复制 ${links.length} 条链接到剪贴板`;
    } catch (e) {
      countText.textContent = '复制失败，请手动导出喵';
    }
  });
});

exportBtn.addEventListener('click', () => {
  chrome.storage.local.get({ [STORAGE_KEY]: [] }, (data) => {
    const links = data[STORAGE_KEY] || [];
    const blob = new Blob([links.join('\n')], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `x-links-${Date.now()}.txt`;
    a.click();
    URL.revokeObjectURL(url);
    countText.textContent = `已导出 ${links.length} 条链接`;
  });
});

clearBtn.addEventListener('click', () => {
  chrome.storage.local.set({ [STORAGE_KEY]: [] }, () => {
    updateCount();
  });
});

loadConfig();
updateCount();

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes[STORAGE_KEY]) {
    updateCount();
  }
});
