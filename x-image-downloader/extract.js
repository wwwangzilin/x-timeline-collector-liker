/* 从 pbs.twimg.com 的 url 里提取原图地址，并排除头像/emoji 等非推文图片 */

// 只关心 /media/<id>，支持两种格式：
//   /media/GXabc123?format=jpg&name=small
//   /media/GXabc123.jpg
const MEDIA_PATH_RE = /^\/media\/([A-Za-z0-9_-]+)(?:\.([A-Za-z0-9]{2,4}))?$/;

/**
 * 规范化成原图 url。非推文图片（头像、emoji、视频缩略帧）返回 null。
 * @returns {{url:string, mediaId:string, format:string}|null}
 */
function toOrig(rawUrl) {
  if (!rawUrl || typeof rawUrl !== "string") return null;
  let u;
  try {
    u = new URL(rawUrl, "https://x.com/");
  } catch {
    return null;
  }
  if (u.hostname !== "pbs.twimg.com") return null;

  const m = MEDIA_PATH_RE.exec(u.pathname);
  if (!m) return null; // /profile_images/、/emoji/、/ext_tw_video_thumb/ 等都在此排除

  const mediaId = m[1];
  let format = (u.searchParams.get("format") || m[2] || "jpg").toLowerCase();
  if (format === "jpeg") format = "jpg";

  return {
    mediaId,
    format,
    url: `https://pbs.twimg.com/media/${mediaId}?format=${format}&name=orig`,
    // 文件名用的稳定 key（原图 id + 格式）
    key: `${mediaId}.${format}`,
  };
}

if (typeof module !== "undefined") module.exports = { toOrig };
