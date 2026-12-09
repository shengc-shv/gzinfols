/**
 * 必读 / 商机洞察的「2 天窗口」输入池构建（2026-08-23 用户需求）。
 *
 * 背景：两阶段管线的 PASS2 只消费「本次进入管线的 kept 条目」来产出 must_read /
 * insights，导致昨天发布、今天已从 RSS 滚动列表掉落的优质条目被排除。用户要求
 * 必读与商机应基于「今天 + 昨天」两天内的信息形成。
 *
 * 做法：从两个来源拼出 2 天窗口的高信号条目：
 *  - report.sections：本次管线 PASS2 已富集摘要的「今天」条目（含今日 AI 摘要）；
 *  - history（article-history.json）：昨天（及更早）已打标 ai_relevant=true、有摘要的条目
 *    （RSS 掉落的昨日条目在这里仍可被检索到，弥补 feed 滚动丢失）。
 * 两者按 url 去重，窗口用 publishedAt 在 REPORT_TZ 下落在「今/昨」两天筛选，
 * 只保留 category ∈ {finance, gz}（必读=宏观政策、商机=广州业务）。
 *
 * 纯函数，便于单测；daily.ts 在生成报告后调用，结果喂 generateExecutiveSummary。
 */
import { getReportTz, recentMmddSet, spokenRelativeDay, todayKey } from "../../utils/time";
import type { DailyReport, ReportSectionKey } from "../../contracts/report";
import { scoreBranchRelevance, isNationalPolicyText } from "../select/filters/relevance-score";
// 2026-12-09 A 方案：行情稿交易日归属识别（识别失败 → 降权，不丢弃）
import {
  detectMarketDate,
  marketDatePenalty,
  publishDateFromUrl,
  stalenessPenalty,
} from "../select/filters/market-date";
// S6 同主题终选：事件指纹 / 主体锚 / 集合相似度（与判重层同一套词表，不另起炉灶）
import {
  eventFingerprint,
  jaccard,
  sharedSubjectAnchors,
  titleSimilarityDice,
} from "../select/filters/dedup-similar";
// 广东 IPO 内容判定（与渲染/side-output 同一口径，避免三处判定漂移）
import { isGdIpoCandidate } from "./heuristics";
import { isRoutineTutoringReport } from "../classify/gd-ipo";
import { isRoutineIpoItem } from "../classify/gd-ipo-spoken";
import { IPO_VOICE_WINDOW_DAYS } from "../../ipo-config";
// 二期（动态经营重点）：领域现场判定 + 重点匹配 + 加权（全部纯函数、零 LLM）
import { applyFocus } from "../business-focus/focus-apply";
import type { FocusItem } from "../business-focus/types";

/** 持久化历史库条目（article-history.json 单条子集）。 */
export interface ExecPoolHistoryEntry {
  publishedAt?: string | Date;
  category?: string;
  summary?: string;
  /** 采集到的原文摘要。未打标条目普遍无 summary，用 excerpt 兜底（实测 305/305 有 excerpt）。 */
  excerpt?: string;
  ai_relevant?: boolean;
  title?: string;
  subcategory?: string;
  url?: string;
}

/** 本次管线文章（scripts/daily.ts 的 ArticleInput 子集）。 */
export interface ExecPoolArticle {
  url: string;
  publishedAt?: string | Date;
  category?: string;
  title?: string;
  /** 中文化标题（ArticleInput 有；仅今日必读/商机选中的条目会被回写） */
  title_cn?: string;
  excerpt?: string;
  summary?: string;
}

/** 给 generateExecutiveSummary 的单条输入形态。 */
export interface ExecPoolItem {
  title: string;
  summary?: string;
  /**
   * 采集侧**原文摘要**（源站 excerpt）—— S5（2026-10-06 sc 授权）后**评分只认它**。
   *
   * 为什么单列一份：`summary` 在今日这一路是 **AI 摘要**（PASS2 生成），把它喂回
   * 评分器会形成**自证循环** —— 我们自己写的「对广州分行…有影响」反过来抬高相关性分，
   * 高分又让它排在池前、更容易被 LLM 选进必读。实测 10-05 exec 池 30 条：
   *   「前9月广州海关…中欧班列」84 → **39**、「韩国金融业接连遭网络攻击」74 → **29**（Δ45）。
   * ⛔ 该字段**不进 LLM**：`enc()` 是字段白名单（id/title/summary/when/subcategory）。
   */
  excerpt?: string;
  subcategory?: string;
  url?: string;
  /**
   * 该条目的**可朗读相对日短语**（`今天凌晨` / `昨天上午` / `昨晚` / `昨天` / `前天`）。
   *
   * 2026-09-28 sc 口径：**这是 LLM 唯一的时间来源**。此前池里只有 `{title, summary, url}`，
   * LLM 完全不知道每条是哪天的，只能按「报告日 = 今天」措辞 → 把昨天的条目也写成「今日」，
   * 与卡面徽章（`09/27 · 昨天`）自相矛盾。
   *
   * 口径 = **报道时间**（媒体刊发/官方发布时刻，数据里只有这个）；`00:00:00` 兜底值只给到「日」，
   * 绝不编造「上午/下午」（见 `utils/time.ts#spokenRelativeDay`）。
   */
  when?: string;
  /**
   * 是否**本期正文**（= 页面底部资讯卡，来自 `report.sections`）。
   *
   * 2026-10-29 sc 口径：「连正文都进不去，凭什么上必读」→ 池排序把正文条目前置，
   * 必读候选（喂给 LLM 的前 12 条）自然优先落在这批里；正文不足时才由非正文补位。
   * ⚠️ 只是**排序优先级**，不做硬过滤 —— 硬过滤会在正文偏少的日子把必读搞空。
   */
  inBody?: boolean;
}

