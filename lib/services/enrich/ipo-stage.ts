/**
 * D5 IPO 状态分层（纯函数，零 LLM）。
 *
 * 依据：`docs/plan-2026-12-19-judge-layer-remediation.md` §D5；口径卡 C9。
 * 实测残留：4 期夹具 `sections.ipo` 全部 importance=2（无分层）、无状态标签，
 * 读者无法从版面分辨「注册生效（最接近上市）」与「辅导备案（例行）」。
 *
 * 口径：
 *  - 审核状态由标题 + 摘要确定性抽取（状态词表见 `normalizeIpoStatus`）；
 *  - importance 建议：注册生效 / 上市 / 过会 → 3（**每日 ≤1 条**）；提交注册 / 问询中 /
 *    招股 / 申购 → 2；辅导验收 / 辅导工作完成 / 辅导备案 / 已受理 / 其他 → 1；
 *  - 每条加 `tags: ["状态:<xx>"]`（词表封闭，validator `isAllowedTag` 放行 `状态:` 前缀）；
 *  - `sections.ipo` 按 importance 分层排序（层内按状态优先级 → 日期倒序 → 原顺序）。
 */

import type { ReportItem } from "../../contracts/report";

/** 归一化审核状态。 */
export type IpoStatus =
  | "上市"
  | "注册生效"
  | "过会"
  | "提交注册"
  | "问询中"
  | "招股"
  | "申购"
  | "辅导验收"
  | "辅导工作完成"
  | "辅导备案"
  | "已受理"
  | "其他";

/** 状态进度优先级（越小越接近上市，用于分层排序/每日 imp=3 遴选）。 */
export const IPO_STATUS_PRIORITY: Record<IpoStatus, number> = {
  上市: 0,
  注册生效: 1,
  过会: 2,
  提交注册: 3,
  问询中: 4,
  招股: 5,
  申购: 6,
  辅导验收: 7,
  辅导工作完成: 8,
  辅导备案: 9,
  已受理: 10,
  其他: 11,
};

/** 每日 importance=3 的 IPO 条数上限（与 R5「每板块 ≤1 条 imp=3」同口径）。 */
export const IPO_IMP3_DAILY_CAP = 1;

/** 状态 → importance 建议。 */
export function ipoImportanceOf(status: IpoStatus): 1 | 2 | 3 {
  if (status === "注册生效" || status === "上市" || status === "过会") return 3;
  if (status === "提交注册" || status === "问询中" || status === "招股" || status === "申购") return 2;
  return 1;
}

/** 任意状态文案 → 归一化状态（未命中 → 其他）。 */
export function normalizeIpoStatus(raw: string): IpoStatus {
  const s = (raw ?? "").trim();
  if (!s) return "其他";
  // 注意顺序：先判「上市委/过会」，再判「上市」，避免「上市委会议通过」误归上市
  if (/上市委.*通过|过会|审议通过/.test(s)) return "过会";
  if (/注册生效|同意注册|注册批文/.test(s)) return "注册生效";
  if (/已上市|上市交易|挂牌上市|正式上市|上市首日|新股上市/.test(s)) return "上市";
  if (/(?:IPO\s*)?上市(?!委)/.test(s) && !/拟上市|上市地|拟于/.test(s)) return "上市";
  if (/提交注册/.test(s)) return "提交注册";
  if (/问询|已问询/.test(s)) return "问询中";
  if (/申购/.test(s)) return "申购";
  if (/招股/.test(s)) return "招股";
  if (/辅导验收/.test(s)) return "辅导验收";
  if (/辅导工作完成/.test(s)) return "辅导工作完成";
  if (/辅导备案|辅导登记/.test(s)) return "辅导备案";
  if (/已受理|受理/.test(s)) return "已受理";
  return "其他";
}

/**
 * 从条目标题 + 摘要抽取审核状态：
 *  ① 优先读摘要中的「状态: xxx」（官方源/东财字段）；
 *  ② 再读标题括号提示（如「(辅导备案)」「(辅导验收)」）与「：IPO问询中」；
 *  ③ 都未命中 → 其他。
 */
export function ipoStatusOf(item: {
  title_cn?: string;
  title_orig?: string;
  summary?: string;
}): IpoStatus {
  const title = item.title_cn || item.title_orig || "";
  const summary = item.summary || "";
  // ① 摘要「状态: xxx」
  const m = summary.match(/状态[:：]\s*([^\s｜|，,。;；]+)/);
  if (m) {
    const st = normalizeIpoStatus(m[1]);
    if (st !== "其他") return st;
  }
  // ② 标题括号内状态词
  for (const mm of title.matchAll(/[（(]([^（）()]{2,12})[)）]/g)) {
    const st = normalizeIpoStatus(mm[1]);
    if (st !== "其他") return st;
  }
  // ③ 标题整体（如「云洲智能：IPO问询中」「柳鑫股份：IPO过会」）
  const cleaned = title.replace(/[（(][^（）()]*[)）]/g, " ");
  const st = normalizeIpoStatus(cleaned);
  if (st !== "其他") return st;
  // ④ 摘要全文兜底（可能只在字段中提了状态词）
  return normalizeIpoStatus(summary);
}

/** MM/DD → 可比数值（越新越大）。 */
function dateValueOf(it: ReportItem): number {
  const m = (it.date ?? "").match(/^(\d{2})\/(\d{2})$/);
  return m ? Number(m[1]) * 100 + Number(m[2]) : 0;
}

/**
 * 对 sections.ipo 条目应用状态分层（纯函数，不 mutate 入参）：
 *  - 每条重算状态、importance（imp=3 每日最多 1 条）；
 *  - tags 追加 `状态:<xx>`（保留「粤」等既有标签，先清旧状态标签保证幂等）；
 *  - 按 importance 分层排序，层内按状态优先级 → 日期倒序 → 原顺序；并重赋 rank 1..n。
 */
export function applyIpoLayer(items: ReportItem[]): ReportItem[] {
  if (!items || items.length === 0) return items ?? [];
  const rows = items.map((it, idx) => {
    const status = ipoStatusOf(it);
    const base = ipoImportanceOf(status);
    return { it, idx, status, base };
  });

  // imp=3 每日 ≤1：只在 base===3 中选「状态最靠前 → 日期最新 → 原顺序最前」的 1 条
  const eligible = rows
    .filter((r) => r.base === 3)
    .sort(
      (a, b) =>
        IPO_STATUS_PRIORITY[a.status] - IPO_STATUS_PRIORITY[b.status] ||
        dateValueOf(b.it) - dateValueOf(a.it) ||
        a.idx - b.idx,
    );
  const topIdx = new Set(eligible.slice(0, IPO_IMP3_DAILY_CAP).map((r) => r.idx));

  const leveled = rows.map((r) => {
    const importance: 1 | 2 | 3 = r.base === 3 ? (topIdx.has(r.idx) ? 3 : 2) : r.base;
    const baseTags = (r.it.tags ?? []).filter((t) => !t.startsWith("状态:"));
    const tags = r.status === "其他" ? baseTags : [...baseTags, `状态:${r.status}`];
    return { ...r, importance, item: { ...r.it, importance, tags } as ReportItem };
  });

  leveled.sort(
    (a, b) =>
      b.importance - a.importance ||
      IPO_STATUS_PRIORITY[a.status] - IPO_STATUS_PRIORITY[b.status] ||
      dateValueOf(b.item) - dateValueOf(a.item) ||
      a.idx - b.idx,
  );
  return leveled.map((r, i) => ({ ...r.item, rank: i + 1 }));
}
