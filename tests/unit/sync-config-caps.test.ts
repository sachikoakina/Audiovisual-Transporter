/**
 * The two ⑤ caps: defaults and user overrides.
 * ⑤ 的两道上限：默认值与用户覆盖。
 *
 * `SYNC_NEODB_TMDB_MAX_ITEMS` is a shelf×category budget and `SYNC_NEODB_TMDB_MAX_PAGES` a per-combination page budget.
 * Both are read from Repository variables in CI, so the contract that matters is "user value wins,
 * absent/invalid falls back to the documented default".
 * `SYNC_NEODB_TMDB_MAX_ITEMS` 是书架×分类的条目预算，`SYNC_NEODB_TMDB_MAX_PAGES` 是每个组合的分页预算。CI 里两者都来自
 * Repository variables，因此真正要守的契约是「用户值优先，缺失/非法回落文档默认值」。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

const CAP_KEYS = ['SYNC_NEODB_TMDB_MAX_ITEMS', 'SYNC_NEODB_TMDB_MAX_PAGES'] as const;
const EXT_MAP_KEYS = [
  'SYNC_BANGUMI_EXT_MAP',
  'BANGUMI_EXT_MAP_URL',
  'BANGUMI_EXT_MAP_FILE',
  'BANGUMI_EXT_MAP_TTL_HOURS',
] as const;

async function loadConfig(env: Partial<Record<(typeof CAP_KEYS)[number], string>>) {
  for (const key of CAP_KEYS) {
    delete process.env[key];
  }
  Object.assign(process.env, env);
  vi.resetModules();
  return import('../../src/sync-config');
}

afterEach(() => {
  for (const key of [...CAP_KEYS, ...EXT_MAP_KEYS]) {
    delete process.env[key];
  }
});

describe('⑤ caps — defaults', () => {
  it('defaults to 50 items per shelf×category and 10 pages per combination', async () => {
    const config = await loadConfig({});

    expect(config.neodbTmdbConfig.maxItems).toBe(50);
    expect(config.neodbTmdbConfig.maxPages).toBe(10);
  });
});

describe('⑤ caps — user overrides', () => {
  it('lets Repository variables win over the defaults', async () => {
    const config = await loadConfig({
      SYNC_NEODB_TMDB_MAX_ITEMS: '5',
      SYNC_NEODB_TMDB_MAX_PAGES: '3',
    });

    expect(config.neodbTmdbConfig.maxItems).toBe(5);
    expect(config.neodbTmdbConfig.maxPages).toBe(3);
  });

  it('falls back to the defaults for empty, zero or non-numeric values', async () => {
    for (const value of ['', '0', 'abc', '-1']) {
      const config = await loadConfig({ SYNC_NEODB_TMDB_MAX_ITEMS: value });
      expect(config.neodbTmdbConfig.maxItems, value).toBe(50);
    }
    for (const value of ['', '0', 'abc', '-1']) {
      const config = await loadConfig({ SYNC_NEODB_TMDB_MAX_PAGES: value });
      expect(config.neodbTmdbConfig.maxPages, value).toBe(10);
    }
  });
});

describe('BangumiExtLinker map config', () => {
  it('is off by default with documented defaults', async () => {
    for (const key of EXT_MAP_KEYS) {
      delete process.env[key];
    }
    vi.resetModules();
    const config = await import('../../src/sync-config');

    expect(config.bangumiExtMapConfig.enabled).toBe(false);
    expect(config.bangumiExtMapConfig.url).toBe(
      'https://rhilip.github.io/BangumiExtLinker/data/anime_map.json',
    );
    expect(config.bangumiExtMapConfig.file).toBe('.cache/bangumi-ext-map.json');
    expect(config.bangumiExtMapConfig.ttlHours).toBe(168);
  });

  it('honours overrides and falls back to the default TTL for invalid values', async () => {
    process.env.SYNC_BANGUMI_EXT_MAP = '1';
    process.env.BANGUMI_EXT_MAP_URL = 'https://mirror.test/map.json';
    process.env.BANGUMI_EXT_MAP_FILE = '/tmp/ext-map.json';
    process.env.BANGUMI_EXT_MAP_TTL_HOURS = '0';
    vi.resetModules();
    const config = await import('../../src/sync-config');

    expect(config.bangumiExtMapConfig.enabled).toBe(true);
    expect(config.bangumiExtMapConfig.url).toBe('https://mirror.test/map.json');
    expect(config.bangumiExtMapConfig.file).toBe('/tmp/ext-map.json');
    expect(config.bangumiExtMapConfig.ttlHours).toBe(168);
  });
});
