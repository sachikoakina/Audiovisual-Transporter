/**
 * BangumiExtLinker mapping loader — cache, download, fallback and per-process memoisation.
 * BangumiExtLinker 映射加载器 —— 缓存、下载、降级与进程内 memoize。
 *
 * Pull-on-demand with a TTL cache: the upstream `anime_map.json` is only fetched when a path
 * actually has a candidate to look up, and a missing/stale/failed download never throws — the
 * caller simply receives `null` and falls back to its existing matching.
 * 按需拉取 + TTL 缓存：只有当链路确实有候选需要查询时才请求上游 `anime_map.json`；
 * 缓存缺失、过期或下载失败绝不抛出 —— 调用方拿到 `null` 后直接回退到既有匹配流程。
 */
import fs from 'node:fs';
import got from 'got';
import { consola } from 'consola';
import { bangumiExtMapConfig } from '../sync-config';
import { writeJsonAtomic } from '../utils';
import {
  buildExtMapIndex,
  parseExtMapPayload,
  type ExtMapIndex,
  type ExtMapRecord,
} from '../rules/bangumi-ext-map';

const REQUEST_TIMEOUT_MS = 30_000;

let cached: Promise<ExtMapIndex | null> | null = null;

/** Clear the per-process memoised map (tests). / 清空进程内缓存的映射（供测试使用）。 */
export function resetBangumiExtMapCache(): void {
  cached = null;
}

/**
 * The shared mapping index, or `null` when disabled/unavailable for this run.
 * 共享映射索引；关闭或本轮不可用时返回 `null`。
 */
export async function getBangumiExtMap(): Promise<ExtMapIndex | null> {
  if (!bangumiExtMapConfig.enabled) {
    return null;
  }
  cached ??= loadBangumiExtMap();
  return cached;
}

type CacheRead = { records: ExtMapRecord[]; fresh: boolean };

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function readExtMapCache(file: string, ttlHours: number): CacheRead | null {
  if (!file) {
    return null;
  }
  let mtimeMs: number;
  let raw: string;
  try {
    mtimeMs = fs.statSync(file).mtimeMs;
    raw = fs.readFileSync(file, 'utf8');
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    if (code !== 'ENOENT') {
      consola.warn(
        `Bangumi ext-map: could not read cache ${file}: ${errorMessage(error)}`,
      );
    }
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    consola.warn(
      `Bangumi ext-map: cache ${file} is not valid JSON (${errorMessage(error)}); ignoring.`,
    );
    return null;
  }
  const records = parseExtMapPayload(parsed);
  if (!records) {
    consola.warn(`Bangumi ext-map: cache ${file} has an unexpected shape; ignoring.`);
    return null;
  }
  const ageMs = Date.now() - mtimeMs;
  return { records, fresh: ageMs <= ttlHours * 3_600_000 };
}

async function loadBangumiExtMap(): Promise<ExtMapIndex | null> {
  const { url, file, ttlHours } = bangumiExtMapConfig;
  const cache = readExtMapCache(file, ttlHours);
  if (cache?.fresh) {
    return buildExtMapIndex(cache.records);
  }

  const stale = cache?.records ?? null;
  try {
    const payload = await got(url, {
      timeout: { request: REQUEST_TIMEOUT_MS },
      retry: { limit: 2 },
    }).json<unknown>();
    const records = parseExtMapPayload(payload);
    if (!records) {
      consola.warn(
        `Bangumi ext-map: payload from ${url} has an unexpected shape; ignoring.`,
      );
      if (stale) {
        consola.warn('Bangumi ext-map: using stale cache for this run.');
        return buildExtMapIndex(stale);
      }
      return null;
    }

    const index = buildExtMapIndex(records);
    try {
      writeJsonAtomic(file, payload);
    } catch (error) {
      // Losing the cache only costs one download next run, so it never fails this one.
      // 写缓存失败只影响下一轮多下载一次，绝不影响本轮。
      consola.warn(
        `Bangumi ext-map: could not save cache ${file}: ${errorMessage(error)}`,
      );
    }
    consola.info(
      `Bangumi ext-map loaded: ${index.recordCount} records, douban=${index.byDoubanId.size}` +
        (index.ambiguousDoubanIds > 0
          ? ` (ambiguous=${index.ambiguousDoubanIds})`
          : ''),
    );
    return index;
  } catch (error) {
    if (stale) {
      consola.warn(
        `Bangumi ext-map: download failed (${errorMessage(error)}); using stale cache for this run.`,
      );
      return buildExtMapIndex(stale);
    }
    consola.warn(
      `Bangumi ext-map: download failed (${errorMessage(error)}); mapping disabled for this run.`,
    );
    return null;
  }
}
