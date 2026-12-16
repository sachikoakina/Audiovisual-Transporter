/**
 * Sync configuration — parse the environment once, hand the rest of the app a typed object.
 * 同步配置 —— 集中解析环境变量，向其余代码暴露一个有类型的配置对象。
 *
 * Central by intent: every `SYNC_*` / `NEODB_*` / `TMDB_*` / `NOTION_*` switch is read here so
 * that the effective configuration can be printed (`describeSyncConfig`) and diffed between
 * runs. Environment variable NAMES are part of the public interface — do not rename them.
 * 刻意做成中枢：所有 `SYNC_*` / `NEODB_*` / `TMDB_*` / `NOTION_*` 开关都在此读取，这样最终
 * 生效的配置可以被打印出来（`describeSyncConfig`）并在不同运行之间对比。环境变量**名称属于
 * 对外接口，不要改名**。
 */
import dotenv from 'dotenv';
import { consola } from 'consola';
import {
  ItemCategory,
  SHELF_TYPES,
  type BangumiSubjectType,
  type FeedItem,
  type NeodbMergeProfile,
  type RatingProfile,
  type ShelfType,
} from './types';
import {
  bangumiSubjectTypesForCategories,
  type BangumiMergeProfile,
  type BangumiNeodbCategory,
} from './rules/bangumi-neodb';
import type { MarkTimePolicy } from './rules/neodb-mark-time';
import type { NeodbVisibilityMode } from './rules/neodb-visibility';

dotenv.config();

/** Parse NeoDB mark visibility: 0 public, 1 followers, 2 private. / 解析 NeoDB 标记可见性。 */
function parseNeodbVisibility(envName: string, fallback: number): number {
  const raw = process.env[envName];
  if (raw === undefined || raw.trim() === '') {
    return fallback;
  }
  const parsed = Number(raw);
  if ([0, 1, 2].includes(parsed)) {
    return parsed;
  }
  consola.warn(
    `${envName}=${raw} is not 0/1/2; falling back to ${fallback} (private is 2).`,
  );
  return fallback;
}

const doubanNeodbVisibility = parseNeodbVisibility('SYNC_DOUBAN_NEODB_VISIBILITY', 2);
const bangumiNeodbVisibility = parseNeodbVisibility('SYNC_BANGUMI_NEODB_VISIBILITY', 2);

/** Parse the ④ visibility mode: target config or per-item source private flag. / 解析④可见性模式。 */
export function parseNeodbVisibilityMode(
  envName: string,
  defaultValue: NeodbVisibilityMode = 'target',
): NeodbVisibilityMode {
  const raw = process.env[envName];
  if (raw === undefined || raw.trim() === '') {
    return defaultValue;
  }
  const value = raw.trim().toLowerCase();
  if (value === 'target' || value === 'source') {
    return value;
  }
  consola.warn(
    `${envName}=${raw} is invalid (use target|source); falling back to ${defaultValue}`,
  );
  return defaultValue;
}

const bangumiNeodbVisibilityMode = parseNeodbVisibilityMode(
  'SYNC_BANGUMI_NEODB_VISIBILITY_MODE',
);

/**
 * Parse an env flag. Empty/unset → defaultValue.
 * Truthy: 1, true, yes, on (case-insensitive).
 *
 * 解析布尔型环境开关。空值/未设置 → defaultValue。真值：1、true、yes、on（不区分大小写）。
 */
export function envEnabled(name: string, defaultValue: boolean): boolean {
  const raw = process.env[name];
  if (raw === undefined || raw === '') {
    return defaultValue;
  }
  return ['1', 'true', 'yes', 'on'].includes(raw.trim().toLowerCase());
}

/**
 * Strict boolean: only the literal `true` enables it.
 *
 * This intentionally differs from `envEnabled`: `SYNC_DOUBAN_BANGUMI_PRIVATE` historically
 * accepted only `true`, and widening it to `1/yes/on` would change existing behaviour.
 * 严格布尔：只有字面值 `true` 为真。它与 `envEnabled` 刻意不同，避免扩大既有可见性语义。
 */
export function strictTrue(name: string): boolean {
  return process.env[name] === 'true';
}

/** Parse the Bangumi status guard without widening its accepted values. / 解析 Bangumi 状态守卫。 */
export function parseStatusGuard(name: string): 'off' | 'no-downgrade' {
  const raw = process.env[name];
  if (raw === undefined || raw === '') {
    return 'off';
  }
  if (raw === 'no-downgrade') {
    return 'no-downgrade';
  }
  consola.warn(`${name}=${raw} is invalid (use off|no-downgrade); falling back to off`);
  return 'off';
}

/** Douban RSS category tokens (English + Chinese aliases). / 豆瓣 RSS 分类标识（含中英别名）。 */
const DOUBAN_CATEGORY_ALIASES: Record<string, ItemCategory> = {
  movie: ItemCategory.Movie,
  music: ItemCategory.Music,
  book: ItemCategory.Book,
  game: ItemCategory.Game,
  drama: ItemCategory.Drama,
  电影: ItemCategory.Movie,
  音乐: ItemCategory.Music,
  书籍: ItemCategory.Book,
  书: ItemCategory.Book,
  游戏: ItemCategory.Game,
  话剧: ItemCategory.Drama,
};

/**
 * Bangumi → NeoDB category tokens.
 * The type and the token → `subject_type` mapping live in `rules/bangumi-neodb` so that they are
 * pure and directly assertable offline; only the alias table (an env-shaped concern) stays here.
 *
 * Bangumi → NeoDB 的分类标识。类型本身与「标识 → `subject_type`」映射放在 `rules/bangumi-neodb`，
 * 以便保持纯函数、可离线断言；只有别名表（属于环境变量形态的问题）留在这里。
 */
