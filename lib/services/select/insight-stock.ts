/**
 * 商机库存池「新鲜优先，遗珠补位」（2026-12-20 sc 拍板，观察两周：门槛 70）。
 *
 * ## 解决什么问题
 * 商机素材窗口只有「今天 + 昨天」（exec 池 / 执行摘要 2 天窗），而读者在页面底部
 * 分类清单里看到的 `report.sections` 每天都会变。典型场景：
 *   - 1 号有 10 条 80 分以上的好线索，只用了 3~5 条，剩下的随 2 号刷新从池里消失；
 *   - 2 号没什么大新闻，只有 60~70 分低质稿；3 号出报告时只能用 2 号+3 号凌晨的
 *     低质稿，而 1 号没被用上的 77/78 分遗珠已经不在候选池里 → 浪费。
 *
 * ## 机制（两段式：库存账本 + 遗珠补位）
 * 1. **库存账本**（`data/insight-stock.json`）：每日终稿 `sections` 的 finance/gz
 *    三类板块（policy_market / gz_local / biz_insight）里基础分 ≥ `STOCK_MIN_SCORE`
 *    的条目入账；保留 3 个报告日（T / T-1 / T-2），在库上限 30 条（按分保序）。
 * 2. **消费口径**（与内容记忆「推送过企微才算被消费」同源）：条目在某报告日进入
 *    判断层（洞察 / 必读 / 经营重点 / 管理关注 / 风险 / 值得一扫）记 `usedOn`；
 *    只有该日**已确认推送**（`deliveries` 有该日记录）才算 consumed，不再当遗珠。
 *    未推送当天用过的条目不算消费。
 * 3. **遗珠候选**（`buildCarryCandidates`）：T-1/T-2 未消费、基础分 ≥ 门槛、不在
 *    今日终稿、且不与「已推送日已用事件」/「今日新鲜条目」同事件簇的条目；
 *    排序分 = 基础分 − 时效衰减（T-1 −5 / T-2 −10，只影响排序，不改原分），
 *    取前 `STOCK_MAX_POOL`(4) 条。自然形成「最新优先、质量兜底」：
 *    T-2 的 78 分 ≈ 68 分，压过今日 60 分低质稿，但低于今日 75+ 新稿。
 * 4. **配额（补位不抢位）**（`resolveCarryQuota`）：
 *    - 今日新鲜达标（≥ 门槛）0~2 条 → 最多补 2 条；
 *    - ≥3 条 → 最多补 1 条；
 *    - ≥5 条 → 不补；除非遗珠排序分高出今日第 5 高分 ≥12 分才换 1 条。
 *    遗珠只进 insights、排在新鲜条目之后，不进必读/经营重点/管理关注。
 *
 * 纯函数、零 IO、零 LLM（落盘读写见 `adapters/persistence.ts`；LLM 接线见 `judge-v2.ts`）。
 * 层 1（select 口径层）：enrich / assemble / pipeline 均可引用，不得反向依赖它们。
 */
import type { DailyReport } from "../../contracts/report";
import { scoreBranchRelevance } from "./filters/relevance-score";
import { eventFingerprint } from "./filters/dedup-similar";
import { isSameTopic } from "./filters/same-topic";

// ---------------------------------------------------------------------------
// 参数（2026-12-20 sc：分数门槛扩到 70 以上，观察两周）
// ---------------------------------------------------------------------------

/** 库存保留天数（含今日 T / T-1 / T-2 三个报告日）。 */
export const INSIGHT_STOCK_DAYS = 3;
/** 入账门槛 & 今日新鲜达标门槛（2026-12-20 sc：由 75 放宽到 70，观察两周）。 */
export const INSIGHT_STOCK_MIN_SCORE = 70;
/** 每过 1 个报告日的排序衰减分（T-1 −5 / T-2 −10；只影响遗珠排序，不改基础分）。 */
export const INSIGHT_STOCK_DECAY_PER_DAY = 5;
/** 单期进 LLM 的遗珠候选上限（不挤占新鲜候选槽位）。 */
export const INSIGHT_STOCK_MAX_POOL = 4;
/** 单期最多补位入 insights 的遗珠条数。 */
export const INSIGHT_STOCK_MAX_ISSUE = 2;
/** 今日新鲜达标 ≥3 条 → 只剩 1 个补位名额。 */
export const INSIGHT_STOCK_FRESH_OK_FLOOR = 3;
/** 今日新鲜达标 ≥5 条 → 不补位（除非遗珠高分到足以换掉第 5 条）。 */
export const INSIGHT_STOCK_FRESH_SATIATE_FLOOR = 5;
/** 换位门槛：遗珠排序分需高出今日第 5 高分至少这么多才换 1 条。 */
export const INSIGHT_STOCK_REPLACE_MARGIN = 12;
/** 库存账本在库上限（按基础分保序）。 */
export const INSIGHT_STOCK_MAX_ENTRIES = 30;

