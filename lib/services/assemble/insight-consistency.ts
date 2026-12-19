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

export interface ContradictionInsight {
  topic?: string;
  impact?: string;
}

export interface ContradictionSource {
  title?: string;
  summary?: string;
}

export interface InsightContradiction {
  contradicted: boolean;
  reasons: string[];
}

/** 弱化/淡化表述（来源称影响有限或无影响）。 */
const WEAK_RE = /影响有限|影响不大|无实质影响|无影响|冲击有限|扰动有限/;
/** 强量级词（来源本身具备显著量级）。 */
const STRONG_RE = /集体|全面|大幅|显著|普遍|密集|超\s*\d+|\d+\s*家|重仓|暴跌|大跌/;
/** 升级/承压表述（洞察把影响放大为上升、压力、风险等）。 */
const ESCALATE_RE = /上升|增加|提高|扩大|加剧|压力|敏感|需求|关注度|风险|承压|冲击/;

/**
 * 检查单条洞察与其来源是否「极性/量级矛盾」。
 *
 * 规则（确定性、可解释）：
 *  1. 洞察称「影响有限/无影响」但来源量级强（集体/全面/大幅/34家/超X…）→ 量级冲突；
 *  2. 来源称「影响有限/无影响」但洞察称「上升/增加/扩大/压力/风险…」→ 量级/归因冲突。
 * 无来源或无摘要 → 无从核对，不判矛盾（宁漏勿误）。
 */
export function checkInsightContradiction(
  insight: ContradictionInsight,
  sources: ContradictionSource[],
): InsightContradiction {
  const reasons: string[] = [];
  const srcText = (sources ?? [])
    .map((s) => `${s?.title ?? ""} ${s?.summary ?? ""}`.trim())
    .filter(Boolean)
    .join(" ");
  if (!srcText) return { contradicted: false, reasons };
  const insightText = `${insight.topic ?? ""} ${insight.impact ?? ""}`;

  if (WEAK_RE.test(insight.impact ?? "")) {
    const strong = srcText.match(STRONG_RE);
    if (strong) {
      reasons.push(`洞察称影响有限，但来源量级强（命中「${strong[0]}」）`);
    }
  }
  if (WEAK_RE.test(srcText)) {
    const esc = insightText.match(ESCALATE_RE);
    if (esc) {
      reasons.push(`来源称影响有限，洞察却表述为「${esc[0]}」`);
    }
  }
  return { contradicted: reasons.length > 0, reasons };
}

/** 从报告计算洞察审计（来源是否 ∈ sections + 矛盾检查）。 */
export function auditInsights(
  report: DailyReport,
  opts: { consistency?: boolean } = {},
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
      if (itemByUrl.has(s.url)) sourcesInSections += 1;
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
