// config.js - 采集器配置（chrome.storage.sync 里的 config，含 Profile 合并）。
// 采集器后台和图片下载器后台共用，这样下载器可以直接读采集器的作者黑白名单。

export const DEFAULT_CONFIG = {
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
  followOnManualLike: false,   // 手动点赞时顺便关注作者（只响应真人操作，不管自动点赞）
  followDailyLimit: 30,        // 每日关注上限，0 = 不限
  webhookEnabled: false,
  webhookUrl: '',
  autoExportEnabled: false,
  autoExportHour: '09:00',
  autoExportFormat: 'json',
  exportUnseenOnly: true,
  regexEnabled: false,
  regexInclude: '',
  regexExclude: '',
  sampleEvery: 0,
  tagRules: '',
  healthCheckEnabled: true,
  currentProfile: 'default',
  profiles: {},
  // v3.2 新增
  cleanEnabled: false,
  cleanDays: 30,
  activeHoursEnabled: false,
  activeHoursStart: '09:00',
  activeHoursEnd: '23:00',
  likeHourlyLimit: 0,
  collectMode: 'timeline',
  mediaOnly: false,
  notifyEnabled: false,
  notifyWhitelistHit: true,
  notifyKeywordHit: false,
};

export async function getConfig() {
  const data = await chrome.storage.sync.get({ config: DEFAULT_CONFIG });
  const config = { ...DEFAULT_CONFIG, ...(data.config || {}) };

  const profileName = config.currentProfile || 'default';
  const profiles = config.profiles || {};
  if (profileName !== 'default' && profiles[profileName]) {
    const profileConfig = profiles[profileName];
    delete profileConfig.profiles;
    delete profileConfig.currentProfile;
    return { ...config, ...profileConfig, profiles: config.profiles, currentProfile: config.currentProfile };
  }
  return config;
}

export async function saveConfigPatch(patch) {
  const data = await chrome.storage.sync.get({ config: DEFAULT_CONFIG });
  const config = { ...DEFAULT_CONFIG, ...(data.config || {}), ...patch };
  await chrome.storage.sync.set({ config });
  return config;
}