/** 可入库存 / 可补位进商机洞察的板块（与 exec 池 finance/gz 映射一致：policy→finance，其余→gz）。 */
export const INSIGHT_STOCK_SECTIONS = ["policy_market", "gz_local", "biz_insight"] as const;
export type InsightStockSection = (typeof INSIGHT_STOCK_SECTIONS)[number];

// ---------------------------------------------------------------------------
// 账本数据结构
// ---------------------------------------------------------------------------

/** 库存条目：终稿 sections 里基础分达标、仍具补位价值的一条线索。 */
export interface InsightStockEntry {
  url: string;
  title: string;
  /** 终稿摘要（给 LLM 的事实素材；与原 sections 展示一致） */
  summary: string;
  section: InsightStockSection;
  /** 首次入账报告日 YYYY-MM-DD（龄期从首次出现算起，衰减更保守） */
  date: string;
  /** 入账时的基础相关度分（scoreBranchRelevance，不含经营重点加权） */
  baseScore: number;
  /** 曾进入判断层的报告日列表；某日已确认推送（deliveries）即视为已消费 */
  usedOn?: string[];
}

/** 近 3 日判断层实际用过的事件（用于「与已用事件同簇不得当遗珠」；含洞察 topic 等低分素材）。 */
export interface InsightStockUsedEvent {
  date: string;
  title: string;
  url?: string;
}

export interface InsightStockStore {
  version: 1;
  updatedAt: string;
  entries: InsightStockEntry[];
  usedEvents?: InsightStockUsedEvent[];
}

/** 空账本（每次返回新对象，避免调用方共享引用被 mutate）。 */
export function emptyInsightStock(): InsightStockStore {
  return { version: 1, updatedAt: "", entries: [] };
}

/** 交付记录最小形状（data/deliveries.json 的元素子集）。 */
export interface DeliveryLike {
  date?: string;
}

/** 判断层读取用到的报告字段子集（便于纯单测）。 */
export type InsightStockReportLike = Pick<
  DailyReport,
  "sections" | "must_read" | "insights" | "brief" | "risk" | "attention" | "promotedRisk"
>;

// ---------------------------------------------------------------------------
// 日期工具（纯字符串日期键，规避时区）
// ---------------------------------------------------------------------------

function utcDay(key: string): number | undefined {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec((key ?? "").trim());
  if (!m) return undefined;
  const t = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return Number.isFinite(t) ? t : undefined;
}

/** `to − from` 的天数差（from/to 均为 YYYY-MM-DD；非法返回 NaN）。 */
export function insightStockDayGap(from: string, to: string): number {
  const a = utcDay(from);
  const b = utcDay(to);
  if (a === undefined || b === undefined) return Number.NaN;
  return Math.round((b - a) / 86_400_000);
}

/** 「补位来源日」相对报告日的口语标签：隔 1 天 = 昨天、隔 2 天 = 前天，其余空串。 */
export function carryRelativeDay(carriedFrom: string | undefined, today: string): "" | "昨天" | "前天" {
  if (!carriedFrom) return "";
  const gap = insightStockDayGap(carriedFrom, today);
  if (gap === 1) return "昨天";
  if (gap === 2) return "前天";
  return "";
}

// ---------------------------------------------------------------------------
// 评分 / 素材工具
// ---------------------------------------------------------------------------

type StockItemLike = { url?: string; title_cn?: string; title_orig?: string; summary?: string };

function titleOf(it: { title_cn?: string; title_orig?: string } | undefined): string {
  return (it?.title_cn || it?.title_orig || "").trim();
}

function lookupExcerpt(
  map: ReadonlyMap<string, string> | Record<string, string> | undefined,
  url: string | undefined,
): string {
  if (!map || !url) return "";
  if (map instanceof Map) return (map.get(url) ?? "").trim();
  const v = (map as Record<string, string>)[url];
  return typeof v === "string" ? v.trim() : "";
}

