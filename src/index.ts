type JsonObject = Record<string, unknown>;

interface GroupSubscription {
  url: string;
  enabled: boolean;
  endpointId: string;
  pollIntervalMinutes: number;
  lastPolledAt: number;
  lastPublishedTimestamp: number;
  lastSeenTimestamp: number;
  lastPublishedText: string;
  recentPollLogs: PollLogEntry[];
  debug: DebugState;
  updatedAt: number;
}

type SubscriptionStore = Record<string, GroupSubscription>;

interface PollLogEntry {
  checkedAt: number;
  digestTimestamp: number;
  result: 'sent' | 'skipped_duplicate' | 'skipped_test' | 'failed' | 'debug_sent' | 'debug_skipped_duplicate' | 'debug_skipped_test' | 'debug_failed';
  summary: string;
  endpointId: string;
  error: string;
}

interface DebugState {
  enabled: boolean;
  force: boolean;
  intervalId: number;
  lastCheckedAt: number;
}

interface DigestItem {
  status?: unknown;
  triggeredBy?: unknown;
  text?: unknown;
  renderedText?: unknown;
  renderedJson?: unknown;
  renderedJsonObject?: unknown;
  generatedAt?: unknown;
  windowEnd?: unknown;
  windowStart?: unknown;
}

interface DigestSnapshot {
  text: string;
  timestamp: number;
  status: string;
}

const EXT_NAME = 'sealchat-digest-pull';
const EXT_AUTHOR = 'OpenAI';
const EXT_VERSION = '1.0.0';
const STORAGE_KEY = 'groupSubscriptions';
const POLL_CRON = '* * * * *';
const DEFAULT_POLL_INTERVAL_MINUTES = 15;
const DEBUG_INTERVAL_MS = 10_000;
const MIN_ADMIN_PRIVILEGE = 50;
const debugIntervals = new Map<string, number>();

