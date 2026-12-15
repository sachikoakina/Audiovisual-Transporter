import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildExtMapIndex, type ExtMapRecord } from '../../src/rules/bangumi-ext-map';

const paths = vi.hoisted(() => ({ yearCache: '', state: '' }));

const fetchShelf = vi.fn();
const getNeodbItemDetail = vi.fn();
const searchTmdb = vi.fn();
const getTmdbById = vi.fn();
const findTmdbByImdbId = vi.fn();
const getTmdbAccountStates = vi.fn();
const upsertReviewEntry = vi.fn();
const getBangumiExtMap = vi.fn();
const extractBangumiIdFromNeodb = vi.fn();

vi.mock('../../src/clients/neodb-http', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/clients/neodb-http')>()),
  neodbToken: 'test-token',
  neodbThrottle: async () => {},
}));

vi.mock('../../src/clients/neodb-shelf', () => ({
  walkShelfPages: async (
    shelf: string,
    category: string | undefined,
    maxPages: number,
    visit: (marks: unknown[]) => boolean | Promise<boolean>,
  ) => {
    const result = await fetchShelf(shelf, category, maxPages);
    const marks = Array.isArray(result) ? result : result.marks;
    const keepGoing = await visit(marks);
    return { truncated: keepGoing ? Boolean(result?.truncated) : false };
  },
  getNeodbMe: async () => ({ username: 'tester' }),
  verifyNeodbToken: async () => true,
}));

vi.mock('../../src/clients/neodb-catalog', () => ({
  getNeodbItemDetail: (...args: unknown[]) => getNeodbItemDetail(...args),
  extractBangumiIdFromNeodb: (...args: unknown[]) => extractBangumiIdFromNeodb(...args),
}));

vi.mock('../../src/clients/bangumi-ext-map', () => ({
  getBangumiExtMap: (...args: unknown[]) => getBangumiExtMap(...args),
}));

vi.mock('../../src/clients/tmdb', () => ({
  findTmdbByImdbId: (...args: unknown[]) => findTmdbByImdbId(...args),
  getTmdbAccount: async () => ({ id: 1 }),
  getTmdbAccountStates: (...args: unknown[]) => getTmdbAccountStates(...args),
  getTmdbById: (...args: unknown[]) => getTmdbById(...args),
  resolveTmdbAuth: async () => ({ kind: 'session', sessionId: 'test' }),
  searchTmdb: (...args: unknown[]) => searchTmdb(...args),
  setTmdbRating: async () => true,
  setTmdbWatchlist: async () => true,
  targetKey: (target: { mediaType: string; id: number }) =>
    `${target.mediaType}:${target.id}`,
  tmdbThrottle: async () => {},
}));

vi.mock('../../src/sync-config', () => ({
  neodbConfig: {
    baseUrl: 'https://neodb.social',
    requestDelayMs: 0,
    maxPages: 10,
  },
  unmatchedLogFile: '',
  neodbTmdbConfig: {
    enabled: true,
    shelfTypes: ['complete'],
    categories: [],
    dryRun: false,
    maxItems: 200,
    ratingProfile: 'overwrite',
    yearTolerance: 1,
    incremental: false,
    neodbTmdbFullSync: false,
    get stateFile() {
      return paths.state;
    },
    get itemYearCacheFile() {
      return paths.yearCache;
    },
    neodb: { baseUrl: 'https://neodb.social', requestDelayMs: 0, maxPages: 10 },
    tmdb: { apiKey: 'k', baseUrl: '', language: 'zh-CN', requestDelayMs: 0 },
  },
  bangumiExtMapConfig: { enabled: true, url: '', file: '', ttlHours: 168 },
  describeNeodbTmdbConfig: () => 'test-config',
  resolveNeodbTmdbRunMode: (neodbTmdbFullSync: boolean) => ({
    neodbTmdbFullSync,
    maxItems: 200,
    maxPages: 10,
    incremental: false,
  }),
  resolveTargetCategories: () => ['tv'],
  validateNeodbTmdbCredentials: () => ({ ok: true, problems: [] }),
}));

