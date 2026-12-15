/**
 * One UA for every Douban request.
 * 所有豆瓣请求共用的 UA。
 *
 * The value lives in `sync-config.ts` (read after `dotenv.config()`), so `.env` values are in
 * place before this module is evaluated. The historical variable name stays
 * `DOUBAN_RSS_USER_AGENT` and this re-export keeps existing imports unchanged.
 * 取值放在 `sync-config.ts`（在 `dotenv.config()` 之后读取），确保 `.env` 在本模块求值前已加载。
 * 变量名沿用既有 `DOUBAN_RSS_USER_AGENT`，此处 re-export 保持现有导入不变。
 */
import { doubanConfig } from '../sync-config';

export const DOUBAN_USER_AGENT = doubanConfig.userAgent;
