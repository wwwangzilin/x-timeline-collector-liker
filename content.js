// X Timeline Collector & Auto Liker v1.1
// 自动收集时间线帖子链接 + 自动点赞（可跳过广告）

(function () {
  'use strict';

  const STORAGE_KEY = 'collectedLinks';
  const CONFIG_KEY = 'config';
  const DEFAULT_CONFIG = {
    autoCollect: true,      // 自动收集链接
    autoLike: false,        // 自动点赞（默认关闭，降低风险）
    skipAds: true,          // 跳过广告/推广推文（默认开启）
    likeMinDelay: 1500,     // 点赞最小延迟 ms
    likeMaxDelay: 4000,     // 点赞最大延迟 ms
  };

  let config = { ...DEFAULT_CONFIG };
  let collected = new Set();
  let likeQueue = [];
  let isLiking = false;
  let observer = null;

  // ========== 配置读取 ==========
  function loadConfig() {
    return new Promise((resolve) => {
      chrome.storage.sync.get({ config: DEFAULT_CONFIG }, (data) => {
        config = { ...DEFAULT_CONFIG, ...(data.config || {}) };
        resolve(config);
      });
    });
  }

  // 监听 popup 的配置变更
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'sync' && changes.config) {
      config = { ...DEFAULT_CONFIG, ...(changes.config.newValue || {}) };
    }
    if (area === 'local' && changes[STORAGE_KEY]) {
      collected = new Set(changes[STORAGE_KEY].newValue || []);
    }
  });

  // ========== 链接存储 ==========
  function loadCollected() {
    return new Promise((resolve) => {
      chrome.storage.local.get({ [STORAGE_KEY]: [] }, (data) => {
        collected = new Set(data[STORAGE_KEY] || []);
        resolve(collected);
      });
    });
  }

  function persistCollected() {
    chrome.storage.local.set({ [STORAGE_KEY]: [...collected] });
    chrome.runtime.sendMessage({ type: 'COLLECTED_UPDATED', count: collected.size }).catch(() => {});
  }

  // ========== 广告检测 ==========
  function isPromotedArticle(article) {
    if (!config.skipAds) return false;

    try {
      const text = article.textContent || '';
      if (/\b(Promoted|Sponsored|Ad|推广|广告|プロモーション)\b/i.test(text)) {
        return true;
      }
      // placementTracking 是 X 广告位常见 testid
      if (article.querySelector('[data-testid="placementTracking"]')) {
        return true;
      }
    } catch (e) {
      // 忽略检测异常，宁可放过也不阻断正常收集
    }
    return false;
  }

  // ========== 链接提取 ==========
  function extractTweetLinks(rootNode) {
    const articles = [];
    if (rootNode.matches && rootNode.matches('article')) {
      articles.push(rootNode);
    }
    if (rootNode.querySelectorAll) {
      rootNode.querySelectorAll('article').forEach((a) => articles.push(a));
    }

    const links = [];
    for (const article of articles) {
      // 跳过广告帖
      if (isPromotedArticle(article)) {
        console.log('[XCollector] 已跳过广告帖');
        continue;
      }

      const statusLinks = article.querySelectorAll('a[href*="/status/"]');
      for (const a of statusLinks) {
        const href = a.href || '';
        const match = href.match(/^https?:\/\/(x\.com|twitter\.com)\/[^/]+\/status\/(\d+)/);
        if (match) {
          const cleanUrl = `https://x.com/${href.split('/status/')[0].split('/').pop()}/status/${match[2]}`;
          if (!collected.has(cleanUrl)) {
            collected.add(cleanUrl);
            links.push(cleanUrl);
          }
        }
      }
    }

    if (links.length > 0) {
      persistCollected();
      console.log('[XCollector] 新增链接:', links);
    }
    return links;
  }

  // ========== 自动点赞 ==========
  function getLikeButton(article) {
    return article.querySelector('[data-testid="like"]');
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function randomDelay() {
    const min = config.likeMinDelay || 1500;
    const max = config.likeMaxDelay || 4000;
    return min + Math.random() * (max - min);
  }

  async function processLikeQueue() {
    if (isLiking) return;
    isLiking = true;

    while (likeQueue.length > 0) {
      if (!config.autoLike) {
        likeQueue = [];
        break;
      }

      const article = likeQueue.shift();
      try {
        const btn = getLikeButton(article);
        if (btn && document.contains(article)) {
          const ariaPressed = btn.getAttribute('aria-pressed');
          const label = btn.getAttribute('aria-label') || '';
          const alreadyLiked = ariaPressed === 'true' || label.toLowerCase().includes('unlike') || label.toLowerCase().includes('取消喜欢');

          if (!alreadyLiked) {
            btn.click();
            console.log('[XCollector] 已点赞');
            await sleep(randomDelay());
          }
        }
      } catch (e) {
        console.warn('[XCollector] 点赞失败:', e);
      }

      await sleep(randomDelay() * 0.5 + 500);
    }

    isLiking = false;
  }

  function enqueueForLike(article) {
    if (!config.autoLike) return;
    if (article.dataset.xcollectorLiked === '1') return;
    article.dataset.xcollectorLiked = '1';
    likeQueue.push(article);
    if (!isLiking) {
      processLikeQueue();
    }
  }

  // ========== 扫描页面 ==========
  function scanNode(node) {
    if (!node || node.nodeType !== Node.ELEMENT_NODE) return;

    const newLinks = extractTweetLinks(node);

    if (config.autoLike && newLinks.length > 0) {
      node.querySelectorAll('article').forEach((article) => {
        // 广告帖不点赞
        if (isPromotedArticle(article)) return;

        const link = article.querySelector('a[href*="/status/"]');
        if (link) {
          const href = link.href || '';
          const match = href.match(/status\/(\d+)/);
          if (match && newLinks.some((l) => l.includes(match[1]))) {
            enqueueForLike(article);
          }
        }
      });
    }
  }

  // ========== 初始化 ==========
  async function init() {
    await loadConfig();
    await loadCollected();

    document.querySelectorAll('article').forEach((article) => {
      scanNode(article);
    });

    observer = new MutationObserver((mutations) => {
      for (const mutation of mutations) {
        for (const node of mutation.addedNodes) {
          scanNode(node);
        }
      }
    });

    observer.observe(document.body, {
      childList: true,
      subtree: true,
    });

    console.log('[XCollector] 已启动。自动收集:', config.autoCollect, '自动点赞:', config.autoLike, '跳过广告:', config.skipAds);
  }

  init();
})();
