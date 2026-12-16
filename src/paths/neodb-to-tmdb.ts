/**
 * Path ⑤ — NeoDB shelf → TMDB.
 * 链路⑤ —— NeoDB 书架 → TMDB。
 *
 * The only path whose source is NeoDB's own shelf rather than the Douban RSS feed, which is why
 * it runs last and independently: nothing above it can change how it behaves.
 * 这是唯一以 NeoDB 自身书架（而非豆瓣 RSS）为数据源的链路，因此它最后独立执行：它上面的任何链路
 * 都不会改变它的行为。
 *
 * Read the mapping table in `rules/tmdb-mapping.ts` before changing anything here — it is the
 * single source of truth for what this path does. Also worth knowing:
 *   - every write is preceded by a read (`getTmdbAccountStates`), which is what makes it idempotent;
 *   - `SYNC_NEODB_TMDB_DRY_RUN=1` prints the plan and issues no writes at all, so it is safe to run repeatedly;
 *   - `full` mode (env `SYNC_NEODB_TMDB_FULL`, or the dedicated full entry) lifts `SYNC_NEODB_TMDB_MAX_ITEMS`
 *     and `SYNC_NEODB_TMDB_MAX_PAGES` and turns incremental off for that run; the shelf and category
 *     selections still apply — "full" means "no per-run truncation", not "ignore your filters";
 *   - matching failures are recorded as `unresolved`, not `failed` — a missing counterpart on TMDB
 *     is a data gap, not an error, and must not turn CI red.
 *
 * 改动这里之前请先读 `rules/tmdb-mapping.ts` 的映射表 —— 它是本链路行为的唯一真源。另外值得知道：
 *   - 每次写入之前都先读一次（`getTmdbAccountStates`），这正是它幂等的来源；
 *   - `SYNC_NEODB_TMDB_DRY_RUN=1` 只打印计划、完全不写入，因此可以反复运行；
 *   - `full` 模式（环境变量 `SYNC_NEODB_TMDB_FULL`，或专用的全量入口）在该次运行中取消
 *     `SYNC_NEODB_TMDB_MAX_ITEMS` 与 `SYNC_NEODB_TMDB_MAX_PAGES` 并关闭增量；书架与分类的选择仍然生效 ——
 *     「全量」指的是「单轮不截断」，不是「无视你的过滤条件」；
 *   - 匹配失败记为 `unresolved` 而不是 `failed` —— TMDB 没有对应条目是数据缺口，不是错误，
 *     不应让 CI 变红。
 */
import { consola } from 'consola';
import {
  NEODB_CATEGORIES_WITHOUT_TMDB,
  NEODB_TO_TMDB_MEDIA_TYPE,
  collectSeasonParentTitles,
  collectTitles,
  looksLikeSeason,
  extractImdbIdFromNeodb,
  extractNeodbYear,
  extractTmdbTargetFromNeodb,
  resolveTmdbOperations,
  toShelfType,
} from '../rules/tmdb-mapping';
import {
  normalizeReviewCategory,
  normalizeReviewShelf,
  reviewMetaSuffix,
} from '../rules/review-vocab';
import { pickExactTmdbMatch } from '../rules/tmdb-matching';
import { parseTmdbRef, verifyExtMapTmdbRecord } from '../rules/bangumi-ext-map';
import {
  neodbTmdbConfig,
  describeNeodbTmdbConfig,
  resolveNeodbTmdbRunMode,
  resolveTargetCategories,
  unmatchedLogFile,
  validateNeodbTmdbCredentials,
  type NeodbTmdbRunMode,
} from '../sync-config';
import { absoluteNeodbUrl, neodbThrottle } from '../clients/neodb-http';
import { walkShelfPages, getNeodbMe, verifyNeodbToken } from '../clients/neodb-shelf';
import {
  extractBangumiIdFromNeodb,
  getNeodbItemDetail,
} from '../clients/neodb-catalog';
import { getBangumiExtMap } from '../clients/bangumi-ext-map';
import {
  findTmdbByImdbId,
  getTmdbAccount,
  getTmdbAccountStates,
  getTmdbById,
  targetKey,
  resolveTmdbAuth,
  searchTmdb,
  setTmdbRating,
  setTmdbWatchlist,
  tmdbThrottle,
  type TmdbAuth,
} from '../clients/tmdb';
import { planTmdbWrites, type TmdbPatch } from '../rules/tmdb-write-plan';
import {
  fingerprintMark,
  readItemYearCache,
  readKnownAbsentList,
  readState,
  stateKey,
  upsertReviewEntry,
  writeItemYearCache,
  writeState,
  type ItemYearCache,
  type SyncState,
} from '../utils';
import { PathAbortedError, readValueOrThrow } from '../read-guards';
import {
  newPathReport,
  newSyncCounters,
  pathHasFailed,
  type NeodbItem,
  type NeodbShelfMark,
  type PathReport,
  type ReviewDetail,
  type ShelfType,
  type SyncCounters,
  type TmdbMediaType,
  type TmdbTarget,
  type WrittenItem,
} from '../types';
import { printPathSummary } from '../sync-report';

const LABEL = 'NeoDB → TMDB';

