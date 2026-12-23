/**
 * 报告领域模型（契约层 · 零逻辑）。
 *
 * 报告以 sections 驱动渲染；AI 只负责创作，代码负责校验与落位。
 * 5 个板块对应 5 个 tab（红线 #2：最终归属由内容判定，不由 sourceId/category 决定）。
 */

/** 地域标记（gzinfo types.ts Locale 同名）：gz=广州辖区 / national=全国 / overseas=海外。 */
import type { IndexQuote, TickerAnalysis, WatchlistPick } from "./market";
import type { RedchipBadge, RedchipPanel } from "./redchip";
import type { ResearchPanel } from "./research";
export type Locale = "gz" | "national" | "overseas";

/** 报告板块键（5 个 tab）。 */
export type ReportSectionKey =
  | "gz_local"
  | "biz_insight"
  | "policy_market"
  | "tech"
  | "ipo";

/**
 * 板块顺序即 tab 顺序（渲染 tab / 口播 / 兜底必读统一消费此常量，禁止各处重复定义）。
 *
 * ⚠️ 渲染契约：**空板块自动隐藏**（`full.ts` 的 tab 过滤为 `count > 0 || alwaysShow`，
 * 仅 `gz_local` 为 alwaysShow —— 即使 0 条也常驻并显示「今日暂无…」以免被误判为漏采）。
 * 即 tab 数 = 非空板块数 + 1。2026-09-14 审计 P0-2（四主板块全空、产物只剩 3 个 tab）
 * 曾被误读为「渲染退化」—— 实为**上游数据为空**，本常量与渲染过滤本身无问题。
 * 该契约现由 tests/render-invariants.test.ts ①②③ 锁定。
 */
export const SECTION_ORDER: ReportSectionKey[] = [
  "gz_local",
  "biz_insight",
  "policy_market",
  "tech",
  "ipo",
];

/** 板块中文标签（契约层单一真源）。 */
export const SECTION_LABELS: Record<ReportSectionKey, string> = {
  gz_local: "广州本地",
  biz_insight: "业务启示",
  policy_market: "政策与市场",
  tech: "科技前沿",
  ipo: "IPO 动态",
};

/** 业务红线 #2/#3 的落地：板块归属、客户群、风险全部由内容判定产出。 */

export interface ReportItem {
  /**
   * 稳定条目 ID（A2 地基，**跨期可比、可寻址**）。
   * 由 url 确定性派生（`utils/item-id.ts::itemIdOf`），同一 url 在任何一期得到同一值。
   * 二期依赖它的能力：B1 检索落点 / A3 增量三态 / B2 主题时间线 / C1 客群视图 / E2 导出。
   * 老报告（无此字段）在渲染前由 `assemble/item-id.assignItemIds` 补齐，幂等。
   */
  id?: string;
  url: string;
  title_cn: string;
  title_orig?: string;
  source: string;
  source_type: "official" | "media";
  /** MM/DD（展示格式）。 */
  date: string;
  /** 完整 ISO 发布时间（enrich 期填充；展示层继续用 MM/DD）。取不到真实发布时间则留空，不兜底抓取时间。 */
  published_at?: string;
  /**
   * 六大经营领域归属（第一期新增；与五大内容分类正交，不替代 sections）。
   * primary_domain 唯一；related_domains 可多个。由内容词表确定性判定（assemble 期写）。
   */
  primary_domain?: string;
  related_domains?: string[];
  /**
   * 命中的经营重点（二期）。只记 M2/M3 —— M1（+0~3）是宽泛关联，
   * 若也打标会让几乎每条资讯都挂标签、首页变成彩色噪音（规格 5.2「避免过多标签」）。
   * 排序时 M1 仍参与加权（见 focus-scoring），此字段仅用于展示与追溯。
   */
  focus_hits?: ReportFocusHit[];
  /** ≤90 字，结构 = 发生了什么 + 关键数字 + 所以呢。 */
  summary: string;
  /**
   * D4 截断摘要处置留痕（2026-12-19 拍板 D=②：保留标题、清空摘要）。
   * `degrade()` 对 R15 命中条目清空 summary 时置 true；渲染照常（无摘要），
   * 回检 K8 不再把这类「已按 D4 清空」的条目记为 empty-summary 残缺。
   */
  summaryCleared?: boolean;
  /** 3=今日必知 / 2=默认 / 1=折叠。 */
  importance: 1 | 2 | 3;
  /** 板块内排序，由代码生成。 */
  rank: number;
  /**
   * 跨日重复「续报」标（D4 `cross-day-gate`，2026-12-19）。
   * 仅当条目 URL/归一化标题在近 3 日 history sections 出现过时写入 `{state:"followup"}`；
   * 旧报告/未命中条目缺省。渲染层复用 `renderDeltaBadge` 显示「续报」徽章。
   */
  delta?: DeltaMark;
  tags: string[];
  /** gz | national | overseas。 */
  locale: "gz" | "national" | "overseas";
  locale_evidence?: string;
  tier?: import("./source").SourceTier;
  market?: "a-share" | "hk" | "us";
  ipoStage?: string;
  listedDate?: string;
  officialUrl?: string;
  officialLabel?: string;
  gdBasis?: string;
  ipoMeta?: string;
  ipoCity?: string;
  /**
   * 红筹线索徽章（2026-09-15 · plan-redchip-crawl-push §2.2）。
   *
   * ⚠️ 无状态源红线：**只由实体匹配产出**（港交所申请编号 / 归一化企业名 / 股票代码），
   * 绝不因为「条目来自红筹数据源」而打标；匹配失败则不打标（T7）。
   */
  redchip?: RedchipBadge;
}

