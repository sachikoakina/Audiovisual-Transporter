import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ItemCategory, ItemStatus, type FeedItem } from '../../src/types';
import { buildExtMapIndex } from '../../src/rules/bangumi-ext-map';

const fetchNeodbItemByUrl = vi.fn();
const getBangumiExtMap = vi.fn();
const getBangumiSubject = vi.fn();
const getBangumiCollection = vi.fn();
const upsertBangumiCollection = vi.fn();
const searchBangumiSubjects = vi.fn();
const upsertReviewEntry = vi.fn();

vi.mock('../../src/clients/neodb-catalog', () => ({
  extractBangumiIdFromNeodb: () => null,
  fetchNeodbItemByUrl: (...args: unknown[]) => fetchNeodbItemByUrl(...args),
  getNeodbItemDetail: async () => null,
}));

vi.mock('../../src/clients/bangumi-ext-map', () => ({
  getBangumiExtMap: (...args: unknown[]) => getBangumiExtMap(...args),
}));

vi.mock('../../src/clients/bangumi', () => ({
  bangumiToken: 'test-token',
  bangumiThrottle: async () => {},
  bangumiSubjectUrl: (id: number) => `https://bgm.tv/subject/${id}`,
  bangumiPlatformForm: () => null,
  bangumiSubjectYear: () => null,
  exactBangumiCandidates: () => [],
  isBangumiYearFilterType: (type: number) => type === 2 || type === 6,
  pickExactBangumiMatchByYear: async () => null,
  getBangumiMe: async () => ({ id: 1, username: 'tester', nickname: 'tester' }),
  getBangumiCollection: (...args: unknown[]) => getBangumiCollection(...args),
  getBangumiEpisodes: async () => [],
  getBangumiEpisodeStates: async () => new Map(),
  getBangumiSubject: (...args: unknown[]) => getBangumiSubject(...args),
  markBangumiEpisodeWatched: async () => true,
  searchBangumiSubjects: (...args: unknown[]) => searchBangumiSubjects(...args),
  upsertBangumiCollection: (...args: unknown[]) => upsertBangumiCollection(...args),
}));

vi.mock('../../src/clients/neodb-http', () => ({
  neodbThrottle: async () => {},
}));

vi.mock('../../src/sync-config', () => ({
  filterDoubanFeedsByCategory: (feeds: FeedItem[]) => feeds,
  syncConfig: {
    doubanBangumiCategories: { mode: 'all' },
    doubanBangumiEpisodes: false,
    doubanBangumiPrivate: false,
    doubanBangumiIncludeSp: false,
    doubanBangumiIncludeOpEd: false,
    doubanBangumiRating: 'bangumi_prefer',
    doubanBangumiComment: 'bangumi_prefer',
    yearTolerance: 1,
  },
  unmatchedLogFile: '',
}));

vi.mock('../../src/sync-report', () => ({
  printPathSummary: () => {},
}));

vi.mock('../../src/utils', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/utils')>();
  return {
    ...actual,
    upsertReviewEntry: (...args: unknown[]) => upsertReviewEntry(...args),
  };
});

const { default: syncDoubanToBangumi } =
  await import('../../src/paths/douban-to-bangumi');

function feed(over: Partial<FeedItem> = {}): FeedItem {
  return {
    id: '36093351',
    link: 'https://movie.douban.com/subject/36093351/',
    title: '葬送的芙莉莲',
    rating: 4,
    comment: '好看',
    time: '2024-01-01T00:00:00Z',
    status: ItemStatus.Complete,
    category: ItemCategory.Movie,
    ...over,
  };
}

const mapIndex = buildExtMapIndex([
  {
    bgmId: 400602,
    name: '葬送のフリーレン',
    nameCn: '葬送的芙莉莲',
    date: '2023-09',
    doubanId: '36093351',
    tmdbId: 'tv/209867/season/1',
  },
]);

const frierenSubject = {
  id: 400602,
  type: 2,
  name: '葬送のフリーレン',
  name_cn: '葬送的芙莉莲',
  date: '2023-09-29',
};