function main() {
  if (seal.ext.find(EXT_NAME)) {
    return;
  }

  const ext = seal.ext.new(EXT_NAME, EXT_AUTHOR, EXT_VERSION);

  const cmdDigest = seal.ext.newCmdItemInfo();
  cmdDigest.name = 'digest';
  cmdDigest.help = [
    'SealChat 被动推送订阅插件',
    '用法：',
    '.digest set <订阅链接>  设置本群订阅链接，仅管理员可用',
    '.digest on               开启本群轮询推送，仅管理员可用',
    '.digest off              关闭本群轮询推送，仅管理员可用',
    '.digest interval <分钟>  设置本群正式轮询间隔，默认15分钟，仅管理员可用',
    '.digest debug on [force] 开启本群10秒调试轮询，仅管理员可用',
    '.digest debug off        关闭本群10秒调试轮询，仅管理员可用',
    '.digest status           查看本群配置与最新游标',
    '.digest test             立即拉取最新状态并回显，任何用户可用',
    '.digest help             查看帮助',
  ].join('\n');
  cmdDigest.disabledInPrivate = true;
  cmdDigest.solve = (ctx, msg, cmdArgs) => {
    const action = (cmdArgs.getArgN(1) || 'help').trim().toLowerCase();
    const groupId = getCurrentGroupId(ctx, msg);
    const ret = seal.ext.newCmdExecuteResult(true);

    if (!groupId) {
      seal.replyToSender(ctx, msg, '该指令仅可在群聊中使用。');
      return ret;
    }

    switch (action) {
      case '':
      case 'help': {
        ret.showHelp = true;
        return ret;
      }
      case 'set': {
        if (!hasAdminPrivilege(ctx)) {
          seal.replyToSender(ctx, msg, '只有本群管理员、群主或骰主可以设置订阅链接。');
          return ret;
        }

        const url = cmdArgs.getRestArgsFrom(2).trim();
        if (!url) {
          seal.replyToSender(ctx, msg, '请提供订阅链接，例如：.digest set https://example.com/api/v1/webhook/...');
          return ret;
        }

        const store = loadStore(ext);
        const current = getOrCreateSubscription(store, groupId);
        current.url = url;
        current.endpointId = ctx.endPoint?.id || current.endpointId || '';
        current.updatedAt = Date.now();
        store[groupId] = current;
        saveStore(ext, store);
        seal.replyToSender(ctx, msg, `已设置本群订阅链接：\n${url}`);
        return ret;
      }
      case 'on': {
        if (!hasAdminPrivilege(ctx)) {
          seal.replyToSender(ctx, msg, '只有本群管理员、群主或骰主可以开启订阅。');
          return ret;
        }

        const store = loadStore(ext);
        const current = getOrCreateSubscription(store, groupId);
        if (!current.url) {
          seal.replyToSender(ctx, msg, '本群尚未设置订阅链接，请先执行 .digest set <订阅链接>');
          return ret;
        }

        current.enabled = true;
        current.endpointId = ctx.endPoint?.id || current.endpointId || '';
        current.updatedAt = Date.now();
        store[groupId] = current;
        saveStore(ext, store);
        seal.replyToSender(ctx, msg, '已开启本群 SealChat 摘要轮询推送。');
        return ret;
      }
      case 'off': {
        if (!hasAdminPrivilege(ctx)) {
          seal.replyToSender(ctx, msg, '只有本群管理员、群主或骰主可以关闭订阅。');
          return ret;
        }

        const store = loadStore(ext);
        const current = getOrCreateSubscription(store, groupId);
        current.enabled = false;
        current.updatedAt = Date.now();
        store[groupId] = current;
        saveStore(ext, store);
        seal.replyToSender(ctx, msg, '已关闭本群 SealChat 摘要轮询推送。');
        return ret;
      }
      case 'interval': {
        if (!hasAdminPrivilege(ctx)) {
          seal.replyToSender(ctx, msg, '只有本群管理员、群主或骰主可以设置轮询间隔。');
          return ret;
        }

        const rawValue = (cmdArgs.getArgN(2) || '').trim();
        const minutes = Number.parseInt(rawValue, 10);
        if (!Number.isFinite(minutes) || minutes <= 0) {
          seal.replyToSender(ctx, msg, '请提供大于0的分钟数，例如：.digest interval 15');
          return ret;
        }

        const store = loadStore(ext);
        const current = getOrCreateSubscription(store, groupId);
        current.pollIntervalMinutes = minutes;
        current.updatedAt = Date.now();
        store[groupId] = current;
        saveStore(ext, store);
        seal.replyToSender(ctx, msg, `已设置本群正式轮询间隔为 ${minutes} 分钟。`);
        return ret;
      }
      case 'debug': {
        if (!hasAdminPrivilege(ctx)) {
          seal.replyToSender(ctx, msg, '只有本群管理员、群主或骰主可以管理调试轮询。');
          return ret;
        }

        const mode = (cmdArgs.getArgN(2) || '').trim().toLowerCase();
        const force = (cmdArgs.getArgN(3) || '').trim().toLowerCase() === 'force';
        const store = loadStore(ext);
        const current = getOrCreateSubscription(store, groupId);

        if (mode === 'on') {
          if (!current.url) {
            seal.replyToSender(ctx, msg, '本群尚未设置订阅链接，请先执行 .digest set <订阅链接>');
            return ret;
          }

          current.endpointId = ctx.endPoint?.id || current.endpointId || '';
          current.debug.enabled = true;
          current.debug.force = force;
          current.updatedAt = Date.now();
          store[groupId] = current;
          saveStore(ext, store);
          startDebugPolling(ext, groupId);
          seal.replyToSender(ctx, msg, `已开启本群10秒调试轮询${force ? '（force）' : ''}。`);
          return ret;
        }

        if (mode === 'off') {
          stopDebugPolling(groupId);
          current.debug.enabled = false;
          current.debug.force = false;
          current.debug.intervalId = 0;
          current.updatedAt = Date.now();
          store[groupId] = current;
          saveStore(ext, store);
          seal.replyToSender(ctx, msg, '已关闭本群10秒调试轮询。');
          return ret;
        }

        seal.replyToSender(ctx, msg, '用法：.digest debug on [force] 或 .digest debug off');
        return ret;
      }
      case 'status': {
        const store = loadStore(ext);
        const current = getOrCreateSubscription(store, groupId);
        seal.replyToSender(ctx, msg, renderStatus(current));
        return ret;
      }
      case 'test': {
        const store = loadStore(ext);
        const current = getOrCreateSubscription(store, groupId);
        if (!current.url) {
          seal.replyToSender(ctx, msg, '本群尚未设置订阅链接，请联系管理员执行 .digest set <订阅链接>');
          return ret;
        }

        void replyLatestDigest(ctx, msg, ext, groupId, current.url);
        return ret;
      }
      default: {
        ret.showHelp = true;
        return ret;
      }
    }
  };

  ext.cmdMap.digest = cmdDigest;
  ext.cmdMap.sealchatdigest = cmdDigest;

  seal.ext.register(ext);

  seal.ext.registerTask(
    ext,
    'cron',
    POLL_CRON,
    () => {
      void pollEnabledGroups(ext);
    },
    'sealchat_digest_pull_poll',
    '每五分钟轮询一次已开启的 SealChat 摘要订阅',
  );
}

