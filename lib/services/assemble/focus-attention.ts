/**
 * 重点专题提级管理层关注（2026-12-20 · D6）。
 *
 * 口径（用户拍板）：
 *  - 触发：仅「年度 / 季度重点 + S 级 + M3 标题关键词精准命中」（temporary、非 S、M2、M1 不提级）；
 *  - 排序：年度优先于季度，再按 grade、importance、原板块序、URL 稳定排序；每日最多 3 条；
 *  - 提级条目置顶，原 LLM 管理关注顺延，管理层关注总上限仍为 3；
 *  - LLM 优先：命中条目进管理关注候选池由 LLM 优先覆盖；LLM 未覆盖（或异常）时本模块规则兜底；
 *  - 规则条确定性生成：零 LLM、零 IO、零时钟，全部字段可回溯到条目与命中理由，不编造。
 */
import type { DailyReport, ReportAttention, ReportFocusHit, ReportItem } from "../../contracts/report";
import { BUSINESS_DOMAINS, DOMAIN_IDS } from "../vocab/business-domains";

/** 每日最多提级 / 管理层关注最多展示条数（与 attention 上限一致）。 */
export const MAX_FOCUS_PROMOTIONS = 3;

/** 待提级的重点命中条目（同一条目可命中多个重点，按优先级合并）。 */
export interface FocusPromotionTarget {
  url: string;
  title: string;
  /** 条目事实（summary；缺省标题），供规则条 supporting_facts/rationale 用。 */
  fact: string;
  /** 条目经营领域（合法 id，已过滤）。 */
  domains: string[];
  section: string;
  importance: number;
  /** 原板块顺序（同日重跑确定性排序用）。 */
  order: number;
  hits: ReportFocusHit[];
}

const LAYER_RANK: Record<string, number> = { annual: 0, quarterly: 1 };
const LAYER_LABEL: Record<string, string> = { annual: "年度", quarterly: "季度" };
const GRADE_RANK: Record<string, number> = { S: 0, A: 1, B: 2 };

/** 触发提级的命中：年度/季度 + S 级 + M3 标题关键词精准命中。 */
export function isPromotableHit(h: ReportFocusHit | undefined | null): boolean {
  return (
    !!h &&
    (h.layer === "annual" || h.layer === "quarterly") &&
    h.grade === "S" &&
    h.level === "M3"
  );
}

function legalDomainsOf(item: ReportItem): string[] {
  const list = [item.primary_domain, ...(item.related_domains ?? [])].filter(
    (d): d is string => !!d && DOMAIN_IDS.includes(d),
  );
  return [...new Set(list)];
}

function hitOrder(a: ReportFocusHit, b: ReportFocusHit): number {
  return (
    (LAYER_RANK[a.layer] ?? 9) - (LAYER_RANK[b.layer] ?? 9) ||
    (GRADE_RANK[a.grade] ?? 9) - (GRADE_RANK[b.grade] ?? 9) ||
    a.name.localeCompare(b.name)
  );
}

/** 扫描当日 sections，取可提级条目并按优先级排序（最多 max 条）。 */
export function focusPromotionTargets(
  report: DailyReport,
  max = MAX_FOCUS_PROMOTIONS,
): FocusPromotionTarget[] {
  const sections = (report.sections ?? {}) as unknown as Record<string, ReportItem[] | undefined>;
  const out: FocusPromotionTarget[] = [];
  let order = 0;
  for (const [section, list] of Object.entries(sections)) {
    for (const it of list ?? []) {
      const seq = order++;
      if (!it?.url) continue;
      const title = (it.title_cn ?? "").trim();
      if (!title) continue;
      const hits = (it.focus_hits ?? []).filter(isPromotableHit).sort(hitOrder);
      if (!hits.length) continue;
      let domains = legalDomainsOf(it);
      if (!domains.length) {
        // 条目领域缺省时退回重点配置的关联领域（仍须是合法领域 id）
        const fromFocus = hits
          .flatMap((h) => report.focus?.items?.find((f) => f.id === h.id)?.domains ?? [])
          .filter((d) => DOMAIN_IDS.includes(d));
        domains = [...new Set(fromFocus)];
      }
      if (!domains.length) continue;
      out.push({
        url: it.url,
        title,
        fact: (it.summary ?? "").trim() || title,
        domains,
        section,
        importance: it.importance ?? 2,
        order: seq,
        hits,
      });
    }
  }
  out.sort(
    (a, b) =>
      (LAYER_RANK[a.hits[0].layer] ?? 9) - (LAYER_RANK[b.hits[0].layer] ?? 9) ||
      (GRADE_RANK[a.hits[0].grade] ?? 9) - (GRADE_RANK[b.hits[0].grade] ?? 9) ||
      b.importance - a.importance ||
      a.order - b.order ||
      a.url.localeCompare(b.url),
  );
  return out.slice(0, Math.max(0, max));
}

