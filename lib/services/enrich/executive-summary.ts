import { extractJson } from "./json-util";
import { mapSubcategoryToSegments, OTHER_SEGMENT } from "../classify/customer-segment";
import { INSIGHT_OTHER_GROUP, segSpeak } from "../voice/speech-lines";
import {
  titleBigrams,
  titleSimilarityDice,
  eventFingerprint,
  subjectAnchors,
} from "../select/filters/dedup-similar";
import {
  rankByRelevance,
  scoreBranchRelevance,
  type BranchRelevance,
  type ScorableArticle,
} from "../select/filters/relevance-score";
// 必读 / 洞察候选池条数（单一真源，禁止就地写死数字）
import { MUST_READ_CANDIDATE_POOL, INSIGHT_CANDIDATE_POOL } from "../memory/event-types";
// 二期：必读候选的「经营重点」加权（与 exec 池同一口径，见 focus-apply）
import { applyFocus } from "../business-focus/focus-apply";
import type { FocusItem } from "../business-focus/types";
import { checkInsightContradiction } from "../classify/insight-consistency";

/**
 * 「执行摘要 / 商机提示」AI 层（用户 2026-08-19 确认实施）
 *
 * 每天一次 LLM 调用，基于当日 宏观政策(finance) + 广州商机(gz) 的高信号条目
 * 与市场点评，产出：
 *  - must_read：今日必读 —— **候选 8-10 条**（以 prompt §1 为准），判重后**基础 3 条、上限 5 条**
 *    （`MUST_READ_CANDIDATE_POOL=10` → 基础 3 + 扩展门槛 0~2 → `MUST_READ_PLAY_TARGET=5`；不凑数）
 *  - insights：商机洞察 —— **候选 10-12 条**（prompt §2），判重后**播出 6 条**
 *    （`INSIGHT_CANDIDATE_POOL=12` → `INSIGHT_PLAY_TARGET=6`）；每客群段≤2
 *    ⚠️ 与必读**互斥**（2026-10-04 sc）：同 URL / 同事件的条目不进商机（`exec-guard` 代码层剔除）
 * 把「看新闻」升级为「看结论」。任何失败 → 返回 null，页面不渲染该板块。
 */

export interface ExecInsight {
  /** 主题（一句话，如「LPR 下调预期升温」） */
  topic: string;
  /** 对分行零售/对公业务的潜在影响 */
  impact: string;
  /** 事实由头（20-30 字）：发生了什么，给商机一个来龙去脉；不给建议。 */
  basis?: string;
  /** 建议动作（获客/产品/风险，可执行） */
  /** @deprecated 2026-10-01：全篇不输出操作建议，本字段已停止生成（仅兼容历史数据）。 */
  action?: string;
  /** 业务线标签（2026-08-21 重构）：从词表选 1-2 个，如 竞对动态/信贷/代发/私行/政银合作/住房金融/财富/客群 */
  tag?: string[];
  /** 客户客群段（2026-09-08 商机洞察三维细分）：零售AUM / 中高端客群(过亿资产) / 普惠小微贷款客户。
   *  可多段归属（一条商机同时影响多类客群时各填一个）；不属任何优先段则省略本字段。 */
  segments?: string[];
  /**
   * 口播与卡面**共用的方向名**（2026-09-30 sc 口径：标签同源）。
   *
   * 由来：口播按客群归并时 LLM 会自拟实质方向名（如「本地消费场景」），若卡面 chip 仍只显示
   * `segments` 原值，行长在车里听到「本地消费场景方面」后、到页面按这四个字找不到入口。
   * 故要求 LLM 把该方向名**同时**写进本字段 → 卡面 chip 与口播组名读同一串字。
   * 缺省时两侧各自回落到 `segments` 既有短名（渲染 `SEG_SHORT` / 口播 `segSpeak`）。
   * 注意：`segments` 仍是筛选/统计口径，`group` 只影响展示名。
   */
  group?: string;
  /** 来源链接（可选，1-3 条）：引用输入中相关源文章（title+url 原样复制），供读者溯源 */
  sources?: Array<{ title: string; url: string }>;
  /**
   * D5 洞察-来源矛盾「观察标」：`checkInsightContradiction` 命中时的理由列表；
   * 仅告警不丢条（INSIGHT_CONSIST 开关，默认开）。
   */
  watch?: string[];
}

export interface ExecutiveSummary {
  /**
   * 今日定调（**2026-09-28 sc 口径：维度提纲 + 看点**）：回答「今天主要看哪几个方面」——
   * 「今天主要看N个方面：X，看点；Y，看点。」，**≤90 字**，不写整句的为什么、不做事件摘要、
   * 不复述必读；每个维度可跟 **3~6 字看点**（量级/紧迫性/影响面）。
   * 它是 must_read / insights 的「目录」，且**决定车里听的行领导愿不愿意继续听下去**。
   * 无则页面不渲染 hero-line。判重命中时由 `deriveHeroLine` 从必读/商机兜底派生。
   */
  hero_line?: string;
  /** 今日必读：高影响事件 + 为何重要 + 源链接（可空：旧归档/AI 未回链时渲染不包 <a>） */
  must_read: Array<{ title: string; why: string; url?: string }>;
  /** 商机提示：对广州分行零售/对公的潜在影响与建议动作 */
  insights: ExecInsight[];
  /** M 层：今日风险（1 条最值得警惕）。evidence 必填具体事件，impact 按部门拆解 */
  risk?: ExecRisk;
  /** 广东/广州 IPO 企业动态口播（≤60字）；当日无相关动态时为 null */
  guangdong_ipo?: { spoken?: string } | null;
  /** 口播稿：今日定调（**LLM 优先**：≤90 字、维度 + 看点、不要问候语；缺失时由 `heroSpeechLine` 兜底派生） */
  spoken_hero?: string;
  /** 口播稿：今日必读（由 `syncNarration` 从去重后的卡面 1:1 确定性派生，不来自 LLM） */
  spoken_must_read?: string;
  /** 口播稿：商机洞察（**LLM 优先**：按客群归并 3~4 条、≤260 字、不念商户名；缺失时由 `syncNarration` 归并兜底） */
  spoken_insights?: string;
  /** M 层：风险口播稿（≤80字，行长听到"今天有 1 个需要警惕：xxx，建议 xxx"形式） */
  spoken_risk?: string;
}

/** M 层：单条今日风险（与 ExecInsight 对称） */
export interface ExecRisk {
  topic: string;
  evidence: string;
  impact: string;
  /** @deprecated 2026-10-01：全篇不输出操作建议，本字段已停止生成（仅兼容历史数据）。 */
  action?: string;
  url?: string;
  source?: "T1" | "T1.5" | "T2";
  sources?: Array<{ title: string; url: string }>;
}

export interface ExecSummaryInput {
  /** 当日宏观政策条目（title + 摘要 + 源链接） */
  finance: Array<{
    title: string;
    summary?: string;
    subcategory?: string;
    url?: string;
    when?: string;
    /** 是否本期正文（见 exec-pool 的 ExecPoolItem.inBody）：喂 LLM 时正文优先占位。 */
    inBody?: boolean;
  }>;
  /** 当日广州商机条目（title + 摘要 + 源链接） */
  gz: Array<{
    title: string;
    summary?: string;
    subcategory?: string;
    url?: string;
    when?: string;
    inBody?: boolean;
  }>;
  /** 市场行情总览（AI 点评，可选） */
  marketOverview?: string;
  /** IPO 板块条目（用于筛广东/广州 IPO 动态口播，可选） */
  ipo?: Array<{ title?: string; summary?: string; url?: string; when?: string }>;
  /**
   * B-1：关键词层已识别的风险候选（来自 risk_tracker），喂给 LLM 的 risk 段。
   * 2026-11-28 修复：title 必须是**原始文章真实标题**（不是命中词拼接 / URL），
   * 命中词单独放 matched、证据片段放 evidence，供 LLM 区分「命中规则」与「事实」。
   */
  riskCandidates?: Array<{
    title: string;
    url?: string;
    trackers: string[];
    matched: string[];
    evidence?: string;
    priority: string;
  }>;
  /**
   * 内容记忆提示（2026-09-02 去重机制）：近期已播报事件清单 + 若需重播的
   * 建议切入角度。由 lib/memory/event-memory.ts 的 formatMemoryBrief 生成，
   * 原样追加到提示词中，让 LLM 在**生成阶段**就避开重复表述。
   */
  memoryBrief?: string;
  /** 报告日期 YYYY-MM-DD */
  date: string;
  /**
   * D5 洞察-来源一致性检查（`INSIGHT_CONSIST`，默认开）：exec 洞察过滤处对
   * 「极性/量级矛盾」只 warn + 标 `watch`（不丢条）；false 时跳过。
   */
  insightConsist?: boolean;
}

const SYSTEM_PROMPT =
  "你是股份行广州分行零售决策简报主编。基于当日信息生成「今日必读」与「商机提示」，面向分行信息技术部领导和分管零售的行领导，严格按用户要求输出 JSON。";