export type { BangumiNeodbCategory };

const BANGUMI_CATEGORY_ALIASES: Record<string, BangumiNeodbCategory> = {
  anime: 'anime',
  book: 'book',
  music: 'music',
  game: 'game',
  real: 'real',
  动画: 'anime',
  动漫: 'anime',
  书籍: 'book',
  书: 'book',
  音乐: 'music',
  游戏: 'game',
  三次元: 'real',
};

/**
 * A parsed allowlist, kept three-state on purpose.
 * `none` is distinct from `all` so that a typo'd category name fails CLOSED (syncs nothing and
 * says so) instead of silently degrading into "sync everything".
 * 解析后的白名单，刻意保持三态。`none` 与 `all` 必须区分开，这样写错分类名时会**失败在关闭
 * 一侧**（不同步任何东西，并且明确告知），而不是悄悄退化成「全部同步」。
 */
export type CategoryAllowlist<T extends string> =
  | { mode: 'all' }
  | { mode: 'none'; raw: string }
  | { mode: 'set'; values: ReadonlySet<T> };

function parseProfileEnv<T extends string>(
  envName: string,
  allowed: readonly T[],
  defaultValue: T,
): T {
  const raw = process.env[envName];
  if (raw === undefined || raw.trim() === '') {
    return defaultValue;
  }
  const value = raw.trim().toLowerCase();
  if ((allowed as readonly string[]).includes(value)) {
    return value as T;
  }
  consola.warn(
    `${envName}=${raw} is invalid (use ${allowed.join('|')}); falling back to ${defaultValue}`,
  );
  return defaultValue;
}

/**
 * Parse merge profile. Empty/unset → defaultValue.
 * Invalid values warn and fall back to defaultValue.
 *
 * 解析合并策略。空值/未设置 → defaultValue。取值非法时告警并回退到 defaultValue。
 */
export function parseMergeProfile(
  envName: string,
  defaultValue: NeodbMergeProfile = 'neodb_prefer',
): NeodbMergeProfile {
  return parseProfileEnv(envName, ['overwrite', 'neodb_prefer'] as const, defaultValue);
}

/** Bangumi-specific target-first/overwrite switch. / Bangumi 专用的目标优先/覆盖开关。 */
export function parseBangumiMergeProfile(
  envName: string,
  defaultValue: BangumiMergeProfile = 'bangumi_prefer',
): BangumiMergeProfile {
  return parseProfileEnv(
    envName,
    ['overwrite', 'bangumi_prefer'] as const,
    defaultValue,
  );
}

/** Parse a per-path mark-time policy. / 解析按链路设置的标记时间策略。 */
export function parseMarkTimePolicy(
  envName: string,
  defaultValue: MarkTimePolicy = 'status',
): MarkTimePolicy {
  const raw = process.env[envName];
  if (raw === undefined || raw.trim() === '') {
    return defaultValue;
  }
  const value = raw.trim().toLowerCase();
  if (value === 'status' || value === 'initial-source' || value === 'always-source') {
    return value;
  }
  consola.warn(
    `${envName}=${raw} is invalid (use status|initial-source|always-source); falling back to ${defaultValue}`,
  );
  return defaultValue;
}

function splitCategoryTokens(raw: string | undefined): string[] {
  if (raw === undefined || raw.trim() === '') {
    return [];
  }
  return raw
    .split(/[,，\s]+/)
    .map((t) => t.trim().toLowerCase())
    .filter(Boolean);
}

/**
 * Parse a comma-separated category allowlist.
 * Empty/unset → all. Non-empty with zero recognized tokens → none (fail closed).
 *
 * 解析逗号分隔的分类白名单。空值/未设置 → all。非空但没有任何可识别标识 → none（失败在关闭一侧）。
 */
export function parseCategoryAllowlist<T extends string>(
  envName: string,
  aliases: Record<string, T>,
): CategoryAllowlist<T> {
  const raw = process.env[envName];
  const tokens = splitCategoryTokens(raw);
  if (tokens.length === 0) {
    return { mode: 'all' };
  }

  const values = new Set<T>();
  const unknown: string[] = [];
  for (const token of tokens) {
    const mapped = aliases[token];
    if (mapped) {
      values.add(mapped);
    } else {
      unknown.push(token);
    }
  }

  if (unknown.length) {
    consola.warn(`${envName}: unrecognized category token(s): ${unknown.join(', ')}`);
  }

  if (values.size === 0) {
    consola.warn(
      `${envName} has no recognized categories; syncing nothing for this path (set empty to allow all).`,
    );
    return { mode: 'none', raw: raw ?? '' };
  }

  return { mode: 'set', values };
}

function formatAllowlist<T extends string>(allowlist: CategoryAllowlist<T>): string {
  if (allowlist.mode === 'all') {
    return 'all';
  }
  if (allowlist.mode === 'none') {
    return 'none';
  }
  return [...allowlist.values].sort().join('|');
}

/**
 * Where a full Bangumi → NeoDB walk leaves its cursor. Only full runs read it — see the note in
 * `paths/bangumi-to-neodb.ts` on why a capped cron run must start from the head every time.
 * Bangumi → NeoDB 全量遍历的游标落点。只有全量读它 —— 为何常规 cron 必须每次从头部开始，
 * 见 `paths/bangumi-to-neodb.ts` 里的说明。
 */
export const bangumiNeodbFullCursorFile =
  process.env.SYNC_BANGUMI_NEODB_FULL_CURSOR_FILE ??
  '.cache/bangumi-neodb-full-cursor.json';