export interface ReportInsight {
  topic: string;
  tags: string[];
  impact: string;
  /**
   * 事实由头（2026-12-01 sc）：一句话交代「发生了什么」，让商机有来龙去脉。
   * 20-30 字、客观陈述源条目事实，不给建议、不复述影响（那是 impact 的活）。
   * 与 topic/impact 同源同次 LLM 产出；缺省时卡片与口播都不显示（历史报告兼容，不需回填）。
   */
  basis?: string;
  /**
   * @deprecated 2026-10-01 sc 口径：**全篇不输出操作建议/行动指引** ——
   * 商机只客观呈现「事实 + 影响」。本字段已停止生成、卡片与口播均不再渲染，
   * 仅保留以兼容历史 `history/<date>/` 数据（旧数据仍有值，渲染层已忽略）。
   */
  action?: string;
  /** 客户群细分（零售AUM / 中高端客群 / 普惠小微）；缺省归其他业务线。 */
  segments?: string[];
  /**
   * **口播与卡面共用的「方向名」**（2026-09-30 sc 口径：标签同源）。
   *
   * 背景：口播按客群归并时会自拟实质方向名（如「本地消费场景」），而卡面 chip 只认
   * `segments` 原值 → 行长在车里听到「本地消费场景方面」，到页面按这四个字找不到入口。
   *
   * 故由 LLM 在 `insights[]` 上给出 `group`，**卡面 chip 文案与口播组名都读它**（单一真源）；
   * 缺省时两侧各自回落到 `segments` 的既有短名（渲染 `SEG_SHORT` / 口播 `segSpeak`）。
   * 注意：`segments` 仍是**筛选/统计口径**（`data-seg` 不受本字段影响）。
   */
  group?: string;
  sources?: Array<{ title: string; url: string }>;
  related_url?: string;
  /** A3 增量三态标注。 */
  delta?: DeltaMark;
  /**
   * D5 洞察-来源矛盾「观察标」（2026-12-19）：`checkInsightContradiction` 命中时写入理由，
   * 只告警不丢条（连续一周无误报后再考虑丢弃）。缺省 = 未命中/老报告。
   */
  watch?: string[];
  /**
   * 商机库存补位来源日（2026-12-20「新鲜优先，遗珠补位」）：仅当该条洞察来自近 3 日
   * 库存遗珠时为该条原终稿的报告日 YYYY-MM-DD；今日新鲜线索不带本字段。
   * 页面据此显示「补看 · MM/DD · 前天」徽章，口播据此加「另外补一条前天的存量高分线索」。
   */
  carried_from?: string;
  /** C2 商机成熟度（阶段 + 依据词 + 按阶段给出的下一步动作）。 */
  maturity?: MaturityMark;
}

