/**
 * Bangumi year parsing — one shared rule for clients, paths and review verification.
 * Bangumi 年份解析 —— 客户端、链路与复核共用的唯一规则。
 *
 * Priority: `air_year` → `air_date` → `date`. `air_year` is already a year, while the other two
 * are date spellings; keeping this order in one place stops different paths from dating the same
 * subject differently.
 * 优先级：`air_year` → `air_date` → `date`。`air_year` 本身就是年份，另外两个是日期写法；
 * 把顺序收在一处，避免不同链路对同一条目得出不同年份。
 */
import type { BangumiSubject } from '../clients/bangumi';

/** Parse a year out of `air_year` (number/string) or a `YYYY-MM-DD` / `YYYY` date string. / 从 `air_year` 或日期字符串中解析四位年份。 */
export function parseBangumiYear(raw: unknown): number | null {
  if (typeof raw === 'number') {
    return Number.isInteger(raw) && raw > 0 ? raw : null;
  }
  if (typeof raw !== 'string') {
    return null;
  }
  const match = raw.trim().match(/^(\d{4})/);
  return match ? Number(match[1]) : null;
}

/**
 * The release year a Bangumi subject can be dated by, or `null` when it carries none.
 * 用来给 Bangumi 条目定年的年份；没有则返回 `null`。
 */
export function bangumiSubjectYear(subject: BangumiSubject): number | null {
  return (
    parseBangumiYear(subject.air_year) ??
    parseBangumiYear(subject.air_date) ??
    parseBangumiYear(subject.date)
  );
}