function loadStore(ext: seal.ExtInfo): SubscriptionStore {
  const raw = ext.storageGet(STORAGE_KEY);
  if (!raw) {
    return {};
  }

  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object') {
      return {};
    }
    return parsed as SubscriptionStore;
  } catch (error) {
    console.log(`[${EXT_NAME}] 读取存储失败`, error);
    return {};
  }
}

function saveStore(ext: seal.ExtInfo, store: SubscriptionStore): void {
  ext.storageSet(STORAGE_KEY, JSON.stringify(store));
}

function getOrCreateSubscription(store: SubscriptionStore, groupId: string): GroupSubscription {
  const current = store[groupId];
  if (current) {
    current.recentPollLogs = Array.isArray(current.recentPollLogs) ? current.recentPollLogs : [];
    current.endpointId = current.endpointId || '';
    current.pollIntervalMinutes = normalizePollIntervalMinutes(current.pollIntervalMinutes);
    current.lastPolledAt = typeof current.lastPolledAt === 'number' ? current.lastPolledAt : 0;
    current.debug = normalizeDebugState(current.debug);
    return current;
  }

  return {
    url: '',
    enabled: false,
    endpointId: '',
    pollIntervalMinutes: DEFAULT_POLL_INTERVAL_MINUTES,
    lastPolledAt: 0,
    lastPublishedTimestamp: 0,
    lastSeenTimestamp: 0,
    lastPublishedText: '',
    recentPollLogs: [],
    debug: createDefaultDebugState(),
    updatedAt: 0,
  };
}

function normalizePollIntervalMinutes(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : DEFAULT_POLL_INTERVAL_MINUTES;
}

function createDefaultDebugState(): DebugState {
  return {
    enabled: false,
    force: false,
    intervalId: 0,
    lastCheckedAt: 0,
  };
}

function normalizeDebugState(debug: Partial<DebugState> | undefined): DebugState {
  return {
    enabled: debug?.enabled === true,
    force: debug?.force === true,
    intervalId: typeof debug?.intervalId === 'number' ? debug.intervalId : 0,
    lastCheckedAt: typeof debug?.lastCheckedAt === 'number' ? debug.lastCheckedAt : 0,
  };
}

function getCurrentGroupId(ctx: seal.MsgContext, msg: seal.Message): string {
  return ctx.group?.groupId || msg.groupId || '';
}

function hasAdminPrivilege(ctx: seal.MsgContext): boolean {
  return ctx.privilegeLevel >= MIN_ADMIN_PRIVILEGE;
}

function renderStatus(subscription: GroupSubscription): string {
  const recentPollLogs = Array.isArray(subscription.recentPollLogs) ? subscription.recentPollLogs : [];
  const logs = recentPollLogs.length > 0
    ? recentPollLogs
      .map((log, index) => {
        const errorSuffix = log.error ? ` 错误=${log.error}` : '';
        return `${index + 1}. ${formatTimestamp(log.checkedAt)} result=${log.result} digest=${log.digestTimestamp || 0} endpoint=${log.endpointId || '未知'} summary=${log.summary || '暂无'}${errorSuffix}`;
      })
      .join('\n')
    : '暂无';

  return [
    '本群 SealChat 摘要订阅状态：',
    `开启状态：${subscription.enabled ? '已开启' : '未开启'}`,
    `订阅链接：${subscription.url || '未设置'}`,
    `正式轮询间隔：${subscription.pollIntervalMinutes} 分钟`,
    `正式最近检查：${formatTimestamp(subscription.lastPolledAt)}`,
    `最近已发布时间戳：${subscription.lastPublishedTimestamp || 0}`,
    `最近已发布时间：${formatTimestamp(subscription.lastPublishedTimestamp)}`,
    `最近已见时间戳：${subscription.lastSeenTimestamp || 0}`,
    `最近已见时间：${formatTimestamp(subscription.lastSeenTimestamp)}`,
    `最近发布时间文本：${subscription.lastPublishedText || '暂无'}`,
    `调试轮询：${subscription.debug.enabled ? `开启${subscription.debug.force ? ' force' : ''}` : '关闭'}`,
    `调试最近检查：${formatTimestamp(subscription.debug.lastCheckedAt)}`,
    `最近三次轮询日志：\n${logs}`,
  ].join('\n');
}