/**
 * 管理关注（2026-11-28 重构 · sc 定向修订任务书 任务二）。
 *
 * 产品定位：回答「从今天的信息里，有哪些值得**管理层**进一步了解的管理问题」——
 * 不是今日必读的摘要，也不是风险预警的复述。六模块各答一问，管理关注必须独立成题。
 *
 * 生成在 `services/assemble/attention.ts`（1 次批量 LLM + 确定性校验），
 * 渲染层只读不判断。**没有独立议题时整块不展示**（空数组或缺省）。
 *
 * 边界（任务书 3.5）：公开信息基础上的经营研判，不是行内管理指令 ——
 * 不得虚构本行数据、不得把外部变化表述为本行已受影响、不得用命令式语言。
 */
export interface ReportAttention {
  /** 稳定标识（同日重跑顺序稳定，供前端锚点与评估对齐）。 */
  id: string;
  /** 管理关注主题：一句话说清「值得管理层关注什么问题」。 */
  topic: string;
  /** 关注依据：相关事件与关键事实（不是标题复述，必须能在来源里核到）。 */
  rationale: string;
  /** 管理意义：为什么值得关注（审慎措辞，写「值得关注/建议进一步了解」，不写指令）。 */
  significance: string;
  /** 关联经营领域（≥1；**≥2 才算跨条线**，不再看标签数量）。 */
  domains: string[];
  /** 关联来源：必须来自当日候选条目，可点回原文。 */
  source_urls: string[];
  /**
   * 来源候选编号（第二轮修订 3.5）：必须来自本次输入候选；
   * 领域与事实的归属都按它核对，不按 LLM 自报的 URL 集合信任。
   */
  source_candidate_ids?: string[];
  /** 从候选事实里摘录出的支撑事实（第二轮修订 3.5；内部字段，页面不展示）。 */
  supporting_facts?: string[];
  /**
   * D6 重点专题提级（2026-12-20）：命中的年度/季度 S 级重点名称（如「小微普惠」）。
   * LLM 覆盖条与规则兜底条都会带；页面据此打「重点专题命中」标，口播照常念 topic/significance。
   */
  promoted_focus?: string[];
  /** 跨条线关联说明：domains ≥2 且来自 ≥2 条候选时必填，并需明确说出涉及的领域。 */
  cross_domain_link?: string;
  /** 判断置信度（内部用，不在页面展示技术分数）。 */
  confidence?: DeltaConfidence;
}

/**
 * 增量三态（A3，2026-09-17）：这条内容相对**昨日及更早**是新增、续报还是有了新进展。
 *
 * 由 `services/assemble/delta.ts` 复用**事件记忆判重链**（`findMatchingEvent` +
 * `computeNovelty`）算出并写进契约；渲染层只读不判定（保持渲染零业务判定）。
 */
export type DeltaState = "new" | "followup" | "changed";

/**
 * 三态判定的内部置信度（2026-11-28）。
 *
 * 只进日志与评估，**不在页面展示技术分数**（行长不需要看 0.42 这种数）。
 * 语义：
 *  - `high`：事件匹配与新增事实都明确（changed 有新事实锚点 / new 无任何命中）；
 *  - `medium`：事件匹配基本明确，但新增事实不充分（判成续报的确定命中）；
 *  - `low`：仅宽泛主题相似（相似度偏低的命中）—— 允许判 followup，但**不得据此合并事件**。
 */
export type DeltaConfidence = "high" | "medium" | "low";

export interface DeltaMark {
  state: DeltaState;
  /** 续报时为「第几期」（= 历史播报次数 + 1）；新增时不填。 */
  issueNo?: number;
  /**
   * 变更时列出的新进展（≤2 条，让读者一眼看出「新在哪」）。
   *
   * 🔴 2026-11-28：**changed 必须有至少 1 条可核验新事实**，否则不得判 changed
   * （说不出新在哪的「有进展」比标成续报更误导）。锚点已去掉内部前缀符，可直接展示。
   */
  highlights?: string[];
  /** 判定置信度（内部用，不展示给读者）。 */
  confidence?: DeltaConfidence;
}

