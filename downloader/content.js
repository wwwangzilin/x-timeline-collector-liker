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
  let autoScrollTimer = null;   // setTimeout 句柄
  let enabled = true;
  let apiGood = 0;                    // 自检用：通过"有作者和推文 ID"校验的接口条目累计数
  let apiLastOk = 0;                   // 最近一次从接口成功提取到图片的时间
  let apiOldestMs = 0;                 // 归档期间接口数据里"滚到的最旧原创推文时间"

  // ---------- 推文信息提取 ----------
  const STATUS_RE = /^\/([A-Za-z0-9_]+)\/status\/(\d+)/;

  // /用户/status/推文ID/photo/N —— N 是这张图在推文里的序号(从 1 起)
  const PHOTO_RE = /^\/([A-Za-z0-9_]+)\/status\/(\d+)(?:\/photo\/(\d+))?/;

  function photoIndexOf(img) {
    const a = img.closest && img.closest('a[href*="/photo/"]');
    if (!a) return undefined;
    const m = PHOTO_RE.exec(new URL(a.getAttribute("href"), location.origin).pathname);
    return m && m[3] ? Number(m[3]) - 1 : undefined;
  }

  function tweetInfoFor(el) {
    let node = el;
    for (let i = 0; i < 12 && node; i++, node = node.parentElement) {
      if (node.nodeType !== 1) continue;
      if (node.tagName === "ARTICLE") return infoFromArticle(node);
    }
    // 账号「媒体」标签页是图片网格，没有 <article>：图片外面包着指向 /用户/status/ID/photo/N 的链接。
    // 这种页面拿不到发布时间(dateMs=0)，所以「最多天数」过滤和 {date} 文件名在此无效。
    const a = el.closest && el.closest('a[href*="/status/"]');
    if (a) {
      const m = PHOTO_RE.exec(new URL(a.getAttribute("href"), location.origin).pathname);
      if (m) return { screenName: m[1], tweetId: m[2], dateMs: 0, isRetweet: false };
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
  /** 接口模式是否在起作用：开关打开，且最近 30 秒内确实从接口里提取到过图片（解析失效时自动退回 DOM）。 */
  function apiActive() {
    const cfg = (bgState && bgState.settings) || {};
    return cfg.useApi !== false && !hoverMode && Date.now() - apiLastOk < 30000;
  }

  function handleImg(img) {
    if (!img || img.dataset.__xidlSeen === "1") return false;
    if (apiActive()) return false;      // 接口已经提供了更完整的数据（全部张数/时间/尺寸）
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

    const pIdx = photoIndexOf(img);
    send({
      type: "xidl:enqueue",
      items: [{
        url: orig.url,
        screenName: info.screenName,
        tweetId: info.tweetId,
        dateMs: info.dateMs,
        isRetweet: info.isRetweet,
        index: pIdx != null ? pIdx : n,
      }],
    }, noteBatch);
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
    document.querySelectorAll('article, main a[href*="/status/"][href*="/photo/"]')
      .forEach((a) => { added += scanNode(a); });
    return added;
  }

  // ---------- 接口数据（inject.js 在 MAIN world 里拦截 GraphQL 响应后 postMessage 过来）----------
  function onApiItems(items) {
    const cfg = (bgState && bgState.settings) || {};
    if (cfg.useApi === false) return;
    const wantVideo = !!cfg.downloadVideos;
    const good = items.filter((it) => it && typeof it.url === "string" && it.screenName && it.tweetId);
    if (!good.length) return;       // 取不到作者/ID 说明接口结构变了：不记 apiLastOk，让 DOM 路径继续工作
    apiLastOk = Date.now();
    apiGood += good.length;

    for (const it of good) {
      if (it.dateTrack && it.dateMs) apiOldestMs = apiOldestMs ? Math.min(apiOldestMs, it.dateMs) : it.dateMs;
    }
    if (!enabled || hoverMode) return;

    const fresh = [];
    for (const it of good) {
      const isVideo = it.kind === "video" || it.kind === "gif";
      if (isVideo && !wantVideo) continue;
      const orig = isVideo ? L.toVideo(it.url, it.mediaId) : L.toOrig(it.url);
      if (!orig || seen.has(orig.key)) continue;
      markSeen(orig.key);
      fresh.push({
        kind: isVideo ? it.kind : undefined, mediaId: isVideo ? orig.mediaId : undefined,
        url: orig.url, screenName: it.screenName, tweetId: it.tweetId, dateMs: it.dateMs || 0,
        isRetweet: !!it.isRetweet, index: it.index || 0, text: it.text || "",
        width: it.width || 0, height: it.height || 0, fromApi: true, stats: it.stats,
      });
      bumpLocal();
    }
    if (fresh.length) send({ type: "xidl:enqueue", items: fresh }, noteBatch);
  }

  window.addEventListener("message", (ev) => {
    if (ev.source !== window) return;
    const d = ev.data;
    if (d && d.__xidl === "media" && Array.isArray(d.items)) {
      try { onApiItems(d.items); } catch (e) { /* ignore */ }
    }
  });

  // ---------- 自检 ----------
  function pingHook() {
    return new Promise((resolve) => {
      const onMsg = (ev) => {
        if (ev.source !== window || !ev.data || ev.data.__xidl !== "pong") return;
        window.removeEventListener("message", onMsg); clearTimeout(timer); resolve(ev.data.diag || {});
      };
      const timer = setTimeout(() => { window.removeEventListener("message", onMsg); resolve(null); }, 700);
      window.addEventListener("message", onMsg);
      window.postMessage({ __xidl: "ping" }, window.location.origin);
    });
  }

  async function diagnoseDownloader() {
    const checks = [];
    const add = (id, label, status, detail) => checks.push({ id, label, status, detail });
    const cfg = (bgState && bgState.settings) || {};

    const hook = await pingHook();
    if (!hook) {
      add("dl.hook", "接口钩子", "fail", "钩子没有运行：先刷新页面；还不行的话检查浏览器是否 Chrome/Edge 111 以上");
    } else if (cfg.useApi === false) {
      add("dl.hook", "接口钩子", "ok", "已运行（接口模式在设置里被关闭，当前只用页面 DOM）");
    } else {
      add("dl.hook", "接口钩子", "ok", `已运行，捕获 ${hook.gql || 0} 个接口请求`);
      if (!hook.gql) add("dl.api", "接口数据解析", "warn", "还没捕获到接口请求：往下滚一屏再测一次");
      else if (!hook.withMedia) add("dl.api", "接口数据解析", "warn", "接口响应里没有图片（这一页可能确实没图，换个有图的页面再测）");
      else if (!hook.parsed) add("dl.api", "接口数据解析", "fail", `${hook.withMedia} 个响应里有图，但一张都提取不出来：X 可能改了接口数据结构（已自动退回页面 DOM 模式）`);
      else if (!apiGood) add("dl.api", "接口数据解析", "fail", `提取到 ${hook.parsed} 张图，但读不到作者或推文 ID：X 可能改了字段名`);
      else add("dl.api", "接口数据解析", "ok", `${hook.withMedia} 个带图响应，提取 ${hook.parsed} 张，可用 ${apiGood} 张`);
    }

    const imgs = Array.from(document.querySelectorAll('article img[src*="pbs.twimg.com/media"], a[href*="/status/"] img[src*="pbs.twimg.com/media"]'));
    if (!imgs.length) {
      add("dl.dom", "页面图片（DOM 模式）", "warn", "当前屏幕上没有推文图片，换个有图的页面再测");
    } else {
      const info = tweetInfoFor(imgs[0]);
      if (info && info.screenName && info.tweetId) add("dl.dom", "页面图片（DOM 模式）", "ok", `找到 ${imgs.length} 张，能读出作者和推文 ID`);
      else add("dl.dom", "页面图片（DOM 模式）", "fail", `找到 ${imgs.length} 张图，但读不出作者或推文 ID：X 可能改了页面结构`);
    }

    if (bgState) {
      if (cfg.enabled === false) add("dl.bg", "下载队列", "warn", "图片下载在设置里被关闭了");
      else if (bgState.paused) add("dl.bg", "下载队列", "warn", bgState.pausedReason || "队列已暂停");
      else add("dl.bg", "下载队列", "ok", `运行中：队列 ${bgState.queued || 0}，进行中 ${bgState.inflight || 0}，失败 ${(bgState.stats && bgState.stats.failed) || 0}`);
    } else {
      add("dl.bg", "下载队列", "warn", "还没收到后台状态，稍后再测");
    }
    return checks;
  }

  // ---------- 消息 ----------
  // 增量归档：后台说"这一批全是已经下载过的"，就累计；出现新图就清零。累计够了就停（见 tick）。
  let knownStreak = 0;
  function noteBatch(resp) {
    if (!resp || !resp.ok) return;
    if (resp.added > 0) knownStreak = 0; else knownStreak += resp.dup || 0;
  }

  function send(msg, cb) {
    try {
      chrome.runtime.sendMessage(msg, (resp) => {
        if (chrome.runtime.lastError) return;
        if (cb) cb(resp);
        if (resp && resp.state) applyState(resp.state);
      });
    } catch (e) { /* 扩展被重载时忽略 */ }
  }

  // ---------- 自动滚动 / 整号归档 ----------
  const IDLE_STOP = 8;        // 归档模式：连续这么多轮既没新图、页面也不再变长 → 视为到底
  const BACKPRESSURE = 300;   // 后台排队超过这个数先别滚，免得队列溢出把新图丢掉
  let scrollRun = null;

  function isProfileMediaPage() { return /\/media\/?$/.test(location.pathname); }

  function archivePage() { return L.archivePageKind(location.pathname, location.search); }
  function profilePageOk() { return !!archivePage(); }

  /** 当前已加载的最旧一条原创推文时间（跳过带 socialContext 的置顶/转推，它们的时间不代表时间线位置）。 */
  function oldestLoadedMs() {
    const arts = document.querySelectorAll("article");
    for (let i = arts.length - 1; i >= 0; i--) {
      if (arts[i].querySelector('[data-testid="socialContext"]')) continue;
      const t = arts[i].querySelector("time[datetime]");
      const ms = t ? Date.parse(t.getAttribute("datetime")) : 0;
      if (ms) return ms;
    }
    return 0;
  }

  function tryClickRetry() {
    for (const b of document.querySelectorAll('main button, main [role="button"]')) {
      if (/^(retry|try again|重试|再试一次)$/i.test((b.textContent || "").trim())) { b.click(); return true; }
    }
    return false;
  }

  function setStatus(text) { if (ui && ui.status) ui.status.textContent = text || ""; }

  function startAutoScroll(opts) {
    stopAutoScroll();
    // 采集器也有自动滚动；两个同时滚会互相打架。同一扩展的内容脚本共用隔离世界，用一个标志互斥。
    if (window.__xScrollOwner && window.__xScrollOwner !== "downloader") {
      setStatus("采集器的自动滚动正在运行，请先在 popup 里关闭它");
      return false;
    }
    window.__xScrollOwner = "downloader";
    apiOldestMs = 0;
    scrollRun = {
      archive: !!(opts && opts.archive),
      ticks: 0, idle: 0, agePast: 0,
      lastFound: localFound, startFound: localFound, lastH: 0,
    };
    scheduleTick();
    return true;
  }
  function stopAutoScroll() {
    if (autoScrollTimer) clearTimeout(autoScrollTimer);
    autoScrollTimer = null;
    scrollRun = null;
    if (window.__xScrollOwner === "downloader") window.__xScrollOwner = null;
    if (ui && ui.archive) {
      ui.archive.textContent = "整号归档";
      ui.archive.classList.remove("xidl-running");
    }
  }
  function scheduleTick() {
    autoScrollTimer = setTimeout(tick, 900 + Math.random() * 900);   // 随机间隔，别太像机器
  }
  function finishArchive(msg) {
    const n = scrollRun ? localFound - scrollRun.startFound : 0;
    stopAutoScroll();
    ui.scrollToggle.checked = false;
    setStatus(`${msg}，本次共发现 ${n} 张`);
    send({ type: "xidl:archiveFinished", found: n, msg });
    send({ type: "xidl:notify", title: "X 图片归档结束", message: `${msg}，本次共发现 ${n} 张` });
  }

  function tick() {
    autoScrollTimer = null;
    const run = scrollRun;
    if (!run) return;

    // 被关闭 / 暂停 / 后台排队太多时先等着，不计入"没新图"
    const bg = bgState || {};
    if (!enabled || bg.paused || (bg.queued || 0) >= BACKPRESSURE) {
      if (run.archive) setStatus(bg.paused ? (bg.pausedReason || "下载已暂停，归档等待中…") : "等待下载队列消化…");
      scheduleTick();
      return;
    }

    scanAll();
    const h = document.documentElement.scrollHeight;
    const gained = localFound - run.lastFound;
    if (run.ticks > 0) { (gained > 0 || h > run.lastH) ? (run.idle = 0) : run.idle++; }
    run.lastFound = localFound; run.lastH = h; run.ticks++;

    if (run.idle === 3 || run.idle === 6) tryClickRetry();   // X 偶尔在底部弹"重试"

    if (run.archive) {
      const maxAge = Number((bg.settings || {}).maxAgeDays || 0);
      const pg = archivePage();
      if (maxAge > 0 && !(pg && pg.byTweetDate === false)) {   // 书签按收藏时间排，不能用发布时间判断
        const oldest = apiOldestMs || oldestLoadedMs();
        run.agePast = oldest && Date.now() - oldest > maxAge * 86400000 ? run.agePast + 1 : 0;
        if (run.agePast >= 2) return finishArchive(`已滚到 ${maxAge} 天之前的推文`);
      }
      const stopKnown = Number((bg.settings || {}).archiveStopKnown || 0);
      if (stopKnown > 0 && knownStreak >= stopKnown) return finishArchive("已遇到之前下载过的内容（增量归档完成）");
      if (run.idle >= IDLE_STOP) return finishArchive("已到底或长时间没有新图");
      setStatus(`归档中… 已滚动 ${run.ticks} 屏，发现 ${localFound - run.startFound} 张`);
    }

    window.scrollBy(0, Math.round(window.innerHeight * (0.7 + Math.random() * 0.25)));
    setTimeout(scanAll, 400);
    scheduleTick();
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
      <div class="xidl-speed" id="xidl-speed"></div>
      <div class="xidl-actions">
        <button id="xidl-pause">暂停</button>
        <button id="xidl-retry" title="重试失败项">重试</button>
        <button id="xidl-open" title="打开下载目录">目录</button>
      </div>
      <div class="xidl-actions">
        <button id="xidl-archive" title="在账号主页/媒体页自动滚到底，把这个账号的图全收下来">整号归档</button>
      </div>
      <div class="xidl-status" id="xidl-status"></div>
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
        <label class="xidl-fld">文件夹结构
          <select id="xidl-foldermode">
            <option value="user">按用户名分：X图片/用户名/</option>
            <option value="flat">全部放一起：X图片/</option>
            <option value="month">同人按月分：X图片/用户名/2024-01/</option>
          </select>
        </label>
        <div class="xidl-row2">
          <label><input type="checkbox" id="xidl-retweet"> 跳过转推</label>
          <label title="同时下载视频和 GIF（mp4，体积大）。需要接口模式"><input type="checkbox" id="xidl-video"> 视频/GIF</label>
        </div>
        <div class="xidl-row2">
          <label class="xidl-chk" title="一次只下一张，求稳、不易被限流；速度比并发慢">
            <input type="checkbox" id="xidl-serial"> 串行（并发=1）
          </label>
          <label class="xidl-chk" title="队列里的图同时开下，内部最多同时 32 个。最快，但容易被限流、失败率也高">
            <input type="checkbox" id="xidl-unlimited"> 不限并发
          </label>
        </div>
        <div class="xidl-row2">
          <label title="读取 X 的接口响应：多图推文取全、有发布时间、尺寸直接可用。关掉则只用页面元素"><input type="checkbox" id="xidl-api"> 接口模式</label>
          <label title="与采集器共用作者黑/白名单（popup 里设置，右键菜单加的名单也生效）"><input type="checkbox" id="xidl-share"> 共用采集器名单</label>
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
          <label class="xidl-num" title="每分钟最多下载几张，防止被限流。0 = 不限">每分钟最多
            <input id="xidl-rate" type="number" min="0" max="600" placeholder="0">
          </label>
          <label class="xidl-num" title="只在这些小时下载，如 9-23 或 22-6。留空 = 全天">运行时段
            <input id="xidl-hours" type="text" placeholder="9-23">
          </label>
        </div>
        <div class="xidl-row2">
          <label class="xidl-num">单推最多
            <input id="xidl-maxper" type="number" min="0" placeholder="0">
          </label>
          <label class="xidl-num">并发
            <input id="xidl-conc" type="number" min="1" max="8" placeholder="2">
          </label>
        </div>
        <div class="xidl-actions2">
          <button id="xidl-save">保存</button>
          <button id="xidl-clearhist" title="清空已下载记录，让旧图可重新下载">清空记录</button>
        </div>
        <div class="xidl-actions2">
          <button id="xidl-exp-index" title="导出下载索引（CSV）：每张图对应的推文链接、正文、时间、尺寸">导出索引</button>
          <button id="xidl-exp-cfg" title="把当前设置导出成 JSON">导出配置</button>
          <button id="xidl-imp-cfg" title="从 JSON 导入设置（只接受已知项，数值会被限制在合法范围）">导入配置</button>
        </div>
        <input type="file" id="xidl-imp-file" accept="application/json,.json" hidden>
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
    archive: panel.querySelector("#xidl-archive"),
    status: panel.querySelector("#xidl-status"),
    root: panel.querySelector("#xidl-root"),
    tpl: panel.querySelector("#xidl-tpl"),
    block: panel.querySelector("#xidl-block"),
    allow: panel.querySelector("#xidl-allow"),
    folderMode: panel.querySelector("#xidl-foldermode"),
    rate: panel.querySelector("#xidl-rate"),
    hours: panel.querySelector("#xidl-hours"),
    retweet: panel.querySelector("#xidl-retweet"),
    video: panel.querySelector("#xidl-video"),
    api: panel.querySelector("#xidl-api"),
    share: panel.querySelector("#xidl-share"),
    mindim: panel.querySelector("#xidl-mindim"),
    maxage: panel.querySelector("#xidl-maxage"),
    maxper: panel.querySelector("#xidl-maxper"),
    conc: panel.querySelector("#xidl-conc"),
    serial: panel.querySelector("#xidl-serial"),
    unlimited: panel.querySelector("#xidl-unlimited"),
    speed: panel.querySelector("#xidl-speed"),
    save: panel.querySelector("#xidl-save"),
    clearhist: panel.querySelector("#xidl-clearhist"),
    expIndex: panel.querySelector("#xidl-exp-index"),
    expCfg: panel.querySelector("#xidl-exp-cfg"),
    impCfg: panel.querySelector("#xidl-imp-cfg"),
    impFile: panel.querySelector("#xidl-imp-file"),
    tip: panel.querySelector("#xidl-tip"),
  };

  let localFound = 0;
  function bumpLocal() { localFound++; ui.badge.textContent = localFound; }

  // ---------- 实时速度（用两次状态快照的差值算，不用额外请求）----------
  let spSample = null;
  function updateSpeed(st) {
    if (!ui.speed) return;
    const now = Date.now();
    const bytes = Number(st.bytes || 0), done = Number(st.done || 0);
    if (!spSample) { spSample = { t: now, bytes, done }; return; }
    const dt = (now - spSample.t) / 1000;
    if (dt < 1) return;                       // 至少间隔 1 秒再算，避免抖动
    const dB = bytes - spSample.bytes, dN = done - spSample.done;
    spSample = { t: now, bytes, done };
    if (dB < 0 || dN < 0) { ui.speed.textContent = ""; return; }   // 计数被重置
    if (!bytes && !done) { ui.speed.textContent = ""; return; }
    const rate = dB > 0 ? L.humanBytes(Math.round(dB / dt)) + "/s" : "—";
    const ppm = dN > 0 ? ` · ${Math.round((dN * 60) / dt)} 张/分` : "";
    ui.speed.textContent = rate + ppm;
  }

  function applyState(s) {
    if (!s) return;
    bgState = s;
    const st = s.stats || {};
    ui.found.textContent = st.found || 0;
    ui.done.textContent = st.done || 0;
    ui.failed.textContent = st.failed || 0;
    ui.queued.textContent = s.queued || 0;
    ui.size.textContent = "已下载 " + L.humanBytes(st.bytes || 0);
    updateSpeed(st);
    // 分母 = 已完成 + 排队中 + 下载中 + 失败（队列/进行中都只在顶层，不在 stats 里）
    const total = (st.done || 0) + (st.failed || 0) + (s.queued || 0) + (s.inflight || 0);
    const pct = total > 0 ? Math.round(((st.done || 0) / total) * 100) : 0;
    ui.barFill.style.width = pct + "%";
    ui.pause.textContent = s.paused ? "继续" : "暂停";
    ui.expIndex.textContent = s.indexCount ? `导出索引 (${s.indexCount})` : "导出索引";
    ui.pause.classList.toggle("xidl-paused", !!s.paused);
    if (s.paused && s.pausedReason && !(scrollRun && scrollRun.archive)) setStatus(s.pausedReason);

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
    ui.serial.checked = cfg.serialMode === true;
    ui.unlimited.checked = cfg.unlimitedConcurrency === true;
    // 串行 / 不限 都会接管并发数，两种模式下并发输入无意义
    ui.conc.disabled = cfg.serialMode === true || cfg.unlimitedConcurrency === true;
    if (ui.folderMode && document.activeElement !== ui.folderMode) {
      ui.folderMode.value = cfg.folderMode || (cfg.archiveByMonth ? "month" : "user");
    }
    if (document.activeElement !== ui.rate) ui.rate.value = cfg.ratePerMinute || 0;
    if (document.activeElement !== ui.hours) ui.hours.value = cfg.activeHours || "";
    ui.retweet.checked = !!cfg.skipRetweets;
    ui.video.checked = !!cfg.downloadVideos;
    ui.api.checked = cfg.useApi !== false;
    ui.share.checked = cfg.shareAuthorLists !== false;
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
    if (e.target.checked) { if (!startAutoScroll()) e.target.checked = false; }
    else {
      const wasArchive = !!(scrollRun && scrollRun.archive);
      stopAutoScroll();
      if (wasArchive) setStatus("已停止归档（取消勾选「自动滚动」）");
    }
  });
  function startArchive() {
    if (!enabled) return { ok: false, msg: "请先勾选「启用」" };
    if (!profilePageOk()) return { ok: false, msg: "请先打开账号主页/媒体页、书签、列表或搜索结果页" };
    if (!startAutoScroll({ archive: true })) return { ok: false, msg: "采集器的自动滚动正在运行，请先在 popup 里关闭它" };
    ui.scrollToggle.checked = true;
    ui.archive.textContent = "■ 停止归档";
    ui.archive.classList.add("xidl-running");
    const msg = isProfileMediaPage() && !apiActive()
      ? "归档中… 点「■ 停止归档」或取消「自动滚动」可随时结束（接口数据未就绪时，媒体页网格里多图推文只能拿到第一张）"
      : "归档中… 点「■ 停止归档」或取消「自动滚动」可随时结束";
    setStatus(msg);
    return { ok: true, msg };
  }
  function stopArchive() {
    stopAutoScroll();
    ui.scrollToggle.checked = false;
    setStatus("已手动停止归档");
    return { ok: true, msg: "已手动停止归档" };
  }
  ui.archive.addEventListener("click", () => {
    if (scrollRun && scrollRun.archive) stopArchive(); else startArchive();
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
  // 串行 / 不限并发互斥，勾一个就取消另一个并立刻生效（不用点保存）
  ui.serial.addEventListener("change", (e) => {
    if (e.target.checked) ui.unlimited.checked = false;
    ui.conc.disabled = ui.serial.checked || ui.unlimited.checked;
    send({ type: "xidl:setSettings", patch: { serialMode: ui.serial.checked, unlimitedConcurrency: ui.unlimited.checked } });
  });
  ui.unlimited.addEventListener("change", (e) => {
    if (e.target.checked) ui.serial.checked = false;
    ui.conc.disabled = ui.serial.checked || ui.unlimited.checked;
    send({ type: "xidl:setSettings", patch: { serialMode: ui.serial.checked, unlimitedConcurrency: ui.unlimited.checked } });
  });

  ui.save.addEventListener("click", () => {
    const patch = {
      rootFolder: ui.root.value.trim() || "X图片",
      filenameTemplate: ui.tpl.value.trim() || L.DEFAULT_TEMPLATE,
      userBlock: ui.block.value.trim(),
      userAllow: ui.allow.value.trim(),
      folderMode: ui.folderMode.value,
      archiveByMonth: ui.folderMode.value === "month",
      ratePerMinute: Math.max(0, Math.min(600, Number(ui.rate.value) || 0)),
      activeHours: ui.hours.value.trim(),
      skipRetweets: ui.retweet.checked,
      downloadVideos: ui.video.checked,
      useApi: ui.api.checked,
      shareAuthorLists: ui.share.checked,
      minDimension: Number(ui.mindim.value) || 0,
      maxAgeDays: Number(ui.maxage.value) || 0,
      maxPerTweet: Number(ui.maxper.value) || 0,
      concurrency: Math.max(1, Math.min(8, Number(ui.conc.value) || 2)),
      serialMode: ui.serial.checked,
      unlimitedConcurrency: ui.unlimited.checked,
    };
    send({ type: "xidl:setSettings", patch });
    ui.tip.textContent = "已保存";
    setTimeout(() => { ui.tip.textContent = ""; }, 1500);
  });
  function saveTextFile(name, text, mime) {
    const url = URL.createObjectURL(new Blob([text], { type: mime }));
    const a = document.createElement("a");
    a.href = url; a.download = name; a.style.display = "none";
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  }
  function stamp() {
    const d = L.dateParts(Date.now());
    return d ? `${d.yyyy}${d.mm}${d.dd}-${d.hh}${d.mi}` : "export";
  }

  ui.expIndex.addEventListener("click", () => {
    chrome.runtime.sendMessage({ type: "xidl:getIndexCsv" }, (resp) => {
      if (chrome.runtime.lastError || !resp || !resp.ok) { setStatus("导出索引失败"); return; }
      if (!resp.count) { setStatus("还没有下载记录可导出"); return; }
      saveTextFile(`X图片索引-${stamp()}.csv`, resp.csv, "text/csv;charset=utf-8");
      setStatus(`已导出 ${resp.count} 条索引`);
    });
  });

  ui.expCfg.addEventListener("click", () => {
    const cfg = (bgState && bgState.settings) || {};
    const out = {};
    for (const k of Object.keys(L.SETTINGS_SCHEMA)) if (k in cfg) out[k] = cfg[k];
    saveTextFile(`X图片下载器配置-${stamp()}.json`,
      JSON.stringify({ app: "x-image-downloader", version: 1, settings: out }, null, 2), "application/json");
    setStatus("配置已导出");
  });

  ui.impCfg.addEventListener("click", () => ui.impFile.click());
  ui.impFile.addEventListener("change", async () => {
    const file = ui.impFile.files && ui.impFile.files[0];
    ui.impFile.value = "";
    if (!file) return;
    if (file.size > 100 * 1024) { setStatus("配置文件太大，已拒绝"); return; }
    let data;
    try { data = JSON.parse(await file.text()); } catch (e) { setStatus("不是有效的 JSON 文件"); return; }
    chrome.runtime.sendMessage({ type: "xidl:importSettings", data }, (resp) => {
      if (chrome.runtime.lastError || !resp || !resp.ok) { setStatus("导入失败"); return; }
      if (resp.state) applyState(resp.state);
      setStatus(resp.applied
        ? `已导入 ${resp.applied} 项设置` + (resp.ignored ? `，忽略 ${resp.ignored} 项无效内容` : "")
        : "没有可导入的有效设置");
    });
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
    else if (k === "e") { e.preventDefault(); ui.enabled.click(); }
  });

  // ---------- 接收 background 推送 ----------
  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg) return;
    if (msg.type === "xidl:state") applyState(msg.state);
    else if (msg.type === "xidl:startArchive") sendResponse(startArchive());
    else if (msg.type === "xidl:stopArchive") sendResponse(stopArchive());
    else if (msg.type === "xidl:getArchiveState") sendResponse({ ok: true, archiving: !!(scrollRun && scrollRun.archive), pageOk: profilePageOk() });
    else if (msg.type === "xidl:diagnose") {
      diagnoseDownloader().then((checks) => sendResponse({ ok: true, checks })).catch((e) => sendResponse({ ok: false, error: String(e && e.message || e) }));
      return true;      // 异步响应
    }
  });

  // ---------- 启动 ----------
  send({ type: "xidl:getState" });
  window.postMessage({ __xidl: "ready" }, window.location.origin);
  setTimeout(scanAll, 900);
  setTimeout(scanAll, 3000);
})();
