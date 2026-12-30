/**
 * 管道运行时契约（契约层 · 零逻辑）。
 *
 * 这里是「端口（Port）」的定义：业务服务只依赖这些接口，不依赖具体实现。
 * 具体实现在 lib/adapters/（唯一副作用出口）。组合根 lib/orchestrator/ 负责把
 * 实现注入到 PipelineDeps。这就是端口 / 适配器架构的核心。
 */

import type { SourceDef, SourceTier } from "./source";
import type {
  DailyReport,
  ReportInsight,
  ReportItem,
  ReportMustRead,
  ReportSections,
  RiskItem,
} from "./report";
import type { ArticleInput, CrawledArticle, RawArticle } from "./article";
import type { AiStage } from "./metrics";
import type { ResearchPanelItem } from "./research";

/** 文件系统端口（唯一磁盘出口）。 */
export interface FileStore {
  readJson<T>(path: string): Promise<T | null>;
  writeJson(path: string, data: unknown): Promise<void>;
  readText(path: string): Promise<string | null>;
  writeText(path: string, content: string): Promise<void>;
  exists(path: string): Promise<boolean>;
  list(dir: string): Promise<string[]>;
  appendJsonl(path: string, obj: unknown): Promise<void>;
  /**
   * 原子写 JSON（可选能力）：先写 `${path}.tmp` 再 rename。
   * gzinfo render-and-write 同款，避免写大文件中途崩溃留下「半个报告」。
   * 未实现该能力的 FileStore（测试 MemFs）由调用方回退普通 writeJson。
   */
  writeJsonAtomic?(path: string, data: unknown): Promise<void>;
}

/** 时钟端口（测试可注入固定时间）。 */
export interface Clock {
  now(): Date;
  /** TZ 感知的今日键（如 2026-09-11）。 */
  todayKey(tz?: string): string;
}

/** LLM 端口（唯一 AI 出口）。 */
export interface LlmPort {
  /** 返回模型文本；失败抛错（上游负责重试）。 */
  complete(opts: LlmRequest): Promise<string>;
}

export interface LlmRequest {
  system?: string;
  prompt: string;
  /** 期望结构化输出时用 jsonrepair 兜底。 */
  expectJson?: boolean;
  temperature?: number;
  maxTokens?: number;
  /** 模型覆盖（gzinfo PASS1_MODEL / PASS2_MODEL 语义）。 */
  model?: string;
  /** 业务阶段（stage 层埋点用；缺省记 "other"，见 contracts/metrics.ts AiStage）。 */
  stage?: AiStage;
}

/** HTTP 端口（唯一网络出口，除采集专用 fetch 外）。 */
export interface HttpClient {
  getText(
    url: string,
    opts?: { useCurl?: boolean; headers?: Record<string, string>; timeoutMs?: number },
  ): Promise<string>;
}

/**
 * TTS 合成后端标识（**单一真源**）。
 *
 * 2026-12-23 sc：百炼 CosyVoice 与 Piper 已下线，语音只能走腾讯云 TextToVoice
 * （一个后端内自带音色兜底链：主音色 → 403001 → 501001，见 adapters/tts.ts）。
 * 类型保留单值联合，避免下游（AudioMeta / 渲染徽章表）大改；
 * 历史归档里可能仍带 `cosyvoice` / `piper` 字符串，渲染层按旧值兼容展示。
 */
export type TtsBackendName = "tencent";

/**
 * 语音合成端口（唯一 TTS 出口）。
 * 组合根按 AUDIO_ENABLED === "true" 装配；失败抛错，由管线 catch 降级为「页面无播放器」（不阻断发布）。
 * 落盘由适配器负责（双路径：daily_reports/<date>/audio/ 归档 + site/<date>/audio/ 站点）。
 */
export interface TtsPort {
  /**
   * @param opts.fileBase 独立音频文件名（不含 .mp3），不写则沿用 `briefing-<date>`。
   */
  synthesize(
    script: string,
    date: string,
    opts?: { fileBase?: string },
  ): Promise<{ backend: TtsBackendName; bytes: number; durationSec: number }>;
}

