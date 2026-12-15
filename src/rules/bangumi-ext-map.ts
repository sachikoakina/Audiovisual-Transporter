/**
 * BangumiExtLinker mapping rules — pure parsing, indexing and verification.
 * BangumiExtLinker 映射规则 —— 纯解析、索引与校验。
 *
 * The upstream dataset (https://github.com/Rhilip/BangumiExtLinker, CC BY 4.0) is an array of
 * records anchored on a Bangumi anime subject (`type=2 && nsfw=0`). It is third-party evidence:
 * this module turns raw payloads into lookup indexes and decides whether a mapped candidate
 * agrees with the local item. Nothing here performs I/O or reads configuration, so every rule
 * can be asserted against literal inputs.
 *
 * 上游数据集（CC BY 4.0）以 Bangumi 动画条目（`type=2 && nsfw=0`）为锚点。它是第三方证据：
 * 本模块把原始载荷转换为查找索引，并判断映射候选是否与本地条目一致。这里不做任何 I/O、
 * 不读配置，因此每条规则都可以用字面量输入直接断言。
 */
import type { BangumiSubject } from '../clients/bangumi';
import type { BangumiSubjectType, TmdbTarget } from '../types';
import { normalizeTitleKey } from './tmdb-matching';

/** One upstream record, normalised to the fields this repo consumes. / 一条上游记录，只保留本仓库使用的字段。 */
export type ExtMapRecord = {
  bgmId: number;
  doubanId?: string;
  tmdbId?: string;
  name: string;
  nameCn?: string;
  date?: string;
};

/** Lookup indexes built from the upstream array. / 由上游数组构建的查找索引。 */
export type ExtMapIndex = {
  /** Bangumi subject id → record. / Bangumi subject id → 记录。 */
  byBgmId: Map<number, ExtMapRecord>;
  /**
   * Douban id → Bangumi subject id. Ambiguous ids (one Douban id pointing at several Bangumi
   * subjects) are deliberately left out: picking one would be a guess.
   * 豆瓣 id → Bangumi subject id。歧义 id（同一豆瓣 id 指向多个 Bangumi 条目）刻意不收录，避免猜测。
   */
  byDoubanId: Map<string, number>;
  /** How many Douban ids were dropped as ambiguous. / 因歧义被丢弃的豆瓣 id 数量。 */
  ambiguousDoubanIds: number;
  recordCount: number;
};

/** Parsed form of an upstream `tmdb_id` field. / 上游 `tmdb_id` 字段的解析结果。 */
export type ExtMapTmdbRef = {
  mediaType: 'movie' | 'tv';
  id: number;
  /** Season number from `tv/<id>/season/<n>`, when present. / 存在时的季号，仅用于日志。 */
  season?: number;
  /** Episode number from a full path, when present. / 存在时的集号，仅用于日志。 */
  episode?: number;
};

/** Outcome of verifying a TMDB mapping candidate. / 校验 TMDB 映射候选的结果。 */
export type ExtMapTmdbVerdict =
  | { ok: true }
  | { ok: false; reason: 'title-mismatch' | 'year-missing' | 'year-drift' };

/** Outcome of verifying a Bangumi mapping candidate. / 校验 Bangumi 映射候选的结果。 */
export type ExtMapBangumiVerdict =
  | { ok: true }
  | { ok: false; reason: 'type-not-allowed' | 'year-drift' | 'no-evidence' };

function trimmedString(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

/** Accept a positive integer id written as a digit string or a number. / 接受字符串或数字形式的正整数 id。 */
function parseId(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isInteger(value) && value > 0 ? value : null;
  }
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    const parsed = Number(value.trim());
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

/** Normalise an id field to its canonical digit string. / 把 id 字段归一为数字字符串。 */
function parseIdString(value: unknown): string | undefined {
  const id = parseId(value);
  return id == null ? undefined : String(id);
}

/**
 * Validate the upstream payload and keep only usable records.
 * Returns `null` when the payload is not an array or contains no usable record at all, so the
 * loader never overwrites a good cache with a malformed download.
 *
 * 校验上游载荷并只保留可用记录。载荷不是数组或没有任何可用记录时返回 `null`，避免加载器用
 * 畸形下载覆盖原本可用的缓存。
 */
export function parseExtMapPayload(raw: unknown): ExtMapRecord[] | null {
  if (!Array.isArray(raw)) {
    return null;
  }
  const records: ExtMapRecord[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') {
      continue;
    }
    const row = entry as Record<string, unknown>;
    const bgmId = parseId(row.bgm_id);
    const name = trimmedString(row.name);
    if (bgmId == null || !name) {
      continue;
    }
    const record: ExtMapRecord = { bgmId, name };
    const nameCn = trimmedString(row.name_cn);
    if (nameCn) record.nameCn = nameCn;
    const doubanId = parseIdString(row.douban_id);
    if (doubanId) record.doubanId = doubanId;
    const tmdbId = trimmedString(row.tmdb_id);
    if (tmdbId) record.tmdbId = tmdbId;
    const date = trimmedString(row.date);
    if (date) record.date = date;
    records.push(record);
  }
  return records.length > 0 ? records : null;
}