export const syncConfig = {
  /** Douban RSS → Notion / 豆瓣 RSS → Notion */
  doubanNotion: envEnabled('SYNC_DOUBAN_NOTION', false),
  /** Douban RSS → NeoDB / 豆瓣 RSS → NeoDB */
  doubanNeodb: envEnabled('SYNC_DOUBAN_NEODB', true),
  /** Douban RSS → Bangumi / 豆瓣 RSS → Bangumi */
  doubanBangumi: envEnabled('SYNC_DOUBAN_BANGUMI', true),
  /** Write episode/book progress for completed Douban items. Default off. */
  doubanBangumiEpisodes: envEnabled('SYNC_DOUBAN_BANGUMI_EPISODES', false),
  /** Only the literal true makes new/updated Bangumi collections private. / 仅字面值 true 表示私密收藏。 */
  doubanBangumiPrivate: strictTrue('SYNC_DOUBAN_BANGUMI_PRIVATE'),
  /** Include SP episodes for TV progress. Default off. */
  doubanBangumiIncludeSp: envEnabled('SYNC_DOUBAN_BANGUMI_INCLUDE_SP', false),
  /** Include OP/ED theme episodes for TV progress. Default off. */
  doubanBangumiIncludeOpEd: envEnabled('SYNC_DOUBAN_BANGUMI_INCLUDE_OP_ED', false),
  /** Independent rating/comment profiles for Douban → Bangumi. */
  doubanBangumiRating: parseBangumiMergeProfile('SYNC_DOUBAN_BANGUMI_RATING'),
  doubanBangumiComment: parseBangumiMergeProfile('SYNC_DOUBAN_BANGUMI_COMMENT'),
  /** Bangumi collections → NeoDB / Bangumi 收藏 → NeoDB */
  bangumiNeodb: envEnabled('SYNC_BANGUMI_NEODB', true),
  /** Walk every Bangumi collection page this run (default: first page only). / 本次运行是否遍历全部 Bangumi 收藏页（默认只取第一页）。 */
  bangumiNeodbFull: envEnabled('SYNC_BANGUMI_NEODB_FULL', false),
  /** Bangumi → NeoDB progress (episode/chapter/track). Default off. / Bangumi → NeoDB 进度，默认关闭。 */
  bangumiNeodbProgress: envEnabled('SYNC_BANGUMI_NEODB_PROGRESS', false),
  /** Cursor for a full Bangumi → NeoDB walk. Only full runs read it. / 全量遍历的游标，仅全量读取。 */
  bangumiNeodbFullCursorFile,

  /**
   * Whether a Douban RSS failure must fail the whole run.
   *
   * Default `true` keeps the original contract: an enabled Douban→* path that cannot run is a real
   * failure. Set `0` when the feed is known to be unreachable from the current network (Douban
   * blocks CI address ranges) and you still want the other paths to report success — the failure
   * is then still printed and still shows up in the job summary, marked `TOLERATED`.
   *
   * 豆瓣 RSS 抓取失败是否必须让整轮失败。
   *
   * 默认 `true`，保持原有契约：已启用的豆瓣→* 链路跑不起来就是真实失败。若已知当前网络拉不到
   * feed（豆瓣会拦 CI 网段）但仍希望其余链路能被判为成功，可设 `0`：失败仍会打印、仍会出现在作业
   * 摘要里，只是标记为 `TOLERATED` 且不参与退出码。
   */
  doubanRssRequired: envEnabled('SYNC_DOUBAN_REQUIRED', true),

  doubanNotionCategories: parseCategoryAllowlist(
    'SYNC_DOUBAN_NOTION_CATEGORIES',
    DOUBAN_CATEGORY_ALIASES,
  ),
  doubanNeodbCategories: parseCategoryAllowlist(
    'SYNC_DOUBAN_NEODB_CATEGORIES',
    DOUBAN_CATEGORY_ALIASES,
  ),
  doubanBangumiCategories: parseCategoryAllowlist(
    'SYNC_DOUBAN_BANGUMI_CATEGORIES',
    DOUBAN_CATEGORY_ALIASES,
  ),
  bangumiNeodbCategories: parseCategoryAllowlist(
    'SYNC_BANGUMI_NEODB_CATEGORIES',
    BANGUMI_CATEGORY_ALIASES,
  ),

  doubanNeodbRating: parseMergeProfile('SYNC_DOUBAN_NEODB_RATING'),
  doubanNeodbComment: parseMergeProfile('SYNC_DOUBAN_NEODB_COMMENT'),
  doubanNeodbVisibility,
  doubanNeodbMarkTimePolicy: parseMarkTimePolicy('SYNC_DOUBAN_NEODB_MARK_TIME_POLICY'),
  bangumiNeodbRating: parseMergeProfile('SYNC_BANGUMI_NEODB_RATING'),
  bangumiNeodbComment: parseMergeProfile('SYNC_BANGUMI_NEODB_COMMENT'),
  bangumiNeodbVisibility,
  bangumiNeodbVisibilityMode,
  bangumiNeodbMarkTimePolicy: parseMarkTimePolicy(
    'SYNC_BANGUMI_NEODB_MARK_TIME_POLICY',
  ),
  // Opt-in only: same-subject downgrades must stay possible; this guard is for users who treat
  // their archive as append-only. / 默认关闭：同一 subject 的降级必须仍可发生；只有把归档当作
  // 只增不减的用户才需要开启。
  bangumiNeodbStatusGuard: parseStatusGuard('SYNC_BANGUMI_NEODB_STATUS_GUARD'),
  /** Shared year tolerance for title matching. / 标题匹配共用的年份容差。 */
  yearTolerance: envInt('SYNC_YEAR_TOLERANCE', 1, 0),
};

