/**
 * 组合根（Composition Root）：全仓库唯一「new 具体副作用实现」的地方。
 *
 * 业务服务只依赖 lib/contracts 的端口接口；本文件把具体适配器（NodeFsAdapter /
 * SystemClock / FetchAdapter / LlmAdapter）装配成 PipelineDeps，并从
 * sources.config.json 载入源注册表装配 PipelineContext。换实现（测试用内存、
 * 固定时钟）只改这里。
 */
import type { SourceDef, SourceTier } from "../contracts/source";
import type { RenderInjection } from "../contracts/report";
import type {
  FileStore,
  Logger,
  PipelineConfig,
  PipelineContext,
  PipelineDeps,
  RunMode,
} from "../contracts/pipeline";
import { createAdapters, type AdapterOverrides } from "../adapters";
import { ConsoleLogger } from "../adapters/logger";
import { DEFAULT_MAX_STOCK_NEWS_PER_MARKET } from "../services/assemble/display-cap";

/** 从 sources.config.json 载入源注册表（唯一真源）。兼容顶层数组与 {sources:[...]} 两种形状。 */
export async function loadSources(fs: FileStore): Promise<SourceDef[]> {
  const cfg = await fs.readJson<SourceDef[] | { sources?: SourceDef[] }>("sources.config.json");
  const sources = Array.isArray(cfg) ? cfg : cfg?.sources;
  if (!sources || sources.length === 0)
    throw new Error("sources.config.json 缺少 sources 字段或为空");
  return sources;
}

function buildTierMap(sources: SourceDef[]): Map<string, SourceTier> {
  return new Map(sources.map((s) => [s.id, s.tier ?? "T2"]));
}

/** `X=off` 形式的环境旁路开关：默认开启，显式 off 才关闭。 */
function envFlag(name: string): boolean {
  return process.env[name] !== "off";
}

/**
 * 默认运行配置：组合根从环境变量读取（服务层不直读 env）。
 * 全项目唯一允许读这些 env 的地方；换口径只改此处。
 */