/** 给池条目补上 `when`（无法换算 / 报告日缺省则不加该字段，调用方与 LLM 按「未标明」处理）。 */
function withWhen(
  item: ExecPoolItem,
  publishedAt: Date | string | undefined,
  reportDate: string | undefined,
): ExecPoolItem {
  if (!reportDate) return item;
  const when = spokenRelativeDay(publishedAt, reportDate);
  return when ? { ...item, when } : item;
}

export interface ExecPoolResult {
  finance: ExecPoolItem[];
  gz: ExecPoolItem[];
  /**
   * 广东地区 IPO 动态（2026-08-31 新增）。
   * 单独一路（不并入 finance/gz），窗口与口播一致 = `IPO_VOICE_WINDOW_DAYS`（2 天）。
   * 喂给 exec 提示词的 guangdong_ipo 槽位——该槽位的产出**会变成口播**（spoken），
   * 被引用的条目也会出现在商机洞察里，故必须与口播/横滑同窗（用户 2026-09-16 口径）。
   */
  ipo: ExecPoolItem[];
}

/**
 * 把 ISO 日期串 / Date 在指定时区下归一化为 YYYY-MM-DD 日期键。
 * 无效日期返回 undefined（调用方据此跳过）。
 */
export function dateKeyOf(iso: string | Date | undefined, tz?: string): string | undefined {
  if (!iso) return undefined;
  const d = typeof iso === "string" ? new Date(iso) : iso;
  if (Number.isNaN(d.getTime())) return undefined;
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(d);
}

/** section → 必读/商机来源类别（只取宏观政策 finance 与广州业务 gz）。 */
const SECTION_TO_CAT: Record<ReportSectionKey, "finance" | "gz" | null> = {
  policy_market: "finance",
  gz_local: "gz",
  biz_insight: "gz",
  tech: null,
  ipo: null,
};

const RELEVANT_CAT = new Set(["finance", "gz"]);

/**
 * 严格池低于该条数时启用「宽松兜底池」。
 *
 * 2026-08-31 实测：同一天重复运行 CI 时跨天判重会把抓取几乎全部剔除（155 → 8 条），
 * PASS2 几乎无产出；而严格池要求「AI 摘要 + ai_relevant=true」，两天窗口内仅 5 条满足
 * （264 条未打标、仅 5 条有 summary）→ exec 池接近空 → generateExecutiveSummary 按
 * 「无则 null、不要编造」恒回 null → 定调/必读/商机全部落空，与下方展示的滚动并入
 * 条目严重不一致（展示 18 条、 exec 池 0 条）。
 * 取 3：少于 3 条时 LLM 无法形成有意义的定调与必读。
 */
const MIN_STRICT_ITEMS = 3;

/**
 * S6 同主题合并阈值（2026-10-06）：锚集合 Jaccard ≥ 0.8 + 共享 ≥1 个主体锚。
 * 阈值由 10-05 exec 池 30 条实测标定（0.7 / 0.8 / 0.9 结果一致，取 0.8 留余量）。
 */
const TOPIC_MERGE_JACCARD = 0.8;

/**
 * 同主题「措辞差异兜底」阈值（2026-10-29 sc 授权，方案 C）。
 * 共享 ≥1 主体锚后，标题 Dice ≥ 此值即视为同一事件（弥补数字锚不一致导致的漏并）。
 * 0.55 由 8 期 1145 条实测标定：多合并 1 对、零误并（见 `isSameTopic` 注释）。
 */
const TOPIC_MERGE_DICE = 0.55;

/** 宽松兜底池上限，控制 LLM 提示词体积（实测两天窗口内约 132 条候选）。 */
const MAX_RELAXED_ITEMS = 24;

/**
 * 严格池上限（2026-10-04 sc「R2 修复」引入 kept 一路后新增）。
 *
 * 补进 kept 后池子从「sections 的 ~25 条」涨到「kept 的 ~92 条」—— 全量灌进去会让
 * 提示词体积 ×3.7。取 **40** 是权衡：够覆盖到高分段（当天 Top40 里已包含全部
 * `insight` 及以上档位），又不至于让 LLM 在噪声里翻找。
 */
const MAX_STRICT_ITEMS = 40;

export interface BuildTwoDayExecPoolOpts {
  history: Record<string, ExecPoolHistoryEntry>;
  articles: ExecPoolArticle[];
  report: DailyReport;
  /** 参照「今天」；默认取 REPORT_TZ 当前日期。注入便于单测。 */
  today?: string;
  /** 参照时刻（**必填**，2026-09-14 C-3）。由调用方注入 `ctx.startTime`，服务层不隐式读时钟。 */
  now: Date;
  /**
   * 二期：当前生效的经营重点（`FocusConfigResult.active`）。
   *
   * 缺省 / 空数组 = **完全不加权**，排序与一期逐位一致（零回归）。
   * 传入后只改变「同档位内的先后」：`bodyRank`（正文优先）与 `policyRank`（国家政策优先）
   * 这两级 10-29 口径仍是硬优先，focus **只作第三顺位比较** ——
   * 否则一条命中季度重点的行情评论会挤掉必须被念到的政策稿。
   */
  focus?: readonly FocusItem[];
}

/**
 * 构建 2 天窗口（今天 + 昨天）的必读/商机输入池。
 * - 窗口边界以 REPORT_TZ 下的日期键比对，正确处理时区（如 Asia/Shanghai）。
 * - 今天条目取自 report.sections（已 AI 摘要）；昨天条目取自 history（ai_relevant 且有摘要）。
 * - 无 publishedAt / 超窗口 / 非 finance|gz 的条目一律排除。
 */
export function buildTwoDayExecPool(opts: BuildTwoDayExecPoolOpts): ExecPoolResult {
  const tz = getReportTz();
  const now = opts.now;
  /** 二期：生效重点（空 = 不加权，一期行为）。 */
  const focuses = opts.focus ?? [];
  const tk = opts.today ?? todayKey(now);
  // 昨天：以「今天 00:00 减 24h」再取日期键，规避 DST 边缘（Asia/Shanghai 无 DST）。
  const yk = opts.today
    ? shiftDayKey(opts.today, -1)
    : todayKey(new Date(now.getTime() - 86_400_000));
  const inWindow = (iso: string | Date | undefined): boolean => {
    const k = dateKeyOf(iso, tz);
    return k === tk || k === yk;
  };

  // publishedAt 查表（url → publishedAt），优先 history、补 articles。
  const pubByUrl = new Map<string, string | Date>();
  for (const [url, e] of Object.entries(opts.history)) {
    if (e.publishedAt) pubByUrl.set(url, e.publishedAt);
  }
  for (const a of opts.articles) {
    if (a.publishedAt) pubByUrl.set(a.url, a.publishedAt);
  }

  // excerpt 查表（url → 源站原文摘要）：S5 后评分只认它（AI 摘要不回喂）。
  // 优先 articles（本次抓取，含源站 excerpt），补 history。
  const excerptByUrl = new Map<string, string>();
  for (const a of opts.articles) {
    if (a.excerpt?.trim()) excerptByUrl.set(a.url, a.excerpt);
  }
  for (const [url, e] of Object.entries(opts.history)) {
    if (!excerptByUrl.has(url) && e.excerpt?.trim()) excerptByUrl.set(url, e.excerpt);
  }

  // 汇总「有摘要」的候选（今日来自 report.sections，昨日来自 history）。
  const items = new Map<
    string,
    {
      title: string;
      summary: string;
      cat: "finance" | "gz";
      subcategory?: string;
      excerpt?: string;
      /** 是否**本期正文**（report.sections = 页面底部资讯卡）。见 ExecPoolItem.inBody。 */
      inBody?: boolean;
    }
  >();

  // 今日：report.sections（PASS2 已富集摘要）
  for (const sec of Object.keys(opts.report.sections) as ReportSectionKey[]) {
    const cat = SECTION_TO_CAT[sec];
    if (!cat) continue;
    for (const it of opts.report.sections[sec]) {
      if (!it.summary?.trim()) continue;
      items.set(it.url, {
        title: it.title_cn || it.title_orig || "",
        summary: it.summary,
        cat,
        inBody: true,
        // S5：今日这一路的 summary 是 AI 摘要，另存源站原文供评分使用。
        ...(excerptByUrl.get(it.url) ? { excerpt: excerptByUrl.get(it.url) } : {}),
      });
    }
  }

  // 今日补一路：**漏斗后 kept**（2026-10-04 sc「R2 修复」，授权实施）
  //
  // 为什么必须补：上面那路取自 `report.sections`，而 sections 是 **`display-cap` 之后**
  // 的产物（每源 ≤4 + 板块限额 gz10/biz8/policy12）。于是被展示限额砍掉的**高分条目
  // 永远进不了池** → sc 新口径「必读 = 价值最高（一般分数最高）的 5 条」在当前架构下
  // **不可能达成**。实测 10-04：当天最高分 **80**（广州琶洲南 CBD 公共客厅，业务线[信贷/跨境]）
  // 归 `gz_local`，而该栏当天展示 **0 条** → 从未进池 → 不可能被选为必读。
  //
  // 为什么摘要用 `excerpt` 兜底：kept 里绝大多数条目**没有 AI 摘要**（摘要由 PASS2 生成，
  // 只有进了 sections 的条目才有）→ 不兜底就等于什么都补不进来。
  // `excerpt` 是真实原文截断（实测 305/305 有），信息质量足以让 LLM 选题。
  for (const a of opts.articles) {
    if (items.has(a.url)) continue;
    const cat = RELEVANT_CAT.has(a.category ?? "") ? (a.category as "finance" | "gz") : null;
    if (!cat) continue;
    const summary = (a.summary ?? "").trim() || (a.excerpt ?? "").trim();
    if (!summary) continue;
    // 档位门槛（与宽松池 `buildRelaxedTwoDayPool` 同一把尺子）：**drop 档不进池**。
    // 必要性（实测）：kept 里有大量「过了确定性漏斗但没通过 PASS1 相关性筛选」的条目，
    // 不设门槛时池内 57 条里 29 条（51%）业务线为空 —— 气象预警、交通管制、电竞赛事、
    // 「长征精神永传承」这类内容都会进池。档位门槛挡掉其中最明确无用的 drop 档。
    const scored = scoreBranchRelevance({
      title: a.title_cn || a.title || "",
      // S5：评分优先用源站原文；没有原文时才用（AI）摘要兜底。
      ...(a.excerpt?.trim()
        ? { summary: a.excerpt }
        : summary
          ? { summary }
          : {}),
      ...(a.category ? { category: a.category } : {}),
    });
    if (scored.tier === "drop") continue;
    items.set(a.url, {
      title: a.title_cn || a.title || "",
      summary,
      cat,
      ...(a.excerpt?.trim() ? { excerpt: a.excerpt } : {}),
    });
  }

  // 昨日（及更早，但窗口会滤掉）：history 中已打标相关、有摘要
  for (const [url, e] of Object.entries(opts.history)) {
    if (items.has(url)) continue;
    const cat = RELEVANT_CAT.has(e.category ?? "") ? (e.category as "finance" | "gz") : null;
    if (!cat) continue;
    if (e.ai_relevant !== true) continue;
    if (!e.summary?.trim()) continue;
    items.set(url, {
      title: e.title || "",
      summary: e.summary,
      cat,
      ...(e.subcategory ? { subcategory: e.subcategory } : {}),
      ...(e.excerpt?.trim() ? { excerpt: e.excerpt } : {}),
    });
  }

  // 窗口过滤 + 分类拆分
  const finance: ExecPoolItem[] = [];
  const gz: ExecPoolItem[] = [];
  for (const [url, info] of items) {
    // 必须有真实发布时间且落在两天窗口内；缺发布时间一律排除（遵守时间红线）。
    const p = pubByUrl.get(url);
    if (!p || !inWindow(p)) continue;
    const base: ExecPoolItem = { title: info.title, summary: info.summary, url };
    if (info.subcategory) base.subcategory = info.subcategory;
    if (info.inBody) base.inBody = true;
    // S5：把源站原文带进池条目，供评分使用（不进 LLM —— enc() 是字段白名单）
    if (info.excerpt) base.excerpt = info.excerpt;
    const entry = withWhen(base, p, tk);
    (info.cat === "finance" ? finance : gz).push(entry);
  }

  // 按「分行相关性分值」降序排列（2026-10-04 sc「R3 先做第 1 步」）
  //
  // 为什么在**代码里排**而不是靠 prompt 叮嘱「请按分值选」：LLM 天然倾向选靠前的条目
  // （位置偏置），把高分条目前置比任何措辞都有效，而且**零额外 LLM 成本、随时可回退**。
  // 排序不改变任何判定口径 —— LLM 仍可自由取舍，只是先看到的是高分条目。
  //
  // 截断到 MAX_STRICT_ITEMS：控制提示词体积（见该常量注释）。
  const scoreCache = new Map<string, number>();
  const scoreOf = (it: ExecPoolItem): number => {
    const key = it.url ?? it.title;
    let v = scoreCache.get(key);
    if (v === undefined) {
      v = scoreBranchRelevance({
        title: it.title,
        // S5：只喂**采集侧原文**；无原文时才退回（AI）摘要。
        ...(it.excerpt?.trim()
          ? { summary: it.excerpt }
          : it.summary
            ? { summary: it.summary }
            : {}),
        ...(it.subcategory ? { subcategory: it.subcategory } : {}),
      }).score;
      scoreCache.set(key, v);
    }
    return v;
  };
  //
  // 2026-10-29 sc 口径追加两条排序优先级（**只影响排序，不删条**）：
  //  ① **正文优先**：必读必须是"页面底部看得到"的条 —— 10-29 实测必读 5 条里 4 条
  //     正文无对应卡（加拿大央行/韩央行/博通/央行信贷投向），行长听完在页面上找不到下文。
  //  ② **国家政策优先**：政策稿分数天然低（业务线词表认不出"政策性金融工具"）
  //     → 实测 8000 亿只有 43 分，排在 100 名开外，被 40 条截断挡在 LLM 视野外。
  const bodyRank = (it: ExecPoolItem): number => (it.inBody ? 1 : 0);
  const policyRank = (it: ExecPoolItem): number =>
    isNationalPolicyText(`${it.title} ${it.excerpt ?? it.summary ?? ""}`) ? 1 : 0;
  /**
   * 二期（2026-11-28）：排序用总分 = 基础分 + 经营关注度分（≤30，独立计算）。
   *
   * - `focuses` 为空 → 直接返回基础分，**不进入匹配**：一期行为逐位一致（零回归）。
   * - 只落在 `byRank` 的**第三顺位**：正文优先 / 国家政策优先仍是硬优先。
   * - 匹配只用 `excerpt`（采集侧原文）；无 excerpt 时不喂 `summary`（AI 摘要自证循环）。
   */
  const finalCache = new Map<string, number>();
  const finalOf = (it: ExecPoolItem): number => {
    const base = scoreOf(it);
    if (!focuses.length) return base;
    const key = it.url ?? it.title;
    const hit = finalCache.get(key);
    if (hit !== undefined) return hit;
    const v = applyFocus(
      { title: it.title, ...(it.excerpt?.trim() ? { excerpt: it.excerpt } : {}) },
      base,
      focuses,
    ).finalScore;
    finalCache.set(key, v);
    return v;
  };
  /**
   * 2026-12-09 sc 授权 A 方案：行情稿「交易日归属」降权。
   * 从标题/原文识别这条稿讲的是哪天收盘；识别失败或归属日早于报告应覆盖交易日 → 排到池尾。
   * ⚠️ 只降权不删条 —— 「一天跌 10 个点」仍值得关注，放文章稿即可。
   * 落第四顺位：正文优先 / 国家政策优先 / 经营重点加权都不受影响。
   */
  const mdCache = new Map<string, number>();
  const mdPenaltyOf = (it: ExecPoolItem): number => {
    const key = it.url ?? it.title;
    const hit = mdCache.get(key);
    if (hit !== undefined) return hit;
    const sig = detectMarketDate(it.title, it.excerpt?.trim() || it.summary || "", tk);
    // 报告日 12-09 早上该播的是**美东 12-08 收盘** → 期望交易日 = 报告日前一日。
    const expectedMd = shiftDayKey(tk, -1);
    // 归属日识别成功 → 按实际归属日判新旧；失败 → 用 URL 发布日期做时效代理；
    // 两者都没有 → 固定降权（保守：不确定的行情稿不占必读席位）。
    // ⚠️ 不能用 `|| 12`：stalenessPenalty 返回 0（当日最新稿）是合法值，不能被当成 falsy 覆盖。
    const pub = publishDateFromUrl(it.url);
    const p = sig.marketDate
      ? marketDatePenalty(sig, expectedMd)
      : sig.isMarket
        ? (pub ? stalenessPenalty(pub, tk) : 12)
        : 0;
    mdCache.set(key, p);
    return p;
  };
  const byRank = (a: ExecPoolItem, b: ExecPoolItem): number =>
    bodyRank(b) - bodyRank(a) ||
    policyRank(b) - policyRank(a) ||
    finalOf(b) - finalOf(a) ||
    mdPenaltyOf(a) - mdPenaltyOf(b);
  finance.sort(byRank);
  gz.sort(byRank);
  if (finance.length > MAX_STRICT_ITEMS) finance.length = MAX_STRICT_ITEMS;
  if (gz.length > MAX_STRICT_ITEMS) gz.length = MAX_STRICT_ITEMS;

  // 兜底：严格池过薄 → 用「今天 + 昨天」两天汇总补齐（2026-08-31 修复）。
  // 噪声控制沿用展示层滚动并入（D-008）的三态门槛，避免灌入个股半年报/外文股市噪声。
  if (finance.length + gz.length < MIN_STRICT_ITEMS) {
    const used = new Set<string>();
    for (const it of [...finance, ...gz]) if (it.url) used.add(it.url);
    for (const r of buildRelaxedTwoDayPool(opts, tz, tk, yk, used)) {
      (r.cat === "finance" ? finance : gz).push(r.item);
    }
    // 兜底追加会打乱上面的排序（正文优先 / 政策优先），重排一次保持一致。
    finance.sort(byRank);
    gz.sort(byRank);
  }

  // S6（2026-10-06 sc 授权）：池定稿前做一次**同主题终选** —— 每簇只留信息量最大者。
  return {
    finance: pruneHomogeneousTopics(finance),
    gz: pruneHomogeneousTopics(gz),
    ipo: buildIpoPool(opts),
  };
}

