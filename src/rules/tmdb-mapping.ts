/**
 * ═══════════════════════════════════════════════════════════════════════════
 *  THE MAPPING — NeoDB shelf_type → TMDB operations.
 *
 *  This is the single source of truth for sync behaviour. To change what the
 *  sync does, change this table; nothing else encodes mapping knowledge.
 *  The NeoDB-side extractors this table relies on are in the lower half of the
 *  same file, so the whole rule really is in one place.
 *
 *  本映射表就是同步行为的唯一真源。要改变同步做什么，就改这张表；没有其他地方
 *  编码映射知识。本表依赖的 NeoDB 侧提取函数就在同一文件的下半部分，因此这条
 *  规则确实集中在一处。
 *
 *  | shelf_type | TMDB operation                                              |
 *  |------------|-------------------------------------------------------------|
 *  | wishlist   | add to watchlist                                            |
 *  | progress   | add to watchlist (TMDB has no "in progress" state)          |
 *  | complete   | rating_grade > 0 → set rating, remove from watchlist        |
 *  |            | otherwise        → add to watchlist                        |
 *  | dropped    | add to watchlist (TMDB has no "dropped" state)              |
 *
 *  Three consequences worth knowing:
 *
 *  1. `progress` adds to the watchlist rather than removing it. TMDB cannot
 *     express "in progress", so an in-progress item is treated as still-to-watch.
 *
 *  2. `complete` with no rating ALSO adds to the watchlist. TMDB has no
 *     "watched" flag, and rating is the closest available expression of having
 *     watched something — so an unrated completed item has no way to say
 *     "watched", and falls back to the watchlist. This means a watched-but-
 *     unrated item ends up looking like "want to watch". It is what the
 *     mapping specifies; it is called out here so it is never a surprise.
 *
 *  3. `dropped` behaves exactly like `progress` / `wishlist`: it is added to the
 *     watchlist and never rated. TMDB has no "abandoned" state, and deleting the
 *     item would lose the fact that it exists at all — so it stays as something
 *     still to watch. The cost is that a dropped item is indistinguishable from
 *     "want to watch"; that is the accepted trade-off, not an oversight.
 *
 *  三个值得知道的后果：
 *
 *  1. `progress` 是加入 watchlist，而不是移出。TMDB 无法表达「在看」，因此「在看」
 *     的条目被当作「还想看」处理。
 *
 *  2. 无评分的 `complete` 也会加入 watchlist。TMDB 没有「已看」标记，而评分是「看过」
 *     最接近的表达方式 —— 因此无评分的已看条目无法表达「已看」，只能退化为加入
 *     watchlist。也就是说「看过但没评分」的条目最终看起来像「想看」。这是映射表
 *     明确规定的行为；写在这里，是为了让它永远不会成为意外。
 *
 *  3. `dropped` 与 `progress` / `wishlist` 完全一致：加入 watchlist，且从不写评分。
 *     TMDB 没有「弃看」态，删除条目又会丢掉「它存在过」这一事实，因此只能按「还想看」
 *     处理。代价是弃看条目与「想看」无法区分；这是明确接受的取舍，不是疏漏。
 * ═══════════════════════════════════════════════════════════════════════════
 */
import {
  SHELF_TYPES,
  type NeodbCategory,
  type NeodbItem,
  type ShelfType,
  type TmdbAccountStates,
  type TmdbMediaType,
} from '../types';

// ───────────────────────────────────────────────────────────────────────────
// NeoDB-side facts and extractors
// NeoDB 侧的事实与提取函数
//
// These read what NeoDB said about an item. They perform no network calls, so
// they can be asserted against literal `NeodbItem` objects.
//
// 这些函数解读 NeoDB 关于某个条目的描述。它们不发起任何网络请求，因此可以直接
// 用字面量 `NeodbItem` 对象断言。
// ───────────────────────────────────────────────────────────────────────────

