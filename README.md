# X Timeline Collector & Auto Liker Pro v3.2

自动收集 X 时间线帖子链接，支持过滤、自动滚动、条件点赞、正则过滤、自动打标签、IndexedDB 存储、Profile 切换、健康检测、自动清理、备份恢复、分时段运行、每小时限速、定向采集、媒体模式、通知提醒、统计面板、快捷键、HTML 报告导出的浏览器扩展。

## 架构

```
manifest.json      — 扩展清单（v3.2.0，含 notifications/commands 权限）
background.js      — Service Worker 主入口（业务逻辑）
db.js              — IndexedDB 封装（纯数据库模块）
content.js         — 页面注入脚本（采集、过滤、点赞、定向采集等）
popup.html/js      — 配置面板（含统计面板、备份恢复）
README.md          — 本文档
```

## 功能

### 采集
- 自动收集时间线帖子，按帖子 ID 去重
- 默认跳过广告 / 推广推文
- 完整元数据：作者、正文、时间、互动数、图片、视频、外链、引用帖、话题标签、@提及、是否转推
- 定向采集模式：时间线 / 用户主页 / 搜索页 / 全部页面
- 媒体模式：只采带图或带视频的帖子

### 过滤
- 作者白名单 / 黑名单
- 关键词包含 / 排除
- 正则表达式过滤（含 ReDoS 长度限制）
- 最小互动数门槛
- 时间窗口过滤
- 采样模式（每 N 条采 1 条）

### 标签
- 自动打标签分类（关键词规则映射标签）
- 按标签查看和导出

### 自动化
- 自动滚动加载
- 条件点赞（全部 / 仅已关注 / 含关键词 / 达互动门槛）
- 每日点赞上限 + 每小时点赞上限
- 分时段运行窗口
- 随机延迟

### 数据管理
- IndexedDB 存储（容量大、可按作者/时间索引）
- 全文搜索
- 链接预览面板
- 导出 TXT / JSON / CSV / Markdown / HTML 报告
- 去重导出
- 自动清理旧数据（保留最近 N 天）
- 备份 / 恢复（完整 JSON 快照）
- 操作日志
- 统计面板（今日/本周采集、Top 作者、Top 标签）

### 高级
- Webhook 推送
- 定时自动导出
- 配置 Profile 多套切换
- 右键菜单快速加白/黑名单
- 扩展图标徽章显示今日采集数
- 选择器失效检测告警
- 浏览器通知提醒（白名单/关键词命中）
- 键盘快捷键（打开 popup / 复制最近链接 / 立即采集）

## 安装

1. 打开 Edge，地址栏输入 `edge://extensions/`
2. 开启「开发人员模式」
3. 点击「加载解压缩的扩展」
4. 选择本文件夹

## 快捷键

| 快捷键 | 功能 |
| --- | --- |
| `Alt+Shift+X` | 打开 popup |
| `Alt+Shift+C` | 复制最近一条帖子链接 |
| `Alt+Shift+A` | 立即触发一次采集 |

## 权限说明

| 权限 | 用途 |
| --- | --- |
| `storage` | 存储配置和日志 |
| `alarms` | 定时导出/清理任务 |
| `downloads` | 导出保存文件 |
| `contextMenus` | 右键菜单快捷操作 |
| `notifications` | 命中提醒通知 |
| `commands` | 键盘快捷键 |
| `https://x.com/*` `https://twitter.com/*` | 在 X 页面注入脚本 |
| `http://*/*` `https://*/*` | Webhook 推送 |

> 如不需要 Webhook，可在 manifest.json 中删除 `http://*/*` 和 `https://*/*` 两行。

## 数据结构

```json
{
  "id": "帖子ID",
  "url": "完整链接",
  "author": "作者用户名",
  "text": "帖文全文",
  "timestamp": 1730000000000,
  "likes": 10,
  "retweets": 5,
  "replies": 3,
  "collectedAt": 1730000000000,
  "exported": false,
  "tags": ["AI"],
  "hashtags": ["tech"],
  "mentions": ["user1"],
  "images": ["https://pbs.twimg.com/..."],
  "video": "",
  "externalLinks": ["https://example.com"],
  "quotedTweetId": "",
  "isRetweet": false
}
```

## 标签规则格式

```
标签1:关键词1,关键词2;标签2:关键词3
```

示例：

```
AI:ai,gpt,llm;漫画:漫画,acg;新闻:breaking,news
```

## 风险提醒

- 自动点赞可能触发 X 平台风控，导致账号被限制或封禁
- 建议保持低频率使用，设置每日和每小时点赞上限
- 默认关闭自动点赞，开启即表示自行承担风险
- 本项目仅供学习交流，请遵守平台服务条款

## License

MIT