type SyncContext = {
  /** Effective limits for this run, full-run flag already folded in. / 本次运行的实际上限，全量意图已折算。 */
  mode: NeodbTmdbRunMode;
  auth: TmdbAuth;
  accountId: number;
  /** `${mediaType}:${id}` seen this run, to dedupe across shelves/categories. */
  seen: Set<string>;
  /**
   * Identities this run actually examined, written into `PathReport.scannedIds`.
   *
   * The identity is the **absolute NeoDB URL** — the same string the review list parses out of
   * the log line and keys its entries by (`makeKey` prefers the URL, and a title is exactly
   * what the reader goes to edit, so keying by it would re-create an entry the moment a title
   * is fixed). Items whose `url` came back empty fall back to the label, mirroring the list's
   * own `url || title:` fallback. The set is filled before the per-item gates: an item skipped
   * because its category has no TMDB counterpart was still looked at, and its review entry is
   * therefore allowed to age out. An item behind `SYNC_NEODB_TMDB_MAX_ITEMS`, behind `SYNC_NEODB_TMDB_MAX_PAGES` or
   * after an abort never gets here — which is exactly how the list distinguishes "fixed" from
   * "never reached".
   *
   * 本轮真正检查过的身份，写进 `PathReport.scannedIds`。
   *
   * 身份是**绝对化的 NeoDB URL** —— 与名单从日志行里解析出、并用来建 key 的是同一个字符串
   * （`makeKey` 优先用 URL，而标题恰恰是读者要去改的东西，按标题建 key 会让一次改标题把刚修好
   * 的条目重新创建出来）。`url` 为空的条目回退到标签，与名单自己的 `url || title:` 回退一致。
   * 写入点在逐条闸门之前：分类没有 TMDB 对应而被跳过的条目，仍然是「看过」的，其次日可以正常
   * 老化。被 `SYNC_NEODB_TMDB_MAX_ITEMS`、`SYNC_NEODB_TMDB_MAX_PAGES` 挡在外面或在 abort 之后的条目永远不会进来 ——
   * 名单正是靠这一点区分「修好了」与「根本没走到」。
   */
  scanned: Set<string>;
  counters: SyncCounters;
  state: SyncState;
  stateDirty: boolean;
  /**
   * `uuid → year`, loaded once per run and written back once at the end.
   *
   * Carried on the context rather than passed down because every item that reaches the
   * title-search level may add to it, and the flush has to see all of them.
   *
   * `uuid → 年份`，每轮读取一次、结束写回一次。挂在上下文而不是逐层传递：每一个走到标题搜索那一级
   * 的条目都可能往里加，而回写必须看到全部。
   */
  itemYears: ItemYearCache;
  itemYearsDirty: boolean;
  /**
   * At least one shelf×category reached `SYNC_NEODB_TMDB_MAX_ITEMS`. The other combinations still run; there
   * is no roll-over, so the report says "capped" rather than claiming a future pass will continue.
   *
   * 至少一个「书架×分类」达到了 `SYNC_NEODB_TMDB_MAX_ITEMS`。其他组合仍会执行；没有顺延机制，因此报告只标
   * `capped`，不声称下一轮会接着跑。
   */
  capped: boolean;
  /**
   * Items this shelf×category has sent to TMDB. `SYNC_NEODB_TMDB_MAX_ITEMS` is a per-combination budget, so
   * it resets at the start of every category; `counters.processed` stays global for the summary.
   * 本书架×分类送到 TMDB 的条数。`SYNC_NEODB_TMDB_MAX_ITEMS` 按组合计数，每个分类开始时清零；
   * `counters.processed` 仍是整轮的全局计数，供汇总使用。
   */
  categoryProcessed: number;
  /**
   * A shelf walk stopped before its natural end (failed page, malformed response, page budget).
   * Unlike `capped`, this is not a configured limit, and it must freeze ageing for the whole path.
   * 某个书架没有走到自然结束（分页失败、响应畸形、页数预算）。与 `capped` 不同，它不是配置上限，
   * 并且必须冻结整条链路的老化。
   */
  truncated: boolean;
  /** Labels of unmatched items, in encounter order, for the closing listing. */
  unmatchedTitles: string[];
  /**
   * The same unresolved entries as data, with the NeoDB link, type and shelf. The console listing
   * only needs labels; the review queue needs the rest to group by type and state.
   * 与 `unmatchedTitles` 同一批条目，但带 NeoDB 链接、类型与书架。控制台清单只需要标签；名单要靠
   * 其余字段按类型与状态分组。
   */
  unmatchedItems: ReviewDetail[];
  /**
   * Detail behind `counters.failed` / `counters.skipped`, in encounter order.
   *
   * Carried on the context rather than the report because the counting happens deep inside
   * `syncMark` / `applyPatch`, which take the context and know nothing about reporting; keeping
   * the detail next to the counter is what makes them impossible to update separately.
   *
   * `counters.failed` / `counters.skipped` 的明细，按出现顺序。之所以挂在上下文而不是报告上：
   * 计数发生在 `syncMark` / `applyPatch` 深处，它们只拿到上下文、对报告一无所知；让明细紧贴
   * 计数，才不可能出现「改了一处忘了另一处」。
   */
  failedItems: ReviewDetail[];
  skippedItems: ReviewDetail[];
  /** Successful (or dry-run predicted) writes, in encounter order, for the summary listing. / 成功（或空跑预测）写入的条目，按出现顺序，供摘要列出。 */
  writtenItems: WrittenItem[];
  /**
   * At least one unmatched entry was really written to the review log. Distinguishes "the path
   * recorded them" from "the path merely intended to" — see `fillReport`.
   * 至少有一条未匹配条目真的写进了留档日志。用来区分「真的记下了」与「只是打算记」——见 `fillReport`。
   */
  reviewLogWritten: boolean;
};

// ───────────────────────────────────────────────────────────────────────────

/**
 * NeoDB shelf → TMDB, one-way.
 *
 * Each mark is resolved through `resolveTmdbOperations` (see mapping.ts) into a plan, then diffed
 * against the live TMDB state so that re-running is always safe. Nothing here encodes mapping
 * knowledge.
 *
 * `full` mode lifts `SYNC_NEODB_TMDB_MAX_ITEMS` / `SYNC_NEODB_TMDB_MAX_PAGES` and skips the incremental store for this
 * run. It defaults to the `SYNC_NEODB_TMDB_FULL` switch, so `index.ts` needs no argument; the
 * dedicated full entry passes `true` explicitly, which wins over the environment.
 *
 * 单向的 NeoDB 书架 → TMDB。
 *
 * 每条标记都先经 `resolveTmdbOperations`（见 mapping.ts）解析成计划，再与 TMDB 的实时状态做差分，
 * 因此重复运行始终安全。这里不包含任何映射知识。
 *
 * `full` 模式在本次运行中取消 `SYNC_NEODB_TMDB_MAX_ITEMS` / `SYNC_NEODB_TMDB_MAX_PAGES` 并跳过增量存储。默认取
 * `SYNC_NEODB_TMDB_FULL` 开关，因此 `index.ts` 无需传参；专用的全量入口显式传入 `true`，
 * 优先级高于环境变量。
 *
 * @returns a report of what happened. The caller decides the exit code from it (`pathHasFailed`),
 *   and `index.ts` folds it into the closing summary.
 */