function defaultConfig(): PipelineConfig {
  return {
    // D1 判断层引用白名单（2026-12-19）：默认 enforce（剥离越界引用 + guard 基础位 tier 校验
    // + LLM exec 池收窄到终稿 sections）；回退 JUDGE_TRACE_GATE=shadow（只记日志）或 off（不跑）。
    // 取值非法按默认 enforce 处理（2026-12-19 22:20 用户拍板切默认）。
    judgeTraceGate: (() => {
      const v = (process.env.JUDGE_TRACE_GATE ?? "").trim().toLowerCase();
      if (v === "off" || v === "0" || v === "false") return "off" as const;
      if (v === "shadow") return "shadow" as const;
      return "enforce" as const;
    })(),
    // D2 重点簇分槽（2026-12-19）：默认 enforce（簇候选 top8 + 固定 4 槽 + 每簇 ≤1 槽 + K5 守卫）；
    // 回退 JUDGE_CLUSTER=off/0（旧 must_read 前 5 口径）或 shadow（只记日志）。
    judgeCluster: (() => {
      const v = (process.env.JUDGE_CLUSTER ?? "").trim().toLowerCase();
      if (v === "off" || v === "0" || v === "false") return "off" as const;
      if (v === "shadow") return "shadow" as const;
      return "enforce" as const;
    })(),
    // D3 判断层 v2（2026-12-19 23:00 用户拍板默认切 enforce）：同源生成 + lint + 重试/兜底；
    // 回退 JUDGE_V2=off/0（旧 exec + brief 双路径）或 shadow（只做确定性 lint 体检 + 日志，零 LLM、不改产物）。
    judgeV2: (() => {
      const v = (process.env.JUDGE_V2 ?? "").trim().toLowerCase();
      if (v === "off" || v === "0" || v === "false") return "off" as const;
      if (v === "shadow") return "shadow" as const;
      return "enforce" as const;
    })(),
    // 管线内前置质量门（2026-12-30）：默认开（门禁在付费步骤之前，失败不烧 TTS/后续 LLM）；
    // 回退 EARLY_QUALITY_GATE=off/0/false 只保留 CI 发布前门禁。
    earlyQualityGate: (() => {
      const v = (process.env.EARLY_QUALITY_GATE ?? "").trim().toLowerCase();
      if (v === "off" || v === "0" || v === "false") return false;
      return true;
    })(),
    // 输入快照（2026-12-30 P1）：默认开（同日重跑复用同一批输入）；REUSE_SNAPSHOT=off 关闭。
    reuseSnapshot: (() => {
      const v = (process.env.REUSE_SNAPSHOT ?? "").trim().toLowerCase();
      if (v === "off" || v === "0" || v === "false") return false;
      return true;
    })(),
    // D4 素材门禁（2026-12-19）：默认开；回退 MATERIAL_GATE=off/0/false。
    materialGate: (() => {
      const v = (process.env.MATERIAL_GATE ?? "").trim().toLowerCase();
      if (v === "off" || v === "0" || v === "false") return false;
      return true;
    })(),
    // D4 跨日重复动作（2026-12-19）：默认 mark（保留+打续报标，先观察 1 周误伤再考虑切 drop）；
    // 回退 CROSS_DAY_ACTION=off，或切 drop 删除非 IPO 跨日重复。
    crossDayAction: (() => {
      const v = (process.env.CROSS_DAY_ACTION ?? "").trim().toLowerCase();
      if (v === "off" || v === "0" || v === "false") return "off" as const;
      if (v === "drop") return "drop" as const;
      return "mark" as const;
    })(),
    // D5 IPO 状态分层（2026-12-19）：默认开；回退 IPO_LAYER=off/0/false。
    ipoLayer: (() => {
      const v = (process.env.IPO_LAYER ?? "").trim().toLowerCase();
      if (v === "off" || v === "0" || v === "false") return false;
      return true;
    })(),
    // D5 tech 空态显式展示（2026-12-19）：默认开；回退 TECH_EMPTY=off/0/false。
    techEmpty: (() => {
      const v = (process.env.TECH_EMPTY ?? "").trim().toLowerCase();
      if (v === "off" || v === "0" || v === "false") return false;
      return true;
    })(),
    // D5 洞察-来源一致性（2026-12-19）：默认开；回退 INSIGHT_CONSIST=off/0/false。
    insightConsist: (() => {
      const v = (process.env.INSIGHT_CONSIST ?? "").trim().toLowerCase();
      if (v === "off" || v === "0" || v === "false") return false;
      return true;
    })(),
    // D6 重点专题提级管理层关注（2026-12-20）：默认开；回退 FOCUS_ATTENTION=off/0/false。
    focusAttention: (() => {
      const v = (process.env.FOCUS_ATTENTION ?? "").trim().toLowerCase();
      if (v === "off" || v === "0" || v === "false") return false;
      return true;
    })(),
    // 商机库存「新鲜优先，遗珠补位」（2026-12-20 sc：门槛 70、观察两周）：默认开；
    // INSIGHT_STOCK=off/0/false 回退纯 2 天窗口口径（不读写库存、不补位、不扩白名单）。
    insightStock: (() => {
      const v = (process.env.INSIGHT_STOCK ?? "").trim().toLowerCase();
      if (v === "off" || v === "0" || v === "false") return false;
      return true;
    })(),
    windowDays: Number(process.env.FETCH_WINDOW_DAYS || 2),
    maxPerSection: Number(process.env.MAX_PER_SECTION || 18),
    maxPerSourcePerSection: Number(process.env.MAX_PER_SOURCE_PER_SECTION || 4),
    // F3（2026-09-16 用户反馈「占比太高」）：股市面板每市场口径由 5 收到 3（三市场合计 ≤9）。
    maxStockNewsPerMarket: Number(process.env.MAX_STOCK_NEWS_PER_MARKET || DEFAULT_MAX_STOCK_NEWS_PER_MARKET),
    eventMemory: (process.env.EVENT_MEMORY ?? "1") !== "0",
    // 二期动态经营重点引擎：默认开启；FOCUS_ENGINE=0 整体回退一期排序（配置坏也自动降级）
    focusEngine: (process.env.FOCUS_ENGINE ?? "1") !== "0",
    // 二期 WP11：AI 语义细化**默认关闭**（要说开才开）——它是一次额外 LLM 调用，
    // 与「默认开启、坏了自动降级」的引擎总开关不是一回事。
    focusAiMatch: process.env.FOCUS_AI_MATCH === "1",
    // 管理关注独立研判（2026-11-28）：**默认开**。它与 focusAiMatch 不同 ——
    // 管理关注是首页六模块之一（读不到就等于模块缺失），而它可以安全降级为空。
    // ATTENTION_ENGINE=0 可整块关掉（省一次 LLM 调用 / 排查问题用）。
    attentionEngine: (process.env.ATTENTION_ENGINE ?? "1") !== "0",
    // 新版首页三层内容（core_judgment + 三段式 priorities）：默认开；BRIEF_ENGINE=0 关闭。
    briefEngine: (process.env.BRIEF_ENGINE ?? "1") !== "0",
    // 旧版资讯口播链路：2026-12-07 sc 老版本下线，默认关；LEGACY_BRIEFING=1 回退
    legacyBriefing: process.env.LEGACY_BRIEFING === "1",
    filters: {
      keyword: envFlag("KEYWORD_FILTER"),
      keywordFallback: envFlag("KEYWORD_FILTER_FALLBACK"),
      dedupSimilar: envFlag("DEDUP_SIMILAR"),
    },
    models: {
      pass1: process.env.PASS1_MODEL?.trim() || undefined,
      pass2: process.env.PASS2_MODEL?.trim() || undefined,
    },
    // 渲染注入（2026-09-14 P0-4）：服务层不读 env —— 由本组合根读入。
    // reportBaseUrl 缺省为空串（渲染层据此**不输出** og:image，而不是回落他仓地址）。
    reportBaseUrl: process.env.REPORT_BASE_URL?.trim() || "",
    webMode: process.env.WEB_MODE === "true",
  };
}