/**
 * NeoDB category → TMDB media type.
 * Anything absent here has no TMDB counterpart and is dropped before any
 * network call (book / music / game / podcast / performance).
 *
 * NeoDB category → TMDB 媒体类型。不在此表内的一律没有 TMDB 对应物，会在任何网络
 * 请求之前就被丢弃（book / music / game / podcast / performance）。
 */
export const NEODB_TO_TMDB_MEDIA_TYPE: Partial<Record<NeodbCategory, TmdbMediaType>> = {
  movie: 'movie',
  tv: 'tv',
};

/** NeoDB categories with no TMDB counterpart at all. / 完全没有 TMDB 对应物的 NeoDB 分类。 */
export const NEODB_CATEGORIES_WITHOUT_TMDB: ReadonlySet<string> =
  new Set<NeodbCategory>(['book', 'music', 'game', 'podcast', 'performance']);

/**
 * NeoDB rating_grade (0–10, integer) → TMDB rating (0.5–10, step 0.5).
 *
 * Both are 10-point scales, so this is step alignment rather than rescaling.
 * NeoDB uses 0 to mean "unrated", which becomes `null` so callers neither write
 * nor delete — deleting would wipe a rating the user set by hand on TMDB.
 *
 * This function is also what makes the mapping's "rating_grade > 0" test exact:
 * a 0 / null / undefined grade yields null, anything else yields a usable rating.
 *
 * NeoDB 的 rating_grade（0–10 整数）→ TMDB 评分（0.5–10，步长 0.5）。
 *
 * 两者都是 10 分制，所以这里是**步长对齐**而不是重新换算。NeoDB 用 0 表示「未评分」，
 * 这里转成 `null`，使调用方既不写入也不删除 —— 删除会抹掉用户在 TMDB 上手动设的评分。
 *
 * 这个函数也正使映射表里的 "rating_grade > 0" 判断精确：0 / null / undefined 都得
 * `null`，其余都得到可用的评分。
 */
export function neodbGradeToTmdbRating(
  grade: number | null | undefined,
): number | null {
  if (grade == null || !Number.isFinite(grade) || grade <= 0) {
    return null;
  }
  const snapped = Math.round(grade * 2) / 2;
  return Math.min(Math.max(snapped, 0.5), 10);
}

/**
 * The rating already on TMDB, or `null` when there is none.
 * TMDB 上已有的评分；没有则 `null`。
 *
 * Takes a *read* states object, never a maybe-null: accepting `null` was how "could not read"
 * became "no rating yet", and the write plan then had no way to tell the two apart.
 * 参数是**读到的** states，不接受可空：以前接受 `null` 正是「读不到」变成「还没有评分」的路径，
 * 而写计划从此再也分不清这两者。
 */
export function extractTmdbRating(states: TmdbAccountStates): number | null {
  const rated = states.rated;
  if (rated && typeof rated === 'object' && typeof rated.value === 'number') {
    return rated.value;
  }
  return null;
}

/**
 * Release year, best effort.
 * Verified: `year` exists on movie/tv items, `pub_year` on books. Books are
 * never synced, but probing both keeps this robust if that changes.
 *
 * 发行年份，尽力而为。已实测：`year` 存在于 movie/tv 条目，`pub_year` 存在于图书。
 * 图书从不参与同步，但同时探测两者可以让它在情况变化时依然稳健。
 */
export function extractNeodbYear(item: NeodbItem): number | undefined {
  for (const candidate of [item.year, item.pub_year]) {
    if (typeof candidate === 'number' && Number.isFinite(candidate) && candidate > 0) {
      return candidate;
    }
  }
  return undefined;
}