/**
 * 商机成熟度（C2，2026-09-17）—— 公开信息的**演进阶段**，不是行内跟进状态。
 *
 * 三档：`clue` 线索（仅规划/意向）→ `progress` 推进（已进入程序：招标/获批/签约/开工）
 * → `landed` 落地（已完成：开业/投产/上线/竣工/交付）。
 *
 * ⚠️ 「落地」只表示**公开信息显示动作已完成**，不代表本行已介入 ——
 * 行内跟进状态属另外的合规议题，本项目不采集、不呈现。
 */
export type MaturityStage = "clue" | "progress" | "landed";

export interface MaturityMark {
  stage: MaturityStage;
  /** 判定依据词（命中的原词，供读者回原文核对；无把握时缺省）。 */
  evidence?: string;
  /**
   * @deprecated 2026-10-01 sc 口径：**「下一步」动作库已删除** ——
   * 全篇只客观呈现事实与影响，不输出操作建议/行动指引。本字段已停止生成、卡片不再渲染，
   * 仅保留以兼容历史 `history/<date>/` 数据。
   */
  nextStep?: string;
}

export interface ReportMustRead {
  url: string;
  why: string;
  title?: string;
  /** A3 增量三态标注（渲染为卡片上的小徽章）。 */
  delta?: DeltaMark;
}

/**
 * 今日经营重点单条（2026-11-28 三轮重构）。
 *
 * 由 `services/assemble/brief.ts` 的一次批量 LLM 生成，只写三段式正文；
 * 标题/URL/领域/状态/重要性一律由既有报告字段回填，LLM 不得自带 URL 或数字。
 * 缺省时渲染层回退到 must_read + body.summary（历史日报兼容）。
 */
export interface ReportBriefPriority {
  /** 回填后的标题（来自 must_read / sections） */
  title: string;
  url?: string;
  /** 首屏一句话变化（≤40 字） */
  short: string;
  /** 发生了什么 */
  what: string;
  /** 经营应对建议（2026-12-20 起合并原「对经营意味着什么」与「接下来关注什么」两段） */
  impact: string;
  /** @deprecated 2026-12-20 合并入 impact；仅历史归档/旧版 brief 链路仍可能带值，展示时并入建议 */
  watch?: string;
  /** 重大风险硬兜底 / LLM 已纳入时标记，用于红色警示徽标 */
  riskLevel?: "critical";
  /** D2 簇分槽（2026-12-19）：所属簇 id（c1.. 按簇分降序）；渲染层可忽略，回检/分配用 */
  clusterId?: string;
}

export interface ReportBrief {
  /** 核心判断（建议 50~80 字；无重大变化时写固定降级句） */
  core_judgment: string;
  /**
   * 业务落点判断（≤50 字；2026-12-03 sc 批准突破零 LLM 后新增）。
   *
   * 2026-12-06 起由管线在 **TTS/口播之前**生成（services/assemble/takeaway.ts，⑦.16），
   * 保证「页面 = 口播稿 = mp3」同源；已有人工值不覆盖。
   * 规则：只归纳当天 priorities 里真实存在的关联；无共性就分簇列述，
   * ⛔ 不得编造统一主线、不得得出与单条证据相反的结论。
   * 缺失时口播/页面自动降级为现状（不报错、不空段）。
   */
  core_takeaway?: string;
  /** 按真实重要度排序，3~5 条 */
  priorities: ReportBriefPriority[];
}

/** 股市解读单卡（口播友好）。 */
export interface MarketCard {
  overview: string;
  sectors: string[];
  spoken?: string;
  indices?: IndexQuote[];
  /**
   * 卡脚小字备注。
   *  - source：新闻解读素材来源（渠道）；
   *  - date：条目数据日期；
   *  - quoteSource：**行情（指数点位）来源**。2026-09-20 由 `crossCheck` 更名 ——
   *    原名暗示「有第二个独立源交叉核验」，实际取的就是点位提供者本身（新浪），
   *    属同源自证，标签误导；更名后如实标注来源。
   *  - crossCheck：@deprecated 历史字段名，仅用于读旧 store.json / 历史报告，新数据不再写入。
   */
  meta?: { source: string; date: string; quoteSource: string; crossCheck?: string };
  sourceReport?: { title: string; url: string };
}

