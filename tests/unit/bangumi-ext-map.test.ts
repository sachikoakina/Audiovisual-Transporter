import { describe, expect, it } from 'vitest';
import {
  buildExtMapIndex,
  evaluateExtMapBangumiCandidate,
  extractDoubanIdFromUrl,
  parseExtMapPayload,
  parseTmdbRef,
  verifyExtMapTmdbRecord,
  type ExtMapRecord,
} from '../../src/rules/bangumi-ext-map';
import type { BangumiSubject } from '../../src/clients/bangumi';
import type { TmdbTarget } from '../../src/types';

function record(over: Partial<ExtMapRecord> = {}): ExtMapRecord {
  return {
    bgmId: 400602,
    name: '葬送のフリーレン',
    nameCn: '葬送的芙莉莲',
    date: '2023-09',
    ...over,
  };
}

function subject(over: Partial<BangumiSubject> = {}): BangumiSubject {
  return {
    id: 400602,
    type: 2,
    name: '葬送のフリーレン',
    name_cn: '葬送的芙莉莲',
    date: '2023-09-29',
    ...over,
  };
}

describe('parseTmdbRef', () => {
  it('parses movie and tv paths, keeping season/episode as metadata', () => {
    expect(parseTmdbRef('movie/123')).toEqual({ mediaType: 'movie', id: 123 });
    expect(parseTmdbRef('tv/456')).toEqual({ mediaType: 'tv', id: 456 });
    expect(parseTmdbRef('tv/456/season/2')).toEqual({
      mediaType: 'tv',
      id: 456,
      season: 2,
    });
    expect(parseTmdbRef('tv/456/season/2/episode/1')).toEqual({
      mediaType: 'tv',
      id: 456,
      season: 2,
      episode: 1,
    });
  });

  it('rejects unsupported or malformed values', () => {
    expect(parseTmdbRef(undefined)).toBeNull();
    expect(parseTmdbRef('')).toBeNull();
    expect(parseTmdbRef('tv')).toBeNull();
    expect(parseTmdbRef('tv/abc')).toBeNull();
    expect(parseTmdbRef('tv/0')).toBeNull();
    expect(parseTmdbRef('movie/1/season/2')).toBeNull();
    expect(parseTmdbRef('person/1')).toBeNull();
    expect(parseTmdbRef('tv/123/season/1/extra')).toBeNull();
  });
});

describe('parseExtMapPayload', () => {
  it('keeps valid records and normalises id fields', () => {
    const parsed = parseExtMapPayload([
      {
        name: '葬送のフリーレン',
        name_cn: '葬送的芙莉莲',
        date: '2023-09',
        bgm_id: '400602',
        douban_id: '36093351',
        tmdb_id: 'tv/209867/season/1',
      },
    ]);

    expect(parsed).toEqual([
      {
        bgmId: 400602,
        name: '葬送のフリーレン',
        nameCn: '葬送的芙莉莲',
        date: '2023-09',
        doubanId: '36093351',
        tmdbId: 'tv/209867/season/1',
      },
    ]);
  });

  it('skips malformed records and returns null for non-arrays or empty results', () => {
    expect(parseExtMapPayload({})).toBeNull();
    expect(parseExtMapPayload([])).toBeNull();
    expect(
      parseExtMapPayload([
        null,
        { name: 'no id' },
        { bgm_id: 'abc', name: 'bad id' },
        { bgm_id: '1' },
      ]),
    ).toBeNull();
    expect(
      parseExtMapPayload([
        { name: 'no id' },
        { bgm_id: 8, name: 'コードギアス 反逆のルルーシュR2' },
      ]),
    ).toEqual([{ bgmId: 8, name: 'コードギアス 反逆のルルーシュR2' }]);
  });
});

describe('buildExtMapIndex', () => {
  it('builds both indexes and drops ambiguous Douban ids', () => {
    const index = buildExtMapIndex([
      record({ bgmId: 1, doubanId: '100' }),
      record({ bgmId: 2, doubanId: '200' }),
      record({ bgmId: 3, doubanId: '200' }),
      record({ bgmId: 4 }),
    ]);

    expect(index.recordCount).toBe(4);
    expect(index.byBgmId.get(1)?.doubanId).toBe('100');
    expect(index.byDoubanId.get('100')).toBe(1);
    expect(index.byDoubanId.has('200')).toBe(false);
    expect(index.ambiguousDoubanIds).toBe(1);
  });

  it('keeps a Douban id when the same Bangumi subject repeats it', () => {
    const index = buildExtMapIndex([
      record({ bgmId: 1, doubanId: '100' }),
      record({ bgmId: 1, doubanId: '100' }),
    ]);

    expect(index.byDoubanId.get('100')).toBe(1);
    expect(index.ambiguousDoubanIds).toBe(0);
  });
});