/**
 * 条目基础相关度分（与 exec 池同一口径 S5：评分优先用源站原文 excerpt，
 * 无原文时才退回终稿 AI 摘要；不喂 AI 摘要自证循环）。
 */
export function scoreInsightStockItem(
  it: { title_cn?: string; title_orig?: string; summary?: string },
  excerpt?: string,
): number {
  const title = titleOf(it);
  if (!title) return 0;
  const ex = (excerpt ?? "").trim();
  const sum = (it.summary ?? "").trim();
  return scoreBranchRelevance({
    title,
    ...(ex ? { summary: ex } : sum ? { summary: sum } : {}),
  }).score;
}

export interface FreshInsightQuality {
  /** 今日新鲜条目中基础分 ≥ `INSIGHT_STOCK_MIN_SCORE` 的条数 */
  okCount: number;
  /** 今日新鲜条目基础分（降序，全部） */
  scores: number[];
  /** 今日第 5 高基础分（不足 5 条时为 undefined） */
  fifthFreshScore?: number;
}

/** 统计今日终稿（finance/gz 三类板块）的新鲜质量（用于补位配额）。 */
export function freshInsightQuality(
  report: Pick<DailyReport, "sections">,
  excerptByUrl?: ReadonlyMap<string, string> | Record<string, string>,
): FreshInsightQuality {
  const scores: number[] = [];
  for (const key of INSIGHT_STOCK_SECTIONS) {
    for (const it of (report.sections?.[key] ?? []) as StockItemLike[]) {
      if (!it || !titleOf(it)) continue;
      scores.push(scoreInsightStockItem(it, lookupExcerpt(excerptByUrl, it.url)));
    }
  }
  scores.sort((a, b) => b - a);
  return {
    okCount: scores.filter((s) => s >= INSIGHT_STOCK_MIN_SCORE).length,
    scores,
    ...(scores.length >= 5 ? { fifthFreshScore: scores[4] } : {}),
  };
}

// ---------------------------------------------------------------------------
// 账本更新（每日终稿入账 + 使用标记 + 过期/消费清理）
// ---------------------------------------------------------------------------

export interface StockUsedRefs {
  urls: Set<string>;
  events: Array<{ title: string; url?: string }>;
}

/**
 * 收集一份终稿里「被判断层使用」的 URL 与事件标题。
 * 口径 = 商机洞察（含来源）/ 必读 / 经营重点 / 风险（含来源）/ 管理关注 / 重大风险兜底 /
 * 以及调用方传入的「值得一扫」URL（由单一选择器算出，层 4 归口）。
 */
export function collectUsedRefs(
  report: InsightStockReportLike,
  extra?: { glanceUrls?: readonly string[] },
): StockUsedRefs {
  const titleByUrl = new Map<string, string>();
  for (const arr of Object.values(report.sections ?? {})) {
    for (const it of arr ?? []) {
      if (it?.url) titleByUrl.set(it.url, titleOf(it) || it.url);
    }
  }
  const urls = new Set<string>();
  const events: Array<{ title: string; url?: string }> = [];
  const add = (url?: string, title?: string): void => {
    if (!url) return;
    urls.add(url);
    const t = (title || titleByUrl.get(url) || "").trim();
    if (t) events.push({ title: t, url });
  };

  for (const m of report.must_read ?? []) add(m?.url, m?.title);
  for (const p of report.brief?.priorities ?? []) add(p?.url, p?.title);
  for (const ins of report.insights ?? []) {
    const topic = (ins?.topic ?? "").trim();
    // 洞察主题本身也作为「已用事件」参与同簇判定（标题可能是改写/归并的）
    if (topic) events.push({ title: topic, ...(ins.sources?.[0]?.url ? { url: ins.sources[0].url } : {}) });
    for (const s of ins?.sources ?? []) add(s?.url, s?.title || topic);
  }
  if (report.risk) {
    add(report.risk.url, report.risk.topic);
    for (const s of report.risk.sources ?? []) add(s?.url, s?.title || report.risk.topic);
  }
  for (const a of report.attention ?? []) {
    for (const u of a?.source_urls ?? []) add(u, a.topic);
  }
  if (report.promotedRisk) add(report.promotedRisk.url, report.promotedRisk.title);
  for (const u of extra?.glanceUrls ?? []) add(u);
  return { urls, events };
}

