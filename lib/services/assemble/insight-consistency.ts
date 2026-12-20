/**
 * D5 洞察-来源一致性（纯函数，零 LLM）。
 *
 * 依据：`docs/plan-2026-12-19-judge-layer-remediation.md` §D5；口径卡 C9。
 * 实测样例（12-18 冠军洞察）：
 *  - 洞察 topic「银行板块集体回调」impact「…资产配置沟通需求上升，权益类产品的波动解释压力增加」；
 *  - 来源摘要「银行板块集体回调、34家银行股下跌，属市场状态变化，对零售客户资产配置沟通影响有限」。
 *  → 来源称「影响有限」，洞察却放大为「需求上升/压力增加」：量级/归因冲突。
 *
 * 处置（拍板：先观察，不丢条）：只 warn 日志 + 给洞察打 `watch` 标；
 * 连续一周无误报后再考虑丢弃。检查结果同时合成 `report.insightFunnel.audit` 落盘。
 */

import type { DailyReport, InsightAudit, InsightAuditItem, ReportInsight } from "../../contracts/report";
import { checkInsightContradiction, type ContradictionSource } from "../classify/insight-consistency";

// 纯判定已下沉至 classify（层 0）：enrich 生成洞察时也要调用，避免 enrich(2) → assemble(4) 反向依赖。
// 这里原样 re-export，保持既有调用方/单测的 import 路径不变。
export { checkInsightContradiction } from "../classify/insight-consistency";
export type { ContradictionInsight, ContradictionSource, InsightContradiction } from "../classify/insight-consistency";

/** 从报告计算洞察审计（来源是否 ∈ sections + 矛盾检查）。 */
export function auditInsights(
  report: DailyReport,
  opts: {
    consistency?: boolean;
    /**
     * 额外可追溯来源 URL（商机库存补位 2026-12-20）：遗珠洞察来源 ∈ 近 3 日终稿，
     * 不在当日 sections。传入近 2 日终稿 URL 并集后，遗珠来源按「可回溯」计，
     * 避免观察期审计把它们误报为越界。
     */
    traceableUrls?: ReadonlySet<string>;
  } = {},
): InsightAudit {
  const consistency = opts.consistency !== false;
  const itemByUrl = new Map<string, { title_cn?: string; summary?: string }>();
  for (const list of Object.values(report.sections ?? {})) {
    for (const it of list ?? []) {
      if (it.url) itemByUrl.set(it.url, { title_cn: it.title_cn, summary: it.summary });
    }
  }
  const insights: ReportInsight[] = report.insights ?? [];
  let sourcesTotal = 0;
  let sourcesInSections = 0;
  let outOfSections = 0;
  let grounded = 0;
  const items: InsightAuditItem[] = [];

  for (const ins of insights) {
    const sources = ins.sources ?? [];
    sourcesTotal += sources.length;
    let out = 0;
    for (const s of sources) {
      if (itemByUrl.has(s.url) || opts.traceableUrls?.has(s.url)) sourcesInSections += 1;
      else out += 1;
    }
    if (sources.length > 0 && out === 0) grounded += 1;
    if (out > 0) outOfSections += 1;

    if (consistency) {
      const srcLikes: ContradictionSource[] = sources.map((s) => {
        const hit = itemByUrl.get(s.url);
        return {
          title: hit?.title_cn || s.title || "",
          summary: hit?.summary || "",
        };
      });
      const c = checkInsightContradiction(ins, srcLikes);
      const reasons = [...new Set([...(ins.watch ?? []), ...c.reasons])];
      if (reasons.length > 0) items.push({ topic: ins.topic, reasons });
    }
  }
  return {
    total: insights.length,
    sourcesTotal,
    sourcesInSections,
    grounded,
    outOfSections,
    contradicted: items.length,
    items,
  };
}

/**
 * 把洞察审计并入 `report.insightFunnel.audit`（保留既有漏斗计数）。
 * 无既有 funnel 时按当前洞察数建一个基础漏斗（candidates=played=insights.length）。
 */
export function attachInsightAudit(report: DailyReport, audit: InsightAudit): DailyReport {
  const prev = report.insightFunnel;
  const base = prev ?? {
    candidates: report.insights.length,
    played: report.insights.length,
    skippedByMemory: 0,
    dualCandidates: 0,
    sameAsMustRead: 0,
    target: report.insights.length,
  };
  return { ...report, insightFunnel: { ...base, audit } };
}