/** Extract a TMDB target from NeoDB external_resources, if the link is present. / 若存在该外链，从 NeoDB 的 external_resources 中提取 TMDB 目标。 */
export function extractTmdbTargetFromNeodb(
  item: NeodbItem,
): { mediaType: TmdbMediaType; id: number } | null {
  for (const resource of item.external_resources ?? []) {
    const match = resource.url?.match(/themoviedb\.org\/(movie|tv)\/(\d+)/i);
    if (match?.[1] && match[2]) {
      const mediaType = match[1].toLowerCase() === 'tv' ? 'tv' : 'movie';
      return { mediaType, id: Number(match[2]) };
    }
  }
  return null;
}

/**
 * May a NeoDB item's own TMDB link be trusted for this media type?
 * NeoDB 条目自带的 TMDB 外链，对这个媒体类型是否可信？
 *
 * Strict equality, with no allowlist of "compatible" pairs: there is no pair that is legitimately
 * different. A `movie` link on a `tv` item points at another entity — it is not a near miss, and the
 * link level is the only level that compares nothing, so this is its minimum evidence.
 *
 * TV seasons are covered without a special case: a season's category is `tv`, so a `tv/N` link
 * agrees. What such a link loses is *which* season, and that is a separate, semantics-level
 * question this check deliberately does not answer.
 *
 * 严格相等，不设「兼容」白名单：没有任何一对是合理不同的。`tv` 条目上的 `movie` 外链指向的是另一个
 * 实体 —— 它不是差一点，而外链那一级是唯一不做任何比较的一级，这就是它的最低证据。
 *
 * 剧集的季不需要特例：季的 category 是 `tv`，因此 `tv/N` 外链是相符的。这类外链丢失的是**哪一季**，
 * 那是另一个语义层面的问题，本检查刻意不回答。
 */
export function isLinkTypeCompatible(
  linkMediaType: TmdbMediaType | string | undefined,
  itemMediaType: TmdbMediaType,
): boolean {
  return linkMediaType === itemMediaType;
}

/** Extract an IMDb id from NeoDB external_resources, if the link is present. / 若存在该外链，从 NeoDB 的 external_resources 中提取 IMDb id。 */
export function extractImdbIdFromNeodb(item: NeodbItem): string | null {
  for (const resource of item.external_resources ?? []) {
    const match = resource.url?.match(/imdb\.com\/title\/(tt\d+)/i);
    if (match?.[1]) {
      return match[1];
    }
  }
  return null;
}

/** Remove a trailing language marker such as `(英)` or `[日]` for search only. / 为搜索去掉尾部语言标记。 */
function withoutLanguageMarker(title: string): string {
  return title
    .replace(/\s*[（(]\s*(?:英|日|中|港|台|美|韩|法|德|意|西|俄)\s*[)）]\s*$/u, '')
    .replace(/\s*[[【]\s*(?:英|日|中|港|台|美|韩|法|德|意|西|俄)\s*[\]】]\s*$/u, '')
    .trim();
}

/** Candidate titles for search: display_title, title, then localized titles. / 用于搜索的候选标题：display_title、title，然后是本地化标题。 */
export function collectTitles(item: NeodbItem): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const push = (value: string | undefined): void => {
    const trimmed = value?.trim();
    if (!trimmed || seen.has(trimmed)) {
      return;
    }
    seen.add(trimmed);
    out.push(trimmed);

    const cleaned = withoutLanguageMarker(trimmed);
    if (cleaned && !seen.has(cleaned)) {
      seen.add(cleaned);
      out.push(cleaned);
    }
  };

  push(item.display_title);
  push(item.title);
  for (const localized of item.localized_title ?? []) {
    push(localized.text);
  }
  return out;
}

/** Does the title/type look like a season rather than the parent show? / 标题/类型是否像「季」而非父剧。 */
export function looksLikeSeason(item: NeodbItem): boolean {
  return (
    /season/i.test(item.type ?? '') ||
    /\bseason\s*\d+\b/i.test(item.title ?? '') ||
    /第[一二三四五六七八九十\d]+季/.test(item.title ?? '')
  );
}