export interface UpdateInsightStockInput {
  date: string;
  report: InsightStockReportLike;
  /** 交付记录（只有确认推送过的日子的「已用」才算消费） */
  deliveries?: readonly DeliveryLike[];
  /** url → 原文摘要 excerpt（评分 S5 口径；缺省退回条目 AI 摘要） */
  excerptByUrl?: ReadonlyMap<string, string> | Record<string, string>;
  /** 值得一扫选中 URL（调用方用 `selectGlanceItems` 算好传入） */
  glanceUrls?: readonly string[];
}

/**
 * 用当日终稿更新库存账本（幂等：同一天重跑结果一致）。
 *
 * 步骤：
 *  1. 旧账本清理：超 3 天 TTL 删除；`usedOn` 某日已在 deliveries 中确认推送 → 已消费删除；
 *  2. 今日 `sections`（finance/gz 三类板块）基础分 ≥ 门槛、且有摘要的条目入账
 *     （同 URL 已在库则保留最早入账日，只刷新标题/摘要/分数）；
 *  3. 今日判断层用到的 URL → 对在库条目追加 `usedOn: date`；
 *  4. `usedEvents` 保留近 3 日 + 追加今日已用事件（供次日同簇排除）。
 */
export function updateInsightStock(
  prev: InsightStockStore | undefined,
  input: UpdateInsightStockInput,
): InsightStockStore {
  const { date, report } = input;
  const delivered = new Set(
    (input.deliveries ?? [])
      .map((d) => (typeof d?.date === "string" ? d.date : ""))
      .filter((d) => d.length > 0),
  );
  const used = collectUsedRefs(report, input.glanceUrls ? { glanceUrls: input.glanceUrls } : undefined);
  const inTtl = (d: string): boolean => {
    const gap = insightStockDayGap(d, date);
    return Number.isFinite(gap) && gap >= 0 && gap <= INSIGHT_STOCK_DAYS - 1;
  };

  // 1) 旧账本：TTL 清理 + 已消费摘除 + usedOn 截到 TTL 内
  const byUrl = new Map<string, InsightStockEntry>();
  for (const e of prev?.entries ?? []) {
    if (!e?.url || !e?.title || !e?.date) continue;
    if (!inTtl(e.date)) continue;
    const usedOn = [...new Set((e.usedOn ?? []).filter((d) => typeof d === "string" && inTtl(d)))].sort();
    // deliveries 有记录 = 该日已推送到企微 = 该日播报内容算「客户看过」→ 已消费
    if (usedOn.some((d) => delivered.has(d))) continue;
    byUrl.set(e.url, {
      url: e.url,
      title: e.title,
      summary: e.summary ?? "",
      section: e.section,
      date: e.date,
      baseScore: Number.isFinite(e.baseScore) ? e.baseScore : 0,
      ...(usedOn.length ? { usedOn } : {}),
    });
  }

  // 2) 今日终稿入账：仅 finance/gz 三类板块 + 有摘要 + 基础分达标
  for (const key of INSIGHT_STOCK_SECTIONS) {
    for (const it of (report.sections?.[key] ?? []) as StockItemLike[]) {
      if (!it?.url) continue;
      const title = titleOf(it);
      const summary = (it.summary ?? "").trim();
      if (!title || !summary) continue;
      const score = scoreInsightStockItem(it, lookupExcerpt(input.excerptByUrl, it.url));
      if (score < INSIGHT_STOCK_MIN_SCORE) continue;
      const existing = byUrl.get(it.url);
      if (existing) {
        // 同 URL 跨天仍在终稿：保留最早入账日（龄期从首次出现算起，衰减更保守）
        byUrl.set(it.url, {
          ...existing,
          title,
          summary,
          section: key,
          baseScore: Math.max(existing.baseScore, score),
        });
      } else {
        byUrl.set(it.url, { url: it.url, title, summary, section: key, date, baseScore: score });
      }
    }
  }

  // 3) 今日使用标记（含历史库存今日被补位使用）
  const entries: InsightStockEntry[] = [];
  for (const e of byUrl.values()) {
    const prior = e.usedOn ?? [];
    const usedOn = used.urls.has(e.url) && !prior.includes(date) ? [...prior, date].sort() : prior;
    entries.push({ ...e, ...(usedOn.length ? { usedOn } : {}) });
  }
  entries.sort(
    (a, b) =>
      b.baseScore - a.baseScore ||
      b.date.localeCompare(a.date) ||
      a.url.localeCompare(b.url),
  );
  const capped = entries.slice(0, INSIGHT_STOCK_MAX_ENTRIES);

  // 4) usedEvents：近 3 日 + 今日已用事件去重
  const usedEvents: InsightStockUsedEvent[] = [];
  const seenEv = new Set<string>();
  const pushEv = (dateKey: string, title: string, url?: string): void => {
    const t = title.trim();
    if (!t || !inTtl(dateKey)) return;
    const k = `${dateKey}|${url ?? ""}|${t}`;
    if (seenEv.has(k)) return;
    seenEv.add(k);
    usedEvents.push({ date: dateKey, title: t, ...(url ? { url } : {}) });
  };
  for (const ev of prev?.usedEvents ?? []) {
    if (!ev?.date || !ev?.title) continue;
    pushEv(ev.date, ev.title, ev.url);
  }
  for (const ev of used.events) pushEv(date, ev.title, ev.url);
  usedEvents.sort((a, b) => a.date.localeCompare(b.date));

  return {
    version: 1,
    updatedAt: date,
    entries: capped,
    ...(usedEvents.length ? { usedEvents } : {}),
  };
}