/** 昨日股市复盘三卡。 */
export interface StockRecap {
  us: MarketCard;
  aShare: MarketCard;
  hk: MarketCard;
  quoteChannel?: string;
  quoteDate?: string;
  marketStatus?: {
    reportDate: string;
    /**
     * 各市场「隔夜新鲜度」（2026-09-20 重构）：`fresh=true` = 该市场有隔夜行情
     * （数据自带日期距报告日 ≤ 1 天）→ 口播才播；否则口播不播、页面仅展示日期。
     * 「部分开市」由各市场独立判定自然得出，不需特判。
     */
    markets: {
      aShare: { fresh: boolean; dataDate?: string; reason?: string };
      hk: { fresh: boolean; dataDate?: string; reason?: string };
      us: { fresh: boolean; dataDate?: string; reason?: string };
    };
    /** 三市场均无隔夜行情。 */
    allStale: boolean;
    /** 页面展示文案（仅在有市场非新鲜时有值：橙字警示）。 */
    note?: string;
    /** 口播文案（含各市场数据日期；供 voice 决定播/不播）。 */
    spokenNote?: string;
    /** @deprecated 旧字段（按星期几判休市时代）；保留以兼容旧 store.json 渲染。 */
    isMarketClosed?: boolean;
    /** @deprecated 旧字段；保留以兼容旧 store.json 渲染。 */
    dataDate?: string;
  };
}

export interface StockNewsItem extends ReportItem {
  market: "a-share" | "hk" | "us";
}

/** 今日风险：1 条最值得警惕（影响按部门拆解）。 */
export interface RiskItem {
  topic: string;
  evidence: string;
  impact: string;
  /**
   * @deprecated 2026-10-01 sc 口径：**全篇不输出操作建议/行动指引** ——
   * 风险段只客观呈现「事件 + 依据 + 影响」。本字段已停止生成、卡片与口播均不再渲染，
   * 仅保留以兼容历史数据。
   */
  action?: string;
  url?: string;
  source?: "T1" | "T1.5" | "T2";
  sources?: Array<{ title: string; url: string }>;
  /** A3 增量三态标注。 */
  delta?: DeltaMark;
}

export interface ReportSections {
  gz_local: ReportItem[];
  biz_insight: ReportItem[];
  policy_market: ReportItem[];
  tech: ReportItem[];
  ipo: ReportItem[];
}

/**
 * 漏斗三价值标签（自 gzinfo lib/types.ts ValueTag 移植；写回条目，供口播/排序直接消费）。
 * Tier/Vertical 与 relevance-score 评分器同口径（评分器实现于 services，类型词汇表归契约层）。
 */
export type RelevanceTier = "must_read" | "insight" | "context" | "drop";
export type RelevanceVertical = "must_read" | "insight" | "risk" | "context" | "drop";

export interface ValueTag {
  /** 优先级档位（与 scoreBranchRelevance 同口径） */
  tier: RelevanceTier;
  /** 0-100 综合分行相关性分 */
  score: number;
  /** 命中的业务线（按权重降序，取前 3） */
  businessLines: string[];
  /** 落位建议：risk = 威胁/合规向（进风险卡） */
  vertical: RelevanceVertical;
  /** 是否风险/合规向 */
  risk: boolean;
}

export interface TradingSection {
  // SKIP_AI / LLM 失败恢复路径下字段可缺省（gzinfo types.ts 逐字；加密两字段按硬性规定不引入）
  market_overview?: string;
  watchlist?: WatchlistPick[];
  risk_caveat?: string;
  generated_at: string;
  tickers: TickerAnalysis[];
}

