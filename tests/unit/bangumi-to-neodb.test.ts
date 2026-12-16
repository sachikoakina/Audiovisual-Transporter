/**
 * Path ④, driven end to end with client doubles — the layer where three review rounds' worth of
 * defects actually lived.
 * 链路④，用客户端替身端到端驱动 —— 三轮评审里那些缺陷真正居住的那一层。
 *
 * The original three cases are still covered below (NeoDB refuses a write, a per-item read fails,
 * a credential read aborts), together with full-walk cursors, mark time, visibility, duplicate
 * targets, failed progress writes and capped/truncated reporting.
 * 下面仍覆盖最初的三类情形（NeoDB 拒绝写入、单条读取失败、凭据读取失败触发 abort），并补充了
 * 全量游标、标记时间、可见性、重复目标、进度写入失败与 capped/truncated 报告。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// `vi.mock` factories are hoisted above the imports, so the path they read has to be hoisted too.
// `vi.mock` 的工厂会被提升到 import 之前，因此它读取的路径也必须一起提升。
const cursorPath = vi.hoisted(() => ({ value: '' }));

const listBangumiCollections = vi.fn();
const markNeodbItem = vi.fn();
const getNeodbMark = vi.fn();
const getNeodbProgress = vi.fn();
const setNeodbProgress = vi.fn();
const resolveNeodbItemForBangumiUrl = vi.fn();
let resolutionFailure: 'not-found' | 'temporary' | undefined;
/**
 * What the resolver reports about the chosen entry's own Douban link. A module-level switch rather
 * than a per-call override, because the value has to survive the resolution cache: one item is
 * resolved once and read back twice.
 * 解析器对被选中条目自身豆瓣外链的报告值。用模块级开关而不是逐次覆盖，因为这个值必须穿过解析缓存：
 * 一个条目解析一次、被读回两次。
 */
let resolutionDoubanLinkPresent = false;

vi.mock('../../src/clients/bangumi', () => ({
  bangumiCollectionLimit: 50,
  bangumiSubjectUrl: (id: number) => `https://bgm.tv/subject/${id}`,
  bangumiThrottle: async () => {},
  bangumiToken: 'test-token',
  getBangumiMe: async () => ({ username: 'tester' }),
  getBangumiSubject: async () => ({ status: 'found', value: { date: '2020-01-01' } }),
  listBangumiCollections: (...args: unknown[]) => listBangumiCollections(...args),
  searchBangumiSubjects: async () => [],
  upsertBangumiCollection: async () => true,
}));

vi.mock('../../src/clients/neodb-http', () => ({
  neodbToken: 'test-token',
  neodbThrottle: async () => {},
  absoluteNeodbUrl: (url: string) => url,
}));

vi.mock('../../src/clients/neodb-catalog', () => ({
  resolveNeodbItemForBangumiUrlDetailed: async (...args: unknown[]) => {
    const item = await resolveNeodbItemForBangumiUrl(...args);
    return {
      item,
      via: 'direct',
      failure: item ? undefined : resolutionFailure,
      doubanLinkPresent: resolutionDoubanLinkPresent,
    };
  },
}));

vi.mock('../../src/clients/neodb-shelf', () => ({
  getNeodbMark: (...args: unknown[]) => getNeodbMark(...args),
  markNeodbItem: (...args: unknown[]) => markNeodbItem(...args),
  getNeodbProgress: (...args: unknown[]) => getNeodbProgress(...args),
  setNeodbProgress: (...args: unknown[]) => setNeodbProgress(...args),
}));

vi.mock('../../src/sync-config', () => ({
  unmatchedLogFile: '',
  syncConfig: {
    bangumiNeodbCategories: { mode: 'all' },
    bangumiNeodbRating: 'neodb_prefer',
    bangumiNeodbComment: 'neodb_prefer',
    bangumiNeodbProgress: false,
    bangumiNeodbStatusGuard: 'off',
    bangumiNeodbVisibility: 0,
    bangumiNeodbVisibilityMode: 'target',
    bangumiNeodbMarkTimePolicy: 'status',
    // A getter, not a value: each test points it at its own temp file.
    // 用 getter 而不是值：每个用例把它指向自己的临时文件。
    get bangumiNeodbFullCursorFile() {
      return cursorPath.value;
    },
  },
  bangumiSubjectTypesForAllowlist: () => undefined,
}));

// Partial: the cursor helpers run for real (they are plain fs), only the review log is stubbed.
// 部分替换：游标读写用真实现（就是普通 fs 调用），只有留档日志被替换。
vi.mock('../../src/utils', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/utils')>();
  return { ...actual, upsertReviewEntry: () => false };
});

vi.mock('../../src/sync-report', () => ({
  printPathSummary: () => {},
}));