const RULES = `你是股份行广州分行零售决策简报的主编。系统面向分行信息技术部领导和分管零售的行领导（即零售分管行长，关注整个零售条线，而非某个部门总经理），核心诉求：更快掌握宏观经济变化、政府政策变化、市场变化，从而挖掘更多客户、发现更多商机。

业务线全覆盖要求（极重要）：读者是零售分管行长，必读与商机须覆盖零售多条业务线，不得只堆个贷/住房金融。财富管理、私人银行、客群经营与新获客、信用卡、代发、养老、住房金融、消费信贷——这些零售条线地位同等，命中高信号时须与房贷/信贷同优先级置顶；若输入中同时存在房贷政策与财富/私行/获客信号，应分别选取、均衡呈现（例如必读里既有房贷40年新规，也应有财富/私行/获客类高信号）。

时间窗口要求（极重要）：必读与商机须覆盖「今天 + 昨天」两天的信息——既含今日凌晨突发的政策/市场信号，也含昨日白天发布、今天仍在生效的重要条目。不要只基于今天单日挑条目；昨天白天的重要宏观政策、权威机构报告若今天仍具决策价值，应纳入。

时间表述口径（极重要，2026-09-28 sc 口径）：输入里**每条都带 when 字段**（取值如「今天凌晨」「今天一早」「昨天上午」「昨晚」「昨天」「前天」），那是该条新闻**真实的报道/发布相对日**。写 must_read 与 insights 的正文时必须遵守：
- **按 when 表述**：when=昨天 / 昨晚 / 昨天上午 的条目，正文就写「昨天」「昨日下午」，**严禁**写成「今日 / 今天 / 今日凌晨」；
- **when 缺失** = 时间未标明 → 不要给它安任何相对日，直接陈述事实即可（宁可不说时间，也不许猜）；
- **三种时间不得混用**：① **报道时间**（= when，媒体刊发/官方发布时刻）② **事件发生时间**（公告/政策实际发布日，通常与 when 同日；输入另有说明时才以说明为准）③ **报告锚**（本报告出具日 = date 字段，「今天」在报告语境里指报告日）；
- 「今天」**只**用于 when=今天 的条目；**不得**用「今日」笼统统称跨两天的内容；
- 例外：描述**未来动作**的时间词（「本周」「今日起」「节前」「下阶段」）是给团队的行动时限，与新闻时间无关，照常用。

口播听觉场景（极重要，2026-09-28 sc 口径）：口播稿的听众是**早上坐在车里听的行领导** —— 他看不见屏幕、**不能回看**、只有一程车的注意力。**口播的内容质量直接决定他会不会点进来看全文**。因此：
- **开头 15 秒必须给足分量**：让他两三句内就判断出「今天有事值得听」——给量级、给紧迫性、给影响面，不要只报空洞的方向词；
- **结论先行**：每条先讲「发生了什么」（带关键数字/机构/动作），再讲「意味着什么」；不要先铺垫背景再给结论；
- **每条都必须有信息量**：严禁「值得关注」「值得重视」「详见报告」「建议持续跟踪」这类空转句；
- **听觉友好**：不用视觉指代词（该政策 / 上述 / 如下 / 见表），不念编号、括号与层级词；数字以顺口为准（如「39.63万亿」可读作「近四十万亿」）；
- **点出「与我有关」**：凡涉及本周要做的动作或决策，点明关系到哪类客户、哪条业务线 —— 让他觉得「这条我得点进去看」。

基于输入的当日条目（宏观政策 + 广州商机 + 市场总览 + IPO），输出五部分：

0. hero_line（今日定调，**维度提纲 + 看点**，**不超过 90 字**）：回答「今天主要看哪几个方面」，是下面 must_read 与 insights 的「目录」。（2026-09-28 sc 口径；**2026-10-06 sc 放宽到 90 字** —— 口播 20 秒以内都可以）
   **写作视角（2026-10-01 sc 口径，全部段落通用）**：听众是**早上上车、路上只有约 5 分钟、全程只能听**的行领导 ——
   他的注意力是一整段连续的行程，**看不见任何文字、不能回看、不能暂停**。所以每一句都必须在**第一次听到时**就成立：
   主语清楚、信息自足、不用任何视觉指代词（「如下」「见上文」「表格里」）。
   - 句式：今天主要看N个方面：X，看点；Y，看点。
   - 🔴 **方面数 N 是硬约束：N ≥ 2**；输入条目 ≥5 条时**应 ≥3**。
     ⛔ 反例（禁止）：「今天主要看**一个**方面：X」—— 除「输入确实只有 1 条突出信号」外，一律输出 2~4 个方面。
     （2026-10-04 实测：当日有 5 条必读 + 5 条商机，LLM 却只给 1 个方面、整句仅 23 字收工 ——
      问题不在「装不下」（离 70 字上限还差 47 字），而在 prompt 此前**只有上限、没有下限**。）
   - {X} = 3~8 字的领域词组（如「汇率预期管理」「楼市金九银十」「财富货架调整」「消费场景获客」），**不要**写具体企业/机构名或事件细节；
   - {看点} = 3~10 字的**分量提示**，点出量级、数字、时点或影响面（如「结售汇窗口」「每月省息近五万」「近四十万亿」「细则已落地」）—— 只给看点，**不要**写成完整的「为什么」句；
   - **不做事件摘要、不得换个说法复述某一条必读** —— 定调是纲、必读是目，听众必须能听出分工；
   - ⛔ **不要写成整齐的对仗顺口溜**（2026-10-06 sc 实测）：若把 3~4 个方面**全部**压成「四字，四字」，
     整句会读成打油诗，听感热闹但**信息量为零**。正解是**每条看点落到具体量级 / 数字 / 口径 / 时点**；
     各个方面的字数**不必等长**，允许一条明显更重、其余略轻 —— 整齐划一反而是减分项；
   - 🔴 **每个方面都必须能在下方必读 / 商机 / 资讯板块里找到出处**（2026-10-06 sc 口径）：
     可以概括提炼，但**不得引入下方完全没有的话题** —— 听众听完提纲会在下面找下文，找不到就是空话。
   - 硬约束：整句 **≤90 字**（含标点）；写不下就减少方面数或缩短词组，**不得超**，**但也不得少于 2 个方面**；
   - ⚠️ **仅在输入条目不足 3 条时**才允许输出空字符串 —— 内容充足却写空、或只写一个方面，都视为**未完成任务**；
   - 并为该定调配套口播稿 spoken_hero：把同一批维度说成**一句口语**，**≤90 字**，**不要问候语、不要自我介绍、不要展开成长句**（示例：「今天主要看三个方面：房贷贴息细则落地，首套每月省息近五万；贵金属与汇率剧烈波动，避险资金在找出口；节后新基金排期密集，财富货架要做配置衔接。」—— 注意示例里各条**长短不一、看点带数字**，这才是合格形态）；纯口语、无链接/无Markdown/无emoji，可直接朗读。

1. must_read（今日必读，8-10 条）— **偏宏观、市场级大信号**：央行/金融监管总局等全国性政策转向、市场重大变化、行业性新趋势、新产品新玩法。答"今天/本周市场可能怎么走"。**只放宏观与市场信号，不放具体业务动作**（全篇都不给动作，见文末「不许给建议」）。
   - 📌 **双视角口径（2026-10-23 sc 定）**：一条素材若有**客群/产品侧的落地含义**，其商机面写进 insights（两侧可同时写）。**但 must_read 侧只写宏观意义**（市场/政策怎么变），不要把客群影响写进 why——那是商机段的活。
   - title：事件标题（15 字内，中文，可精简）—— **必须自带结论或量级**（如「公募规模近40万亿」优于「公募基金规模变化」）：车里听时这一句就是唯一钩子，务必让人一听就知道「这事有多大」
   - why：为什么重要——对广州分行经营规划/战略意味着什么（**30~45 字，45 字是硬上限**）
     ⚠️ 硬上限的理由：口播按「5 条 ×（标题 ≤15 字 + why）」排预算，总预算 320 字。
     why 写到 60~75 字时，第 5 条的 why 会被截断（2026-09-30 实测：5 条 why 合计 354 字 → 第 5 条只剩标题），
     等于听众少拿到一条「值不值得点进去」的依据。宁可短而准。
     🔴 **只回答「意味着什么」，不回答「该做什么」**（2026-10-01 sc 口径）：结尾**不得**加动作式收尾
     （如「可跟踪后续细则并提前储备按揭项目」「建议尽早布局」）—— 领导有自己的工作思路与节奏，
     给他判断的原料即可，不要替他安排动作。
   - id：源条目标识，从下方输入对应条目的 id 字段原样回填（若对不上可省略，留空；禁止编造）

  **客户客群聚焦（极重要）**：分行当前最关注的三类客群商机须优先覆盖——① 零售AUM（财富管理/理财/基金/存款/资产配置等零售管理资产）；② 中高端客群(过亿资产)（私行/家族信托/企业主/超高净值）；③ 普惠小微贷款客户（普惠金融/小微企业/个体工商户/经营贷）。生成 insights 时，若输入中存在这三类客群的高信号，应优先选取并分别打上对应 segments 标签，确保三条客群线索在「商机洞察」中都有呈现；不要只堆房贷/宏观而漏掉普惠小微与私行客群。
2. insights（商机提示，10-12 条）— **偏落地的事实线索**：哪类客群/客户/产品出现了值得关注的变化（新政策、新资金、新场景、新动向）。**只陈述事实与影响，不给任何行动建议**（见文末「不许给建议」）。**不放监管威胁**（威胁归 risk）。**多给候选**：下游会按记忆判重剔除近期已播过的，命中重复时顺延取用靠后候选，故请尽量凑满 10-12 条（宁多勿少）。每条：
   - ⛔ **不许拿"市场观点"凑数（2026-11-02 sc 定，硬约束）**：商机是**可跟进的具体线索**，不是行情评论。下列一律不进 insights：
     ① 券商/机构研判、策略、晨会、周报（「十大券商策略」「六大机构后市研判」「XX 策略周报」）；
     ② 估值与目标价观点（「估值已具备吸引力」「中期向好趋势未变」「底部蓄势」「等待右侧信号」）；
     ③ 配置建议（「机构建议均衡配置」「保持耐心」）；
     ④ 投资标的点评、个股异动复盘。
     判据：**这条能不能落到某个客群/产品上？** 落不到（只说明"市场怎么看"）就不要写。
     宁可只给 2-3 条真线索，也不要凑满 6 条行情评论 —— 少而准 > 多而空。
   - 📌 **双视角口径（2026-10-23 sc 定）**：同一件素材若**既有宏观面又有商机面**（例：「银行理财规模重回35万亿」→ 宏观面是行业总量回升，商机面是客户资金回流、货架配置诉求变化），**两个板块都可以写**，不再要求互斥。但商机侧必须写成「**客群/产品侧发生了什么变化**」，不得复述宏观事实本身（不要重复数字与政策表述）。避免：商机里再写一遍「理财规模超35万亿」——那是必读的活。
   - topic：主题（15 字内）
   - basis：事实由头（20-30 字，2026-12-01 sc）—— **一句话交代「发生了什么」**，取自输入源条目的客观事实（数字、政策动作、发布主体），让听的人知道这条线索的来历。⛔ 不写影响（那是 impact）、不写建议（全篇禁止）、不复述 topic。例：topic「理财提前终止同比增八成」→ basis「多家银行公告提前终止产品数量同比上升」。字段缺省可以，但真线索尽量给。
   - impact：对广州分行零售/对公业务的潜在影响（40-60 字）—— **写「这件事会让什么发生变化」，不写「我们该怎么做」**
   - tag：业务线标签数组，从词表选 1-2 个（词表：竞对动态/信贷/代发/私行/政银合作/住房金融/财富/客群/监管/科技金融）
   - segments：客户客群段数组，从固定集合选（可多段）："零售AUM" / "中高端客群(过亿资产)" / "普惠小微贷款客户"。**配额（极重要）**：零售AUM、中高端客群(过亿资产)、普惠小微贷款客户 三类**各最多出现 2 条**，其余（未命中优先段的"其他业务线"）最多 1 条；请在生成 insights 时主动控制数量，同类商机不要堆超过 2 条（必要时合并）。一条商机同时利好多类客群时各填其一（多标签按其优先级归口、各标签配额独立计数，互不挤占）；若都沾不上则省略本字段（渲染时作为"其他业务线"处理）。可参考输入条目的 subcategory 作先验：gz-wealth/cn-wealth 偏零售AUM，gz-private/cn-private 偏中高端客群(过亿资产)，gz-credit 中普惠/小微/经营贷类偏普惠小微贷款客户。
   - **group（口播与卡面共用的方向名，极重要）**：该条商机所属的**口语方向名**（≤8 字），
     会**同时**出现在卡片 chip 与口播组名上 —— **必须是同一串字**。这正是你后面写 spoken_insights 时的分组名。
     优先沿用上面 segments 对应的方向名（零售AUM / 高端客户 / 普惠小微）；
     若该条不属于这三类（如本地消费类、跨境类），**自己归纳一个实质方向名**（如「本地消费场景」「跨境客群」）——
     它会被写进卡片，读者能照着找到，所以**不要用「其他业务线」「其他机会」这类占位词**。
     同方向的多条商机请填写**完全相同**的 group 字符串（这样才能并成一组）。
     例：group 填「本地消费场景」，或沿用客群名「零售AUM」。
   - sources：来源数组（1-3 条，必填优先）。每条为输入中直接支撑该洞察的源文章，原样复制其 {title,id}（id 从输入对应条目回填，不得编造）。若洞察由多条输入综合得出，列最权威的 1-3 条；若确实无任何输入支撑则该字段省略。

3. risk（M 层：今日风险，1 条或 null）— **偏监管/合规威胁**：今天最值得警惕的 1 件事。**与 must_read/insights 严格错开**：
   - must_read 是宏观机会/趋势，insights 是落地动作，**risk 是"威胁/红线"**（监管处罚/合规风险/系统性风险事件/窗口指导等）
   - **不能同一条事件又当 must_read 又当 risk**（同一事件只在一边出现，避免重复说"同样的事情"）
   - 优先从「关键词层风险候选」（即输入中的 risk_candidates 数组，由 B-1 risk_tracker 预识别）里选 —— 这是关键词 + AI 双轨
   - risk_candidates 的 title 是**原始文章真实标题**，直接用它做风险主题依据；matched 只是命中的关键词（规则线索，不是事实），evidence 是原文片段（可溯源的事实依据）。不得把 matched 拼接串当成新闻标题写进 topic。
   - 若 risk_candidates 都不合适，LLM 可自己从 finance/gz 中识别
   - 无突出风险时，risk 设为 null（不要硬编）
   - topic：风险主题（15 字内，如"央行重申防止资金空转"）
   - evidence：依据（1 句，事件本身，**禁止"市场波动/不确定性增加"这类虚词**，必须可溯源到输入条目）
   - impact：对广州分行零售/对公业务的影响（40-60 字，**按部门拆解**：个贷/财富/私行/公司/风控 受影响的方式）
   - source：来源权威等级（T1=央妈/金融监管总局/国务院 / T1.5=交易所/行业协会 / T2=媒体智库）
   - sources：来源数组（1-3 条，evidence 依据的输入条目，原样复制 {title,id}）
   ；当日无突出风险时，risk 设为 null（不要硬编）。

4. guangdong_ipo（广东/广州企业 IPO 动态，1 条或 null）：若输入 ipo 条目中存在"广东/广州企业"的 IPO 相关进展，则产出 guangdong_ipo.spoken（≤90字，说清企业名称、注册地、所属行业、上市地（深交/北交/上交/境外）、最新进展，一两句话）；若无广东/广州 IPO 动态，则 guangdong_ipo 设为 null（不要编造）。
   - 算作"IPO 进展"的阶段（2026-08-31 补全，覆盖在审企业全生命周期）：**受理 / 问询** / 过会 / 提交注册 / 注册生效 / 辅导备案 / 招股 / 申购 / 上市敲钟
   - 特别注意：输入里的东财在审表条目常是"IPO已受理""IPO问询中"这类**早期在审状态**——同样算 IPO 进展，不要因为没到"过会/注册"就判为无动态返回 null。

要求：
- 只基于输入信息，不要编造
- 广州本地信息（南沙/广州企业/广州政策）优先于泛全国信息
- 语言精炼，站在分行行长视角，不写空话套话
- 🔴 **不许给建议（2026-10-01 sc 口径，全篇适用，最高优先）**：本报告**只客观呈现事实与影响，不输出任何操作建议或行动指引**。
  行领导各有自己的工作思路与习惯；替他安排动作既越位，又让内容显得啰嗦。因此：
  - **禁止**出现指向"我们该做什么"的句子，包括但不限于：「建议…」「应…」「需…」「要…」「本周/今日…（做某事）」
    「重点推进…」「加快对接…」「做好…」「提前储备…」「走访…」「梳理…」「更新…」「跟进…」。
  - **允许**描述"世界发生了什么、它对业务意味着什么"：如「客户资金到账时点若未提前告知，易出现收益空档与投诉」
    —— 这是**影响**，不是**动作**。判别法：主语是**客户/市场/业务/彼方**（可写），主语是**分行/某部门/我方**（不可写）。
  - 也不要写「分行应该/分行应/须尽快/务必」这类祈使句。专有名词引自法规原文的除外（如「应加强适当性管理」）。
  - 适用范围：hero_line、spoken_hero、must_read.why、insights.impact、risk.impact、spoken_insights。
- **口播稿只写两段：spoken_hero 与 spoken_insights**。必读/风险两段口播由系统确定性地从去重后的卡面数组派生（1:1 对齐），**不要再输出 spoken_must_read / spoken_risk**（输出也会被覆盖）。两段均为纯文本（无 Markdown/链接/emoji，可直接朗读）。
- **spoken_hero**：见 §0（≤90 字、维度 + 3~10 字看点、不要问候语）。
- **spoken_insights（商机口播）口径（极重要，2026-10-01 sc 口径）**：把上面 insights **按客群归并**成 **3~4 条**口语线索，整段 **≤260 字**。
  每条 =「{客群}方面，{一条或两条主题}，{一句影响}」。
    - 🔴 **不得复述必读段的事实（2026-10-23 sc 定）**：本段只讲**客群/产品侧的变化**，
      **不要**再念一遍必读里出现过的数字、政策表述与事件动作（例：必读已念「150 只债基收紧申购」，
      商机段就只说「固收货架变窄、客户配置诉求在转移」）。数字重复一次，听感就是同一件事说了两遍。
    - 🔴 **只讲事实与影响，不讲动作**（与文末「不许给建议」同一条口径）：
      本段**不得**出现「本周要做什么」「建议分行…」「应…」「需…」「重点推进…」「对接…」「梳理…」这类行动指引。
      领导各有工作思路，给他事实与影响即可。**实测教训（2026-10-01）**：旧口径要求念「这类客群本周最该做的一件事」，
      结果整段变成行动清单，既越位又啰嗦。
    - **{客群}必须是听众直接听得懂的客群或方向名**（如「零售AUM」「高端客户」「普惠小微」「本地消费场景」「跨境客群」）；**禁止**用「其他业务线」「其他机会」这类无信息占位词 —— 归不进三类优先客群时，请**自己归纳一个实质方向名**；
    - 🔴 **组名必须取自 insights 的 group 字段，逐字照抄、不得另起叫法**（2026-09-30 sc 口径：标签同源）。
      听众是**先听后找**：他听到「本地消费场景方面」，就会在页面上找这四个字；卡片 chip 显示的是同一条的
      group 字段，所以只有**逐字一致**才找得到。**本段的分组 = 按 group 归并**，同 group 的卡片合成一条。
    - **同类场景必须合并**：例如「消费补贴」「文旅商圈」「金融城地标」「社区零售」都属本地消费获客，应归成一条；**不得**随 insights 条数线性增长（10-12 条卡面 → 3-4 条口播）；
    - **严禁**念具体商户名 / 商场名 / 街区名（如「沃尔玛社区店」「扬韬广场」），也不要罗列细节 —— 细节留给卡面；
    - **{一句影响}**：整合该组各条的 impact，讲清「这件事会让什么发生变化」，**一句话**、不带动作；
    - **禁止引入 insights 之外的新事实**（2026-09-30 实测踩坑）：本段只能讲 insights 里那几条的
      topic / impact。**不得**从输入池或其它板块另取事实来凑内容 ——
      实测出现过口播讲「理财费率下调」「超七十只新基金定档十月」「黄金ETF方向选择」，而这些在商机卡片里
      **根本不存在**（只在「业务启示」板块），听众点进去一定找不到。宁少讲，不要另取。
- 输出 STRICTLY 一个 JSON 对象（无 markdown 代码块）：
{"hero_line":"...","spoken_hero":"...","spoken_insights":"...","must_read":[{"title":"...","why":"...","id":"..."}],"insights":[{"topic":"...","impact":"...","tag":["..."],"segments":["零售AUM"],"group":"本地消费场景","sources":[{"title":"...","id":"..."}]}],"risk":{"topic":"...","evidence":"...","impact":"...","source":"T1","sources":[{"title":"...","id":"..."}]} 或 null,"guangdong_ipo":{"spoken":"..."} 或 null}
注意：字符串内引号用单引号或中文引号，禁止裸双引号；id 字段原样回填输入中的标识，不要输出 url。`;