export interface DailyReport {
  date: string;
  hero_line?: string;
  /** 今日定调的增量三态（A3；hero 是字符串字段，故单列）。 */
  heroDelta?: DeltaMark;
  must_read: ReportMustRead[];
  insights: ReportInsight[];
  sections: ReportSections;
  trading?: TradingSection;
  stock_recap?: StockRecap;
  stock_news?: StockNewsItem[];
  risk?: RiskItem;
  /** 红筹线索面板（plan-redchip-crawl-push §5.1；渲染期派生，不入库）。 */
  redchipPanel?: RedchipPanel;
  /**
   * 高客前瞻·研报参考区（2026-10-19 sc 拍板建模块）。旁路产物，零 LLM；
   * 不进主信息流 / exec 池 / 口播，空则整块不渲染。
   */
  researchPanel?: ResearchPanel;
  /**
   * 管理关注（2026-11-28 独立研判）：由 `services/assemble/attention.ts` 生成。
   * 缺省 / 空数组 → 决策视角不输出该模块（历史报告因此天然兼容，不需要回填）。
   */
  attention?: ReportAttention[];
  /**
   * 新版经营情报首页的三层内容（2026-11-28）：
   * 核心判断 + 今日经营重点三段式。缺省时渲染层用 hero_line / must_read 回退，
   * 历史日报无需回填。
   */
  brief?: ReportBrief;
  /**
   * 重大风险硬兜底（2026-11-28）：极高优先级风险未被 brief 纳入时，
   * 由组装层生成并强制置顶到第二层。渲染层只读，不改写 brief。
   */
  promotedRisk?: ReportBriefPriority;
  /**
   * 核心判断关联风险（2026-11-30）：核心判断若以某条风险为主线，
   * 由组装层确定性判定后落此字段，渲染层在第一层风险摘要条只读渲染。
   * 与 promotedRisk 的区别：后者是「LLM 没选中也要置顶」的极高风险硬兜底，
   * 本字段是「核心判断已点名该风险」的证据链，不升级风险等级、不改变排序。
   */
  coreRiskLink?: {
    /** 命中依据（实义 bigram），便于追溯，不靠前端临时比标题 */
    anchors: string[];
    /** 该风险是否已进入经营重点；有值则摘要条只给引用，不重复事实 */
    priorityIndex?: number;
  };
  /**
   * 产品条线覆盖（C4，2026-09-17）：按揭 / 信用卡 / 代发 三条线的命中情况。
   * 由 `assemble/product-coverage.ts` 纯函数统计（零 LLM）；`count = 0` 即「本期无」，
   * 页面显式标注而不是留白 —— 让读者知道是「真没有」而非「系统漏了」。
   */
  productCoverage?: ProductLineCoverage[];
  /**
   * 每源存活统计（2026-09-16 A5：数据戳颗粒度与覆盖度透明）。
   *
   * 由 select 的漏斗一次算出（进入 → 保留 + 均分），随报告落盘，供页面「数据戳」
   * 展开显示「各源抓取/收录条数」，让读者能判断内容覆盖是否完整、哪个源本期偏弱。
   */
  sourceStats?: SourceStat[];
  /**
   * 商机漏斗埋点（2026-10-23 sc：定位「商机怎么突然只剩 1 条」不再靠翻 CI 日志）。
   *
   * 背景：10-23 期商机从 6 条塌到 1 条，根因是「必读互斥」单边剔除；但当时只能从
   * event-memory 反推（首播 1 条），花了五六步才定位。这个字段把关键计数直接落盘。
   */
  insightFunnel?: InsightFunnel;
  /**
   * 必读漏斗埋点（2026-10-27 sc：必读从 5 条塌到 2 条，但查不出是「LLM 给少了」
   * 还是「记忆判重砍多了」—— 商机侧有 insightFunnel 一眼可见，必读侧此前什么都没有）。
   */
  mustReadFunnel?: MustReadFunnel;
  /**
   * 本期经营重点汇总（二期）。首页「本期经营重点」模块与专题页的数据源。
   *
   * `version` 是**本期配置的内容指纹**：历史报告保留生成当时的值，改配置不回溯覆盖
   * （规格 7.3「历史日报不重新计算」）。空 = 本期无生效重点或引擎降级。
   */
  focus?: ReportFocusSummary;
  /**
   * 质量降级标记（2026-12-23 事故后新增）：如 `judge-fallback`（判断层 v2 走确定性兜底）、
   * `judge-v2-error`（判断层接线异常）。正常 LLM 路径不带；由 `npm run quality:gate` 发布前拦截，
   * 避免模板稿静默上线（12-23 第一版事故：兜底模板+截断+内部枚举漏到页面/口播）。
   */
  qualityWarnings?: string[];
}

/** 单条资讯命中的经营重点（见 `ReportItem.focus_hits`）。 */
export interface ReportFocusHit {
  /** 重点 id（配置里的稳定标识）。 */
  id: string;
  /** 重点名称（生成当时的写法，不随配置改名回溯）。 */
  name: string;
  /** 层级：年度 / 季度 / 临时专项。 */
  layer: "annual" | "quarterly" | "temporary";
  /** 重点等级 S/A/B。 */
  grade: string;
  /** 匹配等级 M3 精准命中 / M2 高度相关（M1 不入库，见字段注释）。 */
  level: "M2" | "M3";
  /** 该条实际获得的重点加分（已封顶与衰减后）。 */
  bonus: number;
  /** 命中理由（关键词/概念/领域，可对原文核对）。 */
  reason: string;
}

/** 本期经营重点汇总（见 `DailyReport.focus`）。 */
export interface ReportFocusSummary {
  /** 配置内容指纹 f-xxxxxxxx。 */
  version: string;
  /** 生效重点及当日命中计数（含 M1；`high` 仅 M2/M3）。 */
  items: Array<{
    id: string;
    name: string;
    layer: "annual" | "quarterly" | "temporary";
    grade: string;
    /** 当日相关情报总数（M1+M2+M3）。 */
    count: number;
    /** 其中有实质关联的条数（M2/M3），用于「是否有重要机会或风险」判断。 */
    high: number;
    /** 关联领域 id（展示用，来自配置）。 */
    domains: string[];
  }>;
}

/** 必读漏斗计数（见 `DailyReport.mustReadFunnel`）。 */
export interface MustReadFunnel {
  /** LLM 给出的必读候选数 */
  candidates: number;
  /** 最终选入条数（= 卡片数） */
  played: number;
  /** 命中内容记忆判重被跳过条数（不含扩展门槛拦下的） */
  skippedByMemory: number;
  /** 第 4/5 条被额外质量门槛拦下的条数（2026-11-28） */
  gateRejected?: number;
  /** 基础条数（默认 3，工作日/周末一致） */
  baseTarget?: number;
  /** 实际通过扩展门槛多播出的条数（0~2） */
  extended?: number;
  /** 目标上限（便于一眼看出缺口：target - played = 缺口） */
  target: number;
}

/** 洞察审计单条（D5 · `InsightAudit.items`）。 */
export interface InsightAuditItem {
  topic: string;
  reasons: string[];
}

/**
 * 洞察一致性审计（D5 · 2026-12-19）：
 * 合成「来源是否 ∈ sections（与 D1/K1 同口径）」与「矛盾检查（watch，不丢条）」，
 * 落盘在 `insightFunnel.audit`（历史报告无该字段，渲染不依赖）。
 */
export interface InsightAudit {
  /** 洞察总条数 */
  total: number;
  /** 全部洞察的来源引用总条数 */
  sourcesTotal: number;
  /** 其中 ∈ 终稿 sections URL 集的来源条数 */
  sourcesInSections: number;
  /** 全部来源均在 sections 内的洞察条数 */
  grounded: number;
  /** 至少 1 个来源不在 sections 的洞察条数（与 K1 同口径） */
  outOfSections: number;
  /** 矛盾/量级冲突命中的洞察条数（watch，不丢条） */
  contradicted: number;
  /** 命中矛盾检查的明细 */
  items: InsightAuditItem[];
}

/** 商机库存「遗珠补位」漏斗（2026-12-20，观察两周用）：在库 / 候选 / 进 prompt / 配额 / 实际入选。 */
export interface InsightCarryFunnel {
  /** 生成开始时库存账本在库条数 */
  inStock: number;
  /** 过滤后可用遗珠候选数（≤4） */
  candidates: number;
  /** 实际喂进 prompt 的遗珠候选数（配额为 0 时不喂） */
  prompted: number;
  /** 本期允许补位条数（0~2） */
  quota: number;
  /** 最终入选 insights 的遗珠条数 */
  selected: number;
}