export default async function runNeodbToTmdb(
  full: boolean = neodbTmdbConfig.full,
): Promise<PathReport> {
  const report = newPathReport(LABEL);
  const mode = resolveNeodbTmdbRunMode(full);

  consola.info('NeoDB → TMDB sync: ', describeNeodbTmdbConfig(mode));

  const credentials = validateNeodbTmdbCredentials();
  if (!credentials.ok) {
    for (const problem of credentials.problems) {
      consola.error(problem);
    }
    report.aborted = true;
    printPathSummary(report);
    return report;
  }

  const me = await getNeodbMe();
  if (!(await verifyNeodbToken())) {
    report.aborted = true;
    printPathSummary(report);
    return report;
  }
  consola.info(`NeoDB account: ${me?.username ?? '(unknown)'}`);

  const auth = await resolveTmdbAuth();
  if (!auth) {
    consola.error(
      'No usable TMDB credential. Provide TMDB_SESSION_ID, or a user-scoped TMDB_ACCESS_TOKEN.',
    );
    report.aborted = true;
    // Printed here for the same reason as the two guards above: every aborted path must leave the
    // same `scanned 0 … aborted` line behind, or this one path fails silently in the log while the
    // other four announce themselves.
    // 与上面两个守卫同理：每一条 aborted 的链路都必须留下同样的 `scanned 0 … aborted` 行，否则这一条
    // 会在日志里静默失败，而另外四条都会自我声明。
    printPathSummary(report);
    return report;
  }

  const account = await getTmdbAccount(auth);
  if (!account?.id) {
    consola.error('Could not resolve the TMDB account id.');
    report.aborted = true;
    printPathSummary(report);
    return report;
  }

  const ctx: SyncContext = {
    mode,
    auth,
    accountId: account.id,
    seen: new Set<string>(),
    scanned: new Set<string>(),
    counters: newSyncCounters(),
    // Read through the *resolved* mode: a full run must not consult (or update) the store, even
    // when `SYNC_NEODB_TMDB_INCREMENTAL` happens to be on in the environment.
    // 用**折算后**的 mode 判断：全量运行不读也不写增量存储，即使环境里 `SYNC_NEODB_TMDB_INCREMENTAL` 是开的。
    state: mode.incremental
      ? readState(neodbTmdbConfig.stateFile)
      : { version: 1, updatedAt: '', synced: {} },
    stateDirty: false,
    itemYears: readItemYearCache(neodbTmdbConfig.itemYearCacheFile),
    itemYearsDirty: false,
    capped: false,
    categoryProcessed: 0,
    truncated: false,
    unmatchedTitles: [],
    unmatchedItems: [],
    failedItems: [],
    skippedItems: [],
    writtenItems: [],
    reviewLogWritten: false,
  };

  for (const shelfType of neodbTmdbConfig.shelfTypes) {
    // A dead credential is not a per-item problem: stop the remaining shelves instead of
    // producing the same failure for every mark in them.
    // 凭据失效不是单条的问题：剩下几个书架直接停下，而不是让每个书架里的每条标记都失败一遍。
    const aborted = await syncShelf(shelfType, ctx);
    if (aborted) {
      report.aborted = true;
      break;
    }
  }

  if (ctx.stateDirty && !neodbTmdbConfig.dryRun) {
    writeState(neodbTmdbConfig.stateFile, ctx.state);
  }
  // Written even on a dry run, unlike the sync state: this holds read-only catalogue facts, not a
  // claim about what was written, so warming it is exactly what a dry run is for.
  // 与同步状态不同，空跑也会写：这里装的是只读的目录事实，不是「写了什么」的声明，把它预热正是
  // 空跑的目的。
  if (ctx.itemYearsDirty) {
    writeItemYearCache(neodbTmdbConfig.itemYearCacheFile, ctx.itemYears);
  }

  fillReport(report, ctx);
  printCounterBreakdown(ctx);
  printPathSummary(report);

  if (pathHasFailed(report)) {
    consola.error('NeoDB → TMDB finished with errors.');
  } else {
    consola.success('NeoDB → TMDB finished.');
  }

  return report;
}

/** Fold the fine-grained counters into the shape the summary prints. */
function fillReport(report: PathReport, ctx: SyncContext): void {
  const c = ctx.counters;
  report.scanned = c.scanned;
  // Item-level, not field-level: one item can write both fields, and the self-check compares
  // these five buckets against `scanned`. The field breakdown is printed separately.
  // 按条目计，不按字段：一个条目可能两个字段都写，而自检是拿这五个桶与 `scanned` 对账的。
  // 字段分项另行打印。
  report.written = c.written;
  report.dryRun = neodbTmdbConfig.dryRun;
  report.unchanged = c.unchanged;
  report.skipped =
    c.skippedCategory +
    c.skippedShelf +
    c.skippedCached +
    c.skippedDuplicate +
    c.skippedKnownAbsent;
  report.unresolved = c.unmatched;
  report.failed = c.failed;
  report.capped = ctx.capped;
  report.truncated = ctx.truncated;
  // Sorted so the report is byte-stable for the same walk, which keeps the artifact diffable and
  // makes a coverage regression visible as a real difference rather than a reshuffle.
  // 排序让同一次遍历产出字节稳定的报告：artifact 可对比，覆盖范围的变化才是真的变化，而不是顺序抖动。
  report.scannedIds = [...ctx.scanned].sort();
  report.unresolvedTitles = [...ctx.unmatchedTitles];
  report.unresolvedItems = [...ctx.unmatchedItems];
  report.failedItems = [...ctx.failedItems];
  report.skippedItems = [...ctx.skippedItems];
  report.writtenItems = [...ctx.writtenItems];
  // `unmatched > 0` alone would claim the log even when every write failed; the flag is set by
  // the writer itself.
  // 只看 `unmatched > 0` 会在每次写入都失败时仍然声明留档；这个标志由写入方自己置位。
  report.reviewLog = ctx.reviewLogWritten ? unmatchedLogFile : '';
}

// ───────────────────────────────────────────────────────────────────────────

/**
 * Sync one shelf. Returns `true` when the run must stop — the credentials failed, so every
 * remaining mark would produce the same error.
 * 同步一个书架。返回 `true` 表示整轮必须停下 —— 凭据失效了，剩下的标记都会产生同一个错误。
 */