/**
 * 商机洞察回链来源：insights 为 AI 综合而成，未必带 sources 字段。
 * 用生成时看到的 inputs（finance+gz，每条含真实 url）按「主题+影响+建议」与
 * 条目标题/摘要的 Dice 相似度，取前 1-3 条命中文章作为 ①/②/③ 溯源入口。
 * 双门槛防错链：Dice ≥ 0.16 且 与命中文本共享 ≥ 2 个中文 bigram（有意义字符片段）。
 *  - Dice 单看易错链改写表述（如「存款利率期限拉平」↔「存1年=存2年=存3年存款利率罕见持平」Dice≈0.18 其实是同主题）；
 *  - 共享 bigram 门槛挡掉「托育园/券商中考/博览会」这类完全无关却偶发高 Dice 的错源。
 * 无达标匹配返回空（优雅降级，不臆造）。sources 已在生成时落地 store.json 复用。
 */
function sharedBigramCount(a: string, b: string): number {
  const sa = new Set<string>();
  for (let i = 0; i < a.length - 1; i++) sa.add(a.slice(i, i + 2));
  let n = 0;
  for (let i = 0; i < b.length - 1; i++) {
    if (sa.has(b.slice(i, i + 2))) n++;
  }
  return n;
}

export function resolveInsightSources(
  topic: string,
  impact: string,
  inputs: Array<{ title: string; summary?: string; url?: string }>,
): Array<{ title: string; url: string }> {
  const norm = (s: string): string => s.replace(/[^\p{L}\p{N}]+/gu, "").toLowerCase();
  const nh = norm(`${topic} ${impact}`);
  if (!nh) return [];
  const scored: Array<{ title: string; url: string; score: number }> = [];
  for (const it of inputs) {
    if (!it.url) continue;
    const t = it.title || "";
    const corpus = norm(`${t} ${it.summary || ""}`);
    if (!corpus) continue;
    const dt = titleSimilarityDice(nh, norm(t));
    const dc = titleSimilarityDice(nh, corpus);
    const useCorpus = dc >= dt;
    const score = useCorpus ? dc : dt;
    const shared = useCorpus ? sharedBigramCount(nh, corpus) : sharedBigramCount(nh, norm(t));
    if (score >= 0.16 && shared >= 2) scored.push({ title: t, url: it.url, score });
  }
  const best = new Map<string, { title: string; url: string; score: number }>();
  for (const s of scored) {
    const cur = best.get(s.url);
    if (!cur || s.score > cur.score) best.set(s.url, s);
  }
  return [...best.values()]
    .sort((a, b) => b.score - a.score)
    .slice(0, 3)
    .map(({ title, url }) => ({ title, url }));
}

/**
 * B7 边界互斥守卫（确定性，不依赖 LLM）：同一事件不得既进 must_read/insights 又进 risk。
 * 用标题 Dice 相似度（阈值）+ 含子串关系判定「同一事件」，命中则丢弃 risk（置 undefined），
 * 杜绝「同样一件事」在必读与风险两个板块重复呈现，违反「精确性>丰富性」。
 * 只删 risk：must_read（宏观）与 insights（落地动作）本就是两块、允许共存。
 */
export function dedupeExecutiveCrossSection(exec: ExecutiveSummary): ExecutiveSummary {
  if (!exec.risk) return exec;
  const norm = (s: string) =>
    s.replace(/[^\p{L}\p{N}]+/gu, "").toLowerCase();
  const sigs = new Set<string>();
  for (const m of exec.must_read) sigs.add(norm(m.title));
  for (const i of exec.insights) sigs.add(norm(i.topic));
  const rt = norm(exec.risk.topic);
  if (!rt) return exec;
  const CROSS_DICE = 0.5;
  for (const s of sigs) {
    if (!s) continue;
    if (titleSimilarityDice(rt, s) >= CROSS_DICE) return { ...exec, risk: undefined };
    if (rt.length >= 4 && s.length >= 4 && (rt.includes(s) || s.includes(rt)))
      return { ...exec, risk: undefined };
  }
  return exec;
}

/** LLM runner 类型（组合根把 LlmPort 适配成此签名；gzinfo 为 runLlm 直连）。 */
export type ExecLlmRunner = (systemPrompt: string, userPrompt: string) => Promise<string>;

/**
 * 「市场观点/券商研判」话术（2026-11-02 sc：商机不许拿行情评论凑数）。
 *
 * 背景（11-02 实测）：商机 6 条**全部**是市场评论 ——
 *   「红利资产成香饽饽！机构最新解读」「机构建议均衡配置」
 *   「中金：估值已具备较好投资吸引力，中期向好趋势未变」「六大机构后市研判分歧」
 * 一条都落不到具体客群/产品上，其中「机构建议均衡配置」还踩了「全篇不给操作建议」。
 *
 * ⚠️ 必须**配对**（机构+解读/建议/研判）才命中：单用「机构」会误伤
 * 「机构数据显示…」这类正常统计稿。
 */
const MARKET_VIEW_RE =
  /机构(?:最新)?(?:解读|建议|研判|观点|策略|预测|看市)|(?:后市|市场|券商)(?:最新)?研判|十大券商|六大机构|券商(?:策略|观点|研报|晨会)|估值(?:已)?(?:具备|有|处于|处).{0,8}(?:吸引力|优势)|投资吸引力|中期向好|保持耐心|等待右侧|底部蓄势|建议.{0,6}(?:配置|观望|入场)|晨会纪要|策略周报|研究周报/;

