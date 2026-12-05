/* 把图片写入磁盘。
   不在这里 fetch：原图常有 1–6MB，data: URL 传给 downloads API 会因长度限制失败。
   改为直接下载远程 url —— pbs.twimg.com 的 Referer 由 rules.json (declarativeNetRequest) 注入。 */

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.type !== "download") return;

  if (!msg.url || !msg.filename) {
    sendResponse({ ok: false, error: "缺少 url 或 filename" });
    return false;
  }

  chrome.downloads.download(
    {
      url: msg.url,
      filename: msg.filename,
      conflictAction: "uniquify",
      saveAs: false,
    },
    (downloadId) => {
      if (chrome.runtime.lastError || !downloadId) {
        sendResponse({ ok: false, error: chrome.runtime.lastError?.message || "downloads 调用失败" });
      } else {
        sendResponse({ ok: true, id: downloadId });
      }
    }
  );

  return true; // 异步响应
});

// 统计失败原因，方便排查（例如 403 盗链、网络问题）
chrome.downloads.onChanged.addListener((delta) => {
  if (delta.state?.current === "interrupted") {
    console.warn("[X图片] 下载中断:", delta.id, delta.error?.current);
  }
});