/** 日志端口。 */
export interface Logger {
  info(stage: string, msg: string, meta?: Record<string, unknown>): void;
  warn(stage: string, msg: string, meta?: Record<string, unknown>): void;
  error(stage: string, msg: string, meta?: Record<string, unknown>): void;
}

/**
 * 运行模式（gzinfo ai/mode.ts 语义对齐）：
 *  - ai：全量 LLM 管线（PASS1→PASS2，全 AI 模式内部构建 prefillCache 复用历史摘要）
 *  - skip-ai：零 LLM 本地合成（CI 失败恢复/预分析复用）。summaryCache=url→已分析摘要
 *    （SKIP_AI PASS2 确定性复用）；relevantUrls=历史库已判定相关条目（SKIP_AI PASS1 只保留其中条目，
 *    防止今日新抓的非 L0 垃圾混入板块；缺省 = 全 keep 供无缓存兜底/测试）。
 */
export type RunMode =
  | { kind: "ai" }
  | {
      kind: "skip-ai";
      summaryCache: Map<string, string>;
      relevantUrls?: Set<string>;
    };

/** 过滤链旁路开关（默认全开；对应 env 的 `=off` 旁路由组合根读入）。 */
export interface FilterFlags {
  /** 关键词漏斗（KEYWORD_FILTER）。 */
  keyword: boolean;
  /** 漏斗全量误杀时的回退保底（KEYWORD_FILTER_FALLBACK）。 */
  keywordFallback: boolean;
  /** 标题相似度判重（DEDUP_SIMILAR）。 */
  dedupSimilar: boolean;
}

/** 运行配置（由组合根从环境变量注入，服务层禁止直读 process.env）。 */
export interface PipelineConfig {
  /**
   * 判断层引用白名单闸门（整改 D1，2026-12-19；env `JUDGE_TRACE_GATE`）。
   *  - off：不跑（旧行为）；
   *  - shadow：只记录越界明细，不改产物（回退观测用）；
   *  - enforce（默认）：剥离越界引用 + guard 基础必读 tier 校验 + LLM exec 池收窄到终稿 sections。
   */
  judgeTraceGate?: "off" | "shadow" | "enforce";
  /**
   * 重点簇分槽（整改 D2，2026-12-19；env `JUDGE_CLUSTER`）。
   *  - off / 0：旧口径（brief 候选 = must_read 前 5，3~5 条）；
   *  - shadow：只记簇候选差异日志，不改产物（回退观测用）；
   *  - enforce / 1（默认）：brief 候选 = 终稿 sections 簇代表（按簇分 top 8），重点固定 4 槽、每簇 ≤1 槽。
   */
  judgeCluster?: "off" | "shadow" | "enforce";
  /**
   * 判断层 v2：同源一次 LLM 生成 hero / core / priorities / must_read / insights（整改 D3，2026-12-19；env `JUDGE_V2`）。
   *  - off / 0：不跑（旧 exec + brief 双路径）；
   *  - shadow：只对现有判断层跑确定性 lint 体检并记日志，零 LLM、不改产物（回退观测用）；
   *  - enforce / 1（默认）：同源生成 + lint（失败带问题重试 1 次）+ 确定性兜底，替换判断层五字段。
   */
  judgeV2?: "off" | "shadow" | "enforce";
  /**
   * 管线内前置质量门（2026-12-30 省钱改造；env `EARLY_QUALITY_GATE`，组合根默认开）。
   * 开：判断层后 / TTS 前各跑一次 `qualityGateIssues`，不过直接抛错中止 ——
   *     不调用后续 attention/takeaway LLM，也不调用 TTS；已付费产物落盘 `.failed.json`。
   * 关：仅保留 CI 发布前质量门（旧行为）。
   */
  earlyQualityGate?: boolean;
  /**
   * 输入快照（2026-12-30 P1；env `REUSE_SNAPSHOT=off` 关闭，默认开）：
   * 当日首次采集落 `data/snapshots/<date>.json`，同日重跑复用同一批输入 ——
   * 保证上层 LLM 缓存命中、结果可复现，同时不重复抓取。
   */
  reuseSnapshot?: boolean;
  /**
   * 素材门禁（整改 D4，2026-12-19；env `MATERIAL_GATE`，默认开）。
   *  - 开（1/on/true/默认/非法值）：R13 升 block（仅无 CJK 且拉丁词≥4）+ R14 标题合法性
   *    + R15 摘要截断为 block；degrade 兜底：标题不合法/外文丢条、截断摘要保留标题清空摘要（拍板 D=②）；
   *    stock_news 过滤英文源黑名单/非中文稿/「附股」。
   *  - 关（off/0/false）：退回旧行为（R13 仅 warn、不校验 title/summary、stock_news 旧过滤）。
   */
  materialGate?: boolean;
  /**
   * 跨日重复动作（整改 D4，2026-12-19；env `CROSS_DAY_ACTION`，默认 `mark`）。
   * 非 IPO 条目 URL/归一化标题在近 3 日 history sections 出现过：
   *  - off：不处理；
   *  - mark（默认/非法值）：保留并强制打 `delta.state="followup"`（续报标）；
   *  - drop：从 sections 移除并清掉悬空 must_read 引用。
   * IPO 板块恒为 mark（D5 `IPO_LAYER` 联动），不复用 drop。
   */
  crossDayAction?: "off" | "mark" | "drop";
  /**
   * IPO 状态分层（整改 D5，2026-12-19；env `IPO_LAYER`，默认开）。
   * 开：sections.ipo 按审核状态赋 importance（注册生效/上市/过会→3 且每日≤1；提交注册/问询/招股/申购→2；
   * 辅导备案/验收/受理→1）、加 `tags:["状态:xx"]`、按状态分层排序；跨日 IPO 重复保留并打续报标。
   * 关（off/0/false）：全部 importance=2、无状态标签（旧行为）。
   */
  ipoLayer?: boolean;
  /**
   * tech 空态显式展示（整改 D5，2026-12-19；env `TECH_EMPTY`，默认开）。
   * 开：渲染层 tech tab `alwaysShow:true`（空态文案「今日暂无科技前沿」），md 同步输出空态小节；
   * 关（off/0/false）：空板块不渲染（旧行为）。
   */
  techEmpty?: boolean;
  /**
   * 洞察-来源一致性检查（整改 D5，2026-12-19；env `INSIGHT_CONSIST`，默认开）。
   * 开：exec 洞察过滤处对「极性/量级矛盾」只 warn + 标 `watch`（不丢条），并把来源∈sections 与矛盾检查
   * 合成 `insightFunnel.audit` 落盘；关（off/0/false）：不检查、不落盘 audit。
   */
  insightConsist?: boolean;
  /**
   * 重点专题提级管理层关注（D6，2026-12-20；env `FOCUS_ATTENTION`，默认开）。
   * 开：命中「年度/季度 + S 级 + M3 标题关键词」的条目进管理关注候选池（LLM 优先覆盖），未覆盖由规则兜底
   * 置顶补位；页面与口播逐条展示/播报全部管理关注（最多 3 条，提级优先、原 LLM 关注顺延）。
   * 关（off/0/false）：不塞重点候选、不补位，页面与口播只取第 1 条（旧行为）。
   */
  focusAttention?: boolean;
  /**
   * 商机库存「新鲜优先，遗珠补位」（2026-12-20；env `INSIGHT_STOCK`，默认开；`off/0/false` 回退）。
   * 开：生成日从近 3 日库存筛未播过高分遗珠（T-1/T-2，基础分 ≥70，衰减排序）按配额补位进 insights；
   * 收尾用当日终稿入账并记使用标记；判断层白名单门禁并入近 2 日终稿 sections（遗珠来源可回溯）。
   * 关：读取/写入/补位/白名单扩展全部不生效（回到纯 2 天窗口口径）。
   */
  insightStock?: boolean;
  /** 采集窗口（天）：仅取该窗口内发布的条目。 */
  windowDays: number;
  /** 单板块展示条数上限。 */
  maxPerSection: number;
  /** 单板块内单源条数上限。 */
  maxPerSourcePerSection: number;
  /**
   * 股市动态面板「每市场」条数上限（F3 板块权重治理，2026-09-16）。
   * 此前硬编码 5 → 源稳定供 20 条时面板恒为固定条数、权重显得偏高；
   * 提升为配置项（env `MAX_STOCK_NEWS_PER_MARKET`，缺省 5 = 保持原行为），
   * 使「股市占版面多少」可调而无需改代码。
   */
  maxStockNewsPerMarket: number;
  /** 事件记忆总开关（EVENT_MEMORY=0 关闭，回滚/A-B 用）。 */
  eventMemory: boolean;
  /**
   * 动态经营重点引擎总开关（二期；FOCUS_ENGINE=0 关闭，回滚/A-B 用）。
   * 关闭后 exec 池与必读重排完全退回一期口径（不加载配置、不做匹配）。
   */
  focusEngine: boolean;
  /**
   * 经营重点 · AI 语义细化开关（二期 WP11；**默认关闭**，FOCUS_AI_MATCH=1 开启）。
   *
   * 开启后只对「规则判为 M1/M2」的候选做一次批量复核，把确认的命中原位升级；
   * 不参与排序、失败自动退回规则结果。默认关的理由：这是可选的召回增强，
   * 规则结果本身可核对，而 AI 判定每次都要花一次调用。
   */
  focusAiMatch: boolean;
  /**
   * 管理关注独立研判（2026-11-28 · sc 定向修订任务书 任务二）。默认开。
   *
   * 开：管线在领域打标完成后用 1 次批量 LLM 提炼 1~3 条管理关注，再走确定性校验
   * （来源必须来自当日候选、领域必须合法、与必读高度重复则剔除）；任何异常 → 空数组，
   * 页面模块整块不展示 —— **绝不阻断发布**。
   * 关（ATTENTION_ENGINE=0）：不调用 LLM，报告不带 attention 字段，页面不输出该模块
   * （等于回到「不出错但也不展示」的形态，供回滚用）。
   */
  attentionEngine: boolean;
  /**
   * 新版经营情报首页内容生成（2026-11-28）。默认开。
   *
   * 1 次批量 LLM 生成 core_judgment + priorities（三段式），失败返回 undefined，
   * 渲染层回退 hero_line / must_read。BRIEF_ENGINE=0 可关闭（省调用/排查）。
   */
  briefEngine: boolean;
  /**
   * 旧版资讯口播链路（2026-12-07 sc：老版本下线）。**默认关**。
   *
   * 关：不拼装旧版口播稿、不做旧版 TTS、不写 audio_script.txt / audio_parts.json。
   *    企微推送「广东IPO」行改由新版链路生成（与旧版彻底解耦）。
   * 开（LEGACY_BRIEFING=1）：恢复旧版全部行为，供回退 —— 改环境变量后**下次运行**生效。
   *
   * ⚠️ 采集 / 跑分 / LLM 旁路 / 事件记忆等两版共用链路**不受本开关影响**，一律照常执行。
   */
  legacyBriefing: boolean;
  /** 过滤链旁路开关。 */
  filters: FilterFlags;
  /** LLM 模型覆盖（PASS1_MODEL / PASS2_MODEL；空则走后端默认）。 */
  models: { pass1?: string; pass2?: string };
  /**
   * 分享卡片基址（REPORT_BASE_URL；渲染 og:image 用）。空 = 不输出 og:image
   * （2026-09-14 P1-2：不再回落到他仓硬编码地址，避免必然 404 的外域缩略图）。
   */
  reportBaseUrl: string;
  /** Web 模式（WEB_MODE=true → 渲染「归档」链接）。 */
  webMode: boolean;
}