async function replyLatestDigest(
  ctx: seal.MsgContext,
  msg: seal.Message,
  ext: seal.ExtInfo,
  groupId: string,
  url: string,
): Promise<void> {
  try {
    const snapshot = await fetchLatestDigest(url);
    const store = loadStore(ext);
    const current = getOrCreateSubscription(store, groupId);
    current.lastSeenTimestamp = Math.max(current.lastSeenTimestamp || 0, snapshot.timestamp);
    current.updatedAt = Date.now();
    store[groupId] = current;
    saveStore(ext, store);

    const suffix = snapshot.status === 'test' ? '\n[当前摘要状态为 test，仅供测试查看]' : '';
    seal.replyToSender(
      ctx,
      msg,
      `最新摘要时间戳：${snapshot.timestamp}\n${snapshot.text}${suffix}`,
    );
  } catch (error) {
    seal.replyToSender(ctx, msg, `拉取最新摘要失败：${formatError(error)}`);
  }
}

async function pollEnabledGroups(ext: seal.ExtInfo): Promise<void> {
  const store = loadStore(ext);
  const groupIds = Object.keys(store);

  for (const groupId of groupIds) {
    const current = getOrCreateSubscription(store, groupId);
    if (!current.enabled || !current.url) {
      continue;
    }

    const now = Date.now();
    if (!shouldPollNow(current, now)) {
      continue;
    }
    current.lastPolledAt = now;

    try {
      const snapshot = await fetchLatestDigest(current.url);
      current.lastSeenTimestamp = Math.max(current.lastSeenTimestamp || 0, snapshot.timestamp);

      if (snapshot.status === 'test') {
        appendPollLog(current, {
          checkedAt: Date.now(),
          digestTimestamp: snapshot.timestamp,
          result: 'skipped_test',
          summary: snapshot.text,
          endpointId: current.endpointId,
          error: '',
        });
        current.updatedAt = Date.now();
        store[groupId] = current;
        saveStore(ext, store);
        continue;
      }

      if (snapshot.timestamp <= (current.lastPublishedTimestamp || 0)) {
        appendPollLog(current, {
          checkedAt: Date.now(),
          digestTimestamp: snapshot.timestamp,
          result: 'skipped_duplicate',
          summary: snapshot.text,
          endpointId: current.endpointId,
          error: '',
        });
        current.updatedAt = Date.now();
        store[groupId] = current;
        saveStore(ext, store);
        continue;
      }

      sendGroupMessage(groupId, snapshot.text, current.endpointId);
      current.lastPublishedTimestamp = snapshot.timestamp;
      current.lastPublishedText = snapshot.text;
      appendPollLog(current, {
        checkedAt: Date.now(),
        digestTimestamp: snapshot.timestamp,
        result: 'sent',
        summary: snapshot.text,
        endpointId: current.endpointId,
        error: '',
      });
      current.updatedAt = Date.now();
      store[groupId] = current;
      saveStore(ext, store);
    } catch (error) {
      appendPollLog(current, {
        checkedAt: Date.now(),
        digestTimestamp: current.lastSeenTimestamp || 0,
        result: 'failed',
        summary: current.lastPublishedText || '',
        endpointId: current.endpointId,
        error: formatError(error),
      });
      current.updatedAt = Date.now();
      store[groupId] = current;
      saveStore(ext, store);
      console.log(`[${EXT_NAME}] 轮询群 ${groupId} 失败: ${formatError(error)}`);
    }
  }
}

function shouldPollNow(subscription: GroupSubscription, now: number): boolean {
  if (!subscription.lastPolledAt) {
    return true;
  }

  const intervalMs = subscription.pollIntervalMinutes * 60 * 1000;
  return now - subscription.lastPolledAt >= intervalMs;
}

function startDebugPolling(ext: seal.ExtInfo, groupId: string): void {
  stopDebugPolling(groupId);
  const intervalId = setInterval(() => {
    void pollDebugGroup(ext, groupId);
  }, DEBUG_INTERVAL_MS) as unknown as number;
  debugIntervals.set(groupId, intervalId);

  const store = loadStore(ext);
  const current = getOrCreateSubscription(store, groupId);
  current.debug.intervalId = intervalId;
  store[groupId] = current;
  saveStore(ext, store);
}