/** 商机漏斗计数（见 `DailyReport.insightFunnel`）。 */
export interface InsightFunnel {
  /** LLM 给出的商机候选数 */
  candidates: number;
  /** 按商机视角分选入的条数（= 最终卡片数） */
  played: number;
  /** 命中内容记忆判重被跳过的条数 */
  skippedByMemory: number;
  /** 双视角候选数（biz 与 macro 均 ≥ 阈值 —— 按商机侧文本自身打分） */
  dualCandidates: number;
  /**
   * 与今日必读**同源**（同 url）而**仍被保留**的商机条数 —— 卡片上标「同今日必读」。
   * 旧口径下这批会被互斥剔除；新口径下它们是「同一事件的另一面」，予以双呈现。
   */
  sameAsMustRead: number;
  /** 定调/必读目标上限（便于一眼看出「缺口」） */
  target: number;
  /** D5 洞察审计（来源 ∈ sections + 矛盾检查）；缺省 = 未启用/老报告。 */
  audit?: InsightAudit;
  /** 商机库存遗珠补位漏斗（2026-12-20；缺省 = 未启用/老报告）。 */
  carry?: InsightCarryFunnel;
}

/**
 * 产品条线覆盖（C4）。
 * 与客群段位（零售AUM / 中高端 / 普惠小微）**正交**：段位答「服务谁」，产品线答「卖什么」。
 */
export interface ProductLineCoverage {
  line: "按揭" | "信用卡" | "代发";
  /** 命中条数（0 = 本期无，页面须显式标注） */
  count: number;
  /** 命中的前 2 条标题（读者可快速核对覆盖到了什么） */
  examples: string[];
}

/** 单源存活统计（A5）。 */
export interface SourceStat {
  sourceId: string;
  /** 进入漏斗时的条数。 */
  inflow: number;
  /** 漏斗结束后保留的条数（渲染可见口径）。 */
  kept: number;
  /** 保留条目的平均分行相关性分（保留数为 0 时为 null）。 */
  avgScore: number | null;
}

/**
 * 渲染注入项（2026-09-14 P0-4）。
 *
 * 服务层**不得**直读 `process.env` 与隐式时钟（架构红线）：渲染所需的分享基址、
 * Web 模式、渲染时刻一律由调用方注入 —— 管线从 `ctx.config` / `ctx.startTime` 取，
 * 脚本入口由组合根 helper 从 env 取。
 */
export interface RenderInjection {
  /**
   * 分享卡片基址（REPORT_BASE_URL），如 `https://<user>.github.io/<repo>`。
   * **空值不再回落到任何硬编码仓库地址**：缺失时直接不输出 og:image / twitter:image
   * （宁可不显示缩略图，也不指向别的仓库的 404 资源），同时记一条警告。
   */
  baseUrl?: string;
  /** Web 模式（WEB_MODE=true → 渲染「归档」链接）。缺省 = 不渲染。 */
  webMode?: boolean;
  /**
   * 隐藏「高客前瞻·研报参考区」（`RESEARCH_PANEL=off` 一键首页屏蔽；缺省 = 显示）。
   * 数据照常抓取入库（零 LLM 成本），只控制渲染 —— 想恢复不用重跑管线。
   */
  hideResearchPanel?: boolean;
  /**
   * D5 tech 空态显式展示（`TECH_EMPTY`，默认开）：tech tab `alwaysShow:true` +
   * 空态文案「今日暂无科技前沿」，md 同步输出空态小节；false 回退旧行为（空板块隐藏）。
   */
  techEmpty?: boolean;
  /**
   * D6 管理层关注多条并列展示（`FOCUS_ATTENTION`，默认开）：页面渲染 attention 全部条目
   * （主卡 + 后续条目，最多 3 条）；false 只渲染第 1 条（旧行为）。
   */
  attentionMulti?: boolean;
  /** 渲染时刻（页面「数据截至 HH:mm」）。缺省 = 不显示时刻，禁止服务层回落到 `new Date()`。 */
  now?: Date;
}