async function syncShelf(shelfType: ShelfType, ctx: SyncContext): Promise<boolean> {
  consola.start(`Shelf "${shelfType}"`);

  for (const category of resolveTargetCategories()) {
    // `SYNC_NEODB_TMDB_MAX_ITEMS` is a shelf×category budget: every combination starts from zero, so one
    // category cannot starve the next, and a capped shelf cannot skip the shelves after it.
    // `SYNC_NEODB_TMDB_MAX_ITEMS` 是「书架×分类」预算：每个组合从零开始，一个分类吃不满下一个，封顶的书架
    // 也不会跳过后面的书架。
    ctx.categoryProcessed = 0;
    let fetched = 0;
    let aborted = false;

    const { truncated } = await walkShelfPages(
      shelfType,
      category,
      ctx.mode.maxPages,
      async (marks) => {
        fetched += marks.length;
        for (const mark of marks) {
          // The cap counts items that reached TMDB (`processed`), not marks walked (`scanned`):
          // counting `scanned` lets unchanged marks at the head of a shelf fill the quota without any
          // of them being processed, so an incremental run would never get past them.
          // Full mode sets `maxItems` to Infinity, so this branch never fires there.
          //
          // 配额计的是真正进入 TMDB 的条数（`processed`），不是走过的标记数（`scanned`）：用 `scanned`
          // 会让书架头部那些「未变化」的标记在一条都没被处理的情况下吃满配额，增量运行永远推不过它们。
          // 全量模式把 `maxItems` 设为 Infinity，因此这里不会触发。
          if (ctx.categoryProcessed >= ctx.mode.maxItems) {
            ctx.capped = true;
            // Only this shelf×category stops; the loop continues with the next combination. Saying
            // "roll over to the next run" was false — there is no rotation, and the first shelf would
            // eat the same budget every time.
            // 只停当前「书架×分类」；循环继续下一个组合。过去那句「留到下一轮」是假的 —— 没有轮转，
            // 第一个书架每轮都会吃掉同样的配额。
            consola.warn(
              `Shelf "${shelfType}" / category "${category}" reached SYNC_NEODB_TMDB_MAX_ITEMS ` +
                `(${ctx.mode.maxItems}); continuing with the remaining combinations. ` +
                'For a one-off full import set SYNC_NEODB_TMDB_FULL=1 (or run `npm run sync:neodb-tmdb-full-sync`).',
            );
            return false;
          }

          // One bad item must never abort the batch.
          try {
            await syncMark(mark, shelfType, ctx);
          } catch (error) {
            if (error instanceof PathAbortedError) {
              // The credentials are gone, not the item: stop right here so the remaining shelves and
              // their marks do not repeat the same failure once each.
              // 坏的是凭据而不是条目：就地停下，免得剩下的书架与标记各把同一个失败重放一遍。
              consola.error(`NeoDB → TMDB aborted: ${error.message}`);
              aborted = true;
              return false;
            }

            ctx.counters.failed += 1;
            const thrown = error instanceof Error ? error.message : String(error);
            const failedTitle =
              mark.item?.display_title ||
              mark.item?.title ||
              mark.item?.uuid ||
              '(unknown)';
            // The catalogue URL arrives relative (`/movie/<uuid>`), and this catch used to keep it
            // that way — the detail line then rendered `title[/movie/…]`, which the queue cannot split,
            // so the address got glued to the title and the entry was keyed by the whole string.
            // 目录 URL 是相对路径（`/movie/<uuid>`），这个 catch 过去原样保留 —— 明细行于是渲染成
            // `标题[/movie/…]`，名单拆不开，地址被粘进标题，条目也就按整串建 key。
            const failedUrl = mark.item?.url ? absoluteNeodbUrl(mark.item.url) : '';
            ctx.failedItems.push({
              title: failedTitle,
              url: failedUrl,
              // `tmdb-` prefix, not a bare `item-threw`: ④ prints exactly the same prefix and reason,
              // so a bare slug made every failure here get filed under Bangumi → NeoDB. The prefix is
              // what lets a single-line rule tell the two paths apart.
              // 前缀 `tmdb-` 而不是裸 `item-threw`：④ 打的是同一个前缀、同一个 reason，裸 slug 会让
              // 这里的每一条失败都被记到 Bangumi → NeoDB 名下。前缀正是「一行规则区分两条链路」的依据。
              reason: `tmdb-item-threw: ${thrown}`,
              category: normalizeReviewCategory(mark.item?.category),
              shelf: normalizeReviewShelf(mark.shelf_type),
            });
            // Deliberately not "Item failed, continuing": ④ uses that wording, and the review list
            // routes by it. The link and `{category|shelf}` keep this failure identifiable by the same
            // key as its detail line, so the two log forms collapse to one entry.
            // 刻意不用「Item failed, continuing」：④ 用的是那句，待核对名单正是按它路由的。链接与
            // `{category|shelf}` 让这条失败与它的明细行共用同一个 key，两种日志形态因此只产生一条。
            consola.error(
              `TMDB write threw, continuing: ${failedTitle}${
                failedUrl ? `[${failedUrl}]` : ''
              } ${reviewMetaSuffix(mark.item?.category, mark.shelf_type)} —`,
              error instanceof Error ? error.message : error,
            );
          }
          await tmdbThrottle();
        }
        return true;
      },
    );

    if (truncated) {
      // A partial read must freeze ageing for this path: entries that were never reached would
      // otherwise look "absent" and be dropped from the review list.
      // 读取不完整必须冻结本链路的老化：没走到的条目否则会被当成「未出现」而从名单里淘汰。
      ctx.truncated = true;
    }
    consola.info(`  ${shelfType}/${category}: ${fetched} mark(s).`);
    if (aborted) {
      return true;
    }
  }

  return false;
}

/**
 * Loaded once per process on first use. `null` means "not attempted yet"; an empty Set means
 * "attempted, and there is nothing to skip".
 * 首次使用时每进程加载一次。`null` 表示「还没试过」；空 Set 表示「试过了，没有可跳过的东西」。
 */
let knownAbsent: Set<string> | null = null;

function isKnownAbsent(uuid: string, mediaType: TmdbMediaType): boolean {
  if (!knownAbsent) {
    knownAbsent = readKnownAbsentList('data/tmdb-known-absent.json');
  }
  return knownAbsent.has(`${mediaType}:${uuid}`);
}