function stopDebugPolling(groupId: string): void {
  const intervalId = debugIntervals.get(groupId);
  if (intervalId) {
    clearInterval(intervalId);
    debugIntervals.delete(groupId);
  }
}

async function pollDebugGroup(ext: seal.ExtInfo, groupId: string): Promise<void> {
  const store = loadStore(ext);
  const current = getOrCreateSubscription(store, groupId);
  if (!current.debug.enabled || !current.url) {
    return;
  }

  current.debug.lastCheckedAt = Date.now();

  try {
    const snapshot = await fetchLatestDigest(current.url);
    current.lastSeenTimestamp = Math.max(current.lastSeenTimestamp || 0, snapshot.timestamp);

    if (snapshot.status === 'test') {
      appendPollLog(current, {
        checkedAt: current.debug.lastCheckedAt,
        digestTimestamp: snapshot.timestamp,
        result: 'debug_skipped_test',
        summary: snapshot.text,
        endpointId: current.endpointId,
        error: '',
      });
      current.updatedAt = Date.now();
      store[groupId] = current;
      saveStore(ext, store);
      return;
    }

    if (!current.debug.force && snapshot.timestamp <= (current.lastPublishedTimestamp || 0)) {
      appendPollLog(current, {
        checkedAt: current.debug.lastCheckedAt,
        digestTimestamp: snapshot.timestamp,
        result: 'debug_skipped_duplicate',
        summary: snapshot.text,
        endpointId: current.endpointId,
        error: '',
      });
      current.updatedAt = Date.now();
      store[groupId] = current;
      saveStore(ext, store);
      return;
    }

    sendGroupMessage(groupId, snapshot.text, current.endpointId);
    if (snapshot.timestamp > (current.lastPublishedTimestamp || 0)) {
      current.lastPublishedTimestamp = snapshot.timestamp;
      current.lastPublishedText = snapshot.text;
    }
    appendPollLog(current, {
      checkedAt: current.debug.lastCheckedAt,
      digestTimestamp: snapshot.timestamp,
      result: 'debug_sent',
      summary: snapshot.text,
      endpointId: current.endpointId,
      error: '',
    });
    current.updatedAt = Date.now();
    store[groupId] = current;
    saveStore(ext, store);
  } catch (error) {
    appendPollLog(current, {
      checkedAt: current.debug.lastCheckedAt,
      digestTimestamp: current.lastSeenTimestamp || 0,
      result: 'debug_failed',
      summary: current.lastPublishedText || '',
      endpointId: current.endpointId,
      error: formatError(error),
    });
    current.updatedAt = Date.now();
    store[groupId] = current;
    saveStore(ext, store);
  }
}

function appendPollLog(subscription: GroupSubscription, entry: PollLogEntry): void {
  const nextLogs = [entry, ...(Array.isArray(subscription.recentPollLogs) ? subscription.recentPollLogs : [])];
  subscription.recentPollLogs = nextLogs.slice(0, 3);
}

async function fetchLatestDigest(url: string): Promise<DigestSnapshot> {
  const response = await fetch(url, {
    method: 'GET',
    headers: {
      Accept: 'application/json',
    },
  });

  if (!response.ok) {
    throw new Error(`HTTP ${response.status}`);
  }

  const payload = (await response.json()) as unknown;
  const item = pickLatestItem(payload);
  if (!item) {
    throw new Error('接口未返回任何摘要数据');
  }

  const text = extractDigestText(item);
  if (!text) {
    throw new Error('摘要中不存在可用的 text 文本');
  }

  const timestamp = extractDigestTimestamp(item);
  if (!timestamp) {
    throw new Error('摘要中不存在可用时间戳');
  }

  return {
    text,
    timestamp,
    status: resolveItemStatus(item),
  };
}

function pickLatestItem(payload: unknown): DigestItem | null {
  if (!payload || typeof payload !== 'object') {
    return null;
  }

  const obj = payload as JsonObject;
  const directItem = asDigestItem(obj.item);
  if (directItem) {
    return directItem;
  }

  const items = obj.items;
  if (Array.isArray(items)) {
    const candidates = items
      .map((item) => asDigestItem(item))
      .filter((item): item is DigestItem => item !== null);

    if (candidates.length === 0) {
      return null;
    }

    candidates.sort((left, right) => extractDigestTimestamp(right) - extractDigestTimestamp(left));
    return candidates[0];
  }

  return asDigestItem(payload);
}

