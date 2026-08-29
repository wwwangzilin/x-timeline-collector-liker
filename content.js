// content.js - X Timeline Collector & Auto Liker Pro
// 负责：采集、过滤、自动滚动、条件点赞

(function () {
  'use strict';

  const STORAGE_KEY = 'collectedLinks';
  const CONFIG_KEY = 'config';
  const LOG_KEY = 'operationLogs';
  const DAILY_LIKE_KEY = 'dailyLikeCount';

  const DEFAULT_CONFIG = {
    autoCollect: true,
    autoLike: false,
    skipAds: true,
    autoScroll: false,
    scrollInterval: 2000,
    maxScrolls: 50,
    scrollMaxMinutes: 10,
    authorWhitelist: '',
    authorBlacklist: '',
    keywordInclude: '',
    keywordExclude: '',
    minLikes: 0,
    minRetweets: 0,
    minReplies: 0,
    timeWindowHours: 0,
    likeCondition: 'all',
    likeDailyLimit: 0,
    webhookEnabled: false,
    webhookUrl: '',
    autoExportEnabled: false,
    autoExportHour: '09:00',
    autoExportFormat: 'json',
    exportUnseenOnly: true,
  };

  let config = { ...DEFAULT_CONFIG };
  let collected = [];
  let collectedMap = new Map();
  let likeQueue = [];
  let isLiking = false;
  let observer = null;
  let scrollCount = 0;
  let scrollTimer = null;
  let scrollStartTime = 0;
  let dailyLikes = 0;

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function randomDelay() {
    return 1500 + Math.random() * 2500;
  }

  function log(type, message) {
    try {
      chrome.runtime.sendMessage({ type: 'ADD_LOG', logType: type, message });
    } catch (e) {
      // ignore
    }
  }

  function parseCount(label) {
    if (!label) return 0;
    const num = Number(label.replace(/[^0-9.]/g, ''));
    if (label.includes('万') || label.includes('K')) return num * 1000;
    return num || 0;
  }

  function loadConfig() {
    return new Promise((resolve) => {
      chrome.storage.sync.get({ config: DEFAULT_CONFIG }, (data) => {
        config = { ...DEFAULT_CONFIG, ...(data.config || {}) };
        resolve(config);
      });
    });
  }

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'sync' && changes.config) {
      const oldAutoScroll = config.autoScroll;
      config = { ...DEFAULT_CONFIG, ...(changes.config.newValue || {}) };
      if (config.autoScroll && !oldAutoScroll) {
        startAutoScroll();
      } else if (!config.autoScroll && oldAutoScroll) {
        stopAutoScroll();
      }
    }
    if (area === 'local' && changes[STORAGE_KEY]) {
      collected = changes[STORAGE_KEY].newValue || [];
      collectedMap = new Map(collected.map((item) => [item.id, item]));
    }
  });

  function loadCollected() {
    return new Promise((resolve) => {
      chrome.storage.local.get({ [STORAGE_KEY]: [] }, (data) => {
        collected = data[STORAGE_KEY] || [];
        collectedMap = new Map(collected.map((item) => [item.id, item]));
        resolve(collected);
      });
    });
  }

  function loadDailyLikes() {
    return new Promise((resolve) => {
      chrome.storage.local.get({ [DAILY_LIKE_KEY]: { date: '', count: 0 } }, (data) => {
        const rec = data[DAILY_LIKE_KEY] || { date: '', count: 0 };
        const today = new Date().toDateString();
        if (rec.date !== today) {
          dailyLikes = 0;
          chrome.storage.local.set({ [DAILY_LIKE_KEY]: { date: today, count: 0 } });
        } else {
          dailyLikes = rec.count || 0;
        }
        resolve(dailyLikes);
      });
    });
  }

  function persistCollected() {
    chrome.storage.local.set({ [STORAGE_KEY]: collected });
    chrome.runtime.sendMessage({ type: 'COLLECTED_UPDATED', count: collected.length }).catch(() => {});
  }

  function incrementDailyLikes() {
    dailyLikes++;
    const today = new Date().toDateString();
    chrome.storage.local.set({ [DAILY_LIKE_KEY]: { date: today, count: dailyLikes } });
  }

  function extractAuthor(article) {
    try {
      const links = article.querySelectorAll('a[href^="/"]');
      for (const a of links) {
        const href = a.getAttribute('href') || '';
        if (href === '/' || href.startsWith('/?')) continue;
        const m = href.match(/^\/([A-Za-z0-9_]+)(?:\/|$)/);
        if (m && !['home', 'search', 'explore', 'notifications', 'messages', 'settings', 'i'].includes(m[1])) {
          return m[1];
        }
      }
    } catch (e) {
      // ignore
    }
    return '';
  }

  function extractText(article) {
    try {
      const el = article.querySelector('[data-testid="tweetText"]');
      return (el && el.textContent) ? el.textContent.trim().slice(0, 200) : '';
    } catch (e) {
      return '';
    }
  }

  function extractTimestamp(article) {
    try {
      const time = article.querySelector('time[datetime]');
      if (time) return new Date(time.getAttribute('datetime')).getTime();
    } catch (e) {
      // ignore
    }
    return Date.now();
  }

  function extractMetrics(article) {
    const get = (testid) => {
      const el = article.querySelector(`[data-testid="${testid}"]`);
      return parseCount(el ? el.getAttribute('aria-label') : '');
    };
    return { likes: get('like'), retweets: get('retweet'), replies: get('reply') };
  }

  function extractStatusId(article) {
    const link = article.querySelector('a[href*="/status/"]');
    if (!link) return '';
    const href = link.href || '';
    const m = href.match(/status\/(\d+)/);
    return m ? m[1] : '';
  }

  function buildUrl(article, statusId) {
    const link = article.querySelector('a[href*="/status/"]');
    if (!link) return '';
    const href = link.href || '';
    const m = href.match(/^(https?:\/\/(x\.com|twitter\.com)\/[^/]+)\/status\//);
    const base = m ? m[1] : 'https://x.com/unknown';
    return `${base}/status/${statusId}`;
  }

  function isPromotedArticle(article) {
    if (!config.skipAds) return false;
    try {
      const text = article.textContent || '';
      if (/\b(Promoted|Sponsored|Ad|推广|广告|プロモーション)\b/i.test(text)) return true;
      if (article.querySelector('[data-testid="placementTracking"]')) return true;
    } catch (e) {
      // ignore
    }
    return false;
  }

  function passesFilters(article, info) {
    const wl = config.authorWhitelist.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
    const bl = config.authorBlacklist.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
    const kwInclude = config.keywordInclude.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
    const kwExclude = config.keywordExclude.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);

    const authorLower = info.author.toLowerCase();
    const textLower = info.text.toLowerCase();

    if (wl.length > 0 && !wl.includes(authorLower)) return false;
    if (bl.length > 0 && bl.includes(authorLower)) return false;
    if (kwInclude.length > 0 && !kwInclude.some((k) => textLower.includes(k))) return false;
    if (kwExclude.length > 0 && kwExclude.some((k) => textLower.includes(k))) return false;
    if (config.minLikes > 0 && info.likes < config.minLikes) return false;
    if (config.minRetweets > 0 && info.retweets < config.minRetweets) return false;
    if (config.minReplies > 0 && info.replies < config.minReplies) return false;
    if (config.timeWindowHours > 0) {
      const cutoff = Date.now() - config.timeWindowHours * 3600 * 1000;
      if (info.timestamp < cutoff) return false;
    }
    return true;
  }

  function collectArticle(article) {
    if (!config.autoCollect) return null;
    if (isPromotedArticle(article)) return null;

    const statusId = extractStatusId(article);
    if (!statusId) return null;
    if (collectedMap.has(statusId)) return null;

    const author = extractAuthor(article);
    const text = extractText(article);
    const timestamp = extractTimestamp(article);
    const metrics = extractMetrics(article);
    const url = buildUrl(article, statusId);

    const info = { author, text, timestamp, ...metrics };
    if (!passesFilters(article, info)) return null;

    const item = {
      id: statusId,
      url,
      author,
      text,
      timestamp,
      likes: metrics.likes,
      retweets: metrics.retweets,
      replies: metrics.replies,
      collectedAt: Date.now(),
      exported: false,
    };

    collected.push(item);
    collectedMap.set(statusId, item);
    persistCollected();
    console.log('[XCollector] 收集:', url);

    if (config.webhookEnabled && config.webhookUrl) {
      chrome.runtime.sendMessage({
        type: 'WEBHOOK_PUSH',
        payload: { count: 1, items: [item] },
      }).catch(() => {});
    }

    return item;
  }

  function scanNode(node) {
    if (!node || node.nodeType !== Node.ELEMENT_NODE) return;

    const articles = [];
    if (node.matches && node.matches('article')) articles.push(node);
    if (node.querySelectorAll) node.querySelectorAll('article').forEach((a) => articles.push(a));

    for (const article of articles) {
      const item = collectArticle(article);
      if (item && config.autoLike) maybeEnqueueLike(article, item);
    }
  }

  function shouldLike(article, item) {
    if (!config.autoLike) return false;
    if (config.likeDailyLimit > 0 && dailyLikes >= config.likeDailyLimit) return false;

    if (config.likeCondition === 'following') {
      const followBtn = article.querySelector('[data-testid="unfollow"]');
      if (!followBtn) return false;
    } else if (config.likeCondition === 'keyword') {
      const kwInclude = config.keywordInclude.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
      if (kwInclude.length === 0 || !kwInclude.some((k) => (item.text || '').toLowerCase().includes(k))) return false;
    } else if (config.likeCondition === 'threshold') {
      if (item.likes < config.minLikes && item.retweets < config.minRetweets) return false;
    }
    return true;
  }

  function maybeEnqueueLike(article, item) {
    if (article.dataset.xcollectorLiked === '1') return;
    if (!shouldLike(article, item)) return;
    article.dataset.xcollectorLiked = '1';
    likeQueue.push({ article, item });
    if (!isLiking) processLikeQueue();
  }

  async function processLikeQueue() {
    if (isLiking) return;
    isLiking = true;

    while (likeQueue.length > 0) {
      if (!config.autoLike) {
        likeQueue = [];
        break;
      }
      if (config.likeDailyLimit > 0 && dailyLikes >= config.likeDailyLimit) {
        log('like_limit', '达到每日点赞上限，停止点赞');
        likeQueue = [];
        break;
      }

      const { article, item } = likeQueue.shift();
      try {
        const btn = article.querySelector('[data-testid="like"]');
        if (btn && document.contains(article)) {
          const ariaPressed = btn.getAttribute('aria-pressed');
          const label = (btn.getAttribute('aria-label') || '').toLowerCase();
          const alreadyLiked = ariaPressed === 'true' || label.includes('unlike') || label.includes('取消喜欢');
          if (!alreadyLiked) {
            btn.click();
            incrementDailyLikes();
            log('like', `点赞 ${item.url}（今日第 ${dailyLikes} 个）`);
            await sleep(randomDelay());
          }
        }
      } catch (e) {
        log('error', `点赞失败: ${e.message}`);
      }
      await sleep(randomDelay() * 0.5 + 500);
    }

    isLiking = false;
  }

  function startAutoScroll() {
    if (scrollTimer) return;
    scrollCount = 0;
    scrollStartTime = Date.now();
    scrollTimer = setInterval(() => {
      const maxScrollsReached = config.maxScrolls > 0 && scrollCount >= config.maxScrolls;
      const maxMinutes = config.scrollMaxMinutes > 0 ? config.scrollMaxMinutes * 60 * 1000 : Infinity;
      const timeoutReached = Date.now() - scrollStartTime > maxMinutes;

      if (maxScrollsReached || timeoutReached) {
        stopAutoScroll();
        log('info', '自动滚动已停止');
        return;
      }

      window.scrollBy(0, document.body.scrollHeight);
      scrollCount++;
    }, config.scrollInterval || 2000);
  }

  function stopAutoScroll() {
    if (scrollTimer) {
      clearInterval(scrollTimer);
      scrollTimer = null;
    }
  }

  async function init() {
    await loadConfig();
    await loadCollected();
    await loadDailyLikes();

    document.querySelectorAll('article').forEach((article) => scanNode(article));

    observer = new MutationObserver((mutations) => {
      for (const mutation of mutations) {
        for (const node of mutation.addedNodes) scanNode(node);
      }
    });

    observer.observe(document.body, { childList: true, subtree: true });

    if (config.autoScroll) startAutoScroll();

    console.log('[XCollector] 已启动 Pro v2');
    log('info', '内容脚本已启动');
  }

  init();
})();