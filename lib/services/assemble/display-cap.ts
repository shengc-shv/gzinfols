/**
 * 展示层限额（gzinfo `lib/pipeline/display-cap.ts` 逐字移植，2026-09-13 补齐 B3 缺口）。
 *
 * 业务逻辑（2026-08-25 用户指令：行长每天最多看 5 分钟，几百条无意义；
 * 2026-08-29 P0 收敛：信息精确性>信息丰富性 + 价值优先）：
 * - 每源 ≤4 条（保来源多样性，避免单一媒体占满板块），但**按价值排序选取**
 *   （importance 必知>默认>折叠 + 广州本地 + 业务线挂钩 优先），再按板块 rank 恢复顺序；
 * - 每板块总量 ≤ N（gz ≤10 / biz ≤8 / policy ≤12）；
 * - 股市新闻面板每市场 ≤5（三张解读卡已有板块总结，下面不堆几十条）。
 *
 * 返回新 report（不 mutate 入参）。纯函数：日志经 ctx.log，时间/IO 零依赖。
 */
import type { DailyReport, ReportItem } from "../../contracts/report";
import type { PipelineContext } from "../../contracts/pipeline";
import { relevanceScoreOf } from "./importance";

/**
 * 高分豁免阈值（2026-10-19 sc：**「花了成本算出来高价值的资讯，还是要用起来的」**）。
 *
 * 为什么卡在这一层而不是更前面：前面的限额（全局 Top200 / 每源 20）在 **LLM 之前**，
 * 那里放宽只会让更多条进模型 = 更贵；而这里已经付过 PASS1/PASS2 的钱，
 * 再因为「每源 ≤4 / 板块 ≤N」把高分条扔掉，等于把已花的成本直接作废。
 *
 * ⛔ 与「display-cap 不看 tier」不冲突：这里看的是**分数**不是档位，
 *    低档里混着高价值国际宏观（10-05 结论），所以不设档位下限。
 */
export const EXEMPT_SCORE = 60;

/**
 * 板块上限的高分溢出额度：≥ EXEMPT_SCORE 的条目最多让每个板块再多收这么多条。
 * 防失控 —— 板块上限本来是「行长 5 分钟」的阅读约束，不能因为豁免变成无底洞。
 */
export const SECTION_OVERFLOW_MAX = 4;

/** 业务线挂钩 tags（命中加 3 分） */
const BIZ_TAGS = new Set(["财富", "信贷", "私行", "客群", "贵金属", "保险", "对公", "财富管理"]);

/**
 * gz 展示保底（2026-09-01 用户指令 #2）：
 * 广州本地板块不足 GZ_FLOOR 条时，从其他板块（biz_insight/policy_market）的
 * locale==="gz" 条目（PASS1/merge 已按内容判定的广州锚）按价值分移入补足。
 * 宁缺毋滥：找不到相关候选就不补，绝不引入 locale!==gz 的「不相关」条目。
 */
const GZ_FLOOR = 3;

function ensureGzFloor(
  gz: ReportItem[],
  ...others: ReportItem[][]
): { gz: ReportItem[]; others: ReportItem[][] } {
  if (gz.length >= GZ_FLOOR) return { gz, others };
  // 收集候选并记录其来源板块索引，未选中的需放回原板块（不得丢失）
  const candidates: Array<{ it: ReportItem; listIdx: number }> = [];
  const kept = others.map((list, listIdx) => {
    const k: ReportItem[] = [];
    for (const it of list) {
      if (it.locale === "gz") candidates.push({ it, listIdx });
      else k.push(it);
    }
    return k;
  });
  // 价值分优先（importance + gz +5 + 业务线挂钩 +3），取最高的补足
  candidates.sort((a, b) => valueScore(b.it) - valueScore(a.it));
  const need = GZ_FLOOR - gz.length;
  const moved = candidates.slice(0, need);
  for (const c of candidates.slice(need)) kept[c.listIdx].push(c.it); // 未选中的放回原板块
  return { gz: [...gz, ...moved.map((c) => c.it)], others: kept };
}

/** 价值评分（以客户为中心）：importance 权重最高，其次广州本地、业务线挂钩 */
function valueScore(it: ReportItem): number {
  let s = 0;
  s += (it.importance ?? 2) * 10; // 3=今日必知 30 / 2=默认 20 / 1=折叠 10
  if (it.locale === "gz") s += 5; // 广州本地优先
  if ((it.tags ?? []).some((t) => BIZ_TAGS.has(t))) s += 3; // 与零售业务线挂钩
  return s;
}

/**
 * 每源按价值排序选取 ≤perSrc 条，再按板块 rank 恢复顺序后取 maxTotal。
 *
 * 2026-10-19 sc：**≥ EXEMPT_SCORE 的条目不受每源上限约束**——
 * 该源前 perSrc 条照旧按价值选，超出部分只有高分条能补进来；
 * 板块总量最多放宽到 maxTotal + SECTION_OVERFLOW_MAX（有界，不是无底洞）。
 */