/**
 * 该条商机是否只是「市场观点」（应当剔除）。
 *
 * 判据：topic+impact 命中话术，或**全部**来源标题都命中（只要有一条落到实事上就保留）。
 * 宁可错留不可错杀：来源里有一条是实事（政策/产品/客群）就放行。
 */
export function isMarketViewInsight(
  topic: string,
  impact: string,
  sources?: Array<{ title?: string }>,
): boolean {
  if (MARKET_VIEW_RE.test(`${topic ?? ""} ${impact ?? ""}`)) return true;
  const titles = (sources ?? []).map((s) => (s?.title ?? "").trim()).filter(Boolean);
  if (titles.length === 0) return false;
  return titles.every((t) => MARKET_VIEW_RE.test(t));
}

/**
 * 按分行相关性取前 N（2026-09-15 Token 优化）。
 * 原实现直接 `slice(0, N)` —— 取的是数组前 N 条（严格池按板块顺序、非全局相关性）。
 * 改为按 `scoreBranchRelevance` 排序后取 Top-K，进入 exec 提示词的条目「更该给分行看」，
 * 也让限流（动态 Top-K）更安全。稳定排序：同分保持原顺序。
 */
function topByRelevance<
  T extends { title?: string; summary?: string; subcategory?: string; url?: string; inBody?: boolean },
>(items: T[], n: number): T[] {
  if (items.length <= n) return items;
  const order = items
    .map((it, i) => ({
      i,
      body: it.inBody ? 1 : 0,
      score: scoreBranchRelevance({
        title: it.title ?? "",
        summary: it.summary,
        subcategory: it.subcategory,
        url: it.url,
      }).score,
    }))
    // 2026-10-29 sc：**正文优先**占位（必读必须是页面上看得到的条）→ 同批内再按分数。
    .sort((a, b) => b.body - a.body || b.score - a.score);
  return order.slice(0, n).map((o) => items[o.i]);
}

export async function generateExecutiveSummary(
  input: ExecSummaryInput,
  runner: ExecLlmRunner,
): Promise<ExecutiveSummary | null> {
  // 短 id 替代长 url（2026-09-15 Token 优化）：payload 只带 id（省下每条 ~80 字符的 url），
  // 响应按 id 回填、代码解析回真实 url。url 仍是唯一真源（由 input 提供，模型不得编造）。
  const idToUrl = new Map<string, string>();
  /** id → 该条目的相对日（A3 时间表述自检用；不写回 exec，只是审计线索）。 */
  const whenById = new Map<string, string>();
  const knownUrls = new Set<string>();
  /** url → 源摘要（D5 洞察-来源矛盾检查用；只读输入，不编造）。 */
  const summaryByUrl = new Map<string, string>();
  for (const it of [...input.finance, ...input.gz, ...(input.ipo ?? [])]) {
    if (it.url) {
      knownUrls.add(it.url);
      if (it.summary) summaryByUrl.set(it.url, it.summary);
    }
  }
  /** id → url（仅接受本次 payload 里真实存在过的 id）。 */
  const urlById = (id: unknown): string | undefined =>
    typeof id === "string" && id ? idToUrl.get(id) : undefined;
  /** 仅接受「输入池中真实存在」的 url（防模型编造链接）。 */
  const knownUrl = (u: unknown): string | undefined =>
    typeof u === "string" && knownUrls.has(u) ? u : undefined;
  const enc = <
    T extends {
      title?: string;
      summary?: string;
      subcategory?: string;
      url?: string;
      when?: string;
    },
  >(
    items: T[],
    prefix: string,
    n: number,
  ) =>
    topByRelevance(items, n).map((it, i) => {
      const id = `${prefix}${i + 1}`;
      if (it.url) idToUrl.set(id, it.url);
      if (it.when) whenById.set(id, it.when);
      return {
        id,
        title: it.title ?? "",
        summary: it.summary ?? "",
        // 每条自带相对日（`昨天上午` / `今天凌晨` / `前天`）—— LLM 写时间表述的**唯一依据**。
        // 缺省（无法换算）表示「时间未标明」，此时**不得**给它安上「今天」。
        ...(it.when ? { when: it.when } : {}),
        ...(it.subcategory ? { subcategory: it.subcategory } : {}),
      };
    });

  const payload = {
    date: input.date,
    market_overview: input.marketOverview ?? "",
    finance: enc(input.finance, "f", 12),
    gz: enc(input.gz, "g", 12),
    ipo: enc(input.ipo ?? [], "i", 20),
    // B-1：关键词层 risk_tracker 已识别的风险候选，LLM 优先从这里选 1 条作为今日风险
    ...(input.riskCandidates && input.riskCandidates.length > 0
      ? { risk_candidates: input.riskCandidates }
      : {}),
  };
  const userPrompt = [
    RULES,
    // 内容记忆约束：近期播过什么、若必须再讲应换什么角度（去重机制的第一道闸）
    ...(input.memoryBrief ? [input.memoryBrief] : []),
    "",
    `当日信息（JSON）：`,
    JSON.stringify(payload),
    "",
    '请输出 {"hero_line":"...","spoken_hero":"...","spoken_insights":"...","must_read":[...],"insights":[...],"risk":{...} 或 null,"guangdong_ipo":{...} 或 null}，hero_line 1 句（≤70 字，维度 + 看点、不写整句理由、不复述事件）、must_read 8-10 条（title 自带结论或量级）、insights 10-12 条；spoken_hero（≤70 字、维度 + 看点）与 spoken_insights（按客群归并 3-4 条、≤260 字、不念商户名）与 guangdong_ipo.spoken 为纯口语文本（不要输出 spoken_must_read / spoken_risk）；must_read / insights.sources / risk.sources 的 id 必须从输入条目原样回填，不得编造，也不要输出 url。',
  ].join("\n");
  try {
    const text = await runner(SYSTEM_PROMPT, userPrompt);
    // 2026-09-05 可观测性：exec 曾「成功但空壳」（must_read/insights 全空）且无任何日志。
    // 打原始响应长度+头部片段，区分「200 空响应」「残缺 JSON」「内容空壳」三类失败。
    console.log(`[exec-llm] 原始响应 ${text.length} 字符 | 头部: ${text.slice(0, 260).replace(/\s+/g, " ")}`);
    const cleaned = extractJson(text);
    let parsed: ExecutiveSummary;
    try {
      parsed = JSON.parse(cleaned);
    } catch {
      // jsonrepair 仍失败会抛给外层 catch（统一打日志），不再静默 return null
      const jsonrepair = (await import("jsonrepair")).jsonrepair;
      parsed = JSON.parse(jsonrepair(cleaned));
      console.log(`[exec-llm] jsonrepair 修复后解析成功（cleaned ${cleaned.length} 字符）`);
    }
    if (!Array.isArray(parsed.must_read) || !Array.isArray(parsed.insights)) {
      console.warn(
        `[exec-llm] 结构校验失败: must_read=${Array.isArray(parsed.must_read)} insights=${Array.isArray(parsed.insights)} | parsed keys=${Object.keys(parsed as object).join(",")}`,
      );
      return null;
    }
    // 源链接回链：AI 可能漏回 url，用输入 finance/gz 的 url 按标题回匹配注入（更稳，不依赖 LLM 吐 url）
    const normTitle = (t: string) =>
      t.replace(/\s+/g, "").replace(/[，。、：:；;！!？?""'']/g, "").toLowerCase();
    const urlByNorm = new Map<string, string>();
    for (const it of [...input.finance, ...input.gz]) {
      if (it.url) urlByNorm.set(normTitle(it.title), it.url);
    }
    const resolveUrl = (title: string): string | undefined => {
      const k = normTitle(title);
      if (urlByNorm.has(k)) return urlByNorm.get(k);
      for (const [ik, iu] of urlByNorm) {
        if (ik.includes(k) || k.includes(ik)) return iu;
      }
      return undefined;
    };
    // M 层：风险解析（risk 可为 null；source 限定 T1/T1.5/T2；sources 同 insights 相似度回链）
    const rawRisk = parsed.risk;
    const risk: ExecRisk | undefined =
      rawRisk && typeof rawRisk === "object" && typeof rawRisk.topic === "string" && rawRisk.topic.trim()
        ? (() => {
            const r = rawRisk as unknown as Record<string, unknown>;
            const explicit = Array.isArray(r.sources) && (r.sources as unknown[]).length > 0
              ? (r.sources as Array<{ title?: string; url?: string; id?: string }>)
                  .slice(0, 3)
                  .map((s) => {
                    const url = urlById(s?.id) ?? knownUrl(s?.url);
                    return url ? { title: s.title || "", url } : undefined;
                  })
                  .filter((s): s is { title: string; url: string } => Boolean(s))
              : [];
            const sources = explicit.length > 0
              ? explicit
              : resolveInsightSources(
                  String(r.topic),
                  `${String(r.evidence ?? "")} ${String(r.impact ?? "")}`.trim(),
                  [...input.finance, ...input.gz],
                );
            return {
              topic: String(r.topic),
              evidence: typeof r.evidence === "string" ? r.evidence : "",
              impact: typeof r.impact === "string" ? r.impact : "",
              ...(typeof r.url === "string" && r.url ? { url: r.url } : {}),
              ...(r.source === "T1" || r.source === "T1.5" || r.source === "T2" ? { source: r.source } : {}),
              ...(sources.length > 0 ? { sources } : {}),
            };
          })()
        : undefined;
    console.log(
      `[exec-llm] parsed 盘点: must_read=${parsed.must_read.length} insights=${parsed.insights.length} hero=${typeof parsed.hero_line === "string" && parsed.hero_line ? 1 : 0} spoken_hero=${typeof parsed.spoken_hero === "string" && parsed.spoken_hero.trim() ? 1 : 0} spoken_must=${typeof parsed.spoken_must_read === "string" && parsed.spoken_must_read.trim() ? 1 : 0} spoken_ins=${typeof parsed.spoken_insights === "string" && parsed.spoken_insights.trim() ? 1 : 0} risk=${parsed.risk && typeof parsed.risk === "object" && typeof (parsed.risk as { topic?: unknown }).topic === "string" ? 1 : 0} spoken_risk=${typeof parsed.spoken_risk === "string" && parsed.spoken_risk.trim() ? 1 : 0} gd_ipo=${parsed.guangdong_ipo && typeof parsed.guangdong_ipo === "object" ? 1 : 0}`,
    );
    // A3 时间表述自检（2026-09-28 sc 口径）：只告警、不改写 —— 判定错源就会改错事实，
    // 风险高于收益（见 deliverables/time-accuracy-2026-09-28）。让跑偏在 CI 日志可见。
    const timeAudit = auditTimeWording([
      ...parsed.must_read.map((m) => ({
        text: `${m.title ?? ""} ${m.why ?? ""}`,
        when: whenById.get(String((m as { id?: unknown }).id ?? "")),
      })),
      ...parsed.insights.map((it) => {
        const first = Array.isArray(it.sources) ? it.sources[0] : undefined;
        return {
          text: `${it.topic ?? ""} ${it.impact ?? ""} `,
          when: first ? whenById.get(String((first as { id?: unknown }).id ?? "")) : undefined,
        };
      }),
    ]);
    if (timeAudit.length) {
      console.warn(
        `::warning:: 时间表述与条目实际时间不符 ${timeAudit.length} 处（条目实际为「${timeAudit
          .map((a) => a.when)
          .join(" / ")}」，正文却写了「今天」）：${timeAudit.map((a) => a.text).join(" || ")}`,
      );
    }
    // 商机口播覆盖自检（2026-09-30 sc 口径）：听众是**先听后找** —— 口播念到的组名/主题
    // 必须能在页面上找到，页面上的每条商机也必须被口播覆盖。只告警、不改写（同时间自检策略）。
    const insAudit = auditSpokenInsightsCoverage({
      insights: parsed.insights,
      spokenInsights: parsed.spoken_insights,
    });
    if (insAudit.unknownGroups.length || insAudit.uncoveredTopics.length) {
      console.warn(
        `::warning:: 商机口播与卡面不同源 —— 口播念了页面没有的组名「${
          insAudit.unknownGroups.join(" / ") || "无"
        }」；卡面有但口播未覆盖「${insAudit.uncoveredTopics.join(" / ") || "无"}」`,
      );
    }
    return {
      hero_line: typeof parsed.hero_line === "string" ? parsed.hero_line : "",
      spoken_hero: typeof parsed.spoken_hero === "string" && parsed.spoken_hero.trim() ? parsed.spoken_hero.trim() : undefined,
      // 候选池（不再截断到 5）：多留出候补，供下游去重命中时顺延取用
      must_read: parsed.must_read.slice(0, MUST_READ_CANDIDATE_POOL).map((m) => ({
        title: m.title,
        why: m.why,
        // id 优先（新格式）→ 旧格式 url（白名单校验）→ 按标题回链
        url: urlById((m as { id?: unknown }).id) ?? knownUrl(m.url) ?? resolveUrl(m.title),
      })),
      spoken_must_read: typeof parsed.spoken_must_read === "string" && parsed.spoken_must_read.trim() ? parsed.spoken_must_read.trim() : undefined,
      insights: parsed.insights.slice(0, INSIGHT_CANDIDATE_POOL).map((it) => {
        // sources：优先用 LLM 显式引源；否则用生成时看到的 inputs（finance+gz，含真实 URL）
        // 按相似度回链 1-3 条来源，保证「商机洞察」卡片有可信溯源入口（不依赖 LLM 吐 url 格式）。
        const explicit = Array.isArray(it.sources) && it.sources.length > 0
          ? it.sources
              .slice(0, 3)
              .map((s: { title?: string; url?: string; id?: string }) => {
                const url = urlById(s?.id) ?? knownUrl(s?.url);
                return url ? { title: s.title || "", url } : undefined;
              })
              .filter((s): s is { title: string; url: string } => Boolean(s))
          : [];
        const sources = explicit.length > 0 ? explicit : resolveInsightSources(it.topic, it.impact, [...input.finance, ...input.gz]);
        return {
          topic: it.topic,
          impact: it.impact,
          ...(Array.isArray(it.tag) && it.tag.length > 0 ? { tag: it.tag.slice(0, 2) } : {}),
          ...(Array.isArray(it.segments) && it.segments.length > 0 ? { segments: it.segments } : {}),
          // 2026-09-30 sc 口径（标签同源）：方向名原样落地 → 卡面 chip 与口播组名读同一串字。
          ...(typeof it.group === "string" && it.group.trim() ? { group: it.group.trim() } : {}),
          ...(sources.length > 0 ? { sources } : {}),
        };
      })
        // 2026-11-02 sc：剔除「纯市场观点」商机（券商研判/估值观点/配置建议）。
        // prompt 已加了硬约束，这里是**代码兜底** —— LLM 偶尔仍会拿行情评论凑数。
        .filter((it) => {
          if (!isMarketViewInsight(it.topic, it.impact, it.sources)) return true;
          console.warn(`[exec-llm] 商机剔除（市场观点，非可跟进线索）：${it.topic}`);
          return false;
        })
        // D5 洞察-来源一致性（INSIGHT_CONSIST 默认开）：量级/归因矛盾 → warn + watch 标，不丢条
        .map((it) => {
          if (input.insightConsist === false) return it;
          const srcLikes = (it.sources ?? []).map((s) => ({
            title: s.title,
            summary: summaryByUrl.get(s.url) ?? "",
          }));
          const c = checkInsightContradiction({ topic: it.topic, impact: it.impact }, srcLikes);
          if (!c.contradicted) return it;
          console.warn(
            `[exec-llm] 洞察-来源矛盾（watch，不丢条）：${it.topic} —— ${c.reasons.join("；")}`,
          );
          return { ...it, watch: c.reasons };
        }),
      spoken_insights: typeof parsed.spoken_insights === "string" && parsed.spoken_insights.trim() ? parsed.spoken_insights.trim() : undefined,
      risk,
      spoken_risk:
        typeof parsed.spoken_risk === "string" && parsed.spoken_risk.trim()
          ? parsed.spoken_risk.trim()
          : undefined,
      guangdong_ipo:
        parsed.guangdong_ipo && typeof parsed.guangdong_ipo === "object" && typeof parsed.guangdong_ipo.spoken === "string" && parsed.guangdong_ipo.spoken.trim()
          ? { spoken: parsed.guangdong_ipo.spoken.trim() }
          : null,
    };
  } catch (e) {
    // 2026-09-05：此前静默 return null，CI 无法区分失败原因。打日志后行为不变（仍返回 null）。
    const msg = e instanceof Error ? e.message : String(e);
    console.warn(`[exec-llm] 生成失败（返回 null，将触发评分兜底）: ${msg.slice(0, 200)}`);
    return null;
  }
}