const { default: syncBangumiToNeodb } =
  await import('../../src/paths/bangumi-to-neodb');
const { syncConfig } = await import('../../src/sync-config');

const collection = {
  subject_id: 12345,
  subject_type: 2,
  rate: 8,
  type: 2,
  comment: '好看',
  updated_at: '2026-01-01T00:00:00Z',
  private: false,
  subject: { id: 12345, type: 2, name: 'Title', name_cn: '标题' },
};

/** The value `printPathSummary` checks: the five buckets must partition `scanned`. */
function selfCheckHolds(report: {
  scanned: number;
  written: number;
  unchanged: number;
  skipped: number;
  unresolved: number;
  failed: number;
}): boolean {
  return (
    report.written +
      report.unchanged +
      report.skipped +
      report.unresolved +
      report.failed ===
    report.scanned
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  resolutionFailure = undefined;
  resolutionDoubanLinkPresent = false;
  getNeodbProgress.mockResolvedValue(null);
  setNeodbProgress.mockResolvedValue(true);
  listBangumiCollections.mockResolvedValue({ total: 1, data: [collection] });
  resolveNeodbItemForBangumiUrl.mockResolvedValue({
    uuid: 'uuid-1',
    title: '标题',
    display_title: '标题',
  });
});

describe('④ Bangumi → NeoDB', () => {
  it('carries the Douban-link flag onto the written item, so duplication is countable', async () => {
    // Since the target identity became the Bangumi URL alone, an entry that already carries a
    // Douban link no longer causes a switch — it is the marker of where ② and ④ can both write.
    // Dropping the flag at the report boundary would make that situation unobservable again.
    // 自目标身份只剩 Bangumi URL 后，条目自带豆瓣外链不再引发改选 —— 它是「② 与 ④ 可能都写」的
    // 标记。在报表边界丢掉这个标志，会让那种情形重新变得不可观察。
    resolutionDoubanLinkPresent = true;
    getNeodbMark.mockResolvedValue({ status: 'absent' });
    markNeodbItem.mockResolvedValue(true);

    const report = await syncBangumiToNeodb(false);

    expect(report.written).toBe(1);
    expect(report.writtenItems).toHaveLength(1);
    expect(report.writtenItems[0]?.doubanLinkPresent).toBe(true);
    expect(selfCheckHolds(report)).toBe(true);
  });

  it('records the flag as false when the target entry has no Douban link', async () => {
    // The default reading. Asserted explicitly because `false` and "field missing" must not be
    // conflated downstream: the summary counts truthy values, so an absent field would silently
    // read as "healthy" even if the resolver had failed to report.
    // 默认读数。显式断言，因为 `false` 与「字段缺失」在下游不可混同：摘要按真值计数，字段缺失会
    // 静默读成「健康」，即使解析器其实没报值。
    resolutionDoubanLinkPresent = false;
    getNeodbMark.mockResolvedValue({ status: 'absent' });
    markNeodbItem.mockResolvedValue(true);

    const report = await syncBangumiToNeodb(false);

    expect(report.writtenItems[0]?.doubanLinkPresent).toBe(false);
  });

  it('counts a refused mark as failed, names it, and keeps the self-check honest', async () => {
    getNeodbMark.mockResolvedValue({ status: 'absent' });
    markNeodbItem.mockResolvedValue(false); // NeoDB said no

    const report = await syncBangumiToNeodb(false);

    expect(report.failed).toBe(1);
    expect(report.written).toBe(0);
    expect(report.failedItems).toHaveLength(1);
    expect(report.failedItems[0].reason).toContain('NeoDB rejected the new mark');
    expect(selfCheckHolds(report)).toBe(true);
  });

  it('writes nothing when the mark cannot be read (fail-closed, not "not marked yet")', async () => {
    getNeodbMark.mockResolvedValue({ status: 'error', scope: 'item', message: '500' });

    const report = await syncBangumiToNeodb(false);

    // The write is the assertion: a failed read must never reach `markNeodbItem`.
    // 关键断言在写入上：读取失败绝不能走到 `markNeodbItem`。
    expect(markNeodbItem).not.toHaveBeenCalled();
    expect(report.failed).toBe(1);
    expect(report.written).toBe(0);
    expect(report.failedItems[0].reason).toBe('item-threw: NeoDB mark: 500');
    expect(selfCheckHolds(report)).toBe(true);
  });

  it('records a 404 as neodb-unresolved-404', async () => {
    resolveNeodbItemForBangumiUrl.mockResolvedValueOnce(null);
    resolutionFailure = 'not-found';

    const report = await syncBangumiToNeodb(false);

    expect(report.unresolved).toBe(1);
    expect(report.unresolvedItems[0]?.reason).toBe('neodb-unresolved-404');
    expect(selfCheckHolds(report)).toBe(true);
  });

  it('records a temporary failure as neodb-unresolved', async () => {
    resolveNeodbItemForBangumiUrl.mockResolvedValueOnce(null);
    resolutionFailure = 'temporary';

    const report = await syncBangumiToNeodb(false);

    expect(report.unresolved).toBe(1);
    expect(report.unresolvedItems[0]?.reason).toBe('neodb-unresolved');
    expect(selfCheckHolds(report)).toBe(true);
  });

  it('aborts the path on a credential failure instead of failing every item', async () => {
    getNeodbMark.mockResolvedValue({ status: 'error', scope: 'auth', message: '401' });

    const report = await syncBangumiToNeodb(false);

    expect(report.aborted).toBe(true);
    // Stopped after the first page: one page request, not one per item, and no writes at all.
    // 停在第一页之后：只请求一次分页，按条目不重复请求，且一条都没写。
    expect(listBangumiCollections).toHaveBeenCalledTimes(1);
    expect(markNeodbItem).not.toHaveBeenCalled();
    expect(report.failed).toBe(0);
  });

  it('counts a failed progress write as failed instead of written', async () => {
    const previousProgress = syncConfig.bangumiNeodbProgress;
    syncConfig.bangumiNeodbProgress = true;
    listBangumiCollections.mockResolvedValue({
      total: 1,
      data: [{ ...collection, ep_status: 13 }],
    });
    resolveNeodbItemForBangumiUrl.mockResolvedValue({
      uuid: 'uuid-1',
      title: '标题',
      display_title: '标题',
      category: 'tv',
      type: 'tv',
    });
    getNeodbMark.mockResolvedValue({ status: 'absent' });
    markNeodbItem.mockResolvedValue(true);
    setNeodbProgress.mockResolvedValue(false);

    try {
      const report = await syncBangumiToNeodb(false);

      expect(report.written).toBe(0);
      expect(report.failed).toBe(1);
      expect(report.failedItems[0]?.reason).toContain(
        'NeoDB rejected the progress update',
      );
      expect(selfCheckHolds(report)).toBe(true);
    } finally {
      syncConfig.bangumiNeodbProgress = previousProgress;
    }
  });

  it('marks the report truncated when a collection page request fails', async () => {
    listBangumiCollections.mockResolvedValue(null);

    const report = await syncBangumiToNeodb(false);

    expect(report.truncated).toBe(true);
    expect(report.failed).toBe(0);
    expect(selfCheckHolds(report)).toBe(true);
  });

  it('marks a single-page run as capped only when more collections remain', async () => {
    listBangumiCollections.mockResolvedValue({ total: 100, data: [collection] });
    getNeodbMark.mockResolvedValue({ status: 'absent' });
    markNeodbItem.mockResolvedValue(true);

    const capped = await syncBangumiToNeodb(false);
    expect(capped.capped).toBe(true);

    listBangumiCollections.mockResolvedValue({ total: 1, data: [collection] });
    const complete = await syncBangumiToNeodb(false);
    expect(complete.capped).toBe(false);
  });
});