/** 管道运行上下文（跨阶段共享的只读环境）。 */
export interface PipelineContext {
  startTime: Date;
  date: string;
  mode: RunMode;
  sources: SourceDef[];
  tierBySource: Map<string, SourceTier>;
  /** 运行配置（窗口 / 配额），由组合根注入。 */
  config: PipelineConfig;
  /** 阶段观测计数：llmCalls / llmFailures / recheckDropped 等，管线末尾汇总打日志。 */
  stats: Record<string, number>;
  /** 错误聚合：每阶段 push 一条，末尾统一汇总。 */
  errors: Array<{ stage: string; source?: string; message: string; ts?: string }>;
  log: Logger;
  /**
   * 研报旁路本次抓到的**全量**条目（未截断），仅供装配层写台账用（2026-11-28）。
   *
   * 为什么放 ctx 而不是 report：台账是数据层的累积账本，不该随 report JSON 落盘；
   * 为什么管线不自己写：`runPipeline` 也被 e2e / replay / 单测直接调用，写进管线会给
   * 真实台账灌假日期。**只有 `scripts/daily.ts` 消费它**，其余入口读不到即不落盘。
   */
  researchCaptured?: ResearchPanelItem[];
}

/** 依赖注入容器：运行时把端口实现注入进来（组合根负责装配）。 */
export interface PipelineDeps {
  fs: FileStore;
  clock: Clock;
  llm: LlmPort;
  http: HttpClient;
  /** 可选爬虫注册表（IPO 六源 + 广州商机三源接入通道；缺省不装配）。 */
  crawlers?: CrawlerRegistry;
  /** 可选语音合成（AUDIO_ENABLED 门控；缺省不装配 = 页面无播放器）。 */
  tts?: TtsPort;
}

