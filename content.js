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
    followOnManualLike: false,
    followDailyLimit: 30,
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
    // 图片下载器也有自动滚动（整号归档）；同一扩展的内容脚本共用隔离世界，用 window 标志互斥，避免两边同时滚。
    if (window.__xScrollOwner && window.__xScrollOwner !== 'collector') {
      log('info', '图片下载器正在自动滚动，采集器的自动滚动先不启动');
      return;
    }
    window.__xScrollOwner = 'collector';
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
    if (window.__xScrollOwner === 'collector') window.__xScrollOwner = null;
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

  // ========== 手动点赞时顺便关注作者 ==========
  // 只响应"真人操作"：event.isTrusted 为 true（鼠标点爱心，或键盘 L）。采集器自己的自动点赞是脚本 .click()，
  // isTrusted 为 false，所以不会触发——自动点赞顺带关注风控风险高，这里刻意不做。
  // 做法：点赞确认成功后，打开这条推文的"…"菜单，找到"关注 @作者"点一下；菜单里是"取消关注"说明已关注，什么都不做。
  let dailyFollows = 0;
  const followedThisPage = new Set();
  let followBusy = false;

  function loadDailyFollows() {
    return new Promise((resolve) => {
      chrome.storage.local.get({ dailyFollowCount: { date: '', count: 0 } }, (data) => {
        const rec = data.dailyFollowCount || { date: '', count: 0 };
        dailyFollows = rec.date === new Date().toDateString() ? (rec.count || 0) : 0;
        resolve(dailyFollows);
      });
    });
  }

  function incrementDailyFollows() {
    dailyFollows++;
    chrome.storage.local.set({ dailyFollowCount: { date: new Date().toDateString(), count: dailyFollows } });
  }

  function waitFor(fn, timeoutMs) {
    return new Promise((resolve) => {
      const t0 = Date.now();
      (function tick() {
        const v = fn();
        if (v) return resolve(v);
        if (Date.now() - t0 > timeoutMs) return resolve(null);
        setTimeout(tick, 60);
      })();
    });
  }

  function closeMenu(menu, caret) {
    try {
      const ev = { key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true, cancelable: true };
      (menu || document).dispatchEvent(new KeyboardEvent('keydown', ev));
    } catch (e) { /* ignore */ }
    setTimeout(() => { if (menu && menu.isConnected && caret && caret.isConnected) caret.click(); }, 350);
  }

  async function followAuthorOf(article) {
    const handle = extractAuthor(article);
    if (!handle) return;
    const key = handle.toLowerCase();
    if (followedThisPage.has(key)) return;
    if (config.followDailyLimit > 0 && dailyFollows >= config.followDailyLimit) {
      log('follow_limit', `达到每日关注上限（${config.followDailyLimit}），不再关注 @${handle}`);
      return;
    }
    const caret = article.querySelector('[data-testid="caret"]');
    if (!caret) { log('follow_skip', `@${handle}：找不到推文菜单，没关注`); return; }

    caret.click();
    const menu = await waitFor(() => document.querySelector('[data-testid="Dropdown"], [role="menu"]'), 2000);
    if (!menu) { log('follow_skip', `@${handle}：菜单没有打开，没关注`); return; }
    const items = Array.from(menu.querySelectorAll('[role="menuitem"]'));
    const pick = window.XFollow.pickFollowMenuItem(items.map((el) => el.textContent), handle);

    if (pick.state !== 'follow') {
      followedThisPage.add(key);
      closeMenu(menu, caret);
      log('follow_skip', pick.state === 'following' ? `@${handle} 已经关注了` : `@${handle}：菜单里没有关注项（可能是自己的推文）`);
      return;
    }
    await sleep(150 + Math.random() * 350);
    items[pick.index].click();
    followedThisPage.add(key);
    incrementDailyFollows();
    log('follow', `点赞后顺便关注 @${handle}（今日第 ${dailyFollows} 个）`);
  }

  async function afterUserLike(article) {
    if (followBusy) return;
    if (!article || !article.isConnected || !article.querySelector('[data-testid="unlike"]')) return;   // 没点成功，或是取消点赞
    followBusy = true;
    try {
      await sleep(800 + Math.random() * 1200);
      if (article.isConnected && config.followOnManualLike) await followAuthorOf(article);
    } catch (e) {
      log('error', `点赞后关注失败: ${e.message}`);
    } finally {
      followBusy = false;
    }
  }

  function onUserLikeIntent(e) {
    if (!config.followOnManualLike || !e.isTrusted) return;
    let article = null;
    if (e.type === 'click') {
      const btn = e.target && e.target.closest ? e.target.closest('[data-testid="like"]') : null;
      article = btn ? btn.closest('article') : null;
    } else {                                    // keydown：X 的快捷键 L 对当前聚焦的推文点赞
      if ((e.key !== 'l' && e.key !== 'L') || e.ctrlKey || e.metaKey || e.altKey) return;
      const t = e.target;
      if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
      const a = document.activeElement;
      article = a && a.closest ? a.closest('article') : null;
    }
    if (!article || !article.querySelector('[data-testid="like"]')) return;     // 点之前就是"已点赞"，这次是取消
    setTimeout(() => afterUserLike(article), 500);
  }

  document.addEventListener('click', onUserLikeIntent, true);
  document.addEventListener('keydown', onUserLikeIntent, true);
  // 在弹窗里改了设置，不用刷新页面就生效
  chrome.storage.onChanged.addListener((changes, area) => { if (area === 'sync' && changes.config) loadConfig(); });

  // ========== 自检诊断 ==========
  // 只读检查页面结构（作者/链接/时间/互动按钮/菜单按钮），哪项读不到就是 X 改了结构。deep=true 时还会真的打开一次推文菜单。
  async function runDiagnose(deep) {
    const checks = [];
    const add = (id, label, status, detail) => checks.push({ id, label, status, detail });
    const pageType = detectPageType();
    add('page', '页面类型', 'ok', `${pageType}（${location.hostname}）`);

    const articles = Array.from(document.querySelectorAll('article')).slice(0, 8);
    if (!articles.length) {
      add('articles', '推文容器 <article>', 'warn', '当前页面没有推文：请在时间线、账号主页或推文详情页再测；如果这里确实有推文，说明 X 改了页面结构');
      return checks;
    }
    add('articles', '推文容器 <article>', 'ok', `找到 ${articles.length} 条（最多检查 8 条）`);

    const rate = (id, label, pred, hint, soft) => {
      const n = articles.filter(pred).length;
      if (n === 0) add(id, label, soft ? 'warn' : 'fail', hint);
      else if (n < articles.length / 2) add(id, label, 'warn', `只有 ${n}/${articles.length} 条能读到。${hint}`);
      else add(id, label, 'ok', `${n}/${articles.length} 条`);
    };
    rate('author', '作者名', (a) => !!extractAuthor(a), '读不到作者：采集、黑白名单、下载文件夹都会失效');
    rate('statusId', '推文链接 / ID', (a) => !!extractStatusId(a), '读不到推文链接：采集去重、链接导出、下载文件名都会失效');
    rate('time', '发布时间 <time>', (a) => !!a.querySelector('time[datetime]'), '读不到发布时间：采集会拿当前时间代替，「最多天数」也不准');
    rate('text', '正文', (a) => !!a.querySelector('[data-testid="tweetText"]'), '一条正文都读不到：关键词和正则过滤会失效（纯图片推文本来就没有正文）', true);
    rate('actions', '点赞 / 转发 / 回复按钮', (a) => !!(a.querySelector('[data-testid="like"],[data-testid="unlike"]') && a.querySelector('[data-testid="reply"]') && a.querySelector('[data-testid="retweet"],[data-testid="unretweet"]')),
      '找不到这些按钮：互动量筛选和自动点赞会失效');
    rate('caret', '推文「…」菜单按钮', (a) => !!a.querySelector('[data-testid="caret"]'), '找不到菜单按钮：「点赞后顺便关注」会失效', !config.followOnManualLike);

    if (deep) {
      const target = articles.find((a) => a.querySelector('[data-testid="caret"]'));
      if (!target) {
        add('menu', '作者菜单（深度）', 'warn', '没有可点的「…」按钮，跳过');
      } else {
        const caret = target.querySelector('[data-testid="caret"]');
        const handle = extractAuthor(target);
        caret.click();
        const menu = await waitFor(() => document.querySelector('[data-testid="Dropdown"], [role="menu"]'), 2000);
        if (!menu) {
          add('menu', '作者菜单（深度）', 'fail', '点「…」后没有出现菜单：「点赞后顺便关注」会失效');
        } else {
          const texts = Array.from(menu.querySelectorAll('[role="menuitem"]')).map((el) => el.textContent);
          const pick = window.XFollow ? window.XFollow.pickFollowMenuItem(texts, handle) : { state: 'none' };
          closeMenu(menu, caret);
          if (!texts.length) add('menu', '作者菜单（深度）', 'fail', '菜单打开了，但里面没有 role=menuitem 的条目：X 可能改了菜单结构');
          else if (pick.state === 'none') add('menu', '作者菜单（深度）', 'warn', `菜单有 ${texts.length} 项，但没找到「关注 @作者」：这条可能是你自己的推文，换一条别人的再测；也可能是 X 改了菜单文字`);
          else add('menu', '作者菜单（深度）', 'ok', `菜单有 ${texts.length} 项，能识别「${pick.state === 'follow' ? '关注' : '取消关注（已关注）'}」项`);
        }
      }
    }
    return checks;
  }

  // ========== 快捷键触发采集 ==========
  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (msg.type === 'DIAGNOSE') {
      runDiagnose(!!msg.deep).then((checks) => sendResponse({ ok: true, checks, pageType: detectPageType(), path: location.pathname }))
        .catch((e) => sendResponse({ ok: false, error: String((e && e.message) || e) }));
      return true;      // 异步响应
    }
    if (msg.type === 'TRIGGER_COLLECT') {
      document.querySelectorAll('article').forEach((article) => scanNode(article));
      sendResponse({ ok: true });
    }
    return false;
  });

  async function init() {
    await loadConfig();
    await loadDailyLikes();
    await loadDailyFollows();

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
