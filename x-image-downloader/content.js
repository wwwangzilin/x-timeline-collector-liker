/* X 时间流图片收集器 —— content script */
(() => {
  if (window.__xImgDL) return; // 防重复注入
  window.__xImgDL = true;

  // ---------- 原图 URL 提取 ----------
  const MEDIA_PATH_RE = /^\/media\/([A-Za-z0-9_-]+)(?:\.([A-Za-z0-9]{2,4}))?$/;
  function toOrig(rawUrl) {
    if (!rawUrl || typeof rawUrl !== "string") return null;
    let u;
    try { u = new URL(rawUrl, "https://x.com/"); } catch { return null; }
    if (u.hostname !== "pbs.twimg.com") return null;
    const m = MEDIA_PATH_RE.exec(u.pathname);
    if (!m) return null;
    const mediaId = m[1];
    let format = (u.searchParams.get("format") || m[2] || "jpg").toLowerCase();
    if (format === "jpeg") format = "jpg";
    return {
      mediaId,
      format,
      url: `https://pbs.twimg.com/media/${mediaId}?format=${format}&name=orig`,
      key: `${mediaId}.${format}`,
    };
  }

  // ---------- 从 DOM 反查推文信息 ----------
  const STATUS_RE = /^\/([A-Za-z0-9_]+)\/status\/(\d+)/;
  function tweetInfoFor(el) {
    let node = el;
    for (let i = 0; i < 12 && node; i++, node = node.parentElement) {
      if (node.nodeType !== 1) continue;
      if (node.tagName === "ARTICLE") {
        // article 内找 /user/status/id 链接
        const links = node.querySelectorAll('a[href*="/status/"]');
        for (const a of links) {
          const mm = STATUS_RE.exec(new URL(a.href, location.origin).pathname);
          if (mm) return { screenName: mm[1], tweetId: mm[2] };
        }
        // 兜底：article 内第一个 /用户名 链接
        const ul = node.querySelector('a[href^="/"]');
        if (ul) {
          const seg = ul.getAttribute("href").split("/").filter(Boolean)[0];
          if (seg) return { screenName: seg, tweetId: `unknown_${Date.now()}` };
        }
      }
    }
    return null;
  }

  // ---------- 采集 ----------
  const seen = new Set();          // mediaKey 去重
  const queue = [];                // 待下载
  let stats = { found: 0 };

  function collectFrom(root = document) {
    const imgs = root.querySelectorAll('img[src*="pbs.twimg.com/media/"], img[srcset*="pbs.twimg.com/media/"]');
    let added = 0;
    for (const img of imgs) if (handleImg(img)) added++;
    return added;
  }

  function handleImg(img) {
    if (!img || img.dataset?.__xidSeen === "1") return false;
    // srcset 里挑最大那张
    let best = img.currentSrc || img.src;
    if (img.srcset) {
      for (const part of img.srcset.split(",")) {
        const url = part.trim().split(/\s+/)[0];
        if (url && url.length > (best || "").length) best = url;
      }
    }
    const orig = toOrig(best);
    if (!orig || seen.has(orig.key)) return false;
    const info = tweetInfoFor(img);
    if (!info) return false;
    seen.add(orig.key);
    img.dataset.__xidSeen = "1";
    queue.push({ ...orig, ...info });
    stats.found = seen.size;
    updateBadge();
    if (state.auto) flush();
    return true;
  }

  // ---------- 状态 & 设置 ----------
  const state = {
    auto: true,           // 边看边存 开关
    autoScroll: false,    // 自动滚动 开关
    delayMs: 350,         // 下载间隔，防限流
    downloading: false,
  };

  // ---------- 下载 ----------
  async function flush() {
    if (state.downloading || queue.length === 0) return;
    state.downloading = true;
    while (queue.length) {
      const item = queue.shift();
      // 每张之间限速，避免 pbs.twimg.com 触发限流
      const safeUser = (item.screenName || "unknown").replace(/[^A-Za-z0-9_]/g, "");
      const filename = `X图片/${safeUser}/${item.tweetId}_${item.mediaId}.${item.format}`;
      try {
        await sendMessage({
          type: "download",
          url: item.url,
          filename,
        });
        stats.done = (stats.done || 0) + 1;
      } catch (e) {
        console.warn("[X图片] 下载失败", item.url, e);
        stats.failed = (stats.failed || 0) + 1;
      } finally {
        await sleep(state.delayMs);
      }
      updateBadge();
    }
    state.downloading = false;
  }

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  function sendMessage(msg) {
    return new Promise((resolve, reject) => {
      chrome.runtime.sendMessage(msg, (resp) => {
        if (chrome.runtime.lastError) return reject(chrome.runtime.lastError);
        if (!resp || !resp.ok) return reject(new Error(resp?.error || "unknown"));
        resolve(resp);
      });
    });
  }

  // ---------- 自动滚动 ----------
  let scrollTimer = null;
  function startAutoScroll() {
    stopAutoScroll();
    scrollTimer = setInterval(() => {
      if (!state.autoScroll) return stopAutoScroll();
      window.scrollBy(0, Math.round(window.innerHeight * 0.85));
      collectFrom(); // 滚动后立刻扫一遍
    }, 900);
  }
  function stopAutoScroll() {
    if (scrollTimer) clearInterval(scrollTimer);
    scrollTimer = null;
  }

  // ---------- MutationObserver ----------
  // 防递归：collectFrom 只读 DOM，不改 DOM；但面板自身变动也不应触发采集
  let moScheduled = false;
  const pendingRoots = new Set();
  const mo = new MutationObserver((records) => {
    let touched = false;
    for (const r of records) {
      for (const n of r.addedNodes) {
        if (n.nodeType !== 1) continue;
        if (seenEl(n) || n.closest?.("#__x-imgdl-panel")) continue;
        pendingRoots.add(n);
        touched = true;
      }
    }
    if (!touched || moScheduled) return;
    moScheduled = true;
    // 合并同一轮变动，避免每条推文都扫全页
    setTimeout(() => {
      moScheduled = false;
      const roots = Array.from(pendingRoots);
      pendingRoots.clear();
      for (const root of roots) scanNode(root);
    }, 250);
  });
  function seenEl(n) { return n.nodeType === 1 && n.id === "__x-imgdl-panel"; }
  mo.observe(document.body || document.documentElement, { childList: true, subtree: true });

  // 扫描单个节点：节点自身是 img 也要算，子节点也要算
  function scanNode(node) {
    const hits = [];
    if (node.tagName === "IMG") hits.push(node);
    node.querySelectorAll?.('img[src*="pbs.twimg.com/media/"], img[srcset*="pbs.twimg.com/media/"]').forEach((i) => hits.push(i));
    for (const img of hits) handleImg(img);
  }

  // ---------- 悬浮面板 ----------
  const panel = document.createElement("div");
  panel.id = "__x-imgdl-panel";
  panel.innerHTML = `
    <div class="xid-head">
      <span class="xid-title">X 图片下载</span>
      <button id="xid-min" class="xid-min" title="收起">—</button>
    </div>
    <div class="xid-body">
      <div class="xid-row">
        <label><input type="checkbox" id="xid-auto" checked> 边看边存</label>
        <label><input type="checkbox" id="xid-scroll"> 自动滚动</label>
      </div>
      <div class="xid-stat">
        <span>已发现 <b id="xid-found">0</b></span>
        <span>已下载 <b id="xid-done">0</b></span>
        <span>失败 <b id="xid-failed">0</b></span>
      </div>
      <div class="xid-actions">
        <button id="xid-flush">立即下载队列</button>
        <button id="xid-reset" title="清空去重记录">重置</button>
      </div>
      <div class="xid-tip">滚动页面即可自动收集；已去重</div>
    </div>
  `;
  (document.body || document.documentElement).appendChild(panel);

  const $ = (id) => panel.querySelector("#" + id);
  function updateBadge() {
    $("xid-found").textContent = stats.found;
    $("xid-done").textContent = stats.done || 0;
    $("xid-failed").textContent = stats.failed || 0;
  }
  $("xid-auto").addEventListener("change", (e) => {
    state.auto = e.target.checked;
    saveSettings();
    if (state.auto) flush();
  });
  $("xid-scroll").addEventListener("change", (e) => {
    state.autoScroll = e.target.checked;
    saveSettings();
    if (state.autoScroll) startAutoScroll(); else stopAutoScroll();
  });

  function saveSettings() {
    try { chrome.storage?.local.set({ auto: state.auto, autoScroll: state.autoScroll, delayMs: state.delayMs }); } catch {}
  }
  function loadSettings() {
    try {
      chrome.storage?.local.get(["auto", "autoScroll", "delayMs"], (v) => {
        if (!v || chrome.runtime.lastError) return;
        if (typeof v.auto === "boolean") { state.auto = v.auto; $("xid-auto").checked = v.auto; }
        if (typeof v.autoScroll === "boolean") {
          state.autoScroll = v.autoScroll; $("xid-scroll").checked = v.autoScroll;
          if (v.autoScroll) startAutoScroll();
        }
        if (typeof v.delayMs === "number") state.delayMs = v.delayMs;
      });
    } catch {}
  }
  loadSettings();
  $("xid-flush").addEventListener("click", () => flush());
  $("xid-reset").addEventListener("click", () => {
    seen.clear(); queue.length = 0; stats = { found: 0 };
    updateBadge();
  });
  $("xid-min").addEventListener("click", () => panel.classList.toggle("xid-collapsed"));

  // 初始扫描
  setTimeout(() => collectFrom(), 800);
  updateBadge();
})();
