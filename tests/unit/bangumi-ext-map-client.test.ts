import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  enabled: true,
  url: 'https://example.test/anime_map.json',
  file: '',
  ttlHours: 168,
}));
const gotMock = vi.fn();

vi.mock('../../src/sync-config', () => ({ bangumiExtMapConfig: state }));
vi.mock('got', () => ({
  default: (...args: unknown[]) => gotMock(...args),
}));

const { getBangumiExtMap, resetBangumiExtMapCache } =
  await import('../../src/clients/bangumi-ext-map');

const newPayload = [
  {
    name: '葬送のフリーレン',
    name_cn: '葬送的芙莉莲',
    date: '2023-09',
    bgm_id: '400602',
    douban_id: '36093351',
    tmdb_id: 'tv/209867/season/1',
  },
];

const oldPayload = [
  {
    name: '旧记录',
    bgm_id: '1',
    douban_id: '100',
  },
];

let dir = '';

function cacheFile(): string {
  return path.join(dir, 'anime_map.json');
}

function respondWith(value: unknown): void {
  gotMock.mockReturnValue({ json: async () => value });
}

function makeStale(file: string): void {
  const old = new Date(Date.now() - 10 * 24 * 3_600_000);
  fs.utimesSync(file, old, old);
}

beforeEach(() => {
  vi.clearAllMocks();
  resetBangumiExtMapCache();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ext-map-'));
  state.enabled = true;
  state.url = 'https://example.test/anime_map.json';
  state.file = cacheFile();
  state.ttlHours = 168;
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
  resetBangumiExtMapCache();
});

describe('BangumiExtLinker loader', () => {
  it('returns null without any download when disabled', async () => {
    state.enabled = false;

    await expect(getBangumiExtMap()).resolves.toBeNull();
    expect(gotMock).not.toHaveBeenCalled();
  });

  it('uses a fresh cache without touching the network', async () => {
    fs.writeFileSync(cacheFile(), JSON.stringify(newPayload));

    const index = await getBangumiExtMap();

    expect(gotMock).not.toHaveBeenCalled();
    expect(index?.byDoubanId.get('36093351')).toBe(400602);
    expect(index?.byBgmId.get(400602)?.tmdbId).toBe('tv/209867/season/1');
  });

  it('downloads a fresh copy when the cache is stale and overwrites the cache', async () => {
    fs.writeFileSync(cacheFile(), JSON.stringify(oldPayload));
    makeStale(cacheFile());
    respondWith(newPayload);

    const index = await getBangumiExtMap();

    expect(gotMock).toHaveBeenCalledTimes(1);
    expect(index?.byDoubanId.get('36093351')).toBe(400602);
    expect(index?.byDoubanId.has('100')).toBe(false);
    const saved = JSON.parse(fs.readFileSync(cacheFile(), 'utf8'));
    expect(saved).toEqual(newPayload);
  });

  it('falls back to a stale cache when the download fails', async () => {
    fs.writeFileSync(cacheFile(), JSON.stringify(oldPayload));
    makeStale(cacheFile());
    gotMock.mockReturnValue({
      json: async () => {
        throw new Error('network down');
      },
    });

    const index = await getBangumiExtMap();

    expect(index?.byDoubanId.get('100')).toBe(1);
    // The stale cache is not overwritten by a failed download.
    const saved = JSON.parse(fs.readFileSync(cacheFile(), 'utf8'));
    expect(saved).toEqual(oldPayload);
  });

  it('returns null without throwing when there is no cache and the download fails', async () => {
    gotMock.mockReturnValue({
      json: async () => {
        throw new Error('network down');
      },
    });

    await expect(getBangumiExtMap()).resolves.toBeNull();
  });

  it('ignores an invalid download and writes nothing', async () => {
    respondWith({ not: 'an array' });

    await expect(getBangumiExtMap()).resolves.toBeNull();
    expect(fs.existsSync(cacheFile())).toBe(false);
  });

  it('keeps using a stale cache when the downloaded payload is invalid', async () => {
    fs.writeFileSync(cacheFile(), JSON.stringify(oldPayload));
    makeStale(cacheFile());
    respondWith([{ name: 'missing id' }]);

    const index = await getBangumiExtMap();

    expect(index?.byDoubanId.get('100')).toBe(1);
    const saved = JSON.parse(fs.readFileSync(cacheFile(), 'utf8'));
    expect(saved).toEqual(oldPayload);
  });
});