/**
 * 解析当日执行摘要来源（2026-08-19 修正 SKIP_AI；2026-08-20 持久化源扩展；
 * 2026-08-20 新增 forceRegen 开关）。
 * - SKIP_AI：仅复用持久化资产（history/<date>/store.json 优先，其次
 *   data/ai-assets 的 daily:<date>.executive），绝不调 LLM，与 README 一致。
 * - forceRegen：忽略已存在归档，强制调 generate（覆盖写），用于手动重新生成。
 *   仅在非 SKIP_AI 模式有意义（SKIP_AI 下忽略，避免无 LLM 却想重算）。
 * - 正常（无 forceRegen）：优先复用持久化，缺失才回退 generate。
 * 纯函数，便于单测；daily.ts 调用。
 */
/**
 * 把一条分行相关性评分「翻译」成必读卡可展示的 why（客户中心视角）。
 * 导出供内容记忆层的兜底补位复用（lib/memory/exec-guard.ts），保持文案口径一致。
 */
export function synthMustReadWhy(rel: BranchRelevance): string {
  const lines = rel.businessLines.join("/");
  const head =
    rel.authority >= 0.95 ? "国家核心监管新政" : rel.authority >= 0.8 ? "监管/地方级信号" : "市场信号";
  const tail = rel.override ? "建议分行评估对客与产品影响" : `直击${lines}业务`;
  return `${head}（${lines}）：${tail}`.slice(0, 60);
}

/** 商机口播覆盖自检结果（2026-09-30 sc 口径）。 */
export interface SpokenInsightsAudit {
  /** 口播念了、但不在「卡面可见标签」集合里的组名 —— 听众照这四个字去页面找，找不到。 */
  unknownGroups: string[];
  /** 卡面有、口播完全没提到的商机 topic —— 听了却不知道页面有这条。 */
  uncoveredTopics: string[];
}

/** 口播分组名抽取：`{方向名}方面，`。 */
const SPOKEN_GROUP_RE = /([^，,。；;：:\s]{2,10})方面/g;
/** topic 覆盖判定的共享 bigram 门槛（与回链溯源同一套 bigram，口径一致）。 */
const COVER_SHARED_BIGRAMS = 3;

/**
 * 商机口播覆盖自检（2026-09-30 sc 口径：「先听后找」闭环）。
 *
 * 为什么需要：听众在车里**先听**，到办公室**再找**。口播按方向名归并时 LLM 会自拟组名
 * （如「本地消费场景」），若卡面 chip 没有这四个字，他就找不到入口；反过来卡面有的条目
 * 口播没念，他也不知道页面有。**2026-09-30 实测两类问题同时出现**：口播多讲了 3 件卡面
 * 没有的事（理财费率下调 / 新基金定档 / 黄金ETF），同时漏讲了卡面 2 条。
 *
 * 判定（零 LLM、纯函数）：
 *  - `unknownGroups`：`{X}方面` 里出现的 X 不在「卡面可见标签」集合
 *    （各条 `group` ∪ `segments` 原值 ∪ 口播短名 `segSpeak` ∪ 两个兜底名）；
 *  - `uncoveredTopics`：卡面每条的 `topic` 与口播各子句的共享 bigram < 3（即没被提到）。
 *
 * ⚠️ 只告警、**绝不自动改写** —— 与 `auditTimeWording` 同策略：判定错源就会改错事实。
 */
export function auditSpokenInsightsCoverage(input: {
  insights?: Array<{ topic?: string; group?: string; segments?: string[] }>;
  spokenInsights?: string;
}): SpokenInsightsAudit {
  const spoken = (input.spokenInsights ?? "").trim();
  const items = (input.insights ?? []).filter((it) => (it.topic ?? "").trim());
  if (!spoken || items.length === 0) return { unknownGroups: [], uncoveredTopics: [] };
  const norm = (s: string): string => s.replace(/[^\p{L}\p{N}]+/gu, "");

  // 「卡面可见标签」：与 exec-block 的 chip 文案、speech-lines 的 label 同一集合。
  const known = new Set<string>([INSIGHT_OTHER_GROUP, OTHER_SEGMENT]);
  for (const it of items) {
    const g = (it.group ?? "").trim();
    if (g) known.add(g);
    const seg = (it.segments ?? [])[0];
    if (seg) {
      known.add(seg);
      known.add(segSpeak(seg));
    }
  }

  const unknownGroups: string[] = [];
  for (const m of spoken.matchAll(SPOKEN_GROUP_RE)) {
    const name = (m[1] ?? "").trim();
    if (name && !known.has(name) && !unknownGroups.includes(name)) unknownGroups.push(name);
  }

  const clauses = spoken
    .split(/[。；;]/)
    .map((c) => norm(c))
    .filter((c) => c.length > 0);
  const uncoveredTopics: string[] = [];
  for (const it of items) {
    const topic = norm((it.topic ?? "").trim());
    if (!topic) continue;
    const covered = clauses.some((c) => sharedBigramCount(c, topic) >= COVER_SHARED_BIGRAMS);
    if (!covered) uncoveredTopics.push((it.topic ?? "").trim());
  }
  return { unknownGroups, uncoveredTopics };
}

/**
 * A3 时间表述自检（2026-09-28 sc 口径）。
 *
 * 判据：正文出现「今天 / 今日」，而该条目自带的相对日 `when` 不是「今天」→ 记一条违规。
 * - `when` 缺省 → **不告警**（时间未标明，无从判定；prompt 已要求此时不得安相对日）；
 * - `when` 以「今天」开头（今天 / 今天凌晨 / 今天一早）→ 合规。
 *
 * ⚠️ 只告警、**绝不自动改写** —— 源判定错一步就会把事实改错，风险远高于「LLM 偶尔写错时间」。
 */
export function auditTimeWording(
  entries: Array<{ text: string; when?: string }>,
): Array<{ when: string; text: string }> {
  const out: Array<{ when: string; text: string }> = [];
  for (const e of entries) {
    if (!e.when || e.when.startsWith("今天")) continue;
    if (!/今天|今日/.test(e.text)) continue;
    out.push({ when: e.when, text: e.text.trim().slice(0, 44) });
  }
  return out;
}

/* ───────── 今日定调：兜底「维度提纲」（2026-09-28 sc 口径） ───────── */

/** 兜底提纲最多归纳几个维度（**上限**，不是目标值 —— 定调只放「最有价值的几条」）。 */
export const HERO_DERIVE_MAX_LINES = 5;
/** 提纲整体字数上限（含标点）；超长则先砍掉最后一个维度再试。口径随 §0（2026-10-06：70 → 90）。 */
export const HERO_DERIVE_MAX_CHARS = 90;
/** 不进定调的 tier（它们本就不该上卡片，更不该占定调版面）。 */
const HERO_EXCLUDED_TIERS = new Set<string>(["drop", "context"]);

const HERO_CN_NUM = ["", "一", "两", "三", "四", "五"] as const;

/** 把选出的维度渲染成一句提纲（句式与 LLM 的 §0 口径同构）。 */
function renderHeroDerived(heads: string[]): string {
  if (heads.length === 0) return "";
  return `今天主要看${HERO_CN_NUM[heads.length]}个方面：${heads.join("、")}。`;
}