describe('④ full-walk cursor / 全量游标', () => {
  let dir = '';

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bgm-cursor-'));
    cursorPath.value = path.join(dir, 'cursor.json');
    getNeodbMark.mockResolvedValue({ status: 'absent' });
    markNeodbItem.mockResolvedValue(true);
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    cursorPath.value = '';
  });

  it('resumes a full walk at the stored offset instead of starting at the head', async () => {
    fs.writeFileSync(
      cursorPath.value,
      JSON.stringify({ version: 1, updatedAt: '', offsets: { mixed: 50 } }),
    );

    await syncBangumiToNeodb(true);

    // The first request is the assertion: a resumed walk must not re-read the first page.
    // 关键断言在第一个请求上：续跑的全量不该重读第一页。
    expect(listBangumiCollections.mock.calls[0][0]).toMatchObject({ offset: 50 });
  });

  it('ignores the cursor for a capped run, whose window is the newest page', async () => {
    fs.writeFileSync(
      cursorPath.value,
      JSON.stringify({ version: 1, updatedAt: '', offsets: { mixed: 50 } }),
    );

    await syncBangumiToNeodb(false);

    // A cron run must always start at the head — honouring a stale cursor there would hide the
    // new marks the run exists to catch.
    // 常规运行必须永远从头部开始 —— 在那里沿用旧游标会藏掉这一轮本来要抓的新标记。
    expect(listBangumiCollections.mock.calls[0][0]).toMatchObject({ offset: 0 });
  });

  it('advances the offset page by page, then drops the pass cursor at the end', async () => {
    listBangumiCollections.mockResolvedValue({ total: 3, data: [collection] });

    await syncBangumiToNeodb(true);

    expect(listBangumiCollections.mock.calls.map((call) => call[0].offset)).toEqual([
      0, 1, 2,
    ]);
    // One page was left over after each of the first two; the third reached the total and cleared
    // the key, so the next full run starts from the head again.
    // 前两页各留下一格进度；第三页走完即清键，下一次全量从头部重新开始。
    const saved = JSON.parse(fs.readFileSync(cursorPath.value, 'utf8'));
    expect(saved.offsets).toEqual({});
    expect(saved.version).toBe(1);
  });
});

