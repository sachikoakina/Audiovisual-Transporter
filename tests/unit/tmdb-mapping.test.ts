import { describe, expect, it } from 'vitest';
import { collectTitles } from '../../src/rules/tmdb-mapping';
import type { NeodbItem } from '../../src/types';

function item(over: Partial<NeodbItem>): NeodbItem {
  return {
    id: 'id',
    type: 'TVSeason',
    uuid: 'uuid',
    url: '/tv/season/uuid',
    api_url: '/api/tv/season/uuid',
    category: 'tv',
    parent_uuid: null,
    title: 'The black troop',
    display_title: 'The black troop',
    description: '',
    cover_image_url: '',
    rating: 0,
    rating_count: 0,
    external_resources: [],
    ...over,
  } as NeodbItem;
}

describe('collectTitles', () => {
  it('adds a clean candidate when the display title carries a language marker', () => {
    const titles = collectTitles(item({ display_title: 'The black troop(英)' }));

    expect(titles).toContain('The black troop(英)');
    expect(titles).toContain('The black troop');
  });

  it('cleans bracketed language markers too', () => {
    const titles = collectTitles(item({ display_title: 'The black troop【日】' }));

    expect(titles).toContain('The black troop');
  });

  it('keeps unrelated parentheses untouched', () => {
    const titles = collectTitles(
      item({
        title: 'Detective Conan (Special)',
        display_title: 'Detective Conan (Special)',
      }),
    );

    expect(titles).toEqual(['Detective Conan (Special)']);
  });
});