/**
 * Client-level environment values, centralised here like every other env read so that
 * `dotenv.config()` runs exactly once before any module reads a credential or UA.
 * 客户端级环境值，与其他环境读取一样集中于此，确保 `dotenv.config()` 只运行一次，且早于任何
 * 模块读取凭据或 UA。
 */
function parseBangumiCollectionLimit(): number {
  const raw = process.env.SYNC_BANGUMI_NEODB_COLLECTION_LIMIT;
  // `Number('')` is 0 and `Number('abc')` is NaN; both used to reach Bangumi as `limit=1` or
  // `limit=NaN`. Anything unusable falls back to the default page size instead.
  // `Number('')` 是 0、`Number('abc')` 是 NaN；两者过去会以 `limit=1` 或 `limit=NaN` 发给 Bangumi。
  // 任何不可用的值都回落到默认页大小。
  if (raw === undefined || raw.trim() === '') {
    return 50;
  }
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? Math.floor(Math.min(Math.max(parsed, 1), 50)) : 50;
}

export const bangumiConfig = {
  /** `BANGUMI_ACCESS_TOKEN`. `undefined` disables every authenticated call. / 未设置时跳过所有需鉴权的调用。 */
  token: process.env.BANGUMI_ACCESS_TOKEN,
  /** Page size for collection listing, clamped to Bangumi's accepted maximum of 50. / 收藏列表分页大小，约束在 50 以内。 */
  collectionLimit: parseBangumiCollectionLimit(),
  /** Bangumi requires a descriptive UA with a real URL. / Bangumi 要求带真实链接的可识别 UA。 */
  userAgent:
    process.env.BANGUMI_USER_AGENT ||
    'audiovisual-transporter/1.0 (+https://github.com/sachikoakina/Audiovisual-Transporter)',
};

export const doubanConfig = {
  userId: process.env.DOUBAN_USER_ID,
  /** Douban's WAF judges RSS and subject pages by UA; keep one shared browser-like default. / 豆瓣 WAF 按 UA 判断请求，RSS 与条目页共用同一默认 UA。 */
  userAgent:
    process.env.DOUBAN_USER_AGENT ||
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
};

export const notionConfig = {
  token: process.env.NOTION_TOKEN,
};

/** Whether the process is running on GitHub Actions. / 当前进程是否运行在 GitHub Actions 中。 */
export const inActions = process.env.GITHUB_ACTIONS === 'true';

/**
 * BangumiExtLinker mapping data (③ and ⑤), kept as its own object so enabling it cannot perturb
 * any existing path: default OFF, lazy-loaded only when a candidate actually needs it.
 *
 * BangumiExtLinker 映射数据（③⑤ 共用），独立成一个对象，确保启用它不会扰动任何既有链路：
 * 默认关闭，且只在确有候选需要时懒加载。
 */
export const bangumiExtMapConfig = {
  enabled: envEnabled('SYNC_BANGUMI_EXT_MAP', false),
  url:
    process.env.BANGUMI_EXT_MAP_URL ||
    'https://rhilip.github.io/BangumiExtLinker/data/anime_map.json',
  file: process.env.BANGUMI_EXT_MAP_FILE || '.cache/bangumi-ext-map.json',
  ttlHours: envInt('BANGUMI_EXT_MAP_TTL_HOURS', 168, 1),
};

export function needsDoubanRss(): boolean {
  return syncConfig.doubanNotion || syncConfig.doubanNeodb || syncConfig.doubanBangumi;
}

function isDoubanCategoryAllowed(
  allowlist: CategoryAllowlist<ItemCategory>,
  category: ItemCategory,
): boolean {
  if (allowlist.mode === 'all') {
    return true;
  }
  if (allowlist.mode === 'none') {
    return false;
  }
  return allowlist.values.has(category);
}

/**
 * Filter Douban feed items by a path's category allowlist.
 * Logs one info line per skipped item.
 *
 * 按某条链路的分类白名单过滤豆瓣条目。每跳过一个条目打印一行 info 日志。
 */
export function filterDoubanFeedsByCategory(
  feeds: FeedItem[],
  allowlist: CategoryAllowlist<ItemCategory>,
  pathLabel: string,
  /**
   * Called once per item the allowlist drops, so the caller can name it in its `skipped` detail.
   * Optional on purpose: the count (`feeds.length - kept.length`) is computed whether or not
   * anyone listens, and a reporting improvement must never become a prerequisite for filtering.
   * 白名单每剔除一条就回调一次，调用方据此在 `skipped` 明细里点名。刻意做成可选：计数
   * （`feeds.length - kept.length`）无论有没有人监听都成立，而「改进报告」不该变成「过滤的前提」。
   */
  onSkipped?: (item: FeedItem) => void,
): FeedItem[] {
  if (allowlist.mode === 'all') {
    return feeds;
  }
  return feeds.filter((item) => {
    if (isDoubanCategoryAllowed(allowlist, item.category)) {
      return true;
    }
    consola.info(
      `${pathLabel}: skip category ${item.category}: `,
      `${item.title || item.id}[${item.link}]`,
    );
    onSkipped?.(item);
    return false;
  });
}

/** Bangumi subject_type values needed for the allowlist (for API query). / 白名单对应的 Bangumi subject_type 取值（用于 API 查询）。 */
export function bangumiSubjectTypesForAllowlist(
  allowlist: CategoryAllowlist<BangumiNeodbCategory>,
): BangumiSubjectType[] | null {
  if (allowlist.mode === 'all') {
    return null;
  }
  if (allowlist.mode === 'none') {
    return [];
  }
  return bangumiSubjectTypesForCategories(allowlist.values);
}