// ---------------------------------------------------------------------------
// 遗珠候选 / 配额（生成日调用）
// ---------------------------------------------------------------------------

export interface CarryCandidate {
  entry: InsightStockEntry;
  /** 距报告日的天数：1 = 昨天、2 = 前天 */
  age: number;
  /** 排序分 = 基础分 − 衰减（只影响排序，不改原分） */
  rank: number;
  /** 给 LLM 的真实相对日（「昨天」/「前天」）；正文不得写成「今天」 */
  when: "昨天" | "前天";
}

export interface BuildCarryCandidatesOptions {
  today: string;
  /** 交付记录；只有推送过的那一天用过的条目才算已消费 */
  deliveries?: readonly DeliveryLike[];
  /** 今日终稿 sections 的 URL 集（同样的事今天已有新鲜条目 → 遗珠让位） */
  todayUrls?: ReadonlySet<string>;
  /** 今日新鲜条目标题（同事件簇的遗珠不再推给 LLM，避免同题两张卡） */
  todayTitles?: readonly string[];
}

/**
 * 从库存账本筛出本期可补位的遗珠候选（按排序分降序，≤ `INSIGHT_STOCK_MAX_POOL`）。
 *
 * 排除项：
 *  - 非 T-1 / T-2（今日入账的不算遗珠；T-3 已过期）；
 *  - 基础分 < 门槛；
 *  - 今日终稿已有同 URL；
 *  - 已消费：`usedOn` 任一天在 deliveries 中有推送记录（未推送日用过的不算消费）；
 *  - 与「已推送日已用事件」同簇（同一事件已播过，不再当遗珠）；
 *  - 与今日新鲜条目同簇（新鲜优先，同一事件不用遗珠重复讲）；
 *  - 候选池内部同簇只留排序最靠前的一条。
 */
export function buildCarryCandidates(
  store: InsightStockStore | undefined,
  opts: BuildCarryCandidatesOptions,
): CarryCandidate[] {
  if (!store?.entries?.length) return [];
  const delivered = new Set(
    (opts.deliveries ?? [])
      .map((d) => (typeof d?.date === "string" ? d.date : ""))
      .filter((d) => d.length > 0),
  );
  const consumedFps = (store.usedEvents ?? [])
    .filter((ev) => ev?.title && ev?.date && ev.date < opts.today && delivered.has(ev.date))
    .map((ev) => ({ title: ev.title, fp: eventFingerprint(ev.title) }));
  const freshFps = (opts.todayTitles ?? [])
    .map((t) => (t ?? "").trim())
    .filter(Boolean)
    .map((title) => ({ title, fp: eventFingerprint(title) }));

  const out: CarryCandidate[] = [];
  for (const entry of store.entries) {
    if (!entry?.url || !entry?.title) continue;
    const age = insightStockDayGap(entry.date, opts.today);
    if (age !== 1 && age !== 2) continue;
    if (!(entry.baseScore >= INSIGHT_STOCK_MIN_SCORE)) continue;
    if (opts.todayUrls?.has(entry.url)) continue;
    if ((entry.usedOn ?? []).some((d) => delivered.has(d))) continue;
    const fp = eventFingerprint(entry.title);
    if (consumedFps.some((ev) => isSameTopic(fp, ev.fp, entry.title, ev.title))) continue;
    if (freshFps.some((f) => isSameTopic(fp, f.fp, entry.title, f.title))) continue;
    out.push({
      entry,
      age,
      rank: entry.baseScore - INSIGHT_STOCK_DECAY_PER_DAY * age,
      when: age === 1 ? "昨天" : "前天",
    });
  }
  out.sort(
    (a, b) =>
      b.rank - a.rank ||
      b.entry.baseScore - a.entry.baseScore ||
      b.entry.date.localeCompare(a.entry.date) ||
      a.entry.url.localeCompare(b.entry.url),
  );
  const kept: CarryCandidate[] = [];
  for (const c of out) {
    const fp = eventFingerprint(c.entry.title);
    if (
      kept.some((k) =>
        isSameTopic(fp, eventFingerprint(k.entry.title), c.entry.title, k.entry.title),
      )
    ) {
      continue;
    }
    kept.push(c);
    if (kept.length >= INSIGHT_STOCK_MAX_POOL) break;
  }
  return kept;
}

