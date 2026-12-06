/* X 时间流图片收集器 —— content script
   职责：从 DOM 抓图片、反查推文信息、去重后交给 background 下载。
   下载队列/重试/统计都在 background，页面刷新不丢。 */
(() => {
  if (window.__xidlInjected) return;
  window.__xidlInjected = true;

  const L = globalThis.XIDL;
  if (!L) { console.warn("[X图片] lib.js 未加载"); return; }

  // ---------- 状态 ----------
  const SEEN_CAP = 8000;               // 防长时间浏览内存无限增长
  const seen = new Set();              // 本页已提交给 background 的 mediaKey
  function markSeen(key) {
    seen.add(key);
    if (seen.size > SEEN_CAP) {
      // Set 保持插入顺序，删掉最早的 1/4
      const drop = Math.floor(SEEN_CAP / 4);
      let i = 0;
      for (const k of seen) { seen.delete(k); if (++i >= drop) break; }
    }
  }
  const perTweetCount = new Map();     // tweetId -> 已收张数
  let bgState = null;                  // 来自 background 的最新状态
  let hoverMode = false;
  let autoScrollTimer = null;
  let enabled = true;

  // ---------- 推文信息提取 ----------
  const STATUS_RE = /^\/([A-Za-z0-9_]+)\/status\/(\d+)/;

  function tweetInfoFor(el) {
    let node = el;
    for (let i = 0; i < 12 && node; i++, node = node.parentElement) {
      if (node.nodeType !== 1) continue;
      if (node.tagName === "ARTICLE") return infoFromArticle(node);
    }
    return null;
  }

  function infoFromArticle(article) {
    let screenName = "", tweetId = "";
    const links = article.querySelectorAll('a[href*="/status/"]');
    for (const a of links) {
      const m = STATUS_RE.exec(new URL(a.getAttribute("href"), location.origin).pathname);
      if (m) { screenName = m[1]; tweetId = m[2]; break; }
    }
    if (!tweetId) {
      const ul = article.querySelector('a[href^="/"]');
      if (ul) {
        const seg = (ul.getAttribute("href") || "").split("/").filter(Boolean)[0];
        if (seg) screenName = seg;
      }
    }
    const timeEl = article.querySelector("time[datetime]");
    const dateMs = timeEl ? Date.parse(timeEl.getAttribute("datetime")) || 0 : 0;
    const isRetweet = !!article.querySelector('[data-testid="socialContext"]');
    return { screenName, tweetId, dateMs, isRetweet };
  }

  // ---------- 单张图片处理 ----------
  function handleImg(img) {
    if (!img || img.dataset.__xidlSeen === "1") return false;
    if (hoverMode && !img.matches(":hover")) return false;

    const base = img.currentSrc || img.getAttribute("src") || "";
    const best = L.pickLargestFromSrcset(img.getAttribute("srcset"), base);
    const orig = L.toOrig(best);
    if (!orig) return false;
    if (seen.has(orig.key)) return false;

    const info = tweetInfoFor(img);
    if (!info) return false;

    // 同一推文张数上限（页面侧先挡一层，减少无效消息）
    const tKey = info.tweetId || "";
    const n = perTweetCount.get(tKey) || 0;

    markSeen(orig.key);
    img.dataset.__xidlSeen = "1";
    if (tKey) perTweetCount.set(tKey, n + 1);

    send({
      type: "xidl:enqueue",
      items: [{
        url: orig.url,
        screenName: info.screenName,
        tweetId: info.tweetId,
        dateMs: info.dateMs,
        isRetweet: info.isRetweet,
        index: n,
        width: img.naturalWidth || 0,
        height: img.naturalHeight || 0,
      }],
    });
    bumpLocal(orig.key);
    return true;
  }

  function scanNode(node) {
    if (!node || node.nodeType !== 1) return 0;
    let added = 0;
    if (node.tagName === "IMG") added += handleImg(node) ? 1 : 0;
    const imgs = node.querySelectorAll?.('img[src*="pbs.twimg.com/media/"], img[srcset*="pbs.twimg.com/media/"]');
    if (imgs) for (const i of imgs) added += handleImg(i) ? 1 : 0;
    return added;
  }

  function scanAll() {
    let added = 0;
    document.querySelectorAll('article').forEach((a) => { added += scanNode(a); });
    return added;
  }

  // ---------- 消息 ----------
  function send(msg) {
    try {
      chrome.runtime.sendMessage(msg, (resp) => {
        if (chrome.runtime.lastError) return;
        if (resp && resp.state) applyState(resp.state);
      });
    } catch (e) { /* 扩展被重载时忽略 */ }
  }

  // ---------- 自动滚动 ----------
  function startAutoScroll() {
    stopAutoScroll();
    autoScrollTimer = setInterval(() => {
      if (!enabled) return;
      window.scrollBy(0, Math.round(window.innerHeight * 0.85));
      setTimeout(scanAll, 400);
    }, 1100);
  }
  function stopAutoScroll() {
    if (autoScrollTimer) clearInterval(autoScrollTimer);
    autoScrollTimer = null;
  }

  // ---------- 面板 ----------
  const panel = document.createElement("div");
  panel.id = "__xidl-panel";
  panel.innerHTML = `
    <div class="xidl-head">
      <span class="xidl-title">X 图片下载</span>
      <span class="xidl-badge" id="xidl-badge">0</span>
      <button id="xidl-min" class="xidl-min" title="收起">—</button>
    </div>
    <div class="xidl-body">
      <div class="xidl-row">
        <label><input type="checkbox" id="xidl-enabled" checked> 启用</label>
        <label><input type="checkbox" id="xidl-scroll"> 自动滚动</label>
        <label title="只收集鼠标悬停的图"><input type="checkbox" id="xidl-hover"> 悬停才收</label>
      </div>
      <div class="xidl-stat">
        <span>发现 <b id="xidl-found">0</b></span>
        <span>完成 <b id="xidl-done">0</b></span>
        <span>失败 <b id="xidl-failed">0</b></span>
        <span>队列 <b id="xidl-queued">0</b></span>
      </div>
      <div class="xidl-bar"><i id="xidl-bar-fill"></i></div>
      <div class="xidl-size" id="xidl-size">已下载 0 B</div>
      <div class="xidl-actions">
        <button id="xidl-pause">暂停</button>
        <button id="xidl-retry" title="重试失败项">重试</button>
        <button id="xidl-open" title="打开下载目录">目录</button>
      </div>
      <details class="xidl-adv">
        <summary>高级设置</summary>
        <label class="xidl-fld">保存到子目录
          <input id="xidl-root" type="text" placeholder="X图片">
        </label>
        <label class="xidl-fld">文件名模板
          <input id="xidl-tpl" type="text" placeholder="{tweetId}_{mediaId}">
        </label>
        <div class="xidl-tpl-tip">可用：{user} {tweetId} {mediaId} {date} {time} {index} {ext}</div>
        <label class="xidl-fld">黑名单用户（逗号分隔）
          <input id="xidl-block" type="text" placeholder="spam_account">
        </label>
        <label class="xidl-fld">只收这些用户（留空=全部）
          <input id="xidl-allow" type="text" placeholder="friend_a, friend_b">
        </label>
        <div class="xidl-row2">
          <label><input type="checkbox" id="xidl-month"> 按月归档</label>
          <label><input type="checkbox" id="xidl-retweet"> 跳过转推</label>
        </div>
        <div class="xidl-row2">
          <label class="xidl-num">最小尺寸
            <input id="xidl-mindim" type="number" min="0" step="50" placeholder="0">
          </label>
          <label class="xidl-num">最多天数
            <input id="xidl-maxage" type="number" min="0" placeholder="0">
          </label>
        </div>
        <div class="xidl-row2">
          <label class="xidl-num">单推最多
            <input id="xidl-maxper" type="number" min="0" placeholder="0">
          </label>
          <label class="xidl-num">并发
            <input id="xidl-conc" type="number" min="1" max="5" placeholder="2">
          </label>
        </div>
        <div class="xidl-actions2">
          <button id="xidl-save">保存</button>
          <button id="xidl-clearhist" title="清空已下载记录，让旧图可重新下载">清空记录</button>
        </div>
        <div class="xidl-tip" id="xidl-tip"></div>
      </details>
    </div>
  `;
  (document.body || document.documentElement).appendChild(panel);

  const ui = {
    badge: panel.querySelector("#xidl-badge"),
    found: panel.querySelector("#xidl-found"),
    done: panel.querySelector("#xidl-done"),
    failed: panel.querySelector("#xidl-failed"),
    queued: panel.querySelector("#xidl-queued"),
    barFill: panel.querySelector("#xidl-bar-fill"),
    size: panel.querySelector("#xidl-size"),
    enabled: panel.querySelector("#xidl-enabled"),
    scrollToggle: panel.querySelector("#xidl-scroll"),
    hover: panel.querySelector("#xidl-hover"),
    pause: panel.querySelector("#xidl-pause"),
    retry: panel.querySelector("#xidl-retry"),
    open: panel.querySelector("#xidl-open"),
    root: panel.querySelector("#xidl-root"),
    tpl: panel.querySelector("#xidl-tpl"),
    block: panel.querySelector("#xidl-block"),
    allow: panel.querySelector("#xidl-allow"),
    month: panel.querySelector("#xidl-month"),
    retweet: panel.querySelector("#xidl-retweet"),
    mindim: panel.querySelector("#xidl-mindim"),
    maxage: panel.querySelector("#xidl-maxage"),
    maxper: panel.querySelector("#xidl-maxper"),
    conc: panel.querySelector("#xidl-conc"),
    save: panel.querySelector("#xidl-save"),
    clearhist: panel.querySelector("#xidl-clearhist"),
    tip: panel.querySelector("#xidl-tip"),
  };

  let localFound = 0;
  function bumpLocal() { localFound++; ui.badge.textContent = localFound; }

  function applyState(s) {
    if (!s) return;
    bgState = s;
    const st = s.stats || {};
    ui.found.textContent = st.found || 0;
    ui.done.textContent = st.done || 0;
    ui.failed.textContent = st.failed || 0;
    ui.queued.textContent = s.queued || 0;
    ui.size.textContent = "已下载 " + L.humanBytes(st.bytes || 0);
    // 分母 = 已完成 + 排队中 + 下载中 + 失败（队列/进行中都只在顶层，不在 stats 里）
    const total = (st.done || 0) + (st.failed || 0) + (s.queued || 0) + (s.inflight || 0);
    const pct = total > 0 ? Math.round(((st.done || 0) / total) * 100) : 0;
    ui.barFill.style.width = pct + "%";
    ui.pause.textContent = s.paused ? "继续" : "暂停";
    ui.pause.classList.toggle("xidl-paused", !!s.paused);

    // 用设置同步表单（避免打字被覆盖：只在未聚焦时写）
    const cfg = s.settings || {};
    if (document.activeElement !== ui.root) ui.root.value = cfg.rootFolder || "";
    if (document.activeElement !== ui.tpl) ui.tpl.value = cfg.filenameTemplate || "";
    if (document.activeElement !== ui.block) ui.block.value = cfg.userBlock || "";
    if (document.activeElement !== ui.allow) ui.allow.value = cfg.userAllow || "";
    if (document.activeElement !== ui.mindim) ui.mindim.value = cfg.minDimension || "";
    if (document.activeElement !== ui.maxage) ui.maxage.value = cfg.maxAgeDays || "";
    if (document.activeElement !== ui.maxper) ui.maxper.value = cfg.maxPerTweet || "";
    if (document.activeElement !== ui.conc) ui.conc.value = cfg.concurrency || 2;
    ui.month.checked = !!cfg.archiveByMonth;
    ui.retweet.checked = !!cfg.skipRetweets;
    if (typeof cfg.enabled === "boolean" && document.activeElement !== ui.enabled) {
      ui.enabled.checked = cfg.enabled;
      enabled = cfg.enabled;
      if (!enabled) { stopAutoScroll(); ui.scrollToggle.checked = false; }
    }
  }

  // ---------- 控件事件 ----------
  ui.enabled.addEventListener("change", (e) => {
    enabled = e.target.checked;
    if (!enabled) { stopAutoScroll(); ui.scrollToggle.checked = false; }
    send({ type: "xidl:setSettings", patch: { enabled } });
  });
  ui.scrollToggle.addEventListener("change", (e) => {
    e.target.checked ? startAutoScroll() : stopAutoScroll();
  });
  ui.hover.addEventListener("change", (e) => {
    hoverMode = e.target.checked;
    ui.tip.textContent = hoverMode ? "悬停模式：只收集鼠标指着的图" : "";
  });
  ui.pause.addEventListener("click", () => {
    const isPaused = bgState && bgState.paused;
    send({ type: isPaused ? "xidl:resume" : "xidl:pause" });
  });
  ui.retry.addEventListener("click", () => send({ type: "xidl:retryFailed" }));
  ui.open.addEventListener("click", () => {
    chrome.runtime.sendMessage({ type: "xidl:openFolder" }, () => void chrome.runtime.lastError);
  });
  ui.save.addEventListener("click", () => {
    const patch = {
      rootFolder: ui.root.value.trim() || "X图片",
      filenameTemplate: ui.tpl.value.trim() || L.DEFAULT_TEMPLATE,
      userBlock: ui.block.value.trim(),
      userAllow: ui.allow.value.trim(),
      archiveByMonth: ui.month.checked,
      skipRetweets: ui.retweet.checked,
      minDimension: Number(ui.mindim.value) || 0,
      maxAgeDays: Number(ui.maxage.value) || 0,
      maxPerTweet: Number(ui.maxper.value) || 0,
      concurrency: Math.max(1, Math.min(5, Number(ui.conc.value) || 2)),
    };
    send({ type: "xidl:setSettings", patch });
    ui.tip.textContent = "已保存";
    setTimeout(() => { ui.tip.textContent = ""; }, 1500);
  });
  ui.clearhist.addEventListener("click", () => {
    if (!confirm("清空下载记录？清空后已下过的图会重新出现在队列里（文件不会删除）。")) return;
    seen.clear();
    perTweetCount.clear();
    document.querySelectorAll("img[data-__xidl-seen]").forEach((i) => delete i.dataset.__xidlSeen);
    send({ type: "xidl:clearHistory" });
    ui.tip.textContent = "记录已清空";
  });
  panel.querySelector("#xidl-min").addEventListener("click", () => panel.classList.toggle("xidl-collapsed"));

  // ---------- MutationObserver ----------
  let moTimer = null;
  const pending = new Set();
  const mo = new MutationObserver((records) => {
    for (const r of records) {
      for (const n of r.addedNodes) {
        if (n.nodeType !== 1) continue;
        if (n.id === "__xidl-panel" || n.closest?.("#__xidl-panel")) continue;
        pending.add(n);
      }
    }
    if (!pending.size || moTimer) return;
    moTimer = setTimeout(() => {
      moTimer = null;
      const roots = Array.from(pending);
      pending.clear();
      if (!enabled) return;
      for (const r of roots) scanNode(r);
    }, 300);
  });
  mo.observe(document.body || document.documentElement, { childList: true, subtree: true });

  // 图片加载完成后再判一次尺寸（lazy-load 时 naturalWidth 还是 0）
  document.addEventListener("load", (e) => {
    const t = e.target;
    if (t && t.tagName === "IMG" && enabled) handleImg(t);
  }, true);

  // ---------- 快捷键 ----------
  document.addEventListener("keydown", (e) => {
    if (!(e.altKey && e.shiftKey)) return;
    const k = e.key.toLowerCase();
    if (k === "d") { e.preventDefault(); panel.classList.toggle("xidl-collapsed"); }
    else if (k === "p") { e.preventDefault(); ui.pause.click(); }
    else if (k === "s") { e.preventDefault(); ui.scrollToggle.click(); }
    else if (k === "x") { e.preventDefault(); ui.enabled.click(); }
  });

  // ---------- 接收 background 推送 ----------
  chrome.runtime.onMessage.addListener((msg) => {
    if (msg && msg.type === "xidl:state") applyState(msg.state);
  });

  // ---------- 启动 ----------
  send({ type: "xidl:getState" });
  setTimeout(scanAll, 900);
  setTimeout(scanAll, 3000);
})();