export function describeSyncConfig(): string {
  if (
    syncConfig.doubanNeodb &&
    syncConfig.bangumiNeodb &&
    syncConfig.doubanNeodbMarkTimePolicy !== syncConfig.bangumiNeodbMarkTimePolicy
  ) {
    consola.warn(
      'Mark-time policies differ: ' +
        `Douban→NeoDB=${syncConfig.doubanNeodbMarkTimePolicy}, ` +
        `Bangumi→NeoDB=${syncConfig.bangumiNeodbMarkTimePolicy}. ` +
        'If both write the same NeoDB uuid, ④ runs later and its policy wins.',
    );
  }
  const lines = [
    `Douban→Notion: ${syncConfig.doubanNotion ? 'on' : 'off'} (${formatAllowlist(syncConfig.doubanNotionCategories)})`,
    `Douban→NeoDB: ${syncConfig.doubanNeodb ? 'on' : 'off'} (${formatAllowlist(syncConfig.doubanNeodbCategories)}, rating=${syncConfig.doubanNeodbRating}, comment=${syncConfig.doubanNeodbComment}, visibility=${syncConfig.doubanNeodbVisibility}, markTime=${syncConfig.doubanNeodbMarkTimePolicy})`,
    `Douban→Bangumi: ${syncConfig.doubanBangumi ? 'on' : 'off'} (${formatAllowlist(syncConfig.doubanBangumiCategories)}, rating=${syncConfig.doubanBangumiRating}, comment=${syncConfig.doubanBangumiComment}, visibility=${syncConfig.doubanBangumiPrivate ? 'private' : 'public'}, progress=${syncConfig.doubanBangumiEpisodes ? 'on' : 'off'}${syncConfig.doubanBangumiIncludeSp ? ', sp=on' : ''}${syncConfig.doubanBangumiIncludeOpEd ? ', op/ed=on' : ''})`,
    `Bangumi→NeoDB: ${syncConfig.bangumiNeodb ? 'on' : 'off'} (${formatAllowlist(syncConfig.bangumiNeodbCategories)}, rating=${syncConfig.bangumiNeodbRating}, comment=${syncConfig.bangumiNeodbComment}, visibility=${syncConfig.bangumiNeodbVisibilityMode === 'source' ? 'source' : syncConfig.bangumiNeodbVisibility}, markTime=${syncConfig.bangumiNeodbMarkTimePolicy}, progress=${syncConfig.bangumiNeodbProgress ? 'on' : 'off'})`,
    `BangumiExtMap: ${bangumiExtMapConfig.enabled ? 'on' : 'off'}`,
  ];
  return lines.join(', ');
}

// ───────────────────────────────────────────────────────────────────────────
// Notion target lookup
// Notion 目标查找
//
// The column vocabulary itself lives in `cols.json`; what belongs here is the
// env → data-source-id mapping, because it is an environment read like any other.
//
// 列的词汇表本身在 `cols.json` 里；放在这里的是「env → data source id」的映射，
// 因为它和别处一样属于环境变量读取。
// ───────────────────────────────────────────────────────────────────────────

/**
 * Resolve the Notion data source id for a Douban category.
 * 取某个豆瓣分类对应的 Notion data source id。
 *
 * The env var is named `NOTION_*_DATABASE_ID`, but its value is a Notion **data source** id:
 * the Notion API v5 queries and creates pages against `data_source_id`, not `database_id`.
 *
 * 环境变量名为 `NOTION_*_DATABASE_ID`，但值必须是 Notion 的 **data source** id ——
 * Notion API v5 的查询与建页都走 `data_source_id` 而非 `database_id`。
 *
 * @param category - Douban category. 豆瓣分类。
 * @returns The configured id, or `undefined` when that category is not configured.
 *   已配置的 id；该分类未配置时为 `undefined`。
 */
export function getDataSourceId(category: ItemCategory): string | undefined {
  const dataSourceIds: Record<ItemCategory, string | undefined> = {
    [ItemCategory.Movie]: process.env.NOTION_MOVIE_DATABASE_ID,
    [ItemCategory.Music]: process.env.NOTION_MUSIC_DATABASE_ID,
    [ItemCategory.Book]: process.env.NOTION_BOOK_DATABASE_ID,
    [ItemCategory.Game]: process.env.NOTION_GAME_DATABASE_ID,
    [ItemCategory.Drama]: process.env.NOTION_DRAMA_DATABASE_ID,
  };
  return dataSourceIds[category];
}

// ───────────────────────────────────────────────────────────────────────────
// Shared review log
// 共享留档日志
//
// `SYNC_UNMATCHED_LOG` started life as a NeoDB → TMDB option, but the file it
// names is useful to every path: it is where entries a path could not process
// are appended for later review. Each writer stamps its own `source`, so both
// directions can share one file without ambiguity.
//
// `SYNC_UNMATCHED_LOG` 最初是 NeoDB → TMDB 的选项，但它指向的文件对每条链路都有用：
// 那是「某条链路无法处理的条目」被登记下来供人工复查的地方。每个写入方都会打上自己的
// `source`，因此两个方向可以共用同一个文件而不产生歧义。
// ───────────────────────────────────────────────────────────────────────────

/** Where unprocessable entries are appended. Empty disables the log. / 无法处理的条目的登记位置；空值表示关闭该日志。 */
export const unmatchedLogFile =
  process.env.SYNC_UNMATCHED_LOG ?? '.cache/unmatched.json';

// ───────────────────────────────────────────────────────────────────────────
// Where a run leaves its two reports
// 一轮运行的两份报表落在哪
//
// These two reads used to sit in `sync-report.ts` itself, which was the last place in the repo
// that touched `process.env` outside this file. Keeping every environment read here is the whole
// point of this module: a name that is parsed in two places is a name that will disagree with
// itself after one edit.
//
// 这两次读取原先留在 `sync-report.ts` 里，而那是全仓最后一处**不经过本文件**读 `process.env` 的地方。
// 「所有环境读取集中于此」正是本模块存在的全部理由：在两个地方解析的名字，改一次就会自相矛盾。
// ───────────────────────────────────────────────────────────────────────────