describe('extractDoubanIdFromUrl', () => {
  it('extracts ids from supported Douban URLs', () => {
    expect(extractDoubanIdFromUrl('https://movie.douban.com/subject/36093351/')).toBe(
      '36093351',
    );
    expect(extractDoubanIdFromUrl('https://book.douban.com/subject/1234567/')).toBe(
      '1234567',
    );
    expect(extractDoubanIdFromUrl('https://music.douban.com/subject/42/')).toBe('42');
    expect(extractDoubanIdFromUrl('https://www.douban.com/game/99/')).toBe('99');
    expect(extractDoubanIdFromUrl('https://www.douban.com/location/drama/777/')).toBe(
      '777',
    );
  });

  it('returns null for unrelated or malformed URLs', () => {
    expect(extractDoubanIdFromUrl(undefined)).toBeNull();
    expect(extractDoubanIdFromUrl('')).toBeNull();
    expect(extractDoubanIdFromUrl('https://example.com/subject/1/')).toBeNull();
    expect(extractDoubanIdFromUrl('https://movie.douban.com/subject/abc/')).toBeNull();
  });
});

describe('verifyExtMapTmdbRecord', () => {
  const target: TmdbTarget = {
    mediaType: 'tv',
    id: 209867,
    title: '葬送的芙莉莲',
    year: 2023,
  };

  it('accepts a record whose titles overlap the item and whose year matches the target', () => {
    expect(
      verifyExtMapTmdbRecord({
        record: record({ tmdbId: 'tv/209867/season/1' }),
        target,
        itemTitles: ['葬送的芙莉莲'],
        tolerance: 1,
      }),
    ).toEqual({ ok: true });
  });

  it('normalises case and whitespace when comparing titles', () => {
    expect(
      verifyExtMapTmdbRecord({
        record: record({ name: 'The  Matrix', nameCn: undefined, date: '1999-03' }),
        target: { mediaType: 'movie', id: 603, title: '黑客帝国', year: 1999 },
        itemTitles: ['the matrix'],
        tolerance: 1,
      }),
    ).toEqual({ ok: true });
  });

  it('rejects a title mismatch', () => {
    expect(
      verifyExtMapTmdbRecord({
        record: record(),
        target,
        itemTitles: ['另一部作品'],
        tolerance: 1,
      }),
    ).toEqual({ ok: false, reason: 'title-mismatch' });
  });

  it('rejects missing years on either side', () => {
    expect(
      verifyExtMapTmdbRecord({
        record: record({ date: undefined }),
        target,
        itemTitles: ['葬送的芙莉莲'],
        tolerance: 1,
      }),
    ).toEqual({ ok: false, reason: 'year-missing' });
    expect(
      verifyExtMapTmdbRecord({
        record: record(),
        target: { ...target, year: undefined },
        itemTitles: ['葬送的芙莉莲'],
        tolerance: 1,
      }),
    ).toEqual({ ok: false, reason: 'year-missing' });
  });

  it('rejects a year drift beyond tolerance and accepts one within tolerance', () => {
    expect(
      verifyExtMapTmdbRecord({
        record: record(),
        target: { ...target, year: 2021 },
        itemTitles: ['葬送的芙莉莲'],
        tolerance: 1,
      }),
    ).toEqual({ ok: false, reason: 'year-drift' });
    expect(
      verifyExtMapTmdbRecord({
        record: record(),
        target: { ...target, year: 2024 },
        itemTitles: ['葬送的芙莉莲'],
        tolerance: 1,
      }),
    ).toEqual({ ok: true });
  });
});

describe('evaluateExtMapBangumiCandidate', () => {
  const allowedTypes = [2, 6] as const;

  it('accepts on title evidence alone when the expected year is unknown', () => {
    expect(
      evaluateExtMapBangumiCandidate({
        record: record(),
        subject: subject(),
        itemTitles: ['葬送的芙莉莲'],
        expectedYear: null,
        tolerance: 1,
        allowedTypes,
      }),
    ).toEqual({ ok: true });
  });

  it('accepts an alias title when both years are known and within tolerance', () => {
    expect(
      evaluateExtMapBangumiCandidate({
        record: record(),
        subject: subject(),
        itemTitles: ['Frieren'],
        expectedYear: 2023,
        tolerance: 1,
        allowedTypes,
      }),
    ).toEqual({ ok: true });
  });

  it('rejects a year drift beyond tolerance', () => {
    expect(
      evaluateExtMapBangumiCandidate({
        record: record(),
        subject: subject(),
        itemTitles: ['葬送的芙莉莲'],
        expectedYear: 2019,
        tolerance: 1,
        allowedTypes,
      }),
    ).toEqual({ ok: false, reason: 'year-drift' });
  });

  it('rejects a subject type outside the category allowlist', () => {
    expect(
      evaluateExtMapBangumiCandidate({
        record: record(),
        subject: subject({ type: 6 }),
        itemTitles: ['葬送的芙莉莲'],
        expectedYear: null,
        tolerance: 1,
        allowedTypes: [1],
      }),
    ).toEqual({ ok: false, reason: 'type-not-allowed' });
  });

  it('rejects when there is neither title overlap nor a known year pair', () => {
    expect(
      evaluateExtMapBangumiCandidate({
        record: record(),
        subject: subject(),
        itemTitles: ['完全不同的标题'],
        expectedYear: null,
        tolerance: 1,
        allowedTypes,
      }),
    ).toEqual({ ok: false, reason: 'no-evidence' });
    expect(
      evaluateExtMapBangumiCandidate({
        record: record(),
        subject: subject({ date: undefined }),
        itemTitles: ['完全不同的标题'],
        expectedYear: 2023,
        tolerance: 1,
        allowedTypes,
      }),
    ).toEqual({ ok: false, reason: 'no-evidence' });
  });
});