function clipText(s: string, n: number): string {
  const t = (s ?? "").replace(/\s+/g, " ").trim();
  if (t.length <= n) return t;
  const cut = t.slice(0, n - 1);
  const b = Math.max(cut.lastIndexOf("，"), cut.lastIndexOf("、"), cut.lastIndexOf("；"), cut.lastIndexOf("："));
  const head = b >= Math.floor((n - 1) * 0.5) ? cut.slice(0, b) : cut;
  return `${head.replace(/[，、；：]$/, "")}…`;
}

function domainShortNames(domains: readonly string[]): string {
  return domains
    .map((id) => BUSINESS_DOMAINS.find((d) => d.id === id)?.short ?? id)
    .filter(Boolean)
    .join("、");
}

/** 规则兜底条：用命中理由 + 条目标题/事实拼装，审慎措辞、可回溯。 */
export function fallbackAttentionFor(target: FocusPromotionTarget, index = 0): ReportAttention {
  const hit = target.hits[0];
  const names = [...new Set(target.hits.map((h) => h.name))];
  const layer = LAYER_LABEL[hit.layer] ?? "";
  const shortTitle = clipText(target.title, 28);
  const topic = clipText(`重点专题·${names.join("、")}：${shortTitle}`, 46);
  const rationale = `${hit.reason}；条目事实：${clipText(target.fact, 80)}`;
  const significance =
    `该条属于${layer}经营重点「${names.join("、")}」的精准命中（${hit.reason}），` +
    `对${domainShortNames(target.domains)}方向的经营信号值得进一步关注，建议结合重点方向留意后续变化。`;
  return {
    id: `att-focus-${index + 1}`,
    topic,
    rationale,
    significance,
    domains: target.domains,
    source_urls: [target.url],
    supporting_facts: [target.fact],
    confidence: "high",
    promoted_focus: names,
  };
}

/**
 * 合并 LLM 管理关注与重点专题提级：
 *  - LLM 引用（source_urls 命中）的提级目标视为已覆盖，条目置顶并标 promoted_focus；
 *  - 未覆盖的提级目标由规则条补位（置顶段，按目标优先级）；
 *  - 其余 LLM 条目顺延；整体截断到 max（默认 3）。
 */
export function mergeFocusAttention(
  report: DailyReport,
  llmItems: readonly ReportAttention[],
  max = MAX_FOCUS_PROMOTIONS,
): ReportAttention[] {
  const targets = focusPromotionTargets(report, max);
  if (!targets.length) return llmItems.slice(0, max);
  const covers = (a: ReportAttention, t: FocusPromotionTarget): boolean =>
    (a.source_urls ?? []).includes(t.url);

  // LLM 条覆盖到的重点名（附加到 promoted_focus，页面据此打「重点专题命中」标）
  const namesByLlm = new Map<number, string[]>();
  llmItems.forEach((a, i) => {
    for (const t of targets) {
      if (!covers(a, t)) continue;
      const arr = namesByLlm.get(i) ?? [];
      for (const h of t.hits) if (!arr.includes(h.name)) arr.push(h.name);
      namesByLlm.set(i, arr);
    }
  });
  const decorated = llmItems.map((a, i) => {
    const names = namesByLlm.get(i);
    return names?.length
      ? { ...a, promoted_focus: [...new Set([...(a.promoted_focus ?? []), ...names])] }
      : a;
  });

  const used = new Set<number>();
  const ordered: ReportAttention[] = [];
  for (let ti = 0; ti < targets.length; ti++) {
    const t = targets[ti];
    if (ordered.some((a) => covers(a, t))) continue; // 已被置顶的 LLM 合并条覆盖
    const idx = decorated.findIndex((a, i) => !used.has(i) && covers(a, t));
    if (idx >= 0) {
      used.add(idx);
      ordered.push(decorated[idx]);
    } else {
      ordered.push(fallbackAttentionFor(t, ti));
    }
  }
  decorated.forEach((a, i) => {
    if (!used.has(i)) ordered.push(a);
  });
  return ordered.slice(0, max);
}
