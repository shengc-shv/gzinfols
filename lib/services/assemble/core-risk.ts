/**
 * 核心判断 × 重大风险联动（2026-11-30 · 第三轮最小补丁）。
 *
 * 解决的问题：核心判断已经以某条风险为主线（如「今日主判断在风险侧：…」），
 * 但第一层只给结论、风险事实埋在第三层 → 结论与证据脱节。
 *
 * 边界（严格遵守，不改变任何既有风险口径）：
 *  - **确定性纯函数**，零 LLM；只产出「关联是否成立 + 依据」，不改 risk、不升等级、不排序。
 *  - 关联成立 = 核心判断文本与 risk.topic 有 ≥2 个实义 bigram 重合（URL 命中优先）。
 *    「风险 / 问题 / 事件」等泛词不参与，避免「核心判断提了一句风险」就误关联。
 *  - 纯续报（followup）照样可关联 —— 因为核心判断是作者主动点名的，
 *    但**不因此升级为极高风险**，也**不触发 promotedRisk 置顶**（那是另一条硬兜底）。
 *  - 若该风险已进经营重点（URL 或标题命中），返回 priorityIndex，渲染层只给引用不重复事实。
 *  - 证据不足（risk.topic 为空 / 核心判断为空）→ 返回 undefined，页面不出现摘要条。
 */
import type { DailyReport } from "../../contracts/report";
import { flatTitle } from "./brief";

/** 泛词：出现再多也不算「点名了这条风险」。 */
const GENERIC = new Set([
  "风险", "问题", "事件", "情况", "事项", "动向", "变化", "相关", "影响",
  "监管", "政策", "市场", "客户", "行业", "关注", "提示", "预警", "重大", "最新",
]);

/** 取中文/字母数字的相邻二字组；长度 < 2 的碎片不参与。 */
function bigrams(s: string): string[] {
  const t = (s ?? "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
  const out: string[] = [];
  for (let i = 0; i + 1 < t.length; i++) {
    const g = t.slice(i, i + 2);
    if (!GENERIC.has(g)) out.push(g);
  }
  return out;
}

/** 核心判断文本：brief 优先，历史报告回退 hero_line（与首屏 core 同源）。 */
export function coreTextOf(report: DailyReport): string {
  return (report.brief?.core_judgment ?? report.hero_line ?? "").trim();
}

/**
 * 判定核心判断是否在讲这条风险，并给出可追溯依据。
 * 命中阈值 2 个实义 bigram：足够排除「顺带提一句风险」，又不需要整句标题相等。
 */
export function linkCoreRisk(report: DailyReport): DailyReport["coreRiskLink"] {
  const risk = report.risk;
  if (!risk?.topic) return undefined;
  const core = coreTextOf(report);
  if (!core) return undefined;

  const riskTitle = flatTitle(risk.topic);
  const coreFlat = flatTitle(core);
  // 完整标题命中也算（短风险标题时 bigram 可能不足 2 个）
  const exact = riskTitle.length >= 4 && coreFlat.includes(riskTitle);
  const rgrams = bigrams(risk.topic);
  const coreSet = new Set(bigrams(core));
  const anchors = [...new Set(rgrams.filter((g) => coreSet.has(g)))];
  if (!exact && anchors.length < 2) return undefined;

  // 已进经营重点 → 只给引用，避免同一事件在页面里被讲两遍。
  const riskUrls = [risk.url ?? "", ...(risk.sources ?? []).map((s) => s?.url ?? "")].filter(Boolean);
  const priorities = report.brief?.priorities ?? [];
  let priorityIndex: number | undefined;
  for (let i = 0; i < priorities.length; i++) {
    const p = priorities[i];
    if (p.url && riskUrls.includes(p.url)) {
      priorityIndex = i + 1;
      break;
    }
    if (flatTitle(p.title).includes(riskTitle) || riskTitle.includes(flatTitle(p.title))) {
      priorityIndex = i + 1;
      break;
    }
  }

  return { anchors: anchors.slice(0, 6), ...(priorityIndex ? { priorityIndex } : {}) };
}