beforeEach(() => {
  vi.clearAllMocks();
  fetchNeodbItemByUrl.mockResolvedValue(null);
  getBangumiExtMap.mockResolvedValue(null);
  getBangumiSubject.mockResolvedValue({ status: 'found', value: frierenSubject });
  getBangumiCollection.mockResolvedValue({ status: 'absent' });
  upsertBangumiCollection.mockResolvedValue(true);
  searchBangumiSubjects.mockResolvedValue([]);
  upsertReviewEntry.mockReturnValue(true);
});

describe('③ BangumiExtLinker mapping level', () => {
  it('resolves through douban_id → bgm_id without searching when verification passes', async () => {
    getBangumiExtMap.mockResolvedValue(mapIndex);

    const report = await syncDoubanToBangumi([feed()]);

    expect(getBangumiExtMap).toHaveBeenCalledTimes(1);
    expect(getBangumiSubject).toHaveBeenCalledWith(400602);
    expect(searchBangumiSubjects).not.toHaveBeenCalled();
    expect(upsertBangumiCollection).toHaveBeenCalledWith(
      400602,
      expect.objectContaining({ type: 2, rate: 8, comment: '好看', private: false }),
    );
    expect(report.written).toBe(1);
    expect(report.unresolved).toBe(0);
  });

  it('falls back to title search when the mapping candidate is rejected', async () => {
    getBangumiExtMap.mockResolvedValue(mapIndex);

    const report = await syncDoubanToBangumi([feed({ title: '完全不同的标题' })]);

    expect(getBangumiSubject).toHaveBeenCalledWith(400602);
    expect(searchBangumiSubjects).toHaveBeenCalledWith('完全不同的标题', [2, 6]);
    expect(upsertBangumiCollection).not.toHaveBeenCalled();
    expect(report.unresolved).toBe(1);
  });

  it('falls back to title search when the map is disabled or has no record', async () => {
    getBangumiExtMap.mockResolvedValue(null);

    const report = await syncDoubanToBangumi([feed()]);

    expect(getBangumiSubject).not.toHaveBeenCalled();
    expect(searchBangumiSubjects).toHaveBeenCalledWith('葬送的芙莉莲', [2, 6]);
    expect(report.unresolved).toBe(1);
  });

  it('does not consult the map for non-movie categories', async () => {
    const book: FeedItem = {
      id: '1234567',
      link: 'https://book.douban.com/subject/1234567/',
      title: '某本书',
      rating: 5,
      comment: null,
      time: '2024-01-01T00:00:00Z',
      status: ItemStatus.Complete,
      category: ItemCategory.Book,
    };
    getBangumiExtMap.mockResolvedValue(mapIndex);

    const report = await syncDoubanToBangumi([book]);

    expect(getBangumiExtMap).not.toHaveBeenCalled();
    expect(searchBangumiSubjects).toHaveBeenCalledWith('某本书', [1]);
    expect(report.unresolved).toBe(1);
  });

  it('falls back to title search when the mapped Bangumi subject cannot be read', async () => {
    getBangumiExtMap.mockResolvedValue(mapIndex);
    getBangumiSubject.mockResolvedValue({
      status: 'error',
      scope: 'item',
      message: 'boom',
    });

    const report = await syncDoubanToBangumi([feed()]);

    expect(searchBangumiSubjects).toHaveBeenCalledWith('葬送的芙莉莲', [2, 6]);
    expect(report.unresolved).toBe(1);
  });

  it('deduplicates book title candidates with the shared normalized title key', async () => {
    fetchNeodbItemByUrl.mockResolvedValue({
      uuid: 'book-1',
      display_title: 'The  Matrix',
      title: 'The Matrix',
      localized_title: [],
      external_resources: [],
    });
    const book: FeedItem = {
      id: '1234567',
      link: 'https://book.douban.com/subject/1234567/',
      title: 'The Matrix',
      rating: 5,
      comment: null,
      time: '2024-01-01T00:00:00Z',
      status: ItemStatus.Complete,
      category: ItemCategory.Book,
    };

    await syncDoubanToBangumi([book]);

    expect(searchBangumiSubjects).toHaveBeenCalledTimes(1);
    expect(searchBangumiSubjects).toHaveBeenCalledWith('The  Matrix', [1]);
  });
});