vi.mock('../../src/utils', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/utils')>();
  return {
    ...actual,
    upsertReviewEntry: (...args: unknown[]) => upsertReviewEntry(...args),
  };
});

vi.mock('../../src/sync-report', () => ({
  printPathSummary: () => {},
}));

const { default: runNeodbToTmdb } = await import('../../src/paths/neodb-to-tmdb');

function mark(item: Record<string, unknown> = {}): unknown {
  return {
    shelf_type: 'complete',
    rating_grade: 8,
    item: {
      id: '1',
      type: 'TV',
      uuid: 'u1',
      url: 'https://neodb.social/tv/u1',
      api_url: '/api/tv/u1',
      category: 'tv',
      display_title: '葬送的芙莉莲',
      title: '葬送的芙莉莲',
      brief: '',
      description: '',
      cover_image_url: '',
      rating: 0,
      rating_count: 0,
      external_resources: [{ url: 'https://bgm.tv/subject/400602' }],
      ...item,
    },
  };
}

function mapIndex(over: Partial<ExtMapRecord> = {}) {
  return buildExtMapIndex([
    {
      bgmId: 400602,
      name: '葬送のフリーレン',
      nameCn: '葬送的芙莉莲',
      date: '2023-09',
      tmdbId: 'tv/209867/season/1',
      ...over,
    },
  ]);
}

const frierenTarget = {
  mediaType: 'tv',
  id: 209867,
  title: '葬送的芙莉莲',
  year: 2023,
};

let dir = '';

beforeEach(() => {
  vi.clearAllMocks();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'neodb-ext-map-'));
  paths.yearCache = path.join(dir, 'years.json');
  paths.state = path.join(dir, 'state.json');
  upsertReviewEntry.mockReturnValue(true);
  fetchShelf.mockResolvedValue([]);
  findTmdbByImdbId.mockResolvedValue([]);
  getBangumiExtMap.mockResolvedValue(null);
  extractBangumiIdFromNeodb.mockImplementation(
    (item: { external_resources?: { url?: string }[] }) => {
      for (const resource of item.external_resources ?? []) {
        const match = resource.url?.match(/subject\/(\d+)/);
        if (match?.[1]) {
          return Number(match[1]);
        }
      }
      return null;
    },
  );
  getTmdbAccountStates.mockResolvedValue({
    status: 'found',
    value: { id: 1, favorite: false, watchlist: false, rated: false },
  });
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
  paths.yearCache = '';
  paths.state = '';
});

