/**
 * 「值得一扫」的**单一选择真源**（2026-12-20）。
 *
 * 页面（`render/decision-view.ts`）与口播（`voice/decision-briefing.ts`）**共同调用**，
 * 保证「听到的标题 = 页面上值得一扫的标题」（口播四铁律的「顺序对齐 / 段粒度=卡片粒度」）。
 *
 * 规则（2026-12-20 去重改版）：
 *   1. 候选 = 当日正文 sections 里的条目（按板块顺序），必须有 url、importance ≥ 2；
 *   2. 排除所有已在上方模块出现过的 URL：经营重点 / 今日必读 / 商机洞察来源 / 风险 /
 *      管理层关注 / 年度重点命中成员；
 *   3. 按 importance 降序（稳定排序），取前 `limit` 条（默认 8）。
 *
 * ⛔ 不在这层做展示改写（30 字截断归页面、口播压句归口播）—— 本层只决定「选哪几条、什么顺序」。
 */
import type { DailyReport, ReportInsight, ReportItem, ReportSectionKey } from "../../contracts/report";
import { selectOpportunities } from "./opportunity-selection";

// 2026-12-20：IPO 只属于 IPO 板块（展示/播报都在那里），值得一扫不收 IPO 条目
const SECTION_KEYS: ReportSectionKey[] = ["gz_local", "biz_insight", "policy_market", "tech"];

/** 页面展示上限（8 条）。 */
export const GLANCE_LIMIT = 8;

export interface GlanceSelectionOptions {
  limit?: number;
  /**
   * 页面侧对 insight.sources 做了回填（无 url 时按标题匹配正文补齐）。
   * 口播侧没有这一步 —— 与 `selectOpportunities` 同口径，参数原样下传。
   */
  resolveSources?: (ins: ReportInsight) => ReportInsight["sources"];
}

/**
 * 选出本期「值得一扫」条目（页面与口播共用）。
 * @returns 已排除上方模块 URL、按 importance 降序排列的条目（≤ limit）
 */
export function selectGlanceItems(
  report: DailyReport,
  opts: GlanceSelectionOptions = {},
): ReportItem[] {
  const limit = opts.limit ?? GLANCE_LIMIT;
  const allItems: ReportItem[] = [];
  for (const k of SECTION_KEYS) for (const it of report.sections?.[k] ?? []) allItems.push(it);

  const excluded = new Set<string>();
  for (const p of report.brief?.priorities ?? []) if (p.url) excluded.add(p.url);
  for (const m of report.must_read ?? []) if (m.url) excluded.add(m.url);
  for (const o of selectOpportunities(report, { resolveSources: opts.resolveSources })) {
    for (const s of o.sources ?? []) if (s?.url) excluded.add(s.url);
  }
  if (report.risk) {
    if (report.risk.url) excluded.add(report.risk.url);
    for (const s of report.risk.sources ?? []) if (s?.url) excluded.add(s.url);
  }
  for (const a of report.attention ?? []) for (const u of a.source_urls ?? []) excluded.add(u);
  // 年度重点命中成员（与页面 focusRows 同口径：annual 且 high>0，每个重点取前 8 条）
  const focusTargets = (report.focus?.items ?? []).filter((f) => f.layer === "annual" && f.high > 0);
  for (const f of focusTargets) {
    const members = allItems
      .filter((it) => (it.focus_hits ?? []).some((h) => h.id === f.id))
      .slice(0, 8);
    for (const m of members) if (m.url) excluded.add(m.url);
  }

  return allItems
    .filter((it) => Boolean(it.url) && !excluded.has(it.url!) && (it.importance ?? 0) >= 2)
    .sort((a, b) => (b.importance ?? 0) - (a.importance ?? 0))
    .slice(0, limit);
}