/** Parent-show candidates: strip a trailing season marker, never return the original title. / 父剧候选：去掉尾部季标记，不返回原标题。 */
export function collectSeasonParentTitles(item: NeodbItem): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const title of collectTitles(item)) {
    const parent = title
      .replace(/\s*(?:season\s*\d+|第[一二三四五六七八九十\d]+季|\bS\d+)\s*$/i, '')
      .trim();
    if (parent && parent !== title && !seen.has(parent)) {
      seen.add(parent);
      out.push(parent);
    }
  }
  return out;
}

/** Normalise a shelf_type value coming from the API. / 规范化 API 返回的 shelf_type 取值。 */
export function toShelfType(value: string): ShelfType | null {
  return (SHELF_TYPES as readonly string[]).includes(value)
    ? (value as ShelfType)
    : null;
}

// ───────────────────────────────────────────────────────────────────────────
// The mapping itself
// 映射表本体
// ───────────────────────────────────────────────────────────────────────────

/** The TMDB operations a shelf state resolves to. / 一个书架状态解析出的 TMDB 操作。 */
export type TmdbOperationPlan = {
  /**
   * true = perform no TMDB operation at all.
   *
   * No current shelf type resolves to true: `wishlist` / `progress` / `dropped` add to the
   * watchlist, and `complete` either rates or adds. The field is kept as the defensive answer
   * for a shelf state TMDB cannot hold, so `neodb-to-tmdb.ts` still has one place to name it.
   *
   * true = 完全不产生 TMDB 操作。当前没有任何书架状态会解析为 true：`wishlist` / `progress` /
   * `dropped` 都加入 watchlist，`complete` 要么写评分、要么加入。保留这个字段，是为了让
   * 将来出现 TMDB 装不下的书架状态时，`neodb-to-tmdb.ts` 仍有一处可以点名。
   */
  skip: boolean;
  /** true = add to watchlist, false = remove from watchlist, null = leave alone. / true = 加入 watchlist，false = 移出 watchlist，null = 保持不动。 */
  watchlist: boolean | null;
  /** TMDB rating to write (0.5–10), or null = write no rating. / 要写入的 TMDB 评分（0.5–10），null = 不写评分。 */
  rating: number | null;
  /** Human-readable explanation, surfaced in logs and dry-run output. / 人类可读的解释，会出现在日志与 dry-run 输出里。 */
  reason: string;
};

/**
 * Resolve a NeoDB shelf state into TMDB operations.
 *
 * Pure and reusable: same inputs always produce the same plan, no I/O, no
 * config access. `ratingGrade` is only consulted for `complete`.
 *
 * 把 NeoDB 的一个书架状态解析为 TMDB 操作。
 *
 * 纯函数、可复用：同样的输入永远产出同样的计划，无 I/O、不读配置。
 * `ratingGrade` 只在 `complete` 时被参考。
 */
export function resolveTmdbOperations(
  shelfType: ShelfType,
  ratingGrade: number | null | undefined,
): TmdbOperationPlan {
  switch (shelfType) {
    case 'wishlist':
      return {
        skip: false,
        watchlist: true,
        rating: null,
        reason: '想看 → 加入 watchlist',
      };

    case 'progress':
      return {
        skip: false,
        // TMDB has no "in progress" state, so it is treated as still-to-watch.
        // TMDB 没有「在看」状态，因此按「还想看」处理。
        watchlist: true,
        rating: null,
        reason: '在看 → TMDB 无该状态，归入 watchlist',
      };

    case 'complete': {
      // 0 / null / undefined all mean "unrated" and normalise to null.
      // 0 / null / undefined 都表示「未评分」，统一归一为 null。
      const rating = neodbGradeToTmdbRating(ratingGrade);

      if (rating !== null) {
        return {
          skip: false,
          // The rating itself carries "watched", so the item leaves the watchlist.
          // 评分本身就承载了「看过」，因此该条目要移出 watchlist。
          watchlist: false,
          rating,
          reason: `看过(评分 ${ratingGrade}) → 写入评分 ${rating} 并移出 watchlist`,
        };
      }

      return {
        skip: false,
        // No rating → nothing can express "watched" → fall back to watchlist.
        // 无评分 → 无法表达「已看」→ 退化为加入 watchlist。
        watchlist: true,
        rating: null,
        reason: '看过但无评分 → TMDB 无"已看"态，退化为加入 watchlist',
      };
    }

    case 'dropped':
      return {
        skip: false,
        // Same as progress: TMDB cannot express "abandoned", so the item stays
        // on the watchlist. The rating is left alone — dropped says nothing about
        // having watched it.
        // 与「在看」相同：TMDB 无法表达「弃看」，所以条目仍然留在 watchlist。评分不动——
        // 「弃看」并不表示看过。
        watchlist: true,
        rating: null,
        reason: '弃看 → TMDB 无该状态，归入 watchlist',
      };
  }
}

