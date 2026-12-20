/**
 * IPO 线索隔离（2026-12-20 sc）：IPO 信息只属于 IPO 板块（展示 7 天、口播 2 天），
 * 不得进入经营重点 / 必读 / 商机洞察 / 管理层关注 / 风险 / 值得一扫 / 六大经营领域。
 *
 * 事故（12-20 实听/实看）：`sections.ipo` 里 12/15 注册生效的龙行天下被选进「今日经营重点」
 * 并口播；柳鑫/艾为进入商机洞察、云洲进入值得一扫、一批 IPO 条目录进六大经营领域。
 * 根因：判断层候选（cluster）未排除 IPO 板块、渲染层领域/值得一扫把 ipo 混在通用条目池里。
 *
 * 本模块只提供判定用的 URL 集（IPO 条目只来自 `sections.ipo`，URL 是唯一稳定标识）。
 */
import type { DailyReport } from "../../contracts/report";

/** 当日 IPO 板块全部条目 URL（含超 7 天沉淀在 sections 里的存档）。 */
export function ipoSectionUrls(report: Pick<DailyReport, "sections">): Set<string> {
  const out = new Set<string>();
  for (const it of report.sections?.ipo ?? []) if (it?.url) out.add(it.url);
  return out;
}

/** 是否 IPO 板块条目（用于把 IPO 从通用筛选/渲染池中剔除）。 */
export function isIpoUrl(url: string | undefined, ipoUrls: ReadonlySet<string>): boolean {
  return Boolean(url && ipoUrls.has(url));
}