/**
 * 本期最多可补位几条遗珠（「补位不抢位」硬配额）。
 *  - 今日新鲜达标 < 3 条 → 2 条（今日确实缺料）；
 *  - 3~4 条 → 1 条；
 *  - ≥ 5 条 → 0 条（除非遗珠排序分高出今日第 5 高分 ≥ 换位门槛，才换 1 条）。
 */
export function resolveCarryQuota(input: {
  freshOkCount: number;
  fifthFreshScore?: number;
  topCarryRank?: number;
}): number {
  const freshOk = Number.isFinite(input.freshOkCount) ? Math.max(0, input.freshOkCount) : 0;
  if (freshOk >= INSIGHT_STOCK_FRESH_SATIATE_FLOOR) {
    const canReplace =
      typeof input.topCarryRank === "number" &&
      typeof input.fifthFreshScore === "number" &&
      input.topCarryRank >= input.fifthFreshScore + INSIGHT_STOCK_REPLACE_MARGIN;
    return canReplace ? 1 : 0;
  }
  if (freshOk >= INSIGHT_STOCK_FRESH_OK_FLOOR) return 1;
  return INSIGHT_STOCK_MAX_ISSUE;
}

export interface InsightCarryStats {
  /** 生成开始时库存账本在库条数 */
  inStock: number;
  /** 过滤后可用遗珠候选数（≤ 4） */
  candidates: number;
  /** 本期配额（0 表示不进 prompt、不允许补位） */
  quota: number;
  /** 今日新鲜达标（≥ 门槛）条数 */
  freshOkCount: number;
  fifthFreshScore?: number;
  topCarryRank?: number;
}

export interface InsightCarryPlan {
  /** 遗珠候选（含即使配额为 0 时的候选；是否进 prompt/可用于补位看 quota） */
  candidates: CarryCandidate[];
  quota: number;
  stats: InsightCarryStats;
}

/**
 * 生成日总入口：评估今日新鲜质量 + 从库存筛遗珠 + 算配额。
 * 纯函数：库存/交付记录/原文摘录由组合根读入后传入。
 */
export function planInsightCarry(
  report: Pick<DailyReport, "sections">,
  stock: InsightStockStore | undefined,
  opts: {
    today: string;
    deliveries?: readonly DeliveryLike[];
    excerptByUrl?: ReadonlyMap<string, string> | Record<string, string>;
  },
): InsightCarryPlan {
  const todayUrls = new Set<string>();
  const todayTitles: string[] = [];
  for (const arr of Object.values(report.sections ?? {})) {
    for (const it of (arr ?? []) as StockItemLike[]) {
      if (it?.url) todayUrls.add(it.url);
    }
  }
  for (const key of INSIGHT_STOCK_SECTIONS) {
    for (const it of (report.sections?.[key] ?? []) as StockItemLike[]) {
      const t = titleOf(it);
      if (t) todayTitles.push(t);
    }
  }
  const fresh = freshInsightQuality(report, opts.excerptByUrl);
  const candidates = buildCarryCandidates(stock, {
    today: opts.today,
    ...(opts.deliveries ? { deliveries: opts.deliveries } : {}),
    todayUrls,
    todayTitles,
  });
  const topCarryRank = candidates[0]?.rank;
  const quota = resolveCarryQuota({
    freshOkCount: fresh.okCount,
    ...(fresh.fifthFreshScore !== undefined ? { fifthFreshScore: fresh.fifthFreshScore } : {}),
    ...(topCarryRank !== undefined ? { topCarryRank } : {}),
  });
  return {
    candidates,
    quota,
    stats: {
      inStock: stock?.entries?.length ?? 0,
      candidates: candidates.length,
      quota,
      freshOkCount: fresh.okCount,
      ...(fresh.fifthFreshScore !== undefined ? { fifthFreshScore: fresh.fifthFreshScore } : {}),
      ...(topCarryRank !== undefined ? { topCarryRank } : {}),
    },
  };
}