async function syncMark(
  mark: NeodbShelfMark,
  expectedShelf: ShelfType,
  ctx: SyncContext,
): Promise<void> {
  ctx.counters.scanned += 1;
  const item = mark.item;
  const label = item?.display_title || item?.title || item?.uuid || '(unknown)';
  const itemCategory = normalizeReviewCategory(item?.category);
  const itemShelf = normalizeReviewShelf(mark.shelf_type ?? expectedShelf);
  // Absolute, self-host-aware page URL. NeoDB returns `item.url` as-is and it may be relative
  // (`/movie/<uuid>`); printing it raw used to glue the bracket into the review list's title,
  // because the list's parser only accepts `http(s)` links. Every emission below — detail
  // entries, the unmatched log line, the coverage identity — uses this one absolutized value.
  // 绝对化、自建实例感知的页面 URL。NeoDB 原样返回 `item.url`，它可能是相对路径
  // （`/movie/<uuid>`）；直接打印会让方括号粘进待核对名单的标题里，因为名单解析器只认 `http(s)`
  // 链接。下面的每一处发射 —— 明细条目、未匹配日志行、覆盖身份 —— 都用这一个绝对化后的值。
  const itemUrl = item?.url ? absoluteNeodbUrl(item.url) : '';

  // Coverage is recorded here, before every per-item gate, including the no-catalogue early
  // return below: that return still examined the mark, and leaving it out froze the entry forever.
  // 扫描集合在这里登记，位于所有逐条闸门之前，也包括下面那个「没有目录条目」的早退：那条路径
  // 同样检查过这个标记，漏掉它会让该条目永远无法老化。
  ctx.scanned.add(itemUrl || label);

  if (!item?.uuid) {
    ctx.counters.failed += 1;
    // The one `failed` this path can raise without a label: there is no catalogue item to name,
    // so the label falls back to whatever the mark still carries.
    // 本链路唯一一个「没有名字」的失败：根本没有目录条目可点，标签只能退回到标记本身剩下的字段。
    ctx.failedItems.push({
      title: label,
      url: '',
      reason: 'no-catalog-item',
      category: itemCategory,
      shelf: itemShelf,
    });
    consola.warn('Mark without a catalog item; skipping.');
    return;
  }

  // 1) Resolve the mapping for this shelf state.
  const shelfType =
    toShelfType(String(mark.shelf_type ?? expectedShelf)) ?? expectedShelf;
  const plan = resolveTmdbOperations(shelfType, mark.rating_grade);

  if (plan.skip) {
    ctx.counters.skippedShelf += 1;
    // Defensive fallback: every shelf type currently maps (`dropped` now joins the watchlist like
    // `progress`), so a real run should never land here. It is kept so that a future shelf state
    // TMDB cannot hold still gets named instead of silently disappearing into `skipped`.
    // 防御性兜底：当前每种书架状态都有映射（`dropped` 现在与 `progress` 一样加入 watchlist），
    // 实际运行不应走到这里。保留它是为了将来出现 TMDB 装不下的书架状态时仍能点名，而不是
    // 无声地消失在 `skipped` 里。
    ctx.skippedItems.push({
      title: label,
      url: itemUrl,
      reason: 'shelf-not-mapped',
      category: itemCategory,
      shelf: itemShelf,
    });
    consola.debug(`${label}: ${plan.reason}`);
    return;
  }

  // 2) Category gate — zero network cost for items TMDB cannot hold.
  const category = String(item.category ?? '');
  if (NEODB_CATEGORIES_WITHOUT_TMDB.has(category)) {
    ctx.counters.skippedCategory += 1;
    ctx.skippedItems.push({
      title: label,
      url: itemUrl,
      reason: `no-tmdb-category: ${category}`,
      category: itemCategory,
      shelf: itemShelf,
    });
    consola.debug(`Category "${category}" has no TMDB counterpart; skip ${label}.`);
    return;
  }
  const mediaType =
    NEODB_TO_TMDB_MEDIA_TYPE[category as keyof typeof NEODB_TO_TMDB_MEDIA_TYPE];
  if (!mediaType) {
    ctx.counters.skippedCategory += 1;
    ctx.skippedItems.push({
      title: label,
      url: itemUrl,
      reason: `unmapped-category: ${category || '(empty)'}`,
      category: itemCategory,
      shelf: itemShelf,
    });
    consola.debug(`Unknown category "${category}"; skip ${label}.`);
    return;
  }

  // 3) Incremental de-duplication — unchanged marks cost zero TMDB requests.
  const cacheKey = stateKey(shelfType, item.uuid);
  const fingerprint = fingerprintMark(mark);
  if (ctx.mode.incremental && ctx.state.synced[cacheKey]?.fp === fingerprint) {
    ctx.counters.skippedCached += 1;
    // The bulk of a normal incremental run lands here — hundreds of entries per pass. Recorded
    // so the count stays explainable, but the listing collapses it into one line for exactly
    // that reason (see `rules/review-detail.ts`).
    // 正常增量运行的绝大多数条目落在这里 —— 每轮数百条。记下来是为了让计数可解释，而清单一
    // 行折叠也正是为此（见 `rules/review-detail.ts`）。
    ctx.skippedItems.push({
      title: label,
      url: itemUrl,
      reason: 'unchanged-since-last-run',
      category: itemCategory,
      shelf: itemShelf,
    });
    consola.debug(`Unchanged since last run; skip ${label}.`);
    return;
  }

  // This mark will actually be resolved against TMDB, so it counts against `SYNC_NEODB_TMDB_MAX_ITEMS`.
  // Placed after the gates and the incremental skip on purpose — see the note on `processed`.
  // 这条标记将真正拿去 TMDB 解析，因此计入 `SYNC_NEODB_TMDB_MAX_ITEMS`。刻意放在各闸门与增量跳过之后 ——
  // 原因见 `processed` 上的注释。
  ctx.counters.processed += 1;
  ctx.categoryProcessed += 1;

  if (isKnownAbsent(item.uuid, mediaType)) {
    const suffix = reviewMetaSuffix(category, shelfType);
    ctx.counters.skippedKnownAbsent += 1;
    ctx.skippedItems.push({
      title: label,
      url: itemUrl,
      reason: 'tmdb-known-absent',
      category: normalizeReviewCategory(category),
      shelf: normalizeReviewShelf(shelfType),
    });
    consola.info(`TMDB known absent; skip ${label} [${itemUrl}] ${suffix}.`);
    return;
  }

  // 4) Resolve to a concrete TMDB item.
  const resolution = await resolveTmdbTarget(item, mediaType, ctx);
  if (!resolution.target) {
    const suffix = reviewMetaSuffix(category, shelfType);
    const link = itemUrl ? `[${itemUrl}]` : '';
    // A year lookup that failed is an error, not a data gap: TMDB was never asked, and a re-run can
    // answer it. Counting it as `unresolved` kept the run green while telling the reader the item
    // had no counterpart — the one thing the counter must not lie about.
    // 年份查询失败是错误，不是数据缺口：TMDB 根本没被问过，重跑就能回答。把它记成 `unresolved`
    // 会让本轮保持绿色，却告诉读者「没有对应条目」—— 正是计数最不该说谎的地方。
    if (resolution.reason === 'no-neodb-year-fetch-failed') {
      ctx.counters.failed += 1;
      ctx.failedItems.push({
        title: label,
        url: itemUrl,
        reason: resolution.reason,
        category: normalizeReviewCategory(category),
        shelf: normalizeReviewShelf(shelfType),
      });
      // Its own sentinel: reusing `No TMDB match; skip` would make the queue file it as
      // unresolved, splitting the report and the list into two different stories.
      // 专用哨兵：复用 `No TMDB match; skip` 会让名单把它记成 unresolved，报表与名单各说一套。
      consola.warn(
        `NeoDB year fetch failed; counting as failed: ${label}${link} ${suffix}.`,
      );
    } else {
      ctx.counters.unmatched += 1;
      ctx.unmatchedTitles.push(label);
      ctx.unmatchedItems.push({
        title: label,
        url: itemUrl,
        reason: resolution.reason,
        category: normalizeReviewCategory(category),
        shelf: normalizeReviewShelf(shelfType),
      });
      // The prefix is locked by `scripts/review-queue.mjs` and `verify-log-contract`. The link and
      // the `{category|shelf}` suffix are appended after it: the list groups by both, and ⑤ used to
      // print a title with no address at all.
      // 前缀被名单解析器与日志契约锁住；链接与 `{category|shelf}` 后缀追加在其后 —— 名单要按这两
      // 者分组，而 ⑤ 过去只打标题、连地址都没有。
      consola.warn(
        `No TMDB match; skip ${label}${link} ${suffix} reason=${resolution.reason}.`,
      );
    }
    const logged = upsertReviewEntry(unmatchedLogFile, {
      source: 'neodb→tmdb',
      // Replaces the old constant `no-tmdb-match`: an entry that was never searched must not be
      // filed as "searched and not found", or the archive cannot tell a data gap from a refusal.
      // 取代原先的常量 `no-tmdb-match`：一条根本没搜过的条目不能被记成「搜过但没找到」，否则留档
      // 分不清数据缺口与主动拒绝。
      reason: resolution.reason,
      uuid: item.uuid,
      shelfType,
      category,
      title: label,
      titles: collectTitles(item),
      year: ctx.itemYears.years[item.uuid],
      externalResources: item.external_resources,
    });
    ctx.reviewLogWritten = ctx.reviewLogWritten || logged;
    return;
  }

  const target = resolution.target;

  // 5) Run-local dedupe — the same item can appear in several shelves.
  const identity = targetKey(target);
  if (ctx.seen.has(identity)) {
    ctx.counters.skippedDuplicate += 1;
    // Same TMDB item reached twice (it sits on two shelves). Harmless by construction, named so
    // the `skipped` total never contains an unexplained item.
    // 同一个 TMDB 条目被走到两次（它同时在两个书架上）。按构造是无害的，点名是为了让
    // `skipped` 总数里不出现无法解释的条目。
    ctx.skippedItems.push({
      title: label,
      url: itemUrl,
      reason: `duplicate-in-run: ${identity}`,
      category: itemCategory,
      shelf: itemShelf,
    });
    return;
  }
  ctx.seen.add(identity);

  // 6) Read current state; this GET is what makes the writes idempotent.
  // A failed read throws instead of turning into `null`: `null` means "no rating, not on the
  // watchlist" to the write plan, which is precisely the state that gets overwritten.
  // 读取失败会抛出，而不是变成 `null`：对写计划来说 `null` 意味着「没有评分、不在 watchlist」，
  // 而那正是会被覆盖的那种状态。
  const states = readValueOrThrow(
    await getTmdbAccountStates(target, ctx.auth),
    'TMDB account states',
  );
  const patch = planTmdbWrites(states, plan, neodbTmdbConfig.ratingProfile);

  if (!patch.shouldWrite) {
    ctx.counters.unchanged += 1;
    consola.info(`Already up to date; skip ${label} — ${patch.reasons.join('; ')}`);
    recordSynced(ctx, cacheKey, fingerprint);
    return;
  }

  const ok = await applyPatch(target, patch, ctx, label, {
    url: itemUrl,
    category: itemCategory,
    shelf: itemShelf,
  });
  if (ok) {
    recordSynced(ctx, cacheKey, fingerprint);
  }
}