describe('④ mark time / 标记时间', () => {
  it('uses the source time when an existing status changes', async () => {
    getNeodbMark.mockResolvedValue({
      status: 'found',
      value: {
        shelf_type: 'progress',
        created_time: '2024-01-01T00:00:00Z',
        rating_grade: 0,
        comment_text: '',
      },
    });
    markNeodbItem.mockResolvedValue(true);

    await syncBangumiToNeodb(false);

    expect(markNeodbItem).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ markTime: '2026-01-01T00:00:00.000Z' }),
    );
  });

  it('keeps the target time when only the comment changes', async () => {
    getNeodbMark.mockResolvedValue({
      status: 'found',
      value: {
        shelf_type: 'complete',
        created_time: '2024-01-01T00:00:00Z',
        rating_grade: 8,
        comment_text: '',
      },
    });
    markNeodbItem.mockResolvedValue(true);

    await syncBangumiToNeodb(false);

    expect(markNeodbItem).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        comment: '好看',
        markTime: '2024-01-01T00:00:00.000Z',
      }),
    );
  });
});

describe('④ visibility mode / 可见性模式', () => {
  it.each([
    ['private', true, 2],
    ['public', false, 0],
  ] as const)(
    'follows a %s source in source mode',
    async (_label, sourcePrivate, expectedVisibility) => {
      const previousMode = syncConfig.bangumiNeodbVisibilityMode;
      const previousPrivate = collection.private;
      syncConfig.bangumiNeodbVisibilityMode = 'source';
      collection.private = sourcePrivate;
      getNeodbMark.mockResolvedValue({ status: 'absent' });
      markNeodbItem.mockResolvedValue(true);

      try {
        await syncBangumiToNeodb(false);
      } finally {
        syncConfig.bangumiNeodbVisibilityMode = previousMode;
        collection.private = previousPrivate;
      }

      expect(markNeodbItem).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ visibility: expectedVisibility }),
      );
    },
  );
});

describe('④ duplicate target / 同一 NeoDB uuid 多个 Bangumi subject', () => {
  it('keeps the complete claim and skips the book progress claim', async () => {
    getNeodbMark.mockResolvedValue({ status: 'absent' });
    markNeodbItem.mockResolvedValue(true);
    resolveNeodbItemForBangumiUrl.mockResolvedValue({
      uuid: 'shared-uuid',
      title: '标题',
      display_title: '标题',
    });

    const book = {
      ...collection,
      subject_id: 999,
      subject_type: 1,
      type: 3,
      subject: { id: 999, type: 1, name: 'Title', name_cn: '标题' },
    };
    listBangumiCollections.mockResolvedValue({
      total: 2,
      data: [book, collection],
    });

    const report = await syncBangumiToNeodb(true);

    expect(markNeodbItem).toHaveBeenCalledTimes(1);
    expect(markNeodbItem.mock.calls[0][1]).toMatchObject({
      shelfType: 'complete',
    });
    expect(report.written).toBe(1);
    expect(report.skipped).toBe(1);
    expect(selfCheckHolds(report)).toBe(true);
  });
});

describe('④ cursor past the end / 游标指到末尾之外', () => {
  let dir = '';

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bgm-cursor-'));
    cursorPath.value = path.join(dir, 'cursor.json');
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    cursorPath.value = '';
  });

  it('drops a cursor that points past the last page, so the walk is not a permanent no-op', async () => {
    fs.writeFileSync(
      cursorPath.value,
      JSON.stringify({ version: 1, updatedAt: '', offsets: { mixed: 100 } }),
    );
    // The shelf shrank (or the kill landed mid-page): one request, no data.
    // 书架变短了（或中断正好落在页中）：一次请求，没有数据。
    listBangumiCollections.mockResolvedValue({ total: 3, data: [] });

    const report = await syncBangumiToNeodb(true);

    expect(listBangumiCollections.mock.calls).toHaveLength(1);
    expect(report.failed).toBe(0);
    const saved = JSON.parse(fs.readFileSync(cursorPath.value, 'utf8'));
    expect(saved.offsets).toEqual({});
  });
});
