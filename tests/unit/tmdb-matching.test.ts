import { describe, expect, it } from 'vitest';
import { pickExactTmdbMatch } from '../../src/rules/tmdb-matching';
import type { TmdbSearchResult } from '../../src/types';

function result(over: Partial<TmdbSearchResult>): TmdbSearchResult {
  return {
    id: 1,
    media_type: 'movie',
    title: 'Same Title',
    release_date: '2020-01-01',
    ...over,
  } as TmdbSearchResult;
}

describe('pickExactTmdbMatch', () => {
  it('returns the only exact title/year match', () => {
    expect(pickExactTmdbMatch([result({ id: 7 })], 'Same Title', 2020)).toMatchObject({
      id: 7,
    });
  });

  it('normalizes internal whitespace', () => {
    expect(
      pickExactTmdbMatch([result({ title: 'Same  Title' })], 'Same Title', 2020),
    ).toMatchObject({ id: 1 });
  });

  it('returns null when multiple exact title/year matches are equally plausible', () => {
    expect(
      pickExactTmdbMatch([result({ id: 1 }), result({ id: 2 })], 'Same Title', 2020),
    ).toBeNull();
  });

  it('still rejects a year outside tolerance', () => {
    expect(
      pickExactTmdbMatch([result({ release_date: '2022-01-01' })], 'Same Title', 2020),
    ).toBeNull();
  });
});