function recordSynced(ctx: SyncContext, key: string, fingerprint: string): void {
  if (!ctx.mode.incremental) {
    return;
  }
  ctx.state.synced[key] = { fp: fingerprint, at: new Date().toISOString() };
  ctx.stateDirty = true;
}

/**
 * Apply the planned writes: rating first, then watchlist.
 *
 * The order matters for `complete` with a rating — it sets both `rating` and
 * `watchlist: false`. TMDB's add-rating implicitly drops the item from the
 * watchlist, but the explicit removal still runs afterwards so the final state
 * never depends on that undocumented side effect.
 */
async function applyPatch(
  target: TmdbTarget,
  patch: TmdbPatch,
  ctx: SyncContext,
  label: string,
  meta: { url: string; category: string; shelf: string },
): Promise<boolean> {
  if (neodbTmdbConfig.dryRun) {
    for (const reason of patch.reasons) {
      consola.info(`[dry-run] ${reason} — ${targetKey(target)} ${label}`);
    }
    // The field counters predict, `written` counts the item — the self-check has to add up even
    // when nothing was sent. The row is labelled `dry-run` so the prediction cannot read as fact.
    // 字段计数是预测，`written` 按条目计 —— 即使一条都没发，自检也必须对得上。该行标了
    // `dry-run`，预测因此不会被读成事实。
    if (patch.setRating !== null) ctx.counters.writtenRating += 1;
    if (patch.setWatchlist !== null) ctx.counters.writtenWatchlist += 1;
    ctx.counters.written += 1;
    recordWrittenItem(ctx, target, label, meta);
    return true;
  }

  // Which fields failed, if any. Collected rather than acted on immediately, because this path
  // now counts and names per **item**: two failed fields are one failed item with one detail.
  // 失败的字段先收集。本链路现在按**条目**计数与点名：两项都失败，是「一个失败条目、一条明细」。
  const failedFields: string[] = [];

  // 1) Rating.
  if (patch.setRating !== null) {
    if (await setTmdbRating(target, patch.setRating, ctx.auth)) {
      ctx.counters.writtenRating += 1;
    } else {
      failedFields.push('rating');
    }
  }

  // 2) Watchlist.
  if (patch.setWatchlist !== null) {
    if (await setTmdbWatchlist(target, patch.setWatchlist, ctx.auth, ctx.accountId)) {
      ctx.counters.writtenWatchlist += 1;
    } else {
      failedFields.push('watchlist');
    }
  }

  if (failedFields.length > 0) {
    // Returning `false` also skips `recordSynced`, so the next run retries this item — and the
    // retry is idempotent: the field that did land comes back as "already correct" on the re-read.
    // 返回 `false` 同时跳过 `recordSynced`，下一轮会重试这一条 —— 而重试是幂等的：已经写成功的
    // 那个字段在重读时会显示为「already correct」。
    ctx.counters.failed += 1;
    ctx.failedItems.push({
      title: label,
      url: meta.url,
      reason: `tmdb-write-failed: ${failedFields.join('+')}`,
      category: meta.category,
      shelf: meta.shelf,
    });
    consola.error(
      `TMDB rejected ${failedFields.join('+')} for ${label}; will retry next run.`,
    );
    return false;
  }

  ctx.counters.written += 1;
  recordWrittenItem(ctx, target, label, meta);
  return true;
}

/**
 * Record one written item for the Markdown summary. Both real writes and dry-run predictions go
 * through here so the `writtenItems` list always agrees with the `written` counter.
 * 记录一条写入供 Markdown 摘要展示。真实写入与空跑预测都走这里，使 `writtenItems` 列表与
 * `written` 计数始终一致。
 */
function recordWrittenItem(
  ctx: SyncContext,
  target: TmdbTarget,
  label: string,
  meta: { url: string; category: string; shelf: string },
): void {
  ctx.writtenItems.push({
    title: label,
    sourceUrl: meta.url,
    targetUrl: `https://www.themoviedb.org/${target.mediaType}/${target.id}`,
    category: meta.category,
  });
}

/**
 * Why an item could not be resolved. Only `no-tmdb-match` means "we looked, and TMDB has nothing".
 * 条目为何没解析出来。只有 `no-tmdb-match` 表示「找过了，TMDB 确实没有」。
 */
type NoMatchReason =
  | 'no-tmdb-match'
  | 'no-neodb-year'
  | 'no-neodb-year-fetch-failed'
  | 'tmdb-link-fetch-failed'
  | 'imdb-no-match'
  | 'tmdb-search-empty'
  | 'tmdb-ambiguous'
  | 'tmdb-season-parent-missing';

/**
 * A resolved target, or the reason there is none. Modelled as a union so the caller cannot read
 * `.target` without deciding what a miss means — the old bare `null` made "no counterpart" and
 * "refused to search" the same value.
 * 解析出的目标，或没有目标的原因。用联合类型表示，使调用方无法在不判断「落空意味着什么」的情况下
 * 读 `.target` —— 原先的裸 `null` 让「没有对应物」与「拒绝搜索」成了同一个值。
 */
type TmdbResolution = { target: TmdbTarget } | { target: null; reason: NoMatchReason };

/**
 * How far a hand-maintained TMDB link may sit from the NeoDB item's year before it earns a warning.
 * Wide on purpose: remakes, re-releases, compilations and "the film vs the series" all differ by
 * more than the search tolerance yet are legitimately the same work.
 * 人工维护的 TMDB 外链与 NeoDB 条目年份相差多少才值得告警。刻意宽：翻拍、重映、合集，以及「电影
 * vs 剧集」，都可能超出匹配容差却仍属同一部作品。
 */
const LINK_YEAR_WARN_DRIFT = 5;