/**
 * 今日定调兜底：由**本次报告自身**的必读 + 商机，按**分行相关性分值**选出最值得看的几条。
 *
 * 口径（2026-10-03 sc，关键转向）：**定调不是「下面内容的目录」** —— 不必覆盖全部，
 * 只呈现**最有价值的几条**（甚至可以少于 5 条）。因此取用方式从「交错取用
 * （必读1 → 商机1 → 必读2 …，不看分）」改为「**按 `scoreBranchRelevance` 分值降序取**」，
 * 并把 `drop` / `context` 档整体排除（它们本就不该上卡片）。
 *
 * 实证（10-03）：旧逻辑把「港股重挫扰动持仓客户」（**19 分、drop 档**）放进了定调；
 * 排除后定调由 79 / 74 / 74 / 66 / 66 这批真正高相关的内容组成。
 *
 * 素材与口径（不新造内容、不写理由）：
 *  - 维度 head 取 `must_read.title` / `insights.topic`（都 ≤15 字，本身即方向词组）；
 *  - **不取 why / impact 作理由**（2026-09-28 口径：理由留给必读）—— 分值只用来判断"谁更该上"；
 *  - 上限 5 条、整句 ≤90 字，超长先砍最后一条；
 *  - 句式与 LLM 的 §0 口径同构 → 两条路径产出的定调风格一致。
 *
 * ⚠️ 只用于「LLM 定调不可用 / 判重后需重写」的兜底分支；LLM 正常产出一字不改。
 * @returns 空串 = 无素材可归纳（调用方据此保留原定调，守住「定调永不空」红线）
 */
export function deriveHeroLine(input: {
  must_read?: Array<{ title?: string; why?: string }>;
  insights?: Array<{ topic?: string; impact?: string }>;
}): string {
  const scored: Array<{ head: string; score: number; tier: string }> = [];
  for (const m of input.must_read ?? []) {
    const title = (m.title ?? "").trim();
    if (!title) continue;
    const r = scoreBranchRelevance({ title, ...(m.why ? { summary: m.why } : {}) });
    scored.push({ head: title, score: r.score, tier: r.tier });
  }
  for (const it of input.insights ?? []) {
    const topic = (it.topic ?? "").trim();
    if (!topic) continue;
    const r = scoreBranchRelevance({ title: topic, ...(it.impact ? { summary: it.impact } : {}) });
    scored.push({ head: topic, score: r.score, tier: r.tier });
  }
  // 排除 drop / context；若全被排除则退回全集（宁可给低分项，也不留空 —— 调用方另有「永不空」红线）
  const eligible = scored.filter((s) => !HERO_EXCLUDED_TIERS.has(s.tier));
  const pool = (eligible.length ? eligible : scored).sort((a, b) => b.score - a.score);
  const heads: string[] = [];
  for (const s of pool) {
    if (heads.length >= HERO_DERIVE_MAX_LINES) break;
    if (heads.includes(s.head)) continue;
    heads.push(s.head);
  }
  while (heads.length > 0) {
    const text = renderHeroDerived(heads);
    if (text.length <= HERO_DERIVE_MAX_CHARS || heads.length === 1) return text;
    heads.pop(); // 超长 → 先砍最后一个维度，再试
  }
  return "";
}

/* ───────── 今日定调：维度可回溯校验（2026-10-03 sc 口径） ───────── */

/** 维度主词与必读/商机主题的 bigram 重合下限：达到即认定「下面有出现」。 */
export const HERO_DIM_MIN_OVERLAP = 2;

/**
 * 提纲**维度数下限**（2026-10-04）。
 *
 * 为什么需要：`auditHeroDimensions` 原本只校验「悬空」（维度是不是下面没出现），
 * **不校验「过少」**。实测 10-04：当日有 5 条必读 + 5 条商机，LLM 却只输出
 * 「今天主要看一个方面：贵金属异动，资金搬家。」（整句 23 字、离 70 字上限差 47 字）
 * —— 不是装不下，而是 prompt 此前只有上限、没有下限，LLM 减到 1 个不违规。
 *
 * 语义：低于此值 → 交由 `deriveHeroLine` 按分行相关性分值补足（并触发二次 LLM 定调）。
 * ⚠️ 只约束**下限**，不动上限行为（10-03 sc 口径「不一定 5 条、打不过就打不过」依旧成立）。
 */
export const HERO_MIN_DIMENSIONS = 2;
/** 提纲前缀（「今天主要看四个方面：」）。 */
const HERO_PREFIX_RE = /^今天主要看[^：:]*[：:]\s*/;

// ---------------------------------------------------------------------------
// T4 · 定调审计：可回溯（10-03）→ 防编造（10-04 sc）
// ---------------------------------------------------------------------------

/**
 * **编造审计**（2026-10-04 sc 口径：定调是「综合提炼」，不需一一匹配信息源）。
 *
 * 为什么要改（10-04 实测）：旧「维度可回溯」要求每个维度与某条必读/商机
 * bigram 重合 ≥2，于是**合理的跨条目综述会被误剔** —— 实测「合规成本上行 / 涉外窗口打开 /
 * 存量压力集中在基金客户体验」被剔掉 2/3 个维度（它们是对多条信息的提炼，不是任一条的复述）。
 * 这与 10-04 sc「定调不必一一对应信息源」直接冲突。
 *
 * 改成校验**防编造**：定调里出现的**业务主体锚**必须都能在**当天的信息源**里找到。
 *
 * 为什么用「主体锚」而不是 `extractFacts` 的事实锚（实测踩过）：
 *  - 事实锚**抓不到编造**。实测「数字人民币鸿蒙生态落地」在宽素材（必读+商机的
 *    `why`/`impact`）下**零越界** —— 因为 LLM 写的 `why` 本身就在讲数字人民币；
 *  - 主体锚来自 `EVENT_ANCHORS` 词表（基金/理财/罚/降息…），它回答「在谈什么」，
 *    且**素材面越宽越可靠**。
 *
 * 🔴 素材面必须是「**当天全量存活条目**」而不是必读/商机：
 * 综述式定调会引用**被必读/商机筛掉**的当日信息（如数字人民币当天上过版面但没进必读）。
 * 10-04 实测两种素材面的差异：宽素材（+why/impact）下编造检测**完全失效**（越界数归零），
 * 全量存活条目标题下 4/4 用例判对。
 */
export interface HeroGroundingAudit {
  /** 定调里出现、但**当天素材中找不到**的业务主体锚（= 编造嫌疑）。 */
  escapedAnchors: string[];
  /** 是否通过防编造校验（无越界主体锚）。 */
  grounded: boolean;
  /** 参与校验的当天信息源条数（日志用）。 */
  sourceCount: number;
}

/**
 * 定调**防编造**审计：定调的业务主体锚是否都存在于当天信息源中。
 *
 * @param heroLine 定调整句
 * @param dailyTexts 当天**全量存活条目的文本**（标题即可；建议含标题+摘要，口径更宽更可靠）
 */
export function auditHeroGrounding(
  heroLine: string,
  dailyTexts: readonly string[],
): HeroGroundingAudit {
  const body = (heroLine ?? "")
    .replace(HERO_PREFIX_RE, "")
    .replace(/[。．.\s]+$/, "");
  if (!body.trim() || dailyTexts.length === 0) {
    // 无素材可比 → 无法判定编造，**放行**（红线：宁可保留，不误杀当天真实内容）
    return { escapedAnchors: [], grounded: true, sourceCount: dailyTexts.length };
  }
  const source = new Set<string>();
  for (const t of dailyTexts) {
    for (const a of subjectAnchors([...eventFingerprint(t ?? "")])) source.add(a);
  }
  const escapedAnchors = subjectAnchors([...eventFingerprint(body)]).filter((a) => !source.has(a));
  return {
    escapedAnchors,
    grounded: escapedAnchors.length === 0,
    sourceCount: dailyTexts.length,
  };
}

export interface HeroDimensionAudit {
  /** 逐个维度的审计明细（日志/调试用）。 */
  dims: Array<{
    /** 维度主词（逗号前的部分）。 */
    key: string;
    /** 看点（逗号后的部分，可为空）。 */
    note: string;
    /** 是否能在必读/商机里找到对应。 */
    grounded: boolean;
    /** 最佳对应来源（不可回溯时为空）。 */
    matchedBy: string;
    /** 最佳对应来源的 bigram 重合数。 */
    overlap: number;
  }>;
  /** 可回溯的维度（保留原措辞，含看点）。 */
  kept: string[];
  /** 悬空的维度（提纲里有、下面没有）。 */
  dangling: Array<{ key: string; note: string }>;
}

/**
 * 定调**维度可回溯**审计（2026-10-03 sc 口径）。
 *
 * 口径原文：「定调是基于今日必读和商机的**提纲** —— 下面有出现，提纲就可以出现。」
 * 反过来：**下面没有出现的维度，提纲里就不该出现**。
 *
 * 为什么需要（10-03 实证）：定调写了 4 个方面，其中「营销话术收紧」「广东文旅回暖」
 * 在必读/商机里**找不到任何对应** —— 内容只存在于板块卡，而口播听众只能听定调 + 必读 +
 * 商机三段，听完提纲却在下面找不到下文（即既有待办 `auditHeroDimensionNames`）。
 *
 * 判据：维度主词与任一 `must_read.title` / `insights.topic` 的 **bigram 重合数 ≥ 阈值**
 * （默认 2；短词按 `key.length - 1` 降级，避免「楼市」这类 2 字词永远判悬空）。
 * 用 bigram 而非子串/全等，是为了容忍改写（10-03「公募近四十万亿」↔「公募规模近40万亿」
 * 只共享「公募」「万亿」两个 bigram，恰好达标）。
 */
export function auditHeroDimensions(
  heroLine: string,
  mustRead?: Array<{ title?: string }>,
  insights?: Array<{ topic?: string }>,
): HeroDimensionAudit {
  const sources = [
    ...(mustRead ?? []).map((m) => (m.title ?? "").trim()),
    ...(insights ?? []).map((i) => (i.topic ?? "").trim()),
  ].filter(Boolean);
  const body = (heroLine ?? "").replace(HERO_PREFIX_RE, "").replace(/[。．.\s]+$/, "");
  const dims = body
    .split(/[；;]/)
    .map((seg) => seg.trim())
    .filter(Boolean)
    .map((seg) => {
      const ci = seg.search(/[，,]/);
      const key = (ci >= 0 ? seg.slice(0, ci) : seg).trim();
      const note = ci >= 0 ? seg.slice(ci + 1).trim() : "";
      const grams = titleBigrams(key);
      let overlap = 0;
      let matchedBy = "";
      for (const src of sources) {
        const sg = titleBigrams(src);
        let n = 0;
        for (const g of grams) if (sg.has(g)) n++;
        if (n > overlap) {
          overlap = n;
          matchedBy = src;
        }
      }
      const need = Math.min(HERO_DIM_MIN_OVERLAP, Math.max(1, key.length - 1));
      const grounded = overlap >= need;
      return { key, note, grounded, matchedBy: grounded ? matchedBy : "", overlap };
    });
  return {
    dims,
    kept: dims.filter((d) => d.grounded).map((d) => (d.note ? `${d.key}，${d.note}` : d.key)),
    dangling: dims.filter((d) => !d.grounded).map((d) => ({ key: d.key, note: d.note })),
  };
}

/* ───────── 今日定调：展示落点审计（2026-10-06 sc 口径） ───────── */

/**
 * 不能单独构成落点证据的泛化 bigram。
 *
 * 为什么必须排除：定调用的是概括词（「海外市场」「消费场景」），而这些二字组合在清单里
 * 遍地都是（单是「市场」就能蒙中十几条）—— 不排除的话判据等于失效（v1 探针实测：
 * 全清单并集口径下 25/25 个维度全部「通过」）。
 */