/**
 * 同主题终选（S6）：同一主题簇里只保留**分值最高**的一条。
 *
 * ## 为什么是「做减法」而不是「给重复内容设 penalty」
 * 惩罚项要调阈值、要解释、还会在不同池规模下漂移；而池子本来就是「候选集」——
 * 同质条目多占一个位置，就等于把另一个主题挤出去。直接砍掉更省心也更好解释。
 *
 * ## 判据（10-05 exec 池 30 条实测标定）
 *  **共享 ≥1 个主体锚 + 锚集合 Jaccard ≥ 0.8**
 *  - 主体锚 = `subjectAnchors()`：排除数字锚与 `GENERIC_ANCHORS`（广州/广东/央行…）。
 *    没有它，「国庆假期，广州警方…」与「国庆假期，广州东至新塘…」会因共享 `广州` 被并成一类。
 *  - Jaccard ≥0.8：光有「共享 1 个主体锚」太宽 —— 实测「个人投资者涌入新上市ETF」与
 *    「A股新股首日零破发」共享锚 `上市`（Jaccard 0.5）会被**误并**；抬到 0.8 后该误并消失，
 *    而真同质的黄金簇（4 条锚集合都是 `{黄金}`，Jaccard 1.0）照常合并。
 *
 * 实测效果（10-05 池）：黄金 4 条 → 留 1（「港交所推出人民币计价黄金期货」74 分，
 * 是事件性新闻；被砍的 3 条是行情评论/技术分析）。其余 26 条一条未动。
 *
 * ⚠️ 只在**同一栏内**合并（finance 与 gz 不互相合并）—— 两栏喂给不同槽位，跨栏合并会丢信息。
 * ⚠️ 保留原顺序（只标记删除，不重排）：上游已按「档位 → 分值」排好，重排会破坏既有优先级。
 */
export function pruneHomogeneousTopics(items: ExecPoolItem[]): ExecPoolItem[] {
  if (items.length < 2) return items;
  const info = items.map((it) => ({
    title: it.title,
    fp: eventFingerprint(it.title),
    score: scoreBranchRelevance({
      title: it.title,
      ...(it.excerpt?.trim()
        ? { summary: it.excerpt }
        : it.summary
          ? { summary: it.summary }
          : {}),
      ...(it.subcategory ? { subcategory: it.subcategory } : {}),
    }).score,
  }));
  const drop = new Set<number>();
  for (let i = 0; i < info.length; i++) {
    if (drop.has(i)) continue;
    for (let j = i + 1; j < info.length; j++) {
      if (drop.has(j)) continue;
      if (!isSameTopic(info[i].fp, info[j].fp, info[i].title, info[j].title)) continue;
      // 同主题 → 砍掉分值低的那条；同分时砍**后面**那条（保持确定性 + 靠前者优先）
      drop.add(info[i].score >= info[j].score ? j : i);
      if (drop.has(i)) break;
    }
  }
  return items.filter((_, i) => !drop.has(i));
}

/** 同主题判定：共享 ≥1 个主体锚 + 锚集合 Jaccard ≥ 0.8（见 `pruneHomogeneousTopics` 注释）。 */
function isSameTopic(a: Set<string>, b: Set<string>, ta?: string, tb?: string): boolean {
  if (a.size === 0 || b.size === 0) return false;
  if (sharedSubjectAnchors([...a], [...b]) < 1) return false;
  if (jaccard(a, b) >= TOPIC_MERGE_JACCARD) return true;
  // 2026-10-29 sc 授权（方案 C）：**措辞差异兜底**。
  //
  // 为什么需要：同一事件的不同信源常常「实体锚一致、数字锚不一致」，Jaccard 被判到 0.5 以下
  // 而合不上。实测 10-29 三条同题稿：
  //   「8000亿元新型政策性金融工具投放完成，资金到位节奏快于预期」= {政策性金融工具, #8000亿元}
  //   「8000亿新型政策性金融工具投放完成，基建有望加速跑」        = {政策性金融工具}（无数字锚）
  //   「2026年8000亿元新型政策性金融工具完成投放」               = {政策性金融工具, #2026年, #8000亿元}
  //   → 两两 Jaccard 0.33~0.67，全部漏并，在 exec 池里连占 3 个候选位。
  //
  // 判据：**已共享 ≥1 个主体锚**（同一主体在谈同一主题）∧ 标题 Dice ≥ 0.55。
  // ⚠️ 阈值 0.55 是 8 期 1145 条实测标定：多合并 1 对、**零误并**。
  // ⛔ **不可改成「只算主体锚的 Jaccard」**（试过）：实测多合并 38 条且全是误并
  //    —— 「主动ETF发行火速定档」⇋「多只宽基ETF放量拉升」⇋「AI软件爆发涨停」会被并成一簇，
  //    「保险业要精准对接」⇋「中国人寿」⇋「北京市副市长」同理。数字锚是唯一区分力，不能剔。
  if (ta && tb && titleSimilarityDice(ta, tb) >= TOPIC_MERGE_DICE) return true;
  return false;
}

/**
 * 宽松兜底池：从「今天 articles + 昨天/今天 history」捞回两天窗口内的 finance|gz 条目。
 *
 * 与严格池的区别：**不要求 AI 摘要、不要求 ai_relevant=true** —— 实测两天窗口内
 * 275 条里 264 条未打标、仅 5 条有 summary，严格口径几乎全灭。摘要用
 * `summary || excerpt || title` 兜底（history 305/305 有 excerpt，且为真实内容）。
 *
 * 噪声控制沿用展示层 D-008 的三态门槛：
 *   ai_relevant=true 放行 / false 硬排除 / 未打标需 scoreBranchRelevance().tier !== "drop"。
 * 排序：有 AI 摘要优先 → 档位（must_read > insight > context）→ 分行相关性分数。
 */
function buildRelaxedTwoDayPool(
  opts: BuildTwoDayExecPoolOpts,
  /** 报告时区；REPORT_TZ 未设置时为 undefined（Intl 回落到系统时区，与 dateKeyOf 一致）。 */
  tz: string | undefined,
  /** 今天日期键。单测注入 today 时可能为 undefined，此时窗口比较恒 false（保守）。 */
  tk: string | undefined,
  yk: string | undefined,
  used: Set<string>,
): Array<{ cat: "finance" | "gz"; item: ExecPoolItem }> {
  const inWindow = (iso: string | Date | undefined): boolean => {
    const k = dateKeyOf(iso, tz);
    // 无发布时间 → 无法判定是否落在两天窗口内，一律不纳入（遵守「时间真实性」红线，
    // 绝不用抓取时间兜底）。
    if (!k) return false;
    return k === tk || k === yk;
  };
  const TIER_PRIO: Record<string, number> = { must_read: 0, insight: 1, context: 2, drop: 3 };
  const seen = new Set<string>();
  const cands: Array<{
    cat: "finance" | "gz";
    item: ExecPoolItem;
    hasSummary: boolean;
    prio: number;
    score: number;
  }> = [];

  const consider = (
    raw: {
      url?: string;
      title?: string;
      summary?: string;
      excerpt?: string;
      category?: string;
      subcategory?: string;
      publishedAt?: string | Date;
      ai_relevant?: boolean;
    },
    /** true=今日抓取条目（须有真实发布时间且落在两天窗口内）；
     *  false=历史库条目（硬排除已判不相关 + 两天窗口）。缺发布时间一律排除（时间红线）。 */
    fromToday: boolean,
  ): void => {
    const url = raw.url;
    if (!url || seen.has(url) || used.has(url)) return;
    const cat = RELEVANT_CAT.has(raw.category ?? "") ? (raw.category as "finance" | "gz") : null;
    if (!cat) return;
    if (fromToday) {
      // 今日抓取：必须有真实发布时间且落在两天窗口内（遵守时间红线：缺发布时间一律不要）。
      const k = dateKeyOf(raw.publishedAt, tz);
      if (k !== tk && k !== yk) return;
    } else {
      if (raw.ai_relevant === false) return; // 硬排除（历史已判为不相关）
      if (!inWindow(raw.publishedAt)) return; // 只看今天 + 昨天（缺发布时间 → 不在窗口）
    }
    const summary = (raw.summary ?? "").trim();
    const rawExcerpt = (raw.excerpt ?? "").trim();
    const scored = scoreBranchRelevance({
      title: raw.title ?? "",
      // S5：评分优先用源站原文，AI 摘要只作兜底。
      ...(rawExcerpt ? { summary: rawExcerpt } : summary ? { summary } : {}),
      ...(raw.category ? { category: raw.category } : {}),
      ...(raw.subcategory ? { subcategory: raw.subcategory } : {}),
    });
    // 三态门槛（与展示层滚动并入同口径）：已打标 true 放行；未打标需非 drop 档。
    if (raw.ai_relevant !== true && scored.tier === "drop") return;
    seen.add(url);
    cands.push({
      cat,
      item: withWhen(
        {
          title: raw.title ?? "",
          summary: summary || rawExcerpt || raw.title || "",
          url,
          ...(rawExcerpt ? { excerpt: rawExcerpt } : {}),
        },
        raw.publishedAt,
        tk,
      ),
      hasSummary: !!summary,
      prio: TIER_PRIO[scored.tier] ?? 2,
      score: scored.score,
    });
  };

  // 今天：本次抓取（经 9 道过滤后保留的条目，均有真实发布时间）—— 按两天窗口纳入
  for (const a of opts.articles) {
    const x = a as unknown as { subcategory?: string };
    consider(
      {
        url: a.url,
        title: a.title_cn || a.title,
        ...(a.summary ? { summary: a.summary } : {}),
        ...(a.excerpt ? { excerpt: a.excerpt } : {}),
        ...(a.category ? { category: a.category } : {}),
        ...(x.subcategory ? { subcategory: x.subcategory } : {}),
        ...(a.publishedAt ? { publishedAt: a.publishedAt } : {}),
      },
      true,
    );
  }
  // 昨天（以及今天被跨天判重剔除的）：历史库补回 —— 走严格窗口 + 硬排除
  for (const [url, e] of Object.entries(opts.history)) {
    consider(
      {
        url,
        ...(e.title ? { title: e.title } : {}),
        ...(e.summary ? { summary: e.summary } : {}),
        ...(e.excerpt ? { excerpt: e.excerpt } : {}),
        ...(e.category ? { category: e.category } : {}),
        ...(e.subcategory ? { subcategory: e.subcategory } : {}),
        ...(e.publishedAt ? { publishedAt: e.publishedAt } : {}),
        ...(e.ai_relevant === undefined ? {} : { ai_relevant: e.ai_relevant }),
      },
      false,
    );
  }

  cands.sort((a, b) => {
    if (a.hasSummary !== b.hasSummary) return a.hasSummary ? -1 : 1;
    if (a.prio !== b.prio) return a.prio - b.prio;
    return b.score - a.score;
  });
  return cands.slice(0, MAX_RELAXED_ITEMS).map((c) => ({ cat: c.cat, item: c.item }));
}