function asDigestItem(value: unknown): DigestItem | null {
  if (!value || typeof value !== 'object') {
    return null;
  }
  return value as DigestItem;
}

function extractDigestText(item: DigestItem): string {
  const renderedJsonObject = getRenderedJsonObject(item);
  const textCandidates = [
    renderedJsonObject?.text,
    item.text,
    item.renderedText,
  ];

  for (const candidate of textCandidates) {
    if (typeof candidate === 'string' && candidate.trim()) {
      return candidate.trim();
    }
  }

  return '';
}

function extractDigestTimestamp(item: DigestItem): number {
  const renderedJsonObject = getRenderedJsonObject(item);
  const windowObject = renderedJsonObject?.window;
  const windowEnd =
    windowObject && typeof windowObject === 'object'
      ? toPositiveNumber((windowObject as JsonObject).end)
      : 0;
  const windowStart =
    windowObject && typeof windowObject === 'object'
      ? toPositiveNumber((windowObject as JsonObject).start)
      : 0;

  return (
    toPositiveNumber(item.generatedAt) ||
    toPositiveNumber(item.windowEnd) ||
    windowEnd ||
    toPositiveNumber(item.windowStart) ||
    windowStart
  );
}

function getRenderedJsonObject(item: DigestItem): JsonObject | null {
  if (item.renderedJsonObject && typeof item.renderedJsonObject === 'object') {
    return item.renderedJsonObject as JsonObject;
  }

  if (typeof item.renderedJson === 'string' && item.renderedJson.trim()) {
    try {
      const parsed = JSON.parse(item.renderedJson) as unknown;
      if (parsed && typeof parsed === 'object') {
        return parsed as JsonObject;
      }
    } catch (error) {
      console.log(`[${EXT_NAME}] 解析 renderedJson 失败`, error);
    }
  }

  return null;
}

function resolveItemStatus(item: DigestItem): string {
  const candidates = [item.status, item.triggeredBy];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) {
      return candidate.toLowerCase();
    }
  }
  return '';
}

function toPositiveNumber(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

function sendGroupMessage(groupId: string, text: string, endpointId: string): void {
  const endPoint = pickEndPoint(endpointId);
  if (!endPoint) {
    throw new Error('当前没有可用的海豹通信端点');
  }

  const msg = seal.newMessage();
  msg.platform = endPoint.platform || '';
  msg.message = '';
  msg.time = Date.now();
  msg.messageType = 'group';
  msg.groupId = groupId;
  msg.guildId = '';
  msg.sender = {
    nickname: endPoint.nickname || 'SealDice',
    userId: endPoint.userId || '',
  };
  msg.rawId = 0;

  const ctx = seal.createTempCtx(endPoint, msg);
  seal.replyGroup(ctx, msg, text);
}

function pickEndPoint(endpointId: string): seal.EndPointInfo | null {
  const endPoints = seal.getEndPoints() || [];
  if (endPoints.length === 0) {
    return null;
  }

  if (endpointId) {
    for (const endPoint of endPoints) {
      if (endPoint.id === endpointId && endPoint.enable && endPoint.state === 1) {
        return endPoint;
      }
    }

    for (const endPoint of endPoints) {
      if (endPoint.id === endpointId && endPoint.enable) {
        return endPoint;
      }
    }
  }

  for (const endPoint of endPoints) {
    if (endPoint.enable && endPoint.state === 1) {
      return endPoint;
    }
  }

  for (const endPoint of endPoints) {
    if (endPoint.enable) {
      return endPoint;
    }
  }

  return endPoints[0] || null;
}

function formatTimestamp(timestamp: number): string {
  if (!timestamp) {
    return '暂无';
  }

  const date = new Date(timestamp);
  const year = date.getFullYear();
  const month = `${date.getMonth() + 1}`.padStart(2, '0');
  const day = `${date.getDate()}`.padStart(2, '0');
  const hours = `${date.getHours()}`.padStart(2, '0');
  const minutes = `${date.getMinutes()}`.padStart(2, '0');
  const seconds = `${date.getSeconds()}`.padStart(2, '0');
  return `${year}-${month}-${day} ${hours}:${minutes}:${seconds}`;
}

function formatError(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

main();
