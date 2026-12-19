/**
 * D4/D5 跨日重复门禁（纯函数，零 LLM）。
 *
 * 依据：`docs/plan-2026-12-19-judge-layer-remediation.md` §D4、§D5；口径卡 C8/C9。
 * 实测残留（12-17 非 IPO 跨日重复 3 条）：
 *  - `4382698` 贵州农信「1+9」（12-16 已在 biz_insight）；
 *  - `4382680` 房企发债（12-16 已在 policy_market）；
 *  - `finance.eastmoney…202612163956213920` 习近平会晤（12-16 已在 policy_market）。
 * IPO 跨日重复属 7 天滚动窗口的正常形态：**只打「续报」标、不删**（D5 同口径复用本模块）。
 *
 * 判定：非 IPO 条目 URL 或归一化标题在近 3 日 history.sections 出现过 →
 *  - `CROSS_DAY_ACTION=mark`（默认）：保留并强制打 `delta.state="followup"`（「续报」标）；
 *  - `CROSS_DAY_ACTION=drop`：从 sections 移除（并剔除指向它的 must_read 引用）；
 *  - `CROSS_DAY_ACTION=off`：不处理。
 * IPO 板块：动作恒为 mark（保留），不复用 drop。
 */

import type { DailyReport, ReportItem, ReportSectionKey } from "../../contracts/report";

export type CrossDayAction = "off" | "mark" | "drop";

/** 近 N 日历史（由调用方从 `history/<date>/<date>.json` 载入；缺省不读盘）。 */
export interface CrossDayHistoryDay {
  date: string;
  sections: Partial<Record<ReportSectionKey, Array<Pick<ReportItem, "url" | "title_cn" | "title_orig">>>>;
}

export interface CrossDayMatch {
  section: ReportSectionKey;
  url: string;
  title: string;
  matchedDate: string;
  matchedSection: ReportSectionKey;
  by: "url" | "title";
  action: "mark" | "drop";
}

export interface CrossDayGateOptions {
  /** 非 IPO 板块动作；默认 mark。 */
  action?: CrossDayAction;
  /** IPO 板块是否打续报标（IPO_LAYER 开关联动；默认 true）。 */
  ipoMark?: boolean;
  /** 记录被拦/被标条目（由调用方写 ctx.log / console）。 */
  onMatch?: (m: CrossDayMatch) => void;
}

/** 标题归一化：仅保留字母/数字（含汉字），小写；用于跨日同题判定。 */
export function normalizeCrossDayTitle(s: string): string {
  return (s ?? "").replace(/[^\p{L}\p{N}]+/gu, "").toLowerCase();
}

/** 给条目强制打「续报」增量标（保留已有 issueNo/confidence）。 */
export function markFollowup(item: ReportItem): ReportItem {
  return {
    ...item,
    delta: {
      ...(item.delta ?? {}),
      state: "followup",
      confidence: item.delta?.confidence ?? "high",
    },
  };
}

/**
 * 对报告执行跨日重复检查。返回新报告（不 mutate 入参）。
 * history 应为「今天之前」的历史（调用方按日期倒序取最近 ≤3 日，不含今日）。
 */
export function applyCrossDayGate(
  report: DailyReport,
  history: CrossDayHistoryDay[],
  opts: CrossDayGateOptions = {},
): { report: DailyReport; matches: CrossDayMatch[] } {
  const action: CrossDayAction = opts.action ?? "mark";
  const ipoMark = opts.ipoMark !== false;
  if (action === "off" && !ipoMark) return { report, matches: [] };

  // 历史指纹表：url → {date, section}；归一化标题 → {date, section}
  const histByUrl = new Map<string, { date: string; section: ReportSectionKey }>();
  const histByTitle = new Map<string, { date: string; section: ReportSectionKey }>();
  for (const day of history) {
    for (const sec of Object.keys(day.sections ?? {}) as ReportSectionKey[]) {
      for (const it of day.sections[sec] ?? []) {
        if (it.url && !histByUrl.has(it.url)) histByUrl.set(it.url, { date: day.date, section: sec });
        const nt = normalizeCrossDayTitle(it.title_cn || it.title_orig || "");
        // 过短标题（如「每」）不参与标题匹配，避免误伤
        if (nt.length >= 8 && !histByTitle.has(nt)) histByTitle.set(nt, { date: day.date, section: sec });
      }
    }
  }
  if (histByUrl.size === 0 && histByTitle.size === 0) return { report, matches: [] };

  const matches: CrossDayMatch[] = [];
  const droppedUrls = new Set<string>();
  const sections: DailyReport["sections"] = { ...report.sections };

  for (const sec of Object.keys(sections) as ReportSectionKey[]) {
    const list = sections[sec] ?? [];
    if (list.length === 0) continue;
    const isIpo = sec === "ipo";
    const effectiveAction: CrossDayAction = isIpo
      ? ipoMark
        ? "mark"
        : "off"
      : action;
    if (effectiveAction === "off") continue;

    const kept: ReportItem[] = [];
    for (const it of list) {
      const hitUrl = it.url ? histByUrl.get(it.url) : undefined;
      const nt = normalizeCrossDayTitle(it.title_cn || it.title_orig || "");
      const hitTitle = !hitUrl && nt.length >= 8 ? histByTitle.get(nt) : undefined;
      const hit = hitUrl ?? hitTitle;
      if (!hit) {
        kept.push(it);
        continue;
      }
      const m: CrossDayMatch = {
        section: sec,
        url: it.url,
        title: (it.title_cn || it.title_orig || "").trim(),
        matchedDate: hit.date,
        matchedSection: hit.section,
        by: hitUrl ? "url" : "title",
        action: effectiveAction === "drop" ? "drop" : "mark",
      };
      matches.push(m);
      opts.onMatch?.(m);
      if (effectiveAction === "drop") {
        droppedUrls.add(it.url);
      } else {
        kept.push(markFollowup(it));
      }
    }
    sections[sec] = kept;
  }

  if (matches.length === 0) return { report, matches: [] };

  let next: DailyReport = { ...report, sections };
  // drop 后清理指向被删 URL 的必读引用，避免悬空引用（must_read 引用完整性）
  if (droppedUrls.size > 0) {
    next = {
      ...next,
      must_read: (next.must_read ?? []).filter((m) => !m.url || !droppedUrls.has(m.url)),
    };
  }
  return { report: next, matches };
}