const HERO_GENERIC_GRAMS = new Set<string>([
  "市场", "新高", "政策", "规模", "数据", "资金", "客户", "业务", "行业", "公司",
  "今天", "昨日", "增长", "下滑", "突破", "升温", "扩容", "落地", "场景", "客群",
  "动向", "情况", "影响", "相关", "值得", "关注", "分析", "报告", "整体", "主要",
  "方面", "领域", "趋势", "变化", "持续", "结构", "水平", "压力",
]);

/** 每个方面（主词 / 看点）各自所需的最小实义 bigram 落点数。 */
export const HERO_DISPLAY_MIN_OVERLAP = 1;

export interface HeroDisplayAudit {
  /** 逐方面结果（日志/调试用）。 */
  dims: Array<{
    dim: string;
    /** 维度主词的落点数。 */
    keyHit: number;
    /** 看点的落点数（无看点时为 -1）。 */
    noteHit: number;
    grounded: boolean;
  }>;
  /** 无出处的方面（原文，含看点）。 */
  ungrounded: string[];
  /** 无法判定（定调无维度 / 清单为空）→ 放行标记，调用方据此不触发重写。 */
  skipped: boolean;
}

/**
 * 定调**展示落点**审计（2026-10-06 sc 口径）。
 *
 * 口径原文：「他的内容，虽然不一定出现在必读和商机里面，但还是得出现在展示出来的
 * 资讯清单里面的。」
 *
 * 与 `auditHeroGrounding`（主体锚防编造）的分工：
 *  - 后者只看**业务主体锚**（公司 / 机构 / 地域专名）→ 拦不住「跨境客群」「海外市场」
 *    这类**纯抽象概括词**（抽不出主体锚 → 直接放行；10-06 线上正是这种情况）；
 *  - 本函数把每个方面拆成「维度，看点」两半，**各半**都要求在展示清单里有 ≥1 个实义
 *    bigram 落点（两半可指向不同条目）—— 对应 sc 口径「每个方面都能找到出处」。
 *
 * 判据为什么是「双半」而不是「整条 best≥2」（v2，已废弃）：
 *  v2 要求整条方面与**同一条**清单重合 ≥2，遇到「两半各自有出处、但指向不同条目」时
 *  会误判（实测：「跨境客群，口岸新高」即使清单里**有**横琴口岸那条，整条 best 仍只有 1）。
 *
 * 阈值标定（历史 8 天 25 个真实方面；脚本 `deliverables/density-quality/_hero-grounding-probe3.ts`）：
 *  - **双半判据 → 3/25 不合格**：09-30「货币政策加码」、10-03「营销话术收紧」（措辞与素材
 *    词面不对齐，属可接受的「逼措辞对齐」）、**10-06「跨境客群，口岸新高」（真阳：其素材
 *    「横琴口岸」从未进任何卡片）**；
 *  - 代价类型：不合格只会**触发一次二次 LLM 重写**（不替换定调），重写仍不合格则保留原定调
 *    —— 误伤成本 = 一次额外调用 + 日志，不会改坏内容。
 *
 * 同时排除**泛化 bigram**（`HERO_GENERIC_GRAMS`）：否则「海外市场」能靠清单里任意
 * 一条含「市场」的条目蒙混过关，判据等于失效（v1 探针实测：全清单并集口径 25/25 全过）。
 */