// ---------------------------------------------------------------------------
// 确定性落层校验（不靠 LLM 自觉）
// ---------------------------------------------------------------------------

/**
 * 洞察补位策略落层执行：识别遗珠洞察（`carried_from` 或来源 URL 命中遗珠集），
 * 只保留配额内的前 N 条，并把遗珠统一挪到新鲜条目之后（页面/口播都先看到新的）。
 */
export function enforceCarryInsights<
  T extends { sources?: Array<{ url?: string } | undefined>; carried_from?: string },
>(
  insights: readonly T[],
  opts: { maxCarry: number; carryUrls?: ReadonlySet<string> },
): { insights: T[]; kept: number; dropped: number } {
  const isCarry = (it: T): boolean => {
    if (it.carried_from) return true;
    const urls = opts.carryUrls;
    return !!urls && (it.sources ?? []).some((s) => !!s?.url && urls.has(s.url));
  };
  const fresh: T[] = [];
  const carry: T[] = [];
  for (const it of insights) (isCarry(it) ? carry : fresh).push(it);
  const max = Math.max(0, Math.floor(opts.maxCarry));
  const keptCarry = carry.slice(0, max);
  return {
    insights: [...fresh, ...keptCarry],
    kept: keptCarry.length,
    dropped: carry.length - keptCarry.length,
  };
}

/** 宽容解析磁盘 JSON → 合法账本（损坏/缺字段退回空账本，绝不打断主流程）。 */
export function sanitizeInsightStock(raw: unknown): InsightStockStore {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return emptyInsightStock();
  const o = raw as Record<string, unknown>;
  const entries: InsightStockEntry[] = [];
  for (const x of Array.isArray(o.entries) ? o.entries : []) {
    if (!x || typeof x !== "object") continue;
    const e = x as Record<string, unknown>;
    const url = typeof e.url === "string" ? e.url.trim() : "";
    const title = typeof e.title === "string" ? e.title.trim() : "";
    const date = typeof e.date === "string" ? e.date.trim() : "";
    const section = typeof e.section === "string" ? e.section : "";
    if (!url || !title || !/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
    if (!(INSIGHT_STOCK_SECTIONS as readonly string[]).includes(section)) continue;
    const baseScore = typeof e.baseScore === "number" && Number.isFinite(e.baseScore) ? e.baseScore : 0;
    const usedOn = Array.isArray(e.usedOn)
      ? [...new Set(e.usedOn.filter((d): d is string => typeof d === "string" && /^\d{4}-\d{2}-\d{2}$/.test(d)))].sort()
      : [];
    entries.push({
      url,
      title,
      summary: typeof e.summary === "string" ? e.summary : "",
      section: section as InsightStockSection,
      date,
      baseScore,
      ...(usedOn.length ? { usedOn } : {}),
    });
  }
  const usedEvents: InsightStockUsedEvent[] = [];
  for (const x of Array.isArray(o.usedEvents) ? o.usedEvents : []) {
    if (!x || typeof x !== "object") continue;
    const ev = x as Record<string, unknown>;
    const date = typeof ev.date === "string" ? ev.date.trim() : "";
    const title = typeof ev.title === "string" ? ev.title.trim() : "";
    if (!title || !/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
    usedEvents.push({
      date,
      title,
      ...(typeof ev.url === "string" && ev.url.trim() ? { url: ev.url.trim() } : {}),
    });
  }
  return {
    version: 1,
    updatedAt: typeof o.updatedAt === "string" ? o.updatedAt : "",
    entries: entries.slice(0, INSIGHT_STOCK_MAX_ENTRIES * 2),
    ...(usedEvents.length ? { usedEvents } : {}),
  };
}