/** 爬虫注册表端口（TS 爬虫产物接入通道；契约层只定义形状，实现由组合根装配）。 */
export interface CrawlerRegistry {
  /** 返回爬虫产物（IPO / 广州商机 / 昨日股市）。无爬虫源时返回空。 */
  fetchCrawledArticles(): Promise<{
    ipo: CrawledArticle[];
    gz: CrawledArticle[];
    stocks: CrawledArticle[];
  }>;
}

/** 采集阶段产物。C1 只产出 RawArticle（publishedAt 可能缺失），红线 #1 由 C2 裁决。 */
export interface IngestResult {
  articles: RawArticle[];
  crawled: { ipo: CrawledArticle[]; gz: CrawledArticle[]; stocks: CrawledArticle[] };
}

/** 归一化阶段产物。 */
export interface NormalizedResult {
  articles: ArticleInput[];
}

/** 筛选阶段产物。 */
export interface SelectResult {
  articles: ArticleInput[];
  filterResults: Map<string, FilterResult>;
  /**
   * 每源存活统计（A5 数据戳颗粒度用）：进入漏斗 → 保留 的条数与均分。
   * 与 select 的漏斗同一次计算，口径一致；缺省表示未统计（渲染层需容错）。
   */
  sourceStats?: import("./report").SourceStat[];
}

/** 富集阶段产物。 */
export interface EnrichedResult {
  report: DailyReport;
}

/** 组装阶段产物。sections 为已排序定档的最终面板；其余字段为「富集 extras」的兜底回写。 */
export interface AssembledResult {
  sections: ReportSections;
  must_read: ReportMustRead[];
  insights: ReportInsight[];
  hero_line?: string;
  risk?: RiskItem;
}

/** 漏斗结果（确定性过滤，零成本）。 */
export interface FilterResult {
  pass: boolean;
  score: number;
  dimensions: string[];
  opportunities?: Array<{ tracker: string; priority: "S" | "A" | "B"; label: string; fields: string[]; action: string }>;
  risks?: Array<{ tracker: string; priority: "S" | "A" | "B"; label: string; fields: string[]; action: string }>;
  gray?: boolean;
  matched: string[];
  bucket: "daily" | "opportunity" | "weekly" | "dropped";
}
