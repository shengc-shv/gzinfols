/**
 * 微信通知导读的**单一组装真源**（2026-12-30 抽取）。
 *
 * 背景事故：12-30 微信通知与页面「数量和内容对不上」——页面商机洞察 5 条、简讯速览 2 条，
 * 通知只发了 3 条 / 1 条。原因是 notify-daily 自己再做了 `.slice(0, 3)` 与「与焦点同主题」过滤，
 * 而页面走的是 `selectOpportunities` / `selectGlanceItems`。
 *
 * 现口径：**通知各段 = 页面对应板块的完整列表**，选择/去重一律复用页面同一函数：
 *   · 今日焦点 = brief.priorities[].short（页面「今日经营重点」同源，≤4 条）
 *   · 商机洞察 = selectOpportunities(report, { limit: 5 })（页面/口播同源，完整列表）
 *   · 简讯速览 = selectGlanceItems(report)（页面同源，完整列表；标题按 2026-12-21 sc 截 30 字）
 *   · 其余 N 条 = 报告总条数 - 已展示去重条数（超出 2048 字节被收起时由 wecom 层回补）
 */
import type { DailyReport } from "../../contracts/report";
import { selectGlanceItems } from "../../services/assemble/glance";
import { selectOpportunities } from "../../services/assemble/opportunity-selection";
import { redchipBriefOf } from "./wecom";
import type { WecomAttentionItem } from "./wecom";

/** 简讯速览标题截断上限（2026-12-21 sc：原始标题截到 30 字，超出加省略号）。 */
export const GLANCE_TITLE_MAX = 30;

export interface ReportDigest {
  coreLine: string;
  attention: WecomAttentionItem[];
  redchipLine: string;
  focusLines: string[];
  glanceLines: string[];
  insightLines: string[];
  remainingCount: number;
  /** 股市复盘（优先报告 JSON：页面读的就是它；store 被覆盖时仍不丢行情段）。 */
  stockRecap: unknown;
}

export function emptyReportDigest(): ReportDigest {
  return {
    coreLine: "",
    attention: [],
    redchipLine: "",
    focusLines: [],
    glanceLines: [],
    insightLines: [],
    remainingCount: 0,
    stockRecap: null,
  };
}

export function buildReportDigest(
  r: DailyReport & { redchipPanel?: Parameters<typeof redchipBriefOf>[0] },
  dateStr: string,
): ReportDigest {
  const attention = (Array.isArray(r.attention) ? r.attention : [])
    .filter((a) => (a?.topic ?? "").trim().length > 0)
    .slice(0, 3);
  const focusLines = (r.brief?.priorities ?? [])
    .map((p) => (p.short ?? "").replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .slice(0, 4);
  const glanceLines = selectGlanceItems(r)
    .map((it) => String(it.title_cn ?? "").replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .map((t) => (t.length > GLANCE_TITLE_MAX ? `${t.slice(0, GLANCE_TITLE_MAX)}…` : t));
  const insightLines = selectOpportunities(r, { limit: 5 })
    .map((i) => String(i.topic ?? "").replace(/\s+/g, " ").trim())
    .filter(Boolean);
  const allCount =
    (r.must_read?.length ?? 0) +
    (r.brief?.priorities?.length ?? 0) +
    (r.insights?.length ?? 0) +
    Object.values(r.sections ?? {}).reduce<number>(
      (n, arr) => n + (Array.isArray(arr) ? arr.length : 0),
      0,
    );
  const shown = new Set([...focusLines, ...glanceLines, ...insightLines]).size;
  return {
    coreLine: (r.brief?.core_judgment ?? "").trim(),
    attention,
    // 报告日从 store 顶层取（北京时间），⛔ 不用系统时钟 —— 快照/变更的「今天」判定要可复现
    redchipLine: redchipBriefOf({ ...(r.redchipPanel ?? {}), today: dateStr }),
    focusLines,
    glanceLines,
    insightLines,
    remainingCount: Math.max(0, allCount - shown),
    stockRecap: r.stock_recap ?? null,
  };
}