/**
 * Build lookup indexes from parsed records. A Douban id claimed by more than one Bangumi
 * subject is ambiguous and therefore excluded from the reverse index.
 *
 * 由解析后的记录构建查找索引。被多个 Bangumi 条目认领的豆瓣 id 视为歧义，不进入反向索引。
 */
export function buildExtMapIndex(records: ExtMapRecord[]): ExtMapIndex {
  const byBgmId = new Map<number, ExtMapRecord>();
  const byDoubanId = new Map<string, number>();
  const conflicted = new Set<string>();
  let ambiguousDoubanIds = 0;

  for (const record of records) {
    byBgmId.set(record.bgmId, record);
    if (!record.doubanId) {
      continue;
    }
    const existing = byDoubanId.get(record.doubanId);
    if (existing === undefined) {
      if (!conflicted.has(record.doubanId)) {
        byDoubanId.set(record.doubanId, record.bgmId);
      }
      continue;
    }
    if (existing !== record.bgmId && !conflicted.has(record.doubanId)) {
      conflicted.add(record.doubanId);
      byDoubanId.delete(record.doubanId);
      ambiguousDoubanIds += 1;
    }
  }

  return { byBgmId, byDoubanId, ambiguousDoubanIds, recordCount: records.length };
}

/**
 * Parse an upstream `tmdb_id`: `movie/<id>`, `tv/<id>`, or a season/episode path under a TV
 * series. Anything else is rejected. Season and episode numbers are informational only — this
 * repo writes ratings and watchlist entries at series level.
 *
 * 解析上游 `tmdb_id`：`movie/<id>`、`tv/<id>` 或剧集下的季/集路径，其余格式一律拒绝。
 * 季号与集号仅用于日志 —— 本仓库的评分与 watchlist 写入都是剧集级。
 */
export function parseTmdbRef(raw: string | undefined): ExtMapTmdbRef | null {
  const value = raw?.trim();
  if (!value) {
    return null;
  }
  const movie = value.match(/^movie\/(\d+)$/);
  if (movie?.[1]) {
    const id = Number(movie[1]);
    return Number.isSafeInteger(id) && id > 0 ? { mediaType: 'movie', id } : null;
  }
  const tv = value.match(/^tv\/(\d+)(?:\/season\/(\d+)(?:\/episode\/(\d+))?)?$/);
  if (tv?.[1]) {
    const id = Number(tv[1]);
    if (!Number.isSafeInteger(id) || id <= 0) {
      return null;
    }
    const ref: ExtMapTmdbRef = { mediaType: 'tv', id };
    if (tv[2]) ref.season = Number(tv[2]);
    if (tv[3]) ref.episode = Number(tv[3]);
    return ref;
  }
  return null;
}

/**
 * Extract a Douban numeric id from a subject URL (movie/book/music/game/drama).
 * 从豆瓣条目链接（电影/书籍/音乐/游戏/话剧）中提取数字 id。
 */
export function extractDoubanIdFromUrl(url: string | undefined): string | null {
  const value = url?.trim();
  if (!value) {
    return null;
  }
  const subject = value.match(
    /https?:\/\/(?:movie|book|music)\.douban\.com\/subject\/(\d+)/i,
  );
  if (subject?.[1]) {
    return subject[1];
  }
  const other = value.match(
    /https?:\/\/(?:www\.)?douban\.com\/(?:game|location\/drama)\/(\d+)/i,
  );
  return other?.[1] ?? null;
}

function normalizeTitles(titles: Array<string | undefined | null>): Set<string> {
  const keys = new Set<string>();
  for (const title of titles) {
    const trimmed = title?.trim();
    if (!trimmed) continue;
    const key = normalizeTitleKey(trimmed);
    if (key) keys.add(key);
  }
  return keys;
}