function capSrc(
  items: ReportItem[],
  perSrc: number,
  maxTotal: number,
  exemptScore: number = EXEMPT_SCORE,
): ReportItem[] {
  const bySrc = new Map<string, ReportItem[]>();
  for (const it of items) {
    const s = it.source || "?";
    if (!bySrc.has(s)) bySrc.set(s, []);
    bySrc.get(s)!.push(it);
  }
  const selected: ReportItem[] = [];
  /** 超出每源上限、但分数达豁免线的条目（待定是否补入） */
  const exempt: ReportItem[] = [];
  for (const list of bySrc.values()) {
    const ranked = [...list].sort((a, b) => valueScore(b) - valueScore(a));
    selected.push(...ranked.slice(0, perSrc));
    for (const it of ranked.slice(perSrc)) {
      if (relevanceScoreOf(it) >= exemptScore) exempt.push(it);
    }
  }
  const base = selected
    .sort((a, b) => (a.rank ?? 0) - (b.rank ?? 0))
    .slice(0, maxTotal);
  if (exempt.length === 0) return base;

  // 豁免条按分数降序补入，受「板块上限 + 溢出额度」这个硬天花板约束
  const baseKeys = new Set(base.map((it) => it.id ?? it.url));
  const budget = Math.max(0, maxTotal + SECTION_OVERFLOW_MAX - base.length);
  const add = exempt
    .filter((it) => !baseKeys.has(it.id ?? it.url))
    .sort((a, b) => relevanceScoreOf(b) - relevanceScoreOf(a))
    .slice(0, budget);
  return [...base, ...add].sort((a, b) => (a.rank ?? 0) - (b.rank ?? 0));
}

/**
 * 应用展示限额并返回新 report（gzinfo daily.ts 第 ⑦ 步，行为逐字对齐）。
 */
/**
 * 股市动态面板「每市场」条数默认上限（F3，2026-09-16 用户反馈「占比太高」后由 5 降到 3）。
 * 每市场 3 条 → 三市场合计 ≤9 条；env `MAX_STOCK_NEWS_PER_MARKET` 可覆盖。
 */
export const DEFAULT_MAX_STOCK_NEWS_PER_MARKET = 3;

/**
 * 板块展示限额（D1 2026-12-19 拆分自 `applyDisplayCaps`）：每源 ≤4、板块总量上限、
 * gz 展示保底。**不再顺带处理 stock_news** —— 拆开是为了让管线能把它前移到
 * `buildSideOutputs` 之前（判断层看到的就是读者看到的板块清单）。
 */
export function applySectionCaps(report: DailyReport, ctx: PipelineContext): DailyReport {
  const sec = report.sections as unknown as Record<string, ReportItem[]>;
  const cappedGz = capSrc(sec.gz_local ?? [], 4, 10);
  const cappedBiz = capSrc(sec.biz_insight ?? [], 4, 8);
  const cappedPolicy = capSrc(sec.policy_market ?? [], 4, 12);
  // gz 保底：不足 3 条时从 biz/policy 移入 locale=gz 条目（宁缺毋滥）
  const { gz, others } = ensureGzFloor(cappedGz, cappedBiz, cappedPolicy);
  const [biz, policy] = others;
  const newSections = {
    ...report.sections,
    gz_local: gz,
    biz_insight: biz,
    policy_market: policy,
  };

  const moved = gz.length - cappedGz.length;
  if (moved > 0) {
    ctx.log.info(
      "cap",
      `♻️ gz 展示保底：从 biz/policy 移入 ${moved} 条 locale=gz 条目（共 ${gz.length} 条，目标 ${GZ_FLOOR}）`,
    );
  } else if (gz.length < GZ_FLOOR) {
    ctx.log.info(
      "cap",
      `⚠️ gz 展示保底：池内 ${gz.length} 条且其他板块无 locale=gz 候选，宁缺毋滥（不引入不相关条目）`,
    );
  }

  ctx.log.info(
    "cap",
    `📉 展示限额(价值排序): gz ${newSections.gz_local.length} / biz ${newSections.biz_insight.length} / policy ${newSections.policy_market.length}`,
  );

  return { ...report, sections: newSections };
}

/**
 * 股市动态面板每市场条数上限（D1 拆分自 `applyDisplayCaps`）：每市场 ≤5。
 * 留在管线末尾（D1 前移只移 `applySectionCaps`）。
 */
export function applyStockNewsCaps(report: DailyReport, ctx: PipelineContext): DailyReport {
  let newStockNews = report.stock_news;
  if (Array.isArray(report.stock_news)) {
    const byMkt = new Map<string, NonNullable<typeof report.stock_news>>();
    for (const n of report.stock_news) {
      const m = n.market || "?";
      if (!byMkt.has(m)) byMkt.set(m, []);
      byMkt.get(m)!.push(n);
    }
    // 股市新闻面板：每市场 ≤ ctx.config.maxStockNewsPerMarket（F3：默认 3，可经 env 调整）
    const configured = ctx.config?.maxStockNewsPerMarket;
    const perMarket =
      Number.isFinite(configured) && (configured as number) >= 1
        ? (configured as number)
        : DEFAULT_MAX_STOCK_NEWS_PER_MARKET;
    const cappedNews: NonNullable<typeof report.stock_news> = [];
    for (const list of byMkt.values()) cappedNews.push(...list.slice(0, perMarket));
    newStockNews = cappedNews;
    ctx.log.info(
      "cap",
      `📉 展示限额(股市面板): stock_news ${newStockNews.length}（每市场 ≤${perMarket}）`,
    );
  }
  return newStockNews === report.stock_news ? report : { ...report, stock_news: newStockNews };
}

/**
 * 兼容入口：板块限额 + 股市面板限额（等价于旧的 `applyDisplayCaps` 行为）。
 * 管线 D1 起改为分两步调用（section caps 前移、stock caps 留在末尾）；
 * 本函数保留给脚本/测试与尚未迁移的调用方。
 */
export function applyDisplayCaps(report: DailyReport, ctx: PipelineContext): DailyReport {
  return applyStockNewsCaps(applySectionCaps(report, ctx), ctx);
}
