import { beforeEach, describe, expect, it, vi } from 'vitest';

const fetchNeodbItemByUrl = vi.fn();
const resolveNeodbItemForBangumiUrlDetailed = vi.fn();
const searchTmdb = vi.fn();
const searchBangumiSubjects = vi.fn();
const exactBangumiCandidates = vi.fn();

vi.mock('../../src/clients/bangumi', () => ({
  exactBangumiCandidates: (...args: unknown[]) => exactBangumiCandidates(...args),
  searchBangumiSubjects: (...args: unknown[]) => searchBangumiSubjects(...args),
}));

vi.mock('../../src/clients/neodb-catalog', () => ({
  fetchNeodbItemByUrl: (...args: unknown[]) => fetchNeodbItemByUrl(...args),
  resolveNeodbItemForBangumiUrlDetailed: (...args: unknown[]) =>
    resolveNeodbItemForBangumiUrlDetailed(...args),
}));

vi.mock('../../src/clients/tmdb', () => ({
  searchTmdb: (...args: unknown[]) => searchTmdb(...args),
}));

vi.mock('../../src/sync-config', () => ({
  syncConfig: { yearTolerance: 1 },
}));

const { verifyCandidate } = await import('../../src/review/verify-candidate');

beforeEach(() => {
  vi.clearAllMocks();
});

describe('verifyCandidate — neodb→tmdb', () => {
  it('reads media type from category and resolves through exact title + year', async () => {
    fetchNeodbItemByUrl.mockResolvedValue({
      uuid: 'u1',
      category: 'tv',
      type: 'TV',
      title: '葬送的芙莉莲',
      display_title: '葬送的芙莉莲',
      year: 2023,
      external_resources: [],
    });
    searchTmdb.mockResolvedValue([
      { id: 209867, name: '葬送的芙莉莲', first_air_date: '2023-10-01' },
    ]);

    const result = await verifyCandidate({
      source: 'neodb→tmdb',
      key: 'neodb→tmdb::https://neodb.social/tv/u1',
      url: 'https://neodb.social/tv/u1',
      title: '葬送的芙莉莲',
    });

    expect(searchTmdb).toHaveBeenCalledWith('tv', '葬送的芙莉莲', 2023);
    expect(result).toMatchObject({
      status: 'resolved',
      targetId: '209867',
      matchedBy: 'exact-title',
    });
  });

  it('accepts a movie item whose type discriminator is capitalised', async () => {
    fetchNeodbItemByUrl.mockResolvedValue({
      uuid: 'm1',
      category: 'movie',
      type: 'Movie',
      title: 'The Matrix',
      display_title: 'The Matrix',
      year: 1999,
      external_resources: [],
    });
    searchTmdb.mockResolvedValue([
      { id: 603, title: 'The Matrix', release_date: '1999-03-31' },
    ]);

    const result = await verifyCandidate({
      source: 'neodb→tmdb',
      key: 'neodb→tmdb::https://neodb.social/movie/m1',
      url: 'https://neodb.social/movie/m1',
    });

    expect(searchTmdb).toHaveBeenCalledWith('movie', 'The Matrix', 1999);
    expect(result.status).toBe('resolved');
    expect(result.targetId).toBe('603');
  });

  it('reports still-unresolved when the item has no usable year', async () => {
    fetchNeodbItemByUrl.mockResolvedValue({
      uuid: 'u1',
      category: 'tv',
      type: 'TV',
      title: '葬送的芙莉莲',
      display_title: '葬送的芙莉莲',
      external_resources: [],
    });

    const result = await verifyCandidate({
      source: 'neodb→tmdb',
      key: 'neodb→tmdb::https://neodb.social/tv/u1',
      url: 'https://neodb.social/tv/u1',
    });

    expect(searchTmdb).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      status: 'still-unresolved',
      message: 'missing year',
    });
  });

  it('does not resolve when the year is outside tolerance', async () => {
    fetchNeodbItemByUrl.mockResolvedValue({
      uuid: 'u1',
      category: 'tv',
      type: 'TV',
      title: '葬送的芙莉莲',
      display_title: '葬送的芙莉莲',
      year: 2023,
      external_resources: [],
    });
    searchTmdb.mockResolvedValue([
      { id: 1, name: '葬送的芙莉莲', first_air_date: '2010-01-01' },
    ]);

    const result = await verifyCandidate({
      source: 'neodb→tmdb',
      key: 'neodb→tmdb::https://neodb.social/tv/u1',
      url: 'https://neodb.social/tv/u1',
    });

    expect(result.status).toBe('still-unresolved');
  });
});

describe('verifyCandidate — douban→bangumi / routing', () => {
  it('resolves a unique exact Bangumi title candidate', async () => {
    searchBangumiSubjects.mockResolvedValue([
      { id: 400602, type: 2, name: '葬送のフリーレン', name_cn: '葬送的芙莉莲' },
    ]);
    exactBangumiCandidates.mockReturnValue([
      { id: 400602, type: 2, name: '葬送のフリーレン', name_cn: '葬送的芙莉莲' },
    ]);

    const result = await verifyCandidate({
      source: 'douban→bangumi',
      key: 'douban→bangumi::https://movie.douban.com/subject/36093351/',
      url: 'https://movie.douban.com/subject/36093351/',
      title: '葬送的芙莉莲',
      category: 'movie',
    });

    expect(result).toMatchObject({ status: 'resolved', targetId: '400602' });
  });

  it('returns error for an unknown source', async () => {
    const result = await verifyCandidate({
      source: 'unknown',
      key: 'unknown::x',
    });

    expect(result.status).toBe('error');
    expect(result.message).toContain('unknown source');
  });
});