/**
 * NeoDB item → TMDB target, cheapest-exact first:
 *   1) the item's own TMDB link (external_resources) — exact, but only if it agrees with the category
 *   2) its IMDb id → /3/find                       — exact, zero false positives
 *   3) Bangumi link → BangumiExtLinker mapping    — third-party id mapping, verified before use
 *   4) title + year → /3/search                    — strict exact-title comparison, year required
 *
 * Level 4 needs both sides of the comparison to exist. The NeoDB side is fetched here because the
 * shelf payload never carries a year; when it still cannot be obtained the level is **skipped**, not
 * relaxed to "title only". That relaxation is what produced the known wrong writes: 297 of one
 * run's 338 title matches were Chinese aliases compared against a translated TMDB title with no
 * year to break the tie.
 *
 * NeoDB 条目 → TMDB 目标，从最廉价且最精确的开始：
 *   1) 条目自带的 TMDB 外链（external_resources）—— 精确，但仅在它与分类一致时采信
 *   2) 它的 IMDb 号 → /3/find                     —— 精确，零误配
 *   3) Bangumi 外链 → BangumiExtLinker 映射      —— 第三方 ID 映射，校验通过才采用
 *   4) 标题 + 年份 → /3/search                    —— 严格精确标题比对，年份必填
 *
 * 第 4 级要求比较的两边都存在。NeoDB 这一边在这里现取，因为书架载荷从不带年份；仍然取不到时，
 * 这一级**整级跳过**，而不是放宽成「只比标题」。那种放宽正是已知错写的来源：某轮 338 次标题命中
 * 里有 297 次是中文别名对上了一部译名相同的 TMDB 条目，而没有年份来拆开它们。
 */
async function resolveTmdbTarget(
  item: NeodbShelfMark['item'],
  mediaType: TmdbMediaType,
  ctx: SyncContext,
): Promise<TmdbResolution> {
  let linkFailure: NoMatchReason | null = null;
  const tmdbLink = extractTmdbTargetFromNeodb(item);
  if (tmdbLink) {
    // Anime TV seasons, OVAs and films are classified inconsistently across catalogues. The
    // NeoDB link is user-maintained evidence; a media-type difference is a warning, not a veto.
    // 动画的剧集、OVA 与剧场版在不同数据源中的类型划分并不稳定。NeoDB 外链是人工维护的
    // 证据，类型不同只告警，不再硬拒绝。
    if (tmdbLink.mediaType !== mediaType) {
      consola.warn(
        `NeoDB TMDB link type differs: link=${tmdbLink.mediaType}:${tmdbLink.id}, ` +
          `item=${mediaType}; trusting the link.`,
      );
    }
    const target = await getTmdbById(tmdbLink.mediaType, tmdbLink.id);
    if (target) {
      ctx.counters.matchedTmdbLink += 1;
      consola.info(`Matched via NeoDB TMDB link: ${targetKey(target)}`);
      warnOnLinkYearDrift(item, target, ctx);
      return { target };
    }
    linkFailure = 'tmdb-link-fetch-failed';
  }

  let imdbNoMatch = false;
  const imdbId = extractImdbIdFromNeodb(item);
  if (imdbId) {
    const hits = await findTmdbByImdbId(imdbId);
    // Only accept a hit of the SAME media type. One IMDb id can resolve to both a movie and a TV
    // entry, and the old `?? hits[0]` fallback would then write the rating onto a different entity.
    // Writing nothing is the lesser harm — matching has to be wrong-never, not best-effort.
    // 只接受**同一媒体类型**的命中。同一个 IMDb id 可能同时解析出电影与剧集，而原先的
    // `?? hits[0]` 回退会把评分写到另一个实体上。什么都不写，危害更小 —— 匹配宁可漏配，
    // 不可错配。
    const hit = hits.find((candidate) => candidate.mediaType === mediaType);
    if (hit) {
      ctx.counters.matchedImdb += 1;
      consola.info(`Matched via IMDb ${imdbId}: ${targetKey(hit)}`);
      return { target: hit };
    }
    imdbNoMatch = true;
    consola.warn(
      `IMDb ${imdbId} resolved to no ${mediaType} entry; falling through to title search.`,
    );
  }

  // BangumiExtLinker mapping: third-party evidence, so it is verified before use. Same media type
  // only — unlike NeoDB's own TMDB link, a cross-type third-party mapping is skipped and the
  // existing levels still run. Season numbers are informational; writes stay at series level.
  // BangumiExtLinker 映射：第三方证据，使用前必须校验。仅接受同媒体类型 —— 与 NeoDB 自有 TMDB
  // 外链不同，跨类型的第三方映射会被跳过并继续走原有匹配层。季号仅用于日志，写入仍是剧集级。
  const bgmId = extractBangumiIdFromNeodb(item);
  if (bgmId != null) {
    const map = await getBangumiExtMap();
    const record = map?.byBgmId.get(bgmId);
    if (record?.tmdbId) {
      const ref = parseTmdbRef(record.tmdbId);
      if (!ref) {
        consola.warn(
          `Bangumi ext-map tmdb_id ignored for bgm/${bgmId}: unsupported format "${record.tmdbId}".`,
        );
      } else if (ref.mediaType !== mediaType) {
        consola.warn(
          `Bangumi ext-map type differs: bgm/${bgmId} maps to ${ref.mediaType}:${ref.id}, ` +
            `item=${mediaType}; skipping the map and falling through.`,
        );
      } else {
        const target = await getTmdbById(ref.mediaType, ref.id);
        if (!target) {
          consola.warn(
            `Bangumi ext-map target fetch failed: ${ref.mediaType}:${ref.id} (bgm/${bgmId}); falling through.`,
          );
        } else {
          const verdict = verifyExtMapTmdbRecord({
            record,
            target,
            itemTitles: collectTitles(item),
            tolerance: neodbTmdbConfig.yearTolerance,
          });
          if (verdict.ok) {
            ctx.counters.matchedExtMap += 1;
            const seasonSuffix = ref.season != null ? ` season=${ref.season}` : '';
            consola.info(
              `Matched via Bangumi ext-map: ${targetKey(target)} (bgm/${bgmId}${seasonSuffix})`,
            );
            return { target };
          }
          consola.warn(
            `Bangumi ext-map candidate rejected: ${ref.mediaType}:${ref.id} (bgm/${bgmId}) ` +
              `reason=${verdict.reason}; falling through.`,
          );
        }
      }
    }
  }

  const year = await resolveItemYear(item, ctx);
  if (year.status !== 'found') {
    // Refusing here is the whole point of stage 0: an unmatched entry is visible in the review list,
    // a wrong write is not. Both reasons are kept apart so a broken endpoint never looks like a
    // catalogue gap.
    // 在这里拒绝正是阶段 0 的全部要点：漏配会出现在待核对名单里，而写错不会。两种原因分开记录，
    // 使端点故障永远不会看起来像目录缺口。
    return {
      target: null,
      reason:
        year.status === 'fetch-failed' ? 'no-neodb-year-fetch-failed' : 'no-neodb-year',
    };
  }

  let sawResults = false;
  let seasonParentMissing = false;
  for (const title of collectTitles(item)) {
    const results = await searchTmdb(mediaType, title, year.year);
    if (results.length > 0) {
      sawResults = true;
    }
    const hit = pickExactTmdbMatch(
      results,
      title,
      year.year,
      neodbTmdbConfig.yearTolerance,
    );
    if (hit) {
      ctx.counters.matchedSearch += 1;
      consola.info(`Matched via search "${title}": ${mediaType}:${hit.id}`);
      return { target: { mediaType, id: hit.id, title: hit.title ?? hit.name } };
    }
    await tmdbThrottle();
  }

  if (mediaType === 'tv' && looksLikeSeason(item)) {
    const parents = collectSeasonParentTitles(item);
    seasonParentMissing = parents.length === 0;
    for (const title of parents) {
      const results = await searchTmdb('tv', title, year.year);
      if (results.length > 0) {
        sawResults = true;
      }
      const hit = pickExactTmdbMatch(
        results,
        title,
        year.year,
        neodbTmdbConfig.yearTolerance,
      );
      if (hit) {
        ctx.counters.matchedSearch += 1;
        consola.info(`Matched season parent via search "${title}": tv:${hit.id}`);
        return {
          target: { mediaType: 'tv', id: hit.id, title: hit.title ?? hit.name },
        };
      }
      await tmdbThrottle();
    }
  }

  return {
    target: null,
    reason:
      linkFailure ??
      (imdbNoMatch
        ? 'imdb-no-match'
        : seasonParentMissing
          ? 'tmdb-season-parent-missing'
          : sawResults
            ? 'tmdb-ambiguous'
            : 'tmdb-search-empty'),
  };
}

