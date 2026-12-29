/**
 * 同事件判定单一真源（2026-12-29 方案 A′「不重事」口径）。
 *
 * 判定：URL 有交集，或扁平化标题互为子串（两边至少 6 字，避免短词误判）。
 * 供 `opportunity-selection`（页面/口播选择器）与 `judge-lint`/`judge-v2`（判断层校验）
 * 共用，避免各写一套导致口径漂移（2026-12-29 教训：bigram 相似度抓不住语义复述，
 * 字面不同但同一事件会被放行）。
 */

/** 标题扁平化：只保留字母/数字/汉字与百分号，去掉标点空白。 */
export function flatTitle(s: string): string {
  return (s ?? "").toLowerCase().replace(/[^\p{L}\p{N}%]+/gu, "");
}

/** 同一事件判定：URL 有交集，或标题互为子串（两边至少 6 字，避免短词误判）。 */
export function sameEvent(title: string, urls: string[], otherTitle: string, otherUrls: string[]): boolean {
  if (urls.some((u) => u && otherUrls.includes(u))) return true;
  const a = flatTitle(title);
  const b = flatTitle(otherTitle);
  if (a.length < 6 || b.length < 6) return false;
  return a === b || a.includes(b) || b.includes(a);
}