/**
 * 广东地区 IPO 池（**2 天窗口**，与 finance/gz 池、口播/横滑同窗）。
 *
 * 2026-09-16 用户口径修正（原为 7 天窗）：
 *   用户原话「所有要变成口播的，全部是 2 天窗，保持一致。只有最下面的信息清单，IPO 是 7 天。」
 *   本池喂给 exec 提示词的 `guangdong_ipo` 槽位 → 其产出（`spoken`）直接进口播，
 *   被引用的条目还会被写进商机洞察 → **属于「要变成口播的」**，必须同窗。
 *   实证（用户手动跑后反馈）：7 天窗让 09/14 的「优邦科技注册生效」被 LLM 写成
 *   「今日商机洞察」，而当天 2 天窗口内的口播/横滑根本没有这张卡 —— 播报与卡面不同源。
 *   底部「广东IPO动态」完整列表仍为 7 天（`IPO_LIST_WINDOW_DAYS`，由 side-gd-ipo 构建），
 *   与本池互不影响。
 *
 * ⚠️ 窗口判定用 `recentMmddSet`（与口播/横滑**同一实现**，见 `utils/time.ts`）：
 *   - `sections.ipo` 分支**必须**按 `it.date` 过滤 —— 原实现该分支无任何时间过滤
 *     （7 天窗形同虚设），这是 09/14 旧数据能进池的直接原因；
 *   - `articles` 分支把 `publishedAt` 在报告时区下归一到 MM/DD 再比。
 *   缺日期一律排除（时间真实性红线：绝不用抓取时间兜底）。
 *
 * `SECTION_TO_CAT.ipo = null`：IPO 不是必读/商机素材，只是口播 guangdong_ipo 段
 * 与板块展示用，因此不并入 finance/gz，避免污染必读/商机。
 *
 * 来源（按优先级）：report.sections.ipo（今日 side-output 构建 + 历史滚动并入）
 * → 不足时补 opts.articles 里的 gd-ipo/ipo 条目（摘要可能为空，用 excerpt 兜底）。
 */