/**
 * The release year the title-search level compares against, from the cheapest source that has one.
 * 标题搜索那一级用于比较的发行年份，按代价从低到高取。
 *
 * `item.year` is checked first even though the shelf never sends it: a self-hosted NeoDB or a future
 * `ItemSchema` may, and then the extra request never happens. The cache comes next, so a repeated
 * run (or a second shelf holding the same work) is free. Only then is the item's own `api_url`
 * fetched, throttled like every other NeoDB call.
 *
 * 先看 `item.year`，尽管书架从不发它：自建的 NeoDB 或未来的 `ItemSchema` 可能会发，那时这次额外
 * 请求根本不会发生。其次是缓存，因此重复运行（或第二个书架上的同一部作品）是免费的。最后才去取
 * 条目自身的 `api_url`，并与其他 NeoDB 调用一样节流。
 *
 * A miss is not an error: `missing` means the catalogue genuinely has no year for this item, while
 * `fetch-failed` means we could not read it. Conflating them would make an outage look like a gap.
 * 落空不是错误：`missing` 表示目录里确实没有这一条的年，`fetch-failed` 表示我们读不到。把两者混
 * 为一谈会让一次故障看起来像一个缺口。
 */
async function resolveItemYear(
  item: NeodbItem,
  ctx: SyncContext,
): Promise<{ status: 'found'; year: number } | { status: 'missing' | 'fetch-failed' }> {
  const inline = extractNeodbYear(item);
  if (inline != null) {
    return { status: 'found', year: inline };
  }

  const cached = ctx.itemYears.years[item.uuid];
  if (typeof cached === 'number' && cached > 0) {
    return { status: 'found', year: cached };
  }

  const detail = await getNeodbItemDetail(item.api_url);
  await neodbThrottle();
  if (!detail) {
    return { status: 'fetch-failed' };
  }

  const year = extractNeodbYear(detail);
  if (year == null) {
    return { status: 'missing' };
  }

  ctx.itemYears.years[item.uuid] = year;
  ctx.itemYearsDirty = true;
  return { status: 'found', year };
}

/**
 * Warn when a hand-maintained TMDB link lands on an entity from a different decade.
 *
 * The link itself is still honoured: it is the user's own statement of identity, and a program must
 * not overrule it over a year. But it is the one level where nothing is compared, so a link that is
 * plainly off deserves a line in the log rather than silence.
 *
 * Years available here come only from what is already known — the shelf payload (normally nothing) or
 * the cache. Fetching the catalogue year for the ~2 000 linked items would roughly double this path's
 * NeoDB traffic to produce a diagnostic that never changes what is written, so it is deliberately not
 * done; the link is still honoured, and only its read failure falls through to the lookup levels.
 *
 * 当人工维护的 TMDB 外链落在另一个年代的实体上时告警。
 *
 * 外链本身仍然被采信：它是用户自己对身份的声明，程序不该因为年份推翻它。但这正是唯一一级不做任何
 * 比较的地方，所以一条明显不对的外链应该在日志里留下一行，而不是沉默。
 *
 * 这里能用的年份只来自已知信息 —— 书架载荷（通常为空）或缓存。为这约 2 000 条带外链的条目去取目录
 * 年份，会让本链路的 NeoDB 流量大致翻倍，换来的却是一个从不改变写入内容的诊断，因此刻意不做；
 * 外链仍会被采信，只有读取外链失败才会回退到后续匹配层。
 */
function warnOnLinkYearDrift(
  item: NeodbItem,
  target: TmdbTarget,
  ctx: SyncContext,
): void {
  const knownYear = extractNeodbYear(item) ?? ctx.itemYears.years[item.uuid];
  if (knownYear == null || target.year == null) {
    return;
  }
  const drift = Math.abs(target.year - knownYear);
  if (drift <= LINK_YEAR_WARN_DRIFT) {
    return;
  }
  const label = item.display_title || item.title || item.uuid;
  consola.warn(
    `TMDB link year looks off: ${label} is ${knownYear}, ${targetKey(target)} is ${target.year} ` +
      `(${drift} years apart). The link is still used — please check it on NeoDB.`,
  );
}

/**
 * The fine-grained counters, unchanged in spirit from the original summary but
 * with `writtenRating`/`writtenWatchlist` spelled out — the old `rating` /
 * `watchlist` labels read as if they held a rating *value* rather than a write
 * count, and `watchlist` collided with the `SYNC_NEODB_TMDB_RATING` vocabulary.
 * The aggregated view lives in `printPathSummary`.
 */
function printCounterBreakdown(ctx: SyncContext): void {
  const c = ctx.counters;
  consola.info('Sync summary:', {
    scanned: c.scanned,
    processed: c.processed,
    skippedCategory: c.skippedCategory,
    skippedShelf: c.skippedShelf,
    skippedCached: c.skippedCached,
    skippedDuplicate: c.skippedDuplicate,
    skippedKnownAbsent: c.skippedKnownAbsent,
    matchedTmdbLink: c.matchedTmdbLink,
    matchedImdb: c.matchedImdb,
    matchedExtMap: c.matchedExtMap,
    matchedSearch: c.matchedSearch,
    unmatched: c.unmatched,
    writtenRating: c.writtenRating,
    writtenWatchlist: c.writtenWatchlist,
    unchanged: c.unchanged,
    failed: c.failed,
  });

  if (neodbTmdbConfig.dryRun) {
    consola.warn('DRY RUN — nothing was written to TMDB.');
  }
}
