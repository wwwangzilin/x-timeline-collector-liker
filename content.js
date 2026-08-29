// content.js - X Timeline Collector & Auto Liker Pro v3.2
// 负责：采集、过滤、正则、打标签、采样、自动滚动、条件点赞、健康检测、完整元数据、页面类型检测、定向采集、媒体过滤、活跃时段、每小时限速

(function () {
  'use strict';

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
    regexEnabled: false,
    regexInclude: '',
    regexExclude: '',
    sampleEvery: 0,
    tagRules: '',
    healthCheckEnabled: true,
    activeHoursEnabled: false,
    activeHoursStart: '09:00',
    activeHoursEnd: '23:00',
    likeHourlyLimit: 0,
    collectMode: 'timeline',
    mediaOnly: false,
  };

  let config = { ...DEFAULT_CONFIG };
  let observer = null;
  let scrollCount = 0;
  let scrollTimer = null;
  let scrollStartTime = 0;
  let dailyLikes = 0;
  let sampleCounter = 0;
  let healthFailCount = 0;
  let healthTimer = null;
  let hourlyLike = { hour: 0, count: 0 };

  const CORE_SELECTORS = ['article', '[data-testid="tweetText"]'];

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function randomDelay() {
    return 1500 + Math.random() * 2500;
  }

  function log(type, message) {
    try {
      chrome.runtime.sendMessage({ type: 'ADD_LOG', logType: type, message }).catch(() => {});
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

  function safeRegex(pattern) {
    if (!pattern || pattern.length > 200) return null;
    try {
      return new RegExp(pattern, 'i');
    } catch (e) {
      return null;
    }
  }

  function loadConfig() {
    return new Promise((resolve) => {
      chrome.runtime.sendMessage({ type: 'GET_CONFIG' }, (resp) => {
        if (resp && resp.ok) {
          config = { ...DEFAULT_CONFIG, ...resp.config };
        } else {
          chrome.storage.sync.get({ config: DEFAULT_CONFIG }, (data) => {
            config = { ...DEFAULT_CONFIG, ...(data.config || {}) };
          });
        }
        resolve(config);
      });
    });
  }

  function loadDailyLikes() {
    return new Promise((resolve) => {
      chrome.storage.local.get({ dailyLikeCount: { date: '', count: 0 } }, (data) => {
        const rec = data.dailyLikeCount || { date: '', count: 0 };
        const today = new Date().toDateString();
        if (rec.date !== today) {
          dailyLikes = 0;
          chrome.storage.local.set({ dailyLikeCount: { date: today, count: 0 } });
        } else {
          dailyLikes = rec.count || 0;
        }
        resolve(dailyLikes);
      });
    });
  }

  function incrementDailyLikes() {
    dailyLikes++;
    const today = new Date().toDateString();
    chrome.storage.local.set({ dailyLikeCount: { date: today, count: dailyLikes } });
  }

  // ========== 活跃时段 ==========
  function isInActiveHours() {
    if (!config.activeHoursEnabled) return true;
    const now = new Date();
    const nowMinutes = now.getHours() * 60 + now.getMinutes();
    const parse = (t) => {
      const [h, m] = (t || '00:00').split(':').map(Number);
      return (h || 0) * 60 + (m || 0);
    };
    const start = parse(config.activeHoursStart);
    const end = parse(config.activeHoursEnd);
    if (start <= end) return nowMinutes >= start && nowMinutes <= end;
    return nowMinutes >= start || nowMinutes <= end;
  }

  // ========== 每小时点赞限速 ==========
  function checkHourlyLimit() {
    if (config.likeHourlyLimit <= 0) return true;
    const hour = new Date().getHours();
    if (hourlyLike.hour !== hour) {
      hourlyLike = { hour, count: 0 };
    }
    return hourlyLike.count < config.likeHourlyLimit;
  }

  function incrementHourlyLike() {
    if (config.likeHourlyLimit <= 0) return;
    const hour = new Date().getHours();
    if (hourlyLike.hour !== hour) {
      hourlyLike = { hour, count: 0 };
    }
    hourlyLike.count++;
  }

  // ========== 页面类型检测 ==========
  function detectPageType() {
    const path = location.pathname;
    if (path === '/search' || path.startsWith('/search')) return 'search';
    const parts = path.split('/').filter(Boolean);
    if (parts.length === 1 && parts[0] !== 'home' && parts[0] !== 'notifications' && parts[0] !== 'messages') {
      return 'profile';
    }
    return 'timeline';
  }

  function shouldCollectOnCurrentPage() {
    const pageType = detectPageType();
    if (config.collectMode === 'timeline') return pageType === 'timeline';
    if (config.collectMode === 'profile') return pageType === 'profile';
    if (config.collectMode === 'search') return pageType === 'search';
    return true; // any
  }

  // ========== 元数据提取 ==========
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
      return (el && el.textContent) ? el.textContent.trim() : '';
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

  function extractImages(article) {
    const images = [];
    try {
      article.querySelectorAll('img[src*="pbs.twimg.com"]').forEach((img) => {
        const src = img.src || '';
        if (src && !images.includes(src)) {
          images.push(src.replace(/&format=[^&]+/, '') + '&format=jpg');
        }
      });
      return [...new Set(images)];
    } catch (e) {
      return images;
    }
  }

  function extractVideo(article) {
    try {
      const video = article.querySelector('video');
      if (video && video.src) return video.src;
      const poster = article.querySelector('[data-testid="videoPlayer"] img');
      if (poster && poster.src) return poster.src.replace(/\.jpg.*/, '.mp4');
    } catch (e) {
      // ignore
    }
    return '';
  }

  function extractExternalLinks(article) {
    const links = [];
    try {
      article.querySelectorAll('a[href^="http"]').forEach((a) => {
        const href = a.href || '';
        if (href.includes('x.com/') || href.includes('twitter.com/')) return;
        if (!links.includes(href)) links.push(href);
      });
    } catch (e) {
      // ignore
    }
    return links.slice(0, 5);
  }

  function extractQuotedTweetId(article) {
    try {
      const quoteLinks = article.querySelectorAll('a[href*="/status/"]');
      const statusIds = [];
      quoteLinks.forEach((a) => {
        const href = a.href || '';
        const m = href.match(/status\/(\d+)/);
        if (m) statusIds.push(m[1]);
      });
      if (statusIds.length > 1) return statusIds[statusIds.length - 1];
    } catch (e) {
      // ignore
    }
    return '';
  }

  function extractHashtags(text) {
    const tags = [];
    const re = /#([\w\u4e00-\u9fa5]+)/g;
    let m;
    while ((m = re.exec(text)) !== null) {
      if (!tags.includes(m[1])) tags.push(m[1]);
    }
    return tags;
  }

  function extractMentions(text) {
    const mentions = [];
    const re = /@([A-Za-z0-9_]+)/g;
    let m;
    while ((m = re.exec(text)) !== null) {
      if (!mentions.includes(m[1])) mentions.push(m[1]);
    }
    return mentions;
  }

  function extractIsRetweet(article) {
    try {
      return !!article.querySelector('[data-testid="socialContext"]');
    } catch (e) {
      return false;
    }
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

  function parseTagRules() {
    const rules = [];
    if (!config.tagRules) return rules;
    const parts = config.tagRules.split(';');
    for (const part of parts) {
      const colonIdx = part.indexOf(':');
      if (colonIdx === -1) continue;
      const tag = part.slice(0, colonIdx).trim();
      const keywords = part.slice(colonIdx + 1).split(',').map((s) => s.trim()).filter(Boolean);
      if (tag && keywords.length > 0) rules.push({ tag, keywords });
    }
    return rules;
  }

  function applyTagRules(text) {
    const tags = [];
    const rules = parseTagRules();
    const textLower = text.toLowerCase();
    for (const rule of rules) {
      if (rule.keywords.some((k) => textLower.includes(k.toLowerCase()))) {
        if (!tags.includes(rule.tag)) tags.push(rule.tag);
      }
    }
    return tags;
  }

  function passesFilters(info) {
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

    if (config.regexEnabled) {
      if (config.regexInclude) {
        const re = safeRegex(config.regexInclude);
        if (re && !re.test(info.text)) return false;
      }
      if (config.regexExclude) {
        const re = safeRegex(config.regexExclude);
        if (re && re.test(info.text)) return false;
      }
    }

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
    if (!isInActiveHours()) return null;
    if (!shouldCollectOnCurrentPage()) return null;
    if (isPromotedArticle(article)) return null;

    const statusId = extractStatusId(article);
    if (!statusId) return null;

    if (config.sampleEvery > 0) {
      sampleCounter++;
      if (sampleCounter % config.sampleEvery !== 0) return null;
    }

    const author = extractAuthor(article);
    const text = extractText(article);
    const timestamp = extractTimestamp(article);
    const metrics = extractMetrics(article);
    const url = buildUrl(article, statusId);

    const info = { author, text, timestamp, ...metrics };
    if (!passesFilters(info)) return null;

    const images = extractImages(article);
    const video = extractVideo(article);
    const externalLinks = extractExternalLinks(article);
    const quotedTweetId = extractQuotedTweetId(article);
    const hashtags = extractHashtags(text);
    const mentions = extractMentions(text);
    const isRetweet = extractIsRetweet(article);
    const tags = applyTagRules(text);

    // 媒体模式：只采带图或带视频
    if (config.mediaOnly && images.length === 0 && !video) {
      return null;
    }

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
      tags,
      hashtags,
      mentions,
      images,
      video,
      externalLinks,
      quotedTweetId,
      isRetweet,
    };

    chrome.runtime.sendMessage({ type: 'DB_ADD_TWEET', item }).catch(() => {});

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
    if (!isInActiveHours()) return false;
    if (config.likeDailyLimit > 0 && dailyLikes >= config.likeDailyLimit) return false;
    if (!checkHourlyLimit()) return false;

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
    processLike(article, item);
  }

  async function processLike(article, item) {
    try {
      if (!isInActiveHours()) return;
      if (config.likeDailyLimit > 0 && dailyLikes >= config.likeDailyLimit) {
        log('like_limit', '达到每日点赞上限');
        return;
      }
      if (!checkHourlyLimit()) {
        log('like_limit', '达到每小时点赞上限');
        return;
      }
      const btn = article.querySelector('[data-testid="like"]');
      if (btn && document.contains(article)) {
        const ariaPressed = btn.getAttribute('aria-pressed');
        const label = (btn.getAttribute('aria-label') || '').toLowerCase();
        const alreadyLiked = ariaPressed === 'true' || label.includes('unlike') || label.includes('取消喜欢');
        if (!alreadyLiked) {
          btn.click();
          incrementDailyLikes();
          incrementHourlyLike();
          log('like', `点赞 ${item.url}（今日第 ${dailyLikes} 个，本小时第 ${hourlyLike.count} 个）`);
          await sleep(randomDelay());
        }
      }
    } catch (e) {
      log('error', `点赞失败: ${e.message}`);
    }
    await sleep(randomDelay() * 0.5 + 500);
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

  function startHealthCheck() {
    if (healthTimer || !config.healthCheckEnabled) return;
    healthTimer = setInterval(() => {
      const allMissing = CORE_SELECTORS.every((sel) => !document.querySelector(sel));
      if (allMissing) {
        healthFailCount++;
        if (healthFailCount >= 3) {
          chrome.runtime.sendMessage({ type: 'HEALTH_STATUS', ok: false }).catch(() => {});
          log('error', '核心选择器连续 3 次检测失败');
        }
      } else {
        if (healthFailCount > 0) {
          chrome.runtime.sendMessage({ type: 'HEALTH_STATUS', ok: true }).catch(() => {});
        }
        healthFailCount = 0;
      }
    }, 30000);
  }

  // ========== 快捷键触发采集 ==========
  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (msg.type === 'TRIGGER_COLLECT') {
      document.querySelectorAll('article').forEach((article) => scanNode(article));
      sendResponse({ ok: true });
    }
    return false;
  });

  async function init() {
    await loadConfig();
    await loadDailyLikes();

    document.querySelectorAll('article').forEach((article) => scanNode(article));

    observer = new MutationObserver((mutations) => {
      for (const mutation of mutations) {
        for (const node of mutation.addedNodes) scanNode(node);
      }
    });

    observer.observe(document.body, { childList: true, subtree: true });

    if (config.autoScroll) startAutoScroll();
    startHealthCheck();

    console.log('[XCollector] 已启动 v3.2');
    log('info', `内容脚本已启动，页面类型: ${detectPageType()}`);
  }

  init();
})();