// ───────────────────────────────────────────────────────────────────────────
// Hand-maintained "TMDB has nothing for this item" list
// 人工维护的「TMDB 确实没有这一条」名单
//
// `data/tmdb-known-absent.json` lets a human record items that were checked by hand and confirmed
// absent from TMDB, so they stop costing a search every run. Two halves, deliberately apart:
//
//   - the *key* an entry contributes (`matchKnownAbsentKey` below) is a pure rule — same input,
//     same key, no I/O — so it can be asserted offline;
//   - *reading the file* is I/O and lives in `utils.ts` next to `readState` / `readItemYearCache`,
//     for the same reason those do: this module holds only rules, and a `readFileSync` here would
//     be the first exception to that.
//
// `data/tmdb-known-absent.json` 让人类登记「手工核对过、确认 TMDB 没有」的条目，使它们不再每轮
// 花掉一次搜索。刻意分成两半：
//
//   - 一条记录贡献的**键**（下面的 `matchKnownAbsentKey`）是纯规则 —— 同样输入同样键、无 I/O ——
//     因此可以离线断言；
//   - **读文件**属于 I/O，放在 `utils.ts`，与 `readState` / `readItemYearCache` 同处：本模块只装
//     规则，在这里写 `readFileSync` 会成为那条不变量下的第一个例外。
// ───────────────────────────────────────────────────────────────────────────

/** One row of `data/tmdb-known-absent.json`, as the file is allowed to carry it. / 文件里允许出现的一行记录。 */
export type KnownAbsentRow = {
  neodbUuid?: string;
  mediaType?: string;
  /**
   * Free-text notes are tolerated but never read. They exist so a human editing the file can say
   * *why* an item is on it; the sync only ever needs the two identifying fields.
   * 自由文本备注被容忍但从不读取。它存在的意义是让编辑文件的人能写下「为什么」，而同步只需要两个
   * 标识字段。
   */
  reason?: string;
  checkedAt?: string;
  note?: string;
};

/**
 * The identity key one known-absent row contributes, or `null` when the row cannot identify
 * anything.
 *
 * The shape matches the runtime `uuid` lookup exactly (`${mediaType}:${uuid}`), which is what makes
 * the two halves composable: the loader collects these strings into a Set, and the sync asks the
 * set one question per item.
 *
 * 一条 known-absent 记录贡献的身份键；该行无法标识任何东西时返回 `null`。
 *
 * 形状与运行期的 `uuid` 查找完全一致（`${mediaType}:${uuid}`），两半因此可以拼起来：加载器把这些
 * 字符串收进 Set，同步对每个条目问 Set 一个问题。
 */
export function matchKnownAbsentKey(row: KnownAbsentRow): string | null {
  const uuid = row.neodbUuid?.trim();
  const mediaType = row.mediaType?.trim();
  if (!uuid || !mediaType) {
    return null;
  }
  return `${mediaType}:${uuid}`;
}