describe('⑤ BangumiExtLinker mapping level', () => {
  it('resolves through bgm_id → tmdb_id before fetching the year or searching', async () => {
    fetchShelf.mockResolvedValue([mark()]);
    getBangumiExtMap.mockResolvedValue(mapIndex());
    getTmdbById.mockResolvedValue(frierenTarget);

    const report = await runNeodbToTmdb(false);

    expect(getTmdbById).toHaveBeenCalledWith('tv', 209867);
    expect(getNeodbItemDetail).not.toHaveBeenCalled();
    expect(searchTmdb).not.toHaveBeenCalled();
    expect(report.written).toBe(1);
    expect(report.unresolved).toBe(0);
    expect(report.writtenItems).toHaveLength(1);
    expect(report.writtenItems[0]).toMatchObject({
      title: '葬送的芙莉莲',
      sourceUrl: 'https://neodb.social/tv/u1',
      targetUrl: 'https://www.themoviedb.org/tv/209867',
      category: 'tv',
    });
    expect(upsertReviewEntry).not.toHaveBeenCalled();
  });

  it('falls through to the existing title search when the map is disabled or has no record', async () => {
    fetchShelf.mockResolvedValue([mark()]);
    getNeodbItemDetail.mockResolvedValue({ uuid: 'u1', year: 2023 });
    searchTmdb.mockResolvedValue([]);

    const report = await runNeodbToTmdb(false);

    expect(getBangumiExtMap).toHaveBeenCalledTimes(1);
    expect(getTmdbById).not.toHaveBeenCalled();
    expect(searchTmdb).toHaveBeenCalledWith('tv', '葬送的芙莉莲', 2023);
    expect(report.unresolved).toBe(1);
  });

  it('skips a cross-type mapping and falls through', async () => {
    fetchShelf.mockResolvedValue([mark()]);
    getBangumiExtMap.mockResolvedValue(mapIndex({ tmdbId: 'movie/209867' }));
    getNeodbItemDetail.mockResolvedValue({ uuid: 'u1', year: 2023 });
    searchTmdb.mockResolvedValue([]);

    const report = await runNeodbToTmdb(false);

    expect(getTmdbById).not.toHaveBeenCalled();
    expect(searchTmdb).toHaveBeenCalledWith('tv', '葬送的芙莉莲', 2023);
    expect(report.unresolved).toBe(1);
  });

  it('rejects a mapped target whose year drifts beyond tolerance and falls through', async () => {
    fetchShelf.mockResolvedValue([mark()]);
    getBangumiExtMap.mockResolvedValue(mapIndex());
    getTmdbById.mockResolvedValue({ ...frierenTarget, year: 2000 });
    getNeodbItemDetail.mockResolvedValue({ uuid: 'u1', year: 2023 });
    searchTmdb.mockResolvedValue([]);

    const report = await runNeodbToTmdb(false);

    expect(getTmdbById).toHaveBeenCalledWith('tv', 209867);
    expect(searchTmdb).toHaveBeenCalledWith('tv', '葬送的芙莉莲', 2023);
    expect(report.unresolved).toBe(1);
  });

  it('rejects a mapped record whose titles do not match the NeoDB item', async () => {
    fetchShelf.mockResolvedValue([
      mark({ display_title: '完全不同的标题', title: '完全不同的标题' }),
    ]);
    getBangumiExtMap.mockResolvedValue(mapIndex());
    getTmdbById.mockResolvedValue(frierenTarget);
    getNeodbItemDetail.mockResolvedValue({ uuid: 'u1', year: 2023 });
    searchTmdb.mockResolvedValue([]);

    const report = await runNeodbToTmdb(false);

    expect(searchTmdb).toHaveBeenCalledWith('tv', '完全不同的标题', 2023);
    expect(report.unresolved).toBe(1);
  });

  it('falls through when the mapped TMDB target cannot be fetched', async () => {
    fetchShelf.mockResolvedValue([mark()]);
    getBangumiExtMap.mockResolvedValue(mapIndex());
    getTmdbById.mockResolvedValue(null);
    getNeodbItemDetail.mockResolvedValue({ uuid: 'u1', year: 2023 });
    searchTmdb.mockResolvedValue([]);

    const report = await runNeodbToTmdb(false);

    expect(getTmdbById).toHaveBeenCalledWith('tv', 209867);
    expect(searchTmdb).toHaveBeenCalledWith('tv', '葬送的芙莉莲', 2023);
    expect(report.unresolved).toBe(1);
  });

  it('keeps IMDb ahead of the mapping level', async () => {
    fetchShelf.mockResolvedValue([
      mark({
        external_resources: [
          { url: 'https://www.imdb.com/title/tt22248376/' },
          { url: 'https://bgm.tv/subject/400602' },
        ],
      }),
    ]);
    findTmdbByImdbId.mockResolvedValue([
      { mediaType: 'tv', id: 209867, title: '葬送的芙莉莲' },
    ]);

    const report = await runNeodbToTmdb(false);

    expect(findTmdbByImdbId).toHaveBeenCalledWith('tt22248376');
    expect(getBangumiExtMap).not.toHaveBeenCalled();
    expect(getTmdbById).not.toHaveBeenCalled();
    expect(searchTmdb).not.toHaveBeenCalled();
    expect(report.written).toBe(1);
  });
});
