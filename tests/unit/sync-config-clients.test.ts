import { afterEach, describe, expect, it, vi } from 'vitest';

const KEYS = [
  'DOUBAN_USER_AGENT',
  'DOUBAN_USER_ID',
  'BANGUMI_USER_AGENT',
  'SYNC_BANGUMI_NEODB_COLLECTION_LIMIT',
  'SYNC_BANGUMI_NEODB_FULL',
  'TEST_MERGE_PROFILE',
] as const;

afterEach(() => {
  for (const key of KEYS) {
    delete process.env[key];
  }
});

describe('client-level config centralised in sync-config', () => {
  it('exposes env overrides through config objects instead of module-level reads', async () => {
    process.env.DOUBAN_USER_AGENT = 'TestDoubanUA/1.0';
    process.env.DOUBAN_USER_ID = '12345';
    process.env.BANGUMI_USER_AGENT = 'TestBangumiUA/1.0';
    process.env.SYNC_BANGUMI_NEODB_COLLECTION_LIMIT = '999';
    process.env.SYNC_BANGUMI_NEODB_FULL = 'yes';
    vi.resetModules();

    const config = await import('../../src/sync-config');
    const { DOUBAN_USER_AGENT } = await import('../../src/clients/douban-user-agent');

    expect(config.doubanConfig.userAgent).toBe('TestDoubanUA/1.0');
    expect(config.doubanConfig.userId).toBe('12345');
    expect(DOUBAN_USER_AGENT).toBe('TestDoubanUA/1.0');
    expect(config.bangumiConfig.userAgent).toBe('TestBangumiUA/1.0');
    expect(config.bangumiConfig.collectionLimit).toBe(50);
    expect(config.syncConfig.bangumiNeodbFull).toBe(true);
  });

  it('falls back to the documented defaults when unset', async () => {
    for (const key of KEYS) {
      delete process.env[key];
    }
    vi.resetModules();

    const config = await import('../../src/sync-config');

    expect(config.bangumiConfig.collectionLimit).toBe(50);
    expect(config.doubanConfig.userAgent).toContain('Mozilla/5.0');
    expect(config.syncConfig.bangumiNeodbFull).toBe(false);
  });

  it('parses merge profiles through the shared helper with per-family defaults', async () => {
    process.env.TEST_MERGE_PROFILE = 'overwrite';
    vi.resetModules();
    const config = await import('../../src/sync-config');

    expect(config.parseMergeProfile('TEST_MERGE_PROFILE', 'neodb_prefer')).toBe(
      'overwrite',
    );
    expect(
      config.parseBangumiMergeProfile('TEST_MERGE_PROFILE', 'bangumi_prefer'),
    ).toBe('overwrite');

    process.env.TEST_MERGE_PROFILE = 'neodb_prefer';
    expect(config.parseMergeProfile('TEST_MERGE_PROFILE', 'overwrite')).toBe(
      'neodb_prefer',
    );
    expect(config.parseBangumiMergeProfile('TEST_MERGE_PROFILE', 'overwrite')).toBe(
      'overwrite',
    );
  });
});