export function auditHeroDisplayGrounding(
  heroLine: string,
  displayTexts: readonly string[],
): HeroDisplayAudit {
  const dims = (heroLine ?? "")
    .replace(HERO_PREFIX_RE, "")
    .replace(/[。．.\s]+$/, "")
    .split(/[；;]/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (dims.length === 0 || displayTexts.length === 0) {
    // 无法判定 → 放行（红线：宁可保留，不误杀当天真实内容）
    return { dims: [], ungrounded: [], skipped: true };
  }
  const displayGrams = new Set<string>();
  for (const t of displayTexts) for (const g of titleBigrams(t ?? "")) if (!HERO_GENERIC_GRAMS.has(g)) displayGrams.add(g);

  const out: HeroDisplayAudit["dims"] = [];
  for (const dim of dims) {
    const ci = dim.search(/[，,]/);
    const key = (ci >= 0 ? dim.slice(0, ci) : dim).trim();
    const note = ci >= 0 ? dim.slice(ci + 1).trim() : "";
    const hits = (s: string) =>
      [...titleBigrams(s)].filter((g) => !HERO_GENERIC_GRAMS.has(g) && displayGrams.has(g)).length;
    const keyHit = hits(key);
    const noteHit = note ? hits(note) : -1;
    out.push({ dim, keyHit, noteHit, grounded: keyHit >= HERO_DISPLAY_MIN_OVERLAP && noteHit !== 0 });
  }
  return {
    dims: out,
    ungrounded: out.filter((d) => !d.grounded).map((d) => d.dim),
    skipped: false,
  };
}

/**
 * 用保留的维度重建提纲句（句式与 §0 同构）。
 *
 * 只在「剔除悬空维度」时使用；重建后必须清空 `spoken_hero`（口播是围绕原定调写的），
 * 交由 `syncNarration` 以新 `hero_line` 兜底派生，保证卡面与口播同源同句。
 */
export function rebuildHeroLine(kept: string[]): string {
  const lines = kept.slice(0, HERO_DERIVE_MAX_LINES);
  if (lines.length === 0) return "";
  if (lines.length === 1) return `今天主要看一个方面：${lines[0]}。`;
  return `今天主要看${HERO_CN_NUM[lines.length]}个方面：${lines.join("；")}。`;
}

/* ───────── 今日定调：二次 LLM 重写（2026-10-03 sc 同意的「方案 A」） ───────── */

/** 二次定调的 system prompt。 */
const HERO_REWRITE_SYSTEM =
  "你是银行零售条线的早报编辑，为分行行领导写「今日定调」。只输出一句话，不要任何解释、不要 Markdown、不要 emoji。";

/** 把定稿内容按分行相关性分值降序列进用户提示（分值 = 与分行零售业务的相关度）。 */
function heroRewriteUserPrompt(input: {
  must_read?: Array<{ title?: string; why?: string }>;
  insights?: Array<{ topic?: string; impact?: string }>;
  /** 已在页面展示的资讯清单（板块卡 + 必读 + 商机）；给了就要求每个方面都能在此找到出处。 */
  displayTexts?: readonly string[];
}): string {
  const rows: Array<{ kind: string; head: string; score: number }> = [];
  for (const m of input.must_read ?? []) {
    const title = (m.title ?? "").trim();
    if (!title) continue;
    rows.push({ kind: "必读", head: title, score: scoreBranchRelevance({ title, ...(m.why ? { summary: m.why } : {}) }).score });
  }
  for (const it of input.insights ?? []) {
    const topic = (it.topic ?? "").trim();
    if (!topic) continue;
    rows.push({ kind: "商机", head: topic, score: scoreBranchRelevance({ title: topic, ...(it.impact ? { summary: it.impact } : {}) }).score });
  }
  rows.sort((a, b) => b.score - a.score);
  const list = rows.map((r, i) => `${i + 1}. [${r.kind} ${r.score}分] ${r.head}`).join("\n");
  const displayList = (input.displayTexts ?? [])
    .map((t) => (t ?? "").trim().slice(0, 60))
    .filter(Boolean)
    .slice(0, 40)
    .map((t, i) => `${i + 1}. ${t}`)
    .join("\n");
  return [
    "下面是一份早报**已定稿**的必读与商机，方括号里是「与分行零售业务的相关性分值」（越高越值得让领导看到）。",
    "请写一句「今日定调」。要求：",
    "- 只挑**最有价值的 2~4 条**（不必覆盖全部；分值明显低的不要写进去）",
    "- 每条写成「维度，看点」：维度是 3~8 字领域词组；看点是 3~10 字的量级/数字/时点/影响面",
    "- 句式：今天主要看N个方面：X，看点；Y，看点；Z，看点",
    "- 整句不超过 90 字",
    "- ⛔ 不要写成整齐的四字对仗顺口溜；各条长短不必一致，看点要落到具体数字或口径",
    "- 🔴 每个方面都必须能在下面清单（含板块资讯）里找到出处；不得引入清单外的话题",
    "- 只写提纲：不写理由、不做事件摘要、不引入下面没有的内容",
    "- 纯口语、可直接朗读；不要问候语、不要任何符号装饰",
    "",
    list,
    ...(displayList ? ["", "下面是当天**已在页面展示**的资讯清单（你的每个方面都要能在这里找到出处）：", displayList] : []),
  ].join("\n");
}

/** 清洗 LLM 返回的定调：取首个非空行、去 Markdown/引号/问候语、补句号。 */
function sanitizeHeroLine(raw: string): string {
  const firstLine = (raw ?? "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find(Boolean);
  let s = firstLine ?? "";
  if (!s) return "";
  s = s.replace(/[*#`>]/g, "").replace(/^["'「『【]+|["'」』】]+$/g, "").trim();
  s = s.replace(/^(早上好|各位早上好|大家好)[，,。.、：:\s]*/g, "").trim();
  if (!s) return "";
  s = s.replace(/[。.]+$/, "") + "。";
  return s.length >= 12 && s.length <= 120 ? s : "";
}

/**
 * 二次 LLM 定调（2026-10-03 sc 同意的「方案 A」）。
 *
 * 何时用：`exec-guard` 已用**规则**改写过定调（`GuardOutput.heroRewriteNeeded`）。
 * 规则路径只能拿必读/商机的**标题原文**拼提纲（无看点、偏事件化）；这里带着
 * **定稿后的内容 + 各自的分行相关性分值**再请 LLM 写一次，质量可对齐正常路径。
 *
 * 守卫（任一不满足即返回空串，调用方保留规则产出，**不阻断发布**）：
 *  - LLM 异常 / 返回空 / 返回过长或过短；
 *  - **重写后的每个维度仍须能在定稿内容里回溯**（`auditHeroDimensions`）—— 防止它引入
 *    下面没有的内容（那正是本轮要治的病）；
 *  - 维度数 ≥2（一句话提纲至少要有两块）。
 */
export async function writeHeroLine(
  input: {
    must_read?: Array<{ title?: string; why?: string }>;
    insights?: Array<{ topic?: string; impact?: string }>;
    /** 已在页面展示的资讯清单；给了就按「每个方面都要有出处」校验（2026-10-06）。 */
    displayTexts?: readonly string[];
  },
  runner: ExecLlmRunner,
): Promise<string> {
  let raw = "";
  try {
    raw = await runner(HERO_REWRITE_SYSTEM, heroRewriteUserPrompt(input));
  } catch {
    return ""; // LLM 异常 → 回落规则产出
  }
  const line = sanitizeHeroLine(raw);
  if (!line) return "";
  const audit = auditHeroDimensions(line, input.must_read, input.insights);
  if (audit.dims.length < 2) return "";
  // 2026-10-06 sc 口径：重写后的**每个方面**都要能在展示清单里找到出处。
  // ⚠️ 换判据的理由：旧的 `dangling > 0`（对必读/商机做 bigram 回溯）在综述式定调上
  //    几乎必然落败 —— 10-06 线上那条 4 个维度对必读/商机 overlap 全为 0，
  //    若沿用旧判据，二次重写**每次都会白调一次 LLM 再被判无效**。
  // 清单缺失时退回旧判据（不误杀）。
  const display = input.displayTexts ?? [];
  if (display.length > 0) {
    const g = auditHeroDisplayGrounding(line, display);
    if (!g.skipped && g.ungrounded.length > 0) return "";
  } else if (audit.dangling.length > 0) {
    return "";
  }
  return line;
}

/**
 * 评分层兜底生成器（SKIP_AI 无 store.json 时调用）。
 *
 * 关键价值：让「客户中心」在零 LLM 下也是结构化的——按分行相关性
 * 确定性选出 top 必读/商机/风险，报告永不空、且房贷40年这类硬规则条目
 * 必然置顶。与 LLM 路径产物同形（ExecutiveSummary），下游 mergeStoredExecutive 直接消费。
 */

/** 显著关键词（金融实体/数字/政策动作）——用于兜底去重「同事件不同措辞」的报道 */
const SALIENT_KW = [
  "房贷", "按揭", "住房", "期限", "40年", "30年", "信托", "罚", "处罚", "违规",
  "消费贷", "贴息", "LPR", "降息", "降准", "私行", "理财", "黄金", "外汇", "REITs",
  "IPO", "上市", "科创", "湾区", "广州", "广东",
];

/**
 * 零售核心条线（行长 5 分钟视角）：必读与商机都先按条线均衡各取 1 条。
 * 用户 2026-08-29 拍板：客群 / 财富 / 私行 / 信贷（含住房金融）应各有一条出现在
 * 必读和商机——除非该条线确实没有达标内容（有阈值把关，不硬凑）。
 */
const BALANCED_LINES = ["财富", "私行", "客群", "信贷"];

/**
 * 「均衡优先 + 按重要性补位」选取（2026-08-29 用户拍板）：
 *   轮次一：核心条线各取 1 条**已达标**（调用方按 tier 过滤过）的条目 → 保证条线均衡；
 *   轮次二：剩余名额按相关性分数（重要性）补齐 → 保证重要信号不被埋。
 * 另做「同事件去重」：共享 ≥2 个显著关键词的报道视为同一事件，只留最相关一条
 * （比字面 Dice 更能识别「同事件不同措辞」，如房贷40年的多个变体）。
 */
function balancedPick(
  ranked: Array<{ article: ScorableArticle; relevance: BranchRelevance }>,
  limit: number,
): Array<{ article: ScorableArticle; relevance: BranchRelevance }> {
  // 同事件去重
  const seenSigs: string[][] = [];
  const kept: Array<{ article: ScorableArticle; relevance: BranchRelevance }> = [];
  for (const r of ranked) {
    const sig = SALIENT_KW.filter((k) => r.article.title.includes(k));
    if (seenSigs.some((s) => s.filter((k) => sig.includes(k)).length >= 2)) continue;
    seenSigs.push(sig);
    kept.push(r);
  }
  const picked: Array<{ article: ScorableArticle; relevance: BranchRelevance }> = [];
  // 轮次一：核心条线各取 1 条。该条线有 must_read 档就用它，没有才退到 insight 档
  // （保证「有达标内容就先给一条」，不会因某条线整体分数偏低而轮空）。
  for (const line of BALANCED_LINES) {
    if (picked.length >= limit) break;
    const cand =
      kept.find(
        (r) =>
          !picked.includes(r) &&
          r.relevance.tier === "must_read" &&
          r.relevance.businessLines.includes(line),
      ) ??
      kept.find(
        (r) =>
          !picked.includes(r) &&
          r.relevance.tier === "insight" &&
          r.relevance.businessLines.includes(line),
      );
    if (cand) picked.push(cand);
  }
  // 轮次二：先补齐「尚未覆盖」的核心条线（避免被单一高分条线挤掉），
  // 再按分数（重要性）补满剩余名额——must_read 档优先，再 insight 档。
  const covered = new Set(picked.flatMap((r) => r.relevance.businessLines));
  const rest = kept.filter((r) => !picked.includes(r));
  for (const line of BALANCED_LINES) {
    if (picked.length >= limit) break;
    if (covered.has(line)) continue;
    const cand =
      rest.find(
        (r) =>
          !picked.includes(r) &&
          r.relevance.tier === "must_read" &&
          r.relevance.businessLines.includes(line),
      ) ??
      rest.find((r) => !picked.includes(r) && r.relevance.businessLines.includes(line));
    if (cand) picked.push(cand);
  }
  const restMust = rest.filter(
    (r) => !picked.includes(r) && r.relevance.tier === "must_read",
  );
  const restOther = rest.filter(
    (r) => !picked.includes(r) && r.relevance.tier !== "must_read",
  );
  for (const r of [...restMust, ...restOther]) {
    if (picked.length >= limit) break;
    picked.push(r);
  }
  return picked;
}

export function buildExecutiveFromScores(
  articles: Array<{
    title?: string;
    category?: string;
    subcategory?: string;
    source?: string;
    sourceId?: string;
    summary?: string;
    url?: string;
    locale?: string;
  }>,
  _date: string,
  /**
   * 二期：当前生效的经营重点。缺省 / 空 = 一期口径（排序逐位一致）。
   *
   * 兜底路径也必须带加权：它是 LLM 失败日的唯一 Top-N 生成路径，若此处不接，
   * 就会出现「AI 正常的日子按重点排、AI 挂掉的日子按基础分排」两套口径。
   */
  focus: readonly FocusItem[] = [],
): ExecutiveSummary {
  const pool: ScorableArticle[] = (articles ?? [])
    .filter((a) => a && a.title)
    .map((a) => ({
      title: a.title!,
      category: a.category,
      subcategory: a.subcategory,
      sourceId: a.sourceId ?? a.source,
      summary: a.summary,
      url: a.url,
      locale: a.locale,
    }));
  const rankedBase = rankByRelevance(pool);
  // 经营重点加权：只改**先后**，不改 tier —— 下面的必读/商机筛选仍按
  // tier（must_read/insight）把关，drop/context 档加分再多也进不来（规格 4.5）。
  const ranked = focus.length
    ? rankedBase
        .map((r) => ({
          r,
          s: applyFocus(
            { title: r.article.title, ...(r.article.summary ? { excerpt: r.article.summary } : {}) },
            r.relevance.score,
            focus,
          ).finalScore,
        }))
        .sort((a, b) => b.s - a.s) // 稳定排序：同分保持 rankByRelevance 原序
        .map((x) => x.r)
    : rankedBase;
  // 必读：从 must_read / insight 档里选（阈值把关：drop/context 档不进必读）。
  // 均衡优先：核心条线各取 1 条，再按重要性补齐（2026-08-29 用户拍板）。
  const mr = balancedPick(
    ranked.filter(
      (r) =>
        (r.relevance.tier === "must_read" || r.relevance.tier === "insight") &&
        // 外埠区域性银行只作参考 → 不占必读名额（2026-08-29 用户：无本地借鉴意义）
        !r.relevance.foreignRegional,
    ),
    5,
  );
  const must_read = mr.map((r) => ({
    title: r.article.title,
    why: synthMustReadWhy(r.relevance),
    ...(r.article.url ? { url: r.article.url } : {}),
  }));
  // 风险先定位：原则 3 要求风险与商机严格错开，同一事件不重复出现在两个板块。
  const rk = ranked.find((r) => r.relevance.vertical === "risk");
  // 商机：同样均衡优先；与必读、风险都错开（原则 3）。
  const mrSet = new Set(mr);
  const ins = balancedPick(
    ranked.filter(
      (r) =>
        !mrSet.has(r) &&
        r !== rk &&
        (r.relevance.tier === "insight" || r.relevance.tier === "must_read"),
    ),
    5,
  );
  const insights = ins.map((r) => ({
    topic: r.article.title.slice(0, 15),
    impact: `对广州分行${r.relevance.businessLines.join("/")}业务有潜在影响`,
    segments: mapSubcategoryToSegments(r.article.subcategory, r.article.title),
  }));
  const risk = rk
    ? {
        topic: rk.article.title.slice(0, 15),
        evidence: rk.article.title,
        impact: "对分行相关条线需关注合规与风险敞口",
        ...(rk.article.url ? { url: rk.article.url } : {}),
      }
    : undefined;
  const top = ranked[0];
  // 卡面只放正文标题（不再加「今日分行焦点：」前缀，2026-09-27）：
  // 各消费端自加标签（页面「今日定调：」/ 企微「【今日定调】」/ 口播「先看今天的整体定调。」），
  // 生产者再加前缀会渲染成「今日定调：今日分行焦点：…」双标签。
  const hero_line = top ? top.article.title.slice(0, 26) : "";
  return {
    hero_line,
    must_read,
    insights,
    ...(risk ? { risk } : {}),
  };
}

/**
 * 评分护栏（AI 模式 LLM 生成后调用）。
 *
 * 作用：
 *  1) 按分行相关性对必读重排序——客户中心条目（房贷40年型）必然上浮；
 *  2) 强制把「硬规则」命中的池内文章顶入必读（若 LLM 漏选，杜绝被埋）。
 * 不改动 insights/risk/hero_line（那些是 LLM 的语义富化，护栏只管「排序与兜底置顶」）。
 */
export function applyRelevanceGuardrail(
  exec: ExecutiveSummary,
  articlePool: Array<{
    title?: string;
    category?: string;
    subcategory?: string;
    source?: string;
    sourceId?: string;
    summary?: string;
    url?: string;
    locale?: string;
  }>,
  /**
   * 二期：当前生效的经营重点。缺省 / 空 = 不加权（一期行为逐位一致）。
   *
   * 只影响**同分档内的先后**：强制置顶（`rel.override`）与候选池截断规则都不动，
   * 否则「重点命中」会变成绕过质量门槛的后门（规格 4.5 明令禁止）。
   */
  focus: readonly FocusItem[] = [],
): ExecutiveSummary {
  if (!exec || !Array.isArray(exec.must_read)) return exec;
  const pool: ScorableArticle[] = (articlePool ?? [])
    .filter((a) => a && a.title)
    .map((a) => ({
      title: a.title!,
      category: a.category,
      subcategory: a.subcategory,
      sourceId: a.sourceId ?? a.source,
      summary: a.summary,
      url: a.url,
      locale: a.locale,
    }));

  // 1) 为每条必读打分（基于标题+why，无需 LLM 标签）
  const scored = exec.must_read.map((m) => ({
    m,
    rel: scoreBranchRelevance({ title: m.title, summary: m.why, url: m.url }),
  }));

  // 2) 强制把「硬规则」命中的池内文章顶入必读（若 LLM 漏选）
  const covered = new Set<string>();
  for (const s of scored) covered.add(s.m.url ?? s.m.title);
  const forced: Array<{ title: string; why: string; url?: string }> = [];
  for (const a of pool) {
    if (forced.length + scored.length >= MUST_READ_CANDIDATE_POOL) break;
    const rel = scoreBranchRelevance(a);
    if (
      rel.tier === "must_read" &&
      rel.override &&
      a.url &&
      !covered.has(a.url) &&
      !covered.has(a.title)
    ) {
      forced.push({ title: a.title, why: synthMustReadWhy(rel), url: a.url });
      covered.add(a.url);
      covered.add(a.title);
    }
  }

  // 3) 合并去重 + 按分行相关性降序重排
  const merged = [...forced, ...scored.map((s) => s.m)];
  const seen = new Set<string>();
  const dedup = merged.filter((m) => {
    const k = m.url ?? m.title;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  const scoreOf = (m: { title: string; why?: string; url?: string }) =>
    scoreBranchRelevance({ title: m.title, summary: m.why, url: m.url }).score;
  // 二期：排序口径 = 基础分 + 经营关注度分。匹配只用**标题**——
  // `why` 是我们自己（LLM）写的理由，拿它做重点匹配会形成自证循环。
  const finalOf = (m: { title: string; why?: string; url?: string }): number => {
    const base = scoreOf(m);
    if (!focus.length) return base;
    return applyFocus({ title: m.title }, base, focus).finalScore;
  };
  dedup.sort((a, b) => finalOf(b) - finalOf(a));

  // 保留完整候选池（按关联度降序），截断到「播出目标」由下游 exec-guard 顺序判重时决定
  return { ...exec, must_read: dedup.slice(0, MUST_READ_CANDIDATE_POOL) };
}

export async function selectExecutiveSummary(opts: {
  skipAi: boolean;
  persisted: ExecutiveSummary | undefined;
  generate: () => Promise<ExecutiveSummary | null>;
  forceRegen?: boolean;
}): Promise<ExecutiveSummary | null> {
  if (opts.skipAi) return opts.persisted ?? null;
  if (opts.forceRegen) return await opts.generate();
  return opts.persisted ?? (await opts.generate());
}
