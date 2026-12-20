/**
 * 商机洞察的**单一选择真源**（2026-12-03 sc 原则：口播主体必须与页面一致）。
 *
 * 🔴 背景事故：口播与页面各自实现「商机筛选 + 去重 + 上限」，口径漂移 ——
 *    12-03 报告 6 条 insights：口播剔除与经营重点同事件的「大额存单门槛降至十万」
 *    后取到第 6 条「村镇银行改革收官」；页面不去重取前 5 条 → 听众听到第 6 条、
 *    读者却看不到；页面显示的第 4 条口播又没念。用户会迷茫。
 *
 * 本函数被 `voice/decision-briefing.ts` 与 `render/decision-view.ts` **共同调用**，
 * 保证「听到的 = 看到的」（口播四铁律的「顺序对齐 / 段粒度=卡片粒度」落地）。
 *
 * 规则（与旧口播实现一致，页面原先缺的去重在此补齐）：
 *   1. 按报告顺序遍历 insights，先剔除与 priorities 同事件者（URL 交集 or 标题包含）；
 *   2. 结果之间也互相去重（同一事件只保留先出现的）；
 *   3. 取前 `limit` 条（默认 5）；缺失/空数组返回空，不造数。
 *
 * ⛔ 不在这层做体裁改写（clip/basis/impact 拼接归口播，卡片归渲染）——
 *    本层只决定「选哪几条、什么顺序」。
 */
import type { DailyReport, ReportInsight } from "../../contracts/report";
import { ipoSectionUrls } from "./ipo-isolation";

/** 标题扁平化：只保留字母/数字/汉字与百分号，去掉标点空白。 */
function flatTitle(s: string): string {
  return (s ?? "").toLowerCase().replace(/[^\p{L}\p{N}%]+/gu, "");
}

/** 同一事件判定：URL 有交集，或标题互为子串（两边至少 6 字，避免短词误判）。 */
function sameEvent(title: string, urls: string[], otherTitle: string, otherUrls: string[]): boolean {
  if (urls.some((u) => u && otherUrls.includes(u))) return true;
  const a = flatTitle(title);
  const b = flatTitle(otherTitle);
  if (a.length < 6 || b.length < 6) return false;
  return a === b || a.includes(b) || b.includes(a);
}

export interface OpportunitySelectionOptions {
  /** 上限，默认 5（2026-12-03 sc：3 → 5）。 */
  limit?: number;
  /**
   * 页面侧对 sources 做了回填（insight 无 url 时从正文按标题匹配补齐）。
   * 口播侧没有这一步 —— 为保证两边同口径，统一在此做回填。
   */
  resolveSources?: (ins: ReportInsight) => ReportInsight["sources"];
}

/**
 * 选出本期商机洞察（口播与页面共用）。
 * @returns 已去重、已回填来源、按报告原序排列的商机列表（≤ limit）
 */
export function selectOpportunities(
  report: DailyReport,
  opts: OpportunitySelectionOptions = {},
): ReportInsight[] {
  const limit = opts.limit ?? 5;
  const ipoUrls = ipoSectionUrls(report);
  const priorities = report.brief?.priorities ?? [];
  const seen = priorities.map((p) => ({
    title: p.title,
    urls: p.url ? [p.url] : [],
  }));
  const out: ReportInsight[] = [];

  for (const raw of report.insights ?? []) {
    if (out.length >= limit) break;
    const ins: ReportInsight = opts.resolveSources
      ? { ...raw, sources: opts.resolveSources(raw) }
      : raw;
    const urls = (ins.sources ?? []).map((s) => s?.url ?? "").filter(Boolean);
    if (!ins.topic?.trim()) continue;
    // IPO 只属于 IPO 板块：引用 IPO 来源的商机不进商机洞察（页面/口播共用此选择器）
    if (urls.some((u) => ipoUrls.has(u))) continue;
    if (seen.some((s) => sameEvent(ins.topic, urls, s.title, s.urls))) continue;
    seen.push({ title: ins.topic, urls });
    out.push(ins);
  }
  return out;
}