function buildIpoPool(opts: BuildTwoDayExecPoolOpts): ExecPoolItem[] {
  const tz = getReportTz();
  const today = opts.today ?? todayKey(opts.now);
  const allowed = recentMmddSet(IPO_VOICE_WINDOW_DAYS, today);
  /** publishedAt（任意形态）→ 报告时区下的 MM/DD；缺/非法 → undefined（红线：不兜底）。 */
  const mmddOf = (iso: string | Date | undefined): string | undefined => {
    const k = dateKeyOf(iso, tz);
    return k ? `${k.slice(5, 7)}/${k.slice(8, 10)}` : undefined;
  };
  const out = new Map<string, ExecPoolItem>();
  /** 广东口径（P1-1）：横滑/口播只面向广东企业，外省 IPO 不得进 LLM 的 guangdong_ipo 槽位。 */
  const isGd = (title: string, summary: string, tags?: string[]): boolean =>
    (tags ?? []).includes("粤") || isGdIpoCandidate(title, summary);

  for (const it of opts.report.sections.ipo ?? []) {
    if (!it.url) continue;
    const summary = (it.summary || "").trim();
    if (!summary) continue;
    if (!allowed.has(it.date)) continue; // 2 天窗（与口播/横滑同窗）
    const title = it.title_cn || it.title_orig || "";
    // ⚠️ 2026-09-10 回检 P1-1：此前把 sections.ipo **不预过滤**整块喂 LLM，而
    // sections.ipo 里含港交所「全国递表」条目（外省企业）→ 可能被写进「广东IPO」口播。
    if (!isGd(title, summary, it.tags)) continue;
    // 🔴 2026-10-19 sc：「例行的，都不配进入口播。」本池喂给 exec 的 guangdong_ipo 槽位 →
    // 必须与 `buildGdIpoSpoken` 同一排除口径，否则 LLM 稿仍在说
    // 「多家企业披露辅导进展」= 两条外发通道口径打架。
    // 2026-11-10 补充：**选择口径**（念哪几家）不在这里收敛——本阶段 buildGdIpo 尚未
    // 执行、拿不到完整 IPO 列表；最终由组合根在 voice 拼装后把精简行写回 store 的
    // push_line（spoken 原稿保留，供口播兜底与回溯），notify 优先读 push_line。
    // 此处只保留「排除例行」这一道 LLM 素材闸门，避免把明显无价值的内容送进提示词。
    if (isRoutineIpoItem(it)) continue;
    out.set(it.url, withWhen({ title, summary, url: it.url }, it.date, today));
  }
  // 今日抓取的 gd-ipo/ipo 条目（sections 里可能还没有 —— 取决于 side-output 执行顺序）
  for (const a of opts.articles) {
    const cat = a.category ?? "";
    if (cat !== "gd-ipo" && cat !== "ipo") continue;
    if (!a.url || out.has(a.url)) continue;
    const mmdd = mmddOf(a.publishedAt);
    if (!mmdd || !allowed.has(mmdd)) continue; // 2 天窗；缺发布时间 → 排除
    const title = a.title_cn || a.title || "";
    const summary = (a.summary || a.excerpt || "").slice(0, 120);
    if (!isGd(title, summary)) continue; // 同上：全国 ipo 条目不进广东IPO 口播
    // 同口径排除季度例行报送（这一路没有 ReportItem → 用文本版判定，终态与本函数上方一致）
    if (isRoutineTutoringReport(title, summary)) continue;
    out.set(a.url, withWhen({ title, summary, url: a.url }, a.publishedAt, today));
  }
  return [...out.values()].slice(0, 20);
}

/**
 * 收集「今天 + 昨天」两天的**可评分**文章池（供评分层兜底 / 护栏使用）。
 *
 * 与 buildTwoDayExecPool 的区别：本函数**不要求条目已有 summary**
 * （SKIP_AI 下历史条目普遍无摘要，buildTwoDayExecPool 会因无摘要全部滤掉），
 * 因此可在零 LLM 下驱动 scoreBranchRelevance 兜底生成必读/商机。
 *
 * 必要性（2026-08-29 实测）：用户 6-8 点跑，跨天判重后「今天」常只剩 10 余条新条目，
 * 且多为低信号 → 只看今天的兜底会产出空必读。昨日白天的重要条目虽被判重剔除出当日池，
 * 但仍在历史库中，必须捞回才能覆盖「今天+昨天」两天。
 *
 * 来源：本次抓取 articles（今天）+ 历史库 history（补回昨日）。按 url 去重。
 */
export interface ScorablePoolEntry {
  title: string;
  category?: string;
  subcategory?: string;
  source?: string;
  sourceId?: string;
  summary?: string;
  url?: string;
  locale?: string;
}

export function collectTwoDayArticles(opts: {
  history?: Record<string, ExecPoolHistoryEntry>;
  articles?: ExecPoolArticle[];
  today?: string;
}): ScorablePoolEntry[] {
  const tz = getReportTz();
  const tk = opts.today ?? todayKey();
  const yk = shiftDayKey(tk, -1);
  const out = new Map<string, ScorablePoolEntry>();
  const inWindow = (iso: string | Date | undefined): boolean => {
    const k = dateKeyOf(iso, tz);
    return k === tk || k === yk;
  };

  // 今天：本次抓取（经窗口/判重后的保留条目）。
  // 必须有真实发布时间且落在两天窗口内；缺发布时间一律排除（遵守时间红线）。
  for (const a of opts.articles ?? []) {
    if (!a.url) continue;
    if (!inWindow(a.publishedAt)) continue;
    const x = a as unknown as { subcategory?: string; source?: string; sourceId?: string; locale?: string };
    out.set(a.url, {
      title: a.title ?? "",
      category: a.category,
      ...(x.subcategory ? { subcategory: x.subcategory } : {}),
      ...(x.source ? { source: x.source } : {}),
      ...(x.sourceId ? { sourceId: x.sourceId } : {}),
      ...(a.summary ? { summary: a.summary } : {}),
      ...(x.locale ? { locale: x.locale } : {}),
      url: a.url,
    });
  }
  // 昨天（及今天）：历史库补回被跨天判重剔除的条目
  for (const [url, e] of Object.entries(opts.history ?? {})) {
    if (out.has(url) || !inWindow(e.publishedAt)) continue;
    const x = e as unknown as { source?: string; sourceId?: string; locale?: string };
    out.set(url, {
      title: e.title ?? "",
      category: e.category,
      ...(e.subcategory ? { subcategory: e.subcategory } : {}),
      ...(x.source ? { source: x.source } : {}),
      ...(x.sourceId ? { sourceId: x.sourceId } : {}),
      ...(e.summary ? { summary: e.summary } : {}),
      ...(x.locale ? { locale: x.locale } : {}),
      url,
    });
  }
  return [...out.values()];
}

/** YYYY-MM-DD 加减 n 天，返回 YYYY-MM-DD（纯字符串运算，规避时区）。 */
function shiftDayKey(key: string, deltaDays: number): string {
  const [y, m, d] = key.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d) + deltaDays * 86_400_000);
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "UTC",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(dt);
}