export const outputConfig = {
  /**
   * Markdown summary of the run. Overwritten every run, never appended to.
   * 本轮运行的 Markdown 摘要，每轮覆盖写、绝不追加。
   */
  summaryFile: process.env.SYNC_SUMMARY_FILE ?? '.cache/sync-summary.md',
  /**
   * The same run as machine-readable JSON, used by the review queue to check its own log parsing.
   * 同一轮运行的机器可读 JSON，供待核对名单核对自己的日志解析。
   */
  reportFile: process.env.SYNC_REPORT_FILE ?? '.cache/sync-report.json',
};

// ───────────────────────────────────────────────────────────────────────────
// NeoDB → TMDB path
// NeoDB → TMDB 链路
//
// Kept as its own object rather than merged into `syncConfig` above, so this
// addition cannot perturb the existing Douban/Bangumi behaviour.
// All environment reads for this path live here, nowhere else.
//
// 独立成一个对象而不是并入上面的 `syncConfig`，这样这项新增就不会扰动既有的
// 豆瓣/Bangumi 行为。该链路的全部环境变量读取都在这里，不在别处。
// ───────────────────────────────────────────────────────────────────────────

/**
 * Shelves processed by default.
 *
 * `dropped` is included and listed last: it maps to the watchlist exactly like `progress`, so
 * leaving it out would mean a shelf the mapping can handle is never read. The order no longer
 * decides who gets the item budget — `SYNC_NEODB_TMDB_MAX_ITEMS` is per shelf×category now.
 *
 * 默认处理的书架。
 *
 * `dropped` 在列，且排在最后：它与 `progress` 一样映射到 watchlist，排除它等于让一个映射
 * 得了的书架永远不被读取。顺序不再决定谁能拿到条目配额 —— `SYNC_NEODB_TMDB_MAX_ITEMS` 现在按
 * 「书架×分类」独立计算。
 */
export const DEFAULT_TMDB_SHELF_TYPES: readonly ShelfType[] = [
  'wishlist',
  'progress',
  'complete',
  'dropped',
];

function envInt(name: string, defaultValue: number, min = 0): number {
  const text = process.env[name];
  // `Number('')` is 0, which silently turned an empty `SYNC_NEODB_TMDB_MAX_ITEMS=` into "no limit" and an
  // empty `SYNC_YEAR_TOLERANCE=` into strict matching. Absent and empty both mean "use default".
  // `Number('')` 是 0，会把空的 `SYNC_NEODB_TMDB_MAX_ITEMS=` 变成「不限量」、空的 `SYNC_YEAR_TOLERANCE=`
  // 变成严格匹配。未设置与空串都应当表示「用默认值」。
  if (text === undefined || text.trim() === '') {
    return defaultValue;
  }
  const raw = Number(text);
  if (!Number.isFinite(raw) || raw < min) {
    return defaultValue;
  }
  return Math.floor(raw);
}

function stripTrailingSlash(value: string): string {
  return value.replace(/\/+$/, '');
}

/** Which shelves to process. Empty env → the default subset above. / 处理哪些书架。环境变量为空 → 上面的默认子集。 */
function resolveTmdbShelfTypes(): ShelfType[] {
  const tokens = splitCategoryTokens(process.env.SYNC_NEODB_TMDB_SHELF_TYPES);
  if (tokens.length === 0) {
    return [...DEFAULT_TMDB_SHELF_TYPES];
  }

  const resolved: ShelfType[] = [];
  const unknown: string[] = [];
  for (const token of tokens) {
    if ((SHELF_TYPES as readonly string[]).includes(token)) {
      resolved.push(token as ShelfType);
    } else {
      unknown.push(token);
    }
  }

  if (unknown.length) {
    consola.warn(
      `SYNC_NEODB_TMDB_SHELF_TYPES: unrecognized value(s): ${unknown.join(', ')}`,
    );
  }
  if (resolved.length === 0) {
    consola.warn(
      'SYNC_NEODB_TMDB_SHELF_TYPES resolved to nothing; no shelf will be synced.',
    );
  }
  return resolved;
}

/**
 * Rating conflict policy. Separate parser from {@link parseMergeProfile} because
 * the choices differ: here the *target* is TMDB.
 *
 * 评分冲突策略。与 {@link parseMergeProfile} 分开解析，因为可选项不同：
 * 这里的**目标端**是 TMDB。
 */
function resolveRatingProfile(): RatingProfile {
  const raw = (process.env.SYNC_NEODB_TMDB_RATING ?? '').trim().toLowerCase();
  if (raw === '' || raw === 'tmdb_prefer') {
    return 'tmdb_prefer';
  }
  if (raw === 'overwrite' || raw === 'neodb_prefer') {
    return 'overwrite';
  }
  consola.warn(
    `SYNC_NEODB_TMDB_RATING=${raw} is invalid (use tmdb_prefer|overwrite; neodb_prefer is an alias for overwrite); using tmdb_prefer.`,
  );
  return 'tmdb_prefer';
}

/**
 * NeoDB connection settings, shared by ②③④⑤ — not specific to the TMDB path.
 * NeoDB 连接配置，由 ②③④⑤ 共用 —— 它并不属于 TMDB 链路。
 */