/**
 * 渲染注入项（脚本入口用，2026-09-14 P0-4）。
 *
 * `scripts/` 属允许直读 env 的边界（无 ctx 可传），故在此集中一次，避免每个渲染脚本
 * 各写一遍 env 解析。`now` 由调用方显式给出（服务层禁止隐式时钟）。
 */
export function renderInjectionFromEnv(now: Date = new Date()): RenderInjection {
  return {
    baseUrl: process.env.REPORT_BASE_URL?.trim() || "",
    webMode: process.env.WEB_MODE === "true",
    // 高客前瞻参考区：默认显示；RESEARCH_PANEL=off 一键首页屏蔽（数据仍照常入库，只控渲染）
    hideResearchPanel: process.env.RESEARCH_PANEL === "off",
    // D5 tech 空态显式展示（默认开；TECH_EMPTY=off/0/false 回退空板块隐藏）
    techEmpty: !["off", "0", "false"].includes((process.env.TECH_EMPTY ?? "").trim().toLowerCase()),
    // D6 管理层关注多条并列展示（默认开；FOCUS_ATTENTION=off/0/false 回退只展示/口播第 1 条）
    attentionMulti: !["off", "0", "false"].includes((process.env.FOCUS_ATTENTION ?? "").trim().toLowerCase()),
    now,
  };
}

export interface ContextOpts {
  date: string;
  mode: RunMode;
  sources: SourceDef[];
  log?: Logger;
  /** 覆盖默认运行配置（窗口/配额；测试注入用）。 */
  config?: Partial<PipelineConfig>;
  /** 覆盖运行起始时间（测试注入固定时钟用）。 */
  startTime?: Date;
  /** 覆盖初始 stats 计数（测试注入用）。 */
  stats?: Record<string, number>;
}

/** 构造跨阶段共享上下文。 */
export function createContext(opts: ContextOpts): PipelineContext {
  return {
    startTime: opts.startTime ?? new Date(),
    date: opts.date,
    mode: opts.mode,
    sources: opts.sources,
    tierBySource: buildTierMap(opts.sources),
    config: { ...defaultConfig(), ...opts.config },
    stats: { ...opts.stats },
    errors: [],
    log: opts.log ?? new ConsoleLogger(),
  };
}

export interface BootstrapOpts {
  date: string;
  mode?: RunMode;
  adapterOverrides?: AdapterOverrides;
}

/**
 * 组合根入口：装配 deps + ctx。脚本只需调用本函数即可拿到完整运行环境。
 */
export async function bootstrap(
  opts: BootstrapOpts,
): Promise<{ ctx: PipelineContext; deps: PipelineDeps }> {
  const deps = createAdapters(opts.adapterOverrides ?? {});
  const sources = await loadSources(deps.fs);
  const mode: RunMode = opts.mode ?? { kind: "ai" };
  const ctx = createContext({ date: opts.date, mode, sources });
  return { ctx, deps };
}
