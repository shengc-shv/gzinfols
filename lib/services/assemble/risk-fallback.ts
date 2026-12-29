/**
 * 风险兜底（2026-12-29 方案 C）。
 *
 * 问题：12-29 页面显示「今日暂无重大风险预警」，但当日终稿有「22家银行收1800万罚单」
 * 这类明显风险素材；近 8 天里 4 天 risk 为空（12-23/24/26/27/29），风险栏半空转。
 * 根因：risk 只由旧 exec LLM 产出且允许 null，judge-v2 不产出也不兜底。
 *
 * 口径（宁缺毋滥，只兜底不造谣）：
 *  - 只在 `report.risk` 为空时启用；
 *  - 只取当日终稿 importance ≥ 3、标题命中风险词的条目（罚单/处罚/漏洞/攻击/被查/外泄…）；
 *  - 与 must_read / insights 同事件的条目跳过（沿用 B7 边界互斥，避免同一事双写）；
 *  - 兜底 risk 的 `source` 固定 "T2"：只补风险栏，不触发 `promoteCriticalRisk` 置顶。
 */
import type { DailyReport, ReportItem, RiskItem } from "../../contracts/report";
import { sameEvent } from "./event-same";

const RISK_TITLE_RE =
  /罚单|处罚|罚款|违规|被查|立案|审查调查|双开|漏洞|攻击|外泄|泄密|暴雷|违约|风险提示|警示|整改|监管谈话|窗口指导|涉诈|代理维权|黑灰产|投诉/;

function pickFromSections(report: DailyReport): ReportItem | undefined {
  // 只排除 must_read / insights（原 B7 边界互斥口径）；与 priorities 同事件是常态
  //（12-22/25 罚单、12-28 支付机构攻击都同时进过优先级与风险栏），不排除。
  const busy: Array<{ title: string; urls: string[] }> = [
    ...(report.must_read ?? []).map((m) => ({ title: m.title ?? "", urls: m.url ? [m.url] : [] })),
    ...(report.insights ?? []).map((i) => ({
      title: i.topic ?? "",
      urls: (i.sources ?? []).map((s) => s?.url ?? "").filter(Boolean),
    })),
  ];
  const pools = [...(report.sections?.policy_market ?? []), ...(report.sections?.biz_insight ?? [])];
  const cands = pools
    .filter((it) => !!it && (it.importance ?? 0) >= 3 && !!it.url)
    .filter((it) => RISK_TITLE_RE.test(`${it.title_cn ?? ""} ${it.title_orig ?? ""}`))
    .filter((it) => !busy.some((b) => sameEvent(it.title_cn ?? "", [it.url as string], b.title, b.urls)));
  // 重要性降序（同分保持终稿顺序）
  return cands
    .map((it, i) => ({ it, i }))
    .sort((a, b) => (b.it.importance ?? 0) - (a.it.importance ?? 0) || a.i - b.i)[0]?.it;
}

/** 返回兜底 risk（空 = 无需/无可兜底）。纯函数，不 mutate 入参。 */
export function fallbackRiskOf(report: DailyReport): RiskItem | undefined {
  if (report.risk?.topic) return undefined;
  const pick = pickFromSections(report);
  if (!pick?.url) return undefined;
  const topic = (pick.title_cn || pick.title_orig || "").trim();
  const summary = (pick.summary ?? "").trim();
  if (!topic) return undefined;
  return {
    topic,
    evidence: summary.length > 80 ? `${summary.slice(0, 80)}。`.replace(/。。$/u, "。") : summary || topic,
    impact: "属监管处罚/合规风险类事项，可能影响相关条线的合规评价与客户信任。",
    url: pick.url,
    source: "T2",
    sources: [{ title: topic, url: pick.url }],
  };
}