export const neodbConfig = {
  /** NeoDB API token. `undefined` disables every authenticated call. / NeoDB API 令牌；未设置时跳过所有需鉴权的调用。 */
  token: process.env.NEODB_API_TOKEN,
  /** Self-hosted instances: point this at your server. / 自建实例：把它指向你自己的服务器。 */
  baseUrl: stripTrailingSlash(process.env.NEODB_BASE_URL || 'https://neodb.social'),
  requestDelayMs: envInt('NEODB_REQUEST_DELAY_MS', 300),
};

export const neodbTmdbConfig = {
  /** Default OFF: a new path must not change behaviour until explicitly enabled. / 默认关闭：新链路在显式启用前不得改变行为。 */
  enabled: envEnabled('SYNC_NEODB_TMDB', false),
  shelfTypes: resolveTmdbShelfTypes(),
  /** Category allowlist. Empty → all syncable categories (movie, tv). / 分类白名单；空 → 全部可同步分类（movie、tv）。 */
  categories: splitCategoryTokens(process.env.SYNC_NEODB_TMDB_CATEGORIES),
  dryRun: envEnabled('SYNC_NEODB_TMDB_DRY_RUN', false),
  maxItems: envInt('SYNC_NEODB_TMDB_MAX_ITEMS', 50, 1),
  maxPages: envInt('SYNC_NEODB_TMDB_MAX_PAGES', 10, 1),
  ratingProfile: resolveRatingProfile(),
  yearTolerance: syncConfig.yearTolerance,
  /** Incremental de-duplication store. Empty string disables it. / 增量去重存储；空字符串表示关闭。 */
  stateFile: process.env.SYNC_NEODB_TMDB_STATE_FILE ?? '.cache/sync-state.json',
  /**
   * NeoDB uuid → release year, used by the title-search level.
   *
   * The shelf listing inlines an item shape that has no `year`, so the year costs one extra request
   * per item. This file makes that request once per item instead of once per run. It holds nothing
   * but read-only catalogue facts, so losing it is free and it is safe to delete at any time.
   *
   * NeoDB uuid → 发行年份，供标题搜索那一级使用。
   *
   * 书架列表内联的条目结构没有 `year`，因此年份需要每个条目一次额外请求。这个文件让那次请求按条目
   * 只发生一次，而不是每轮一次。里面只有只读的目录事实，丢掉没有代价，任何时候都可以删。
   */
  itemYearCacheFile:
    process.env.SYNC_NEODB_TMDB_ITEM_YEAR_CACHE_FILE ?? '.cache/neodb-item-years.json',
  incremental: envEnabled('SYNC_NEODB_TMDB_INCREMENTAL', true),
  /**
   * Full-sync intent from the environment, same idea as `SYNC_BANGUMI_NEODB_FULL`. It lifts the two
   * per-run caps (`SYNC_NEODB_TMDB_MAX_ITEMS`, `SYNC_NEODB_TMDB_MAX_PAGES`) and turns the incremental store off; the
   * dedicated full entry overrides it for its own run by passing `true` explicitly.
   *
   * Note the trap this exists to remove: `envInt(name, default, min)` returns the default for any
   * value below `min`, and both caps use `min = 1` — so `SYNC_NEODB_TMDB_MAX_ITEMS=0` is *not* "unlimited",
   * it silently falls back to 50.
   *
   * 环境变量里的全量意图，与 `SYNC_BANGUMI_NEODB_FULL` 同一思路。它取消两道单轮上限
   * （`SYNC_NEODB_TMDB_MAX_ITEMS`、`SYNC_NEODB_TMDB_MAX_PAGES`）并关闭增量存储；专用的全量入口会在该次运行中显式
   * 传入 `true` 覆盖它。
   *
   * 注意它要消除的那个陷阱：`envInt(name, default, min)` 对任何小于 `min` 的值都返回默认值，
   * 而两道上限的 `min` 都是 `1` —— 所以 `SYNC_NEODB_TMDB_MAX_ITEMS=0` **不是**「无限」，而是静默回落到 50。
   */
  full: envEnabled('SYNC_NEODB_TMDB_FULL', false),
  // The `REVIEW_VERIFY_*` knobs used to be parsed here as `reviewVerify`. Nothing ever read that
  // object: the only consumer is `scripts/review-queue.mjs`, which is a separate process started by
  // `sync-review-queue.yml` and reads `process.env` itself. Parsing them here made five variables look
  // like they were read by the sync run when they were not — and it was that illusion which kept
  // `verify:docs`'s two-way env check green. They are now documented in `docs/configuration.md`
  // only, and forwarded by `sync-review-queue.yml` alone.
  // `REVIEW_VERIFY_*` 曾在这里被解析成 `reviewVerify` 对象，但**没有任何代码读过它**：唯一的消费者是
  // `scripts/review-queue.mjs`——由 `sync-review-queue.yml` 启动的另一个进程，自己读 `process.env`。
  // 在这里解析它们，使五个变量看起来被同步链路读取，实际并没有；而这种假象正是 `verify:docs` 的
  // 双向 env 检查一直保持绿色的原因。现在它们只在 `docs/configuration.md` 里说明，且只由
  // `sync-review-queue.yml` 转发。

  tmdb: {
    apiKey: process.env.TMDB_API_KEY,
    /** Overridable for proxies/mirrors. / 可覆盖，用于代理或镜像。 */
    baseUrl: stripTrailingSlash(
      process.env.TMDB_BASE_URL || 'https://api.themoviedb.org/3',
    ),
    /** v4 user token; converted to a session when no session id is supplied. / v4 用户令牌；未提供 session id 时会用它换 session。 */
    accessToken: process.env.TMDB_ACCESS_TOKEN,
    /** v3 session id. Required for any write. / v3 session id；任何写入都必须提供。 */
    sessionId: process.env.TMDB_SESSION_ID,
    /** Optional; resolved via /3/account when absent. / 可选；缺省时通过 /3/account 解析。 */
    accountId: process.env.TMDB_ACCOUNT_ID,
    language: process.env.TMDB_LANGUAGE || 'zh-CN',
    includeAdult: envEnabled('TMDB_INCLUDE_ADULT', false),
    requestDelayMs: envInt('TMDB_REQUEST_DELAY_MS', 300),
  },
};

