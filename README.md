# X Timeline Collector & Auto Liker Pro v3.1

自动收集 X 时间线帖子链接，支持过滤、自动滚动、条件点赞、正则过滤、自动打标签、IndexedDB 存储、Profile 切换、健康检测的浏览器扩展。

## 架构

```
manifest.json      — 扩展清单（v3.1.0）
background.js      — Service Worker 主入口（业务逻辑）
db.js              — IndexedDB 封装（纯数据库模块，export 给 background.js import）
content.js         — 页面注入脚本（采集、过滤、打标签、点赞、滚动、健康检测）
popup.html/js      — 配置面板
README.md          — 本文档
```

## 功能

### 采集
- 自动收集时间线帖子，按帖子 ID 去重
- 默认跳过广告 / 推广推文
- 完整元数据：作者、正文、时间、互动数、图片、视频、外链、引用帖、话题标签、@提及、是否转推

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
- 每日点赞上限
- 随机延迟

### 数据管理
- IndexedDB 存储（容量大、可按作者/时间索引）
- 全文搜索
- 链接预览面板
- 导出 TXT / JSON / CSV / Markdown
- 去重导出
- 操作日志

### 高级
- Webhook 推送
- 定时自动导出
- 配置 Profile 多套切换
- 右键菜单快速加白/黑名单
- 扩展图标徽章显示今日采集数
- 选择器失效检测告警

## 安装

1. 打开 Edge，地址栏输入 `edge://extensions/`
2. 开启「开发人员模式」
3. 点击「加载解压缩的扩展」
4. 选择本文件夹

## 权限说明

| 权限 | 用途 |
| --- | --- |
| `storage` | 存储配置和日志 |
| `alarms` | 定时导出任务 |
| `downloads` | 自动导出保存文件 |
| `contextMenus` | 右键菜单快捷操作 |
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

## 正则过滤格式

开启「正则过滤」后，在「正则包含」和「正则排除」中输入 JavaScript 正则表达式（忽略大小写）：

- 包含：`\bAI\b|GPT`
- 排除：`广告|抽奖`

注意：正则长度限制 200 字符，防止 ReDoS 攻击。

## 风险提醒

- 自动点赞可能触发 X 平台风控，导致账号被限制或封禁
- 建议保持低频率使用，设置每日点赞上限
- 默认关闭自动点赞，开启即表示自行承担风险
- 本项目仅供学习交流，请遵守平台服务条款

## License

MIT