function hasTitleOverlap(a: Set<string>, b: Set<string>): boolean {
  for (const key of a) {
    if (b.has(key)) {
      return true;
    }
  }
  return false;
}

function parseYear(raw: unknown): number | null {
  if (typeof raw === 'number') {
    return Number.isInteger(raw) && raw > 0 ? raw : null;
  }
  if (typeof raw !== 'string') {
    return null;
  }
  const match = raw.trim().match(/^(\d{4})/);
  return match ? Number(match[1]) : null;
}

function subjectYear(subject: BangumiSubject): number | null {
  return (
    parseYear(subject.air_year) ??
    parseYear(subject.air_date) ??
    parseYear(subject.date)
  );
}

/**
 * Verify a `bgm_id → tmdb_id` candidate against the NeoDB item and the fetched TMDB entity:
 *   1. the record's Bangumi titles must overlap the NeoDB item's titles;
 *   2. the record's date year and the TMDB entity's year must both exist and stay within tolerance.
 * Localisation makes a title comparison between the record and the TMDB entity unreliable, so
 * the year is the cross-check for that half instead.
 *
 * 校验 `bgm_id → tmdb_id` 候选与 NeoDB 条目、TMDB 实体是否一致：
 *   1. 记录中的 Bangumi 标题必须与 NeoDB 条目标题有交集；
 *   2. 记录日期年份与 TMDB 实体年份都必须存在且差值在容差内。
 * 记录与 TMDB 实体之间因译名差异不做标题比对，改用年份作为这一半的交叉验证。
 */
export function verifyExtMapTmdbRecord(input: {
  record: ExtMapRecord;
  target: TmdbTarget;
  itemTitles: string[];
  tolerance: number;
}): ExtMapTmdbVerdict {
  const recordTitles = normalizeTitles([input.record.name, input.record.nameCn]);
  const itemTitles = normalizeTitles(input.itemTitles);
  if (!hasTitleOverlap(recordTitles, itemTitles)) {
    return { ok: false, reason: 'title-mismatch' };
  }

  const recordYear = parseYear(input.record.date);
  if (recordYear == null || input.target.year == null) {
    return { ok: false, reason: 'year-missing' };
  }
  const drift = Math.abs(input.target.year - recordYear);
  if (drift > Math.max(0, input.tolerance)) {
    return { ok: false, reason: 'year-drift' };
  }
  return { ok: true };
}

/**
 * Verify a `douban_id → bgm_id` candidate against the fetched Bangumi subject:
 *   1. the subject type must be allowed for the Douban category;
 *   2. when both years are known, the drift must stay within tolerance;
 *   3. at least one corroborating signal must exist — a title overlap, or both years known and
 *      within tolerance. No evidence at all is a rejection, never a pass.
 *
 * 校验 `douban_id → bgm_id` 候选与取回的 Bangumi 条目是否一致：
 *   1. 条目类型必须在豆瓣分类允许的 Bangumi 类型内；
 *   2. 双方年份都已知时，差值必须在容差内；
 *   3. 至少存在一项佐证 —— 标题有交集，或双方年份已知且在容差内；完全没有证据时拒绝而非放行。
 */
export function evaluateExtMapBangumiCandidate(input: {
  record: ExtMapRecord;
  subject: BangumiSubject;
  itemTitles: string[];
  expectedYear: number | null;
  tolerance: number;
  allowedTypes: readonly BangumiSubjectType[];
}): ExtMapBangumiVerdict {
  const { record, subject, itemTitles, expectedYear, tolerance, allowedTypes } = input;
  if (!allowedTypes.includes(subject.type)) {
    return { ok: false, reason: 'type-not-allowed' };
  }

  const year = subjectYear(subject);
  const bothYearsKnown = expectedYear != null && year != null;
  if (bothYearsKnown && Math.abs(year - expectedYear) > Math.max(0, tolerance)) {
    return { ok: false, reason: 'year-drift' };
  }

  const subjectTitles = normalizeTitles([
    subject.name,
    subject.name_cn,
    record.name,
    record.nameCn,
  ]);
  const itemKeys = normalizeTitles(itemTitles);
  if (hasTitleOverlap(subjectTitles, itemKeys) || bothYearsKnown) {
    return { ok: true };
  }
  return { ok: false, reason: 'no-evidence' };
}