/** Categories the user asked for. Non-movie/tv tokens are kept as-is and skipped by the path as `unmapped-category`. / 用户请求的分类；非 movie/tv 的 token 原样保留，由链路按 `unmapped-category` 跳过。 */
export function resolveTargetCategories(): string[] {
  return neodbTmdbConfig.categories.length > 0
    ? neodbTmdbConfig.categories
    : ['movie', 'tv'];
}

/**
 * The limits a single run actually uses, after the `full` flag is folded in.
 *
 * 一次运行实际使用的上限 —— 全量意图折算之后的结果。
 */
export type NeodbTmdbRunMode = {
  full: boolean;
  /** `SYNC_NEODB_TMDB_MAX_ITEMS`; `Infinity` in full mode. Compared against items that reached TMDB. / 全量模式下为 `Infinity`；与实际进入 TMDB 的条数比较。 */
  maxItems: number;
  /** `SYNC_NEODB_TMDB_MAX_PAGES`; `Infinity` in full mode. / 全量模式下为 `Infinity`。 */
  maxPages: number;
  /** `SYNC_NEODB_TMDB_INCREMENTAL`; forced off in full mode. / 全量模式下强制关闭。 */
  incremental: boolean;
};

/**
 * Fold the `full` flag into the per-run limits.
 *
 * Full sync does **not** mean "ignore what you selected": shelves and categories still apply. It
 * only lifts the two per-run caps and turns the incremental store off, because a full import has
 * to re-examine every mark — and the store would skip exactly the ones already recorded.
 * `SYNC_NEODB_TMDB_DRY_RUN` is deliberately untouched: full + dry-run is a legal and useful combination.
 *
 * 把 `full` 折算成本次运行的上限。
 *
 * 全量**不**意味着「无视你的选择」：书架与分类依然生效。它只取消两道单轮上限，并关闭增量存储，
 * 因为全量导入必须重新检查每一条标记 —— 而增量存储恰好会跳过那些已经记录过的条目。
 * `SYNC_NEODB_TMDB_DRY_RUN` 刻意不受影响：全量 + 空跑是合法且有用的组合。
 */
export function resolveNeodbTmdbRunMode(full: boolean): NeodbTmdbRunMode {
  if (!full) {
    return {
      full: false,
      maxItems: neodbTmdbConfig.maxItems,
      maxPages: neodbTmdbConfig.maxPages,
      incremental: neodbTmdbConfig.incremental,
    };
  }

  return {
    full: true,
    maxItems: Number.POSITIVE_INFINITY,
    maxPages: Number.POSITIVE_INFINITY,
    incremental: false,
  };
}

/**
 * One-line summary of the configuration this run actually uses.
 *
 * Takes the resolved mode instead of reading `neodbTmdbConfig` directly, so that a full run
 * triggered by the dedicated entry (where the env var may be unset) still logs the truth.
 *
 * 本次运行实际所用配置的单行摘要。
 *
 * 接收折算后的 mode 而不是直接读 `neodbTmdbConfig`：这样由专用入口触发的全量运行（环境变量可能
 * 未设置）也会打印真实生效的值。
 */
export function describeNeodbTmdbConfig(mode: NeodbTmdbRunMode): string {
  const shelves = neodbTmdbConfig.shelfTypes.join('|') || '(none)';
  const limit = (value: number): string =>
    Number.isFinite(value) ? String(value) : '∞';
  return (
    `NeoDB→TMDB: ${neodbTmdbConfig.enabled ? 'on' : 'off'} ` +
    `shelves=${shelves}, categories=${resolveTargetCategories().join('|')}, ` +
    `dryRun=${neodbTmdbConfig.dryRun}, incremental=${mode.incremental}, ` +
    `rating=${neodbTmdbConfig.ratingProfile}, full=${mode.full ? 'on' : 'off'}, ` +
    `maxItems=${limit(mode.maxItems)}, maxPages=${limit(mode.maxPages)}`
  );
}

/**
 * Credential check, run before any request is attempted.
 *
 * Note on the TMDB side: a v4 *read* token carries `"scopes":["api_read"]` and
 * cannot write. Writes need a v3 session id or a user-scoped v4 token.
 *
 * 凭据检查，在任何请求发出之前运行。
 *
 * TMDB 侧的注意点：v4 的**只读**令牌带 `"scopes":["api_read"]`，无法写入。写入需要
 * v3 session id，或具备用户作用域的 v4 令牌。
 */
export function validateNeodbTmdbCredentials(): { ok: boolean; problems: string[] } {
  const problems: string[] = [];

  if (!neodbTmdbConfig.enabled) {
    return { ok: true, problems };
  }
  if (!neodbTokenConfigured()) {
    problems.push('NEODB_API_TOKEN is not set — cannot read your shelf.');
  }
  if (!neodbTmdbConfig.tmdb.apiKey) {
    problems.push('TMDB_API_KEY is not set — TMDB requests cannot be addressed.');
  }
  if (!neodbTmdbConfig.tmdb.sessionId && !neodbTmdbConfig.tmdb.accessToken) {
    problems.push(
      'Neither TMDB_SESSION_ID nor TMDB_ACCESS_TOKEN is set — TMDB writes are impossible.',
    );
  }

  return { ok: problems.length === 0, problems };
}

function neodbTokenConfigured(): boolean {
  return Boolean(neodbConfig.token);
}
