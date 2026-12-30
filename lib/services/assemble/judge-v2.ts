/**
 * 判断层 v2：同源一次 LLM 生成 hero / core / priorities / must_read / insights（整改 D3，2026-12-19）。
 *
 * 目标（计划 §2.2 / C7）：
 *  - 输入 = 终稿 sections 聚类后的候选簇（与 D2 同源，top8 簇代表 + 簇元信息）；
 *  - **一次调用**产出全部判断层字段，全部用候选 ref（mN）引用，不吐 URL；
 *  - 解析后走 `judge-lint.ts` L1~L8 确定性校验；失败把问题清单回填 prompt 重试 1 次；
 *  - 再失败 → `fallbackJudge` 按簇确定性兜底（永不为空、永不复读 hero）。
 *
 * 开关（`JUDGE_V2`，默认 enforce）：
 *  - off / 0：不跑；
 *  - shadow：只对现有报告判断层跑确定性 lint 并记日志（零 LLM、不改产物）；
 *  - enforce / 1：走本模块生成并替换 hero_line / brief / must_read / insights。
 */
import type {
  DailyReport,
  InsightCarryFunnel,
  ReportBriefPriority,
  ReportInsight,
  ReportItem,
  ReportMustRead,
  ReportSectionKey,
} from "../../contracts/report";
import { SECTION_LABELS } from "../../contracts/report";
import type { LlmPort, Logger } from "../../contracts/pipeline";
import { extractJson } from "../enrich/json-util";
import { clusterSections, type ReportCluster } from "./cluster";
import { collectClusterBriefCandidates, type BriefCandidate } from "./brief";
import { sectionsUrlSet } from "./judge-trace";
import { sameEvent } from "./event-same";
import { deltaOf } from "./delta";
import type { EventMemoryStore } from "../memory/event-types";
import {
  enforceCarryInsights,
  planInsightCarry,
  type CarryCandidate,
  type DeliveryLike,
  type InsightStockStore,
} from "../select/insight-stock";
import {
  formatJudgeFeedback,
  takeawayProblems,
  JUDGE_CORE_MAX_CHARS,
  JUDGE_CORE_MIN_CHARS,
  JUDGE_HERO_MAX_CHARS,
  JUDGE_HERO_MIN_CHARS,
  JUDGE_MUST_READ_MAX,
  JUDGE_INSIGHTS_MAX,
  targetPrioritySlots,
  validateJudge,
  type JudgeDraft,
  type JudgeLintContext,
  type JudgeLintIssue,
} from "./judge-lint";

export const JUDGE_V2_TOP_N = 8;
const CN_NUM = ["", "一", "两", "三", "四", "五", "六"] as const;

function clip(s: string, n: number): string {
  const t = (s ?? "").trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
}

/**
 * 去尾截断（无省略号，2026-12-23）：LLM 字段超长时按句界收口到 ≤max 并补句号，
 * 不再像 clip() 那样在末尾加「…」——否则会被 L8「疑似截断」判定，反把整份判断层打回兜底。
 * 用户可见字段（what / impact / why / takeaway 等）统一走这里。
 */
function cutClean(raw: string, max: number): string {
  const cs = [...(raw ?? "").trim()];
  if (cs.length <= max) return cs.join("");
  const head = cs.slice(0, Math.max(1, max - 1));
  // 优先在句末/分号收口（保留原标点）
  for (let i = head.length - 1; i >= Math.floor(head.length / 2); i--) {
    if (/[。！？!?；;]/.test(head[i])) return head.slice(0, i + 1).join("");
  }
  const cut = head
    .join("")
    .replace(/[，,、；;：:。！？!?\s]+$/u, "")
    .replace(/(?:同时|此外|但是|不过|而且|并且|以及|并|且|而|与|和|及)$/u, "");
  return cut ? `${cut}。` : "";
}

/** 标题级短句截断（无省略号、去尾标点；short / topic 这类不带句号的字段用）。 */
function cutPlain(raw: string, max: number): string {
  const cs = [...(raw ?? "").trim()];
  if (cs.length <= max) return cs.join("");
  return cs
    .slice(0, max)
    .join("")
    .replace(/[，,、；;：:。！？!?\s]+$/u, "");
}

/** 簇板块枚举 → 中文板块名（兜底文案不得把 policy_market 等内部枚举念给用户/口播）。 */
function tabsLabelOf(tabs?: readonly string[]): string {
  const labels = (tabs ?? [])
    .map((t) => SECTION_LABELS[t as ReportSectionKey])
    .filter((x): x is string => !!x);
  return labels.length ? labels.join("、") : "相关";
}

function str(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}

/**
 * 剥离「同簇材料…」内部参考句（2026-12-29 方案 C）：judge prompt 会把同簇其余材料
 * 喂给 LLM 当事实参考，LLM 偶尔写进 what（12-29 页面/推送实际出现「同簇材料还显示…」）。
 * 该话术对读者/听众是噪音，在解析落盘前确定性清掉（口播层 119266e 另有兜底）。
 */
export function stripClusterLeak(raw: string): string {
  const s = (raw ?? "").trim();
  if (!s) return s;
  const stripped = s
    .replace(/[，,；;、]?\s*同簇材料(?:还显示|还提到|显示|提到|包括)?\s*[:：]?[^。！？]*[。！？]?/g, "")
    .replace(/\s+/g, " ")
    .replace(/[；;，,]+$/u, "")
    .trim();
  // 删除尾句时原句号会一并被吃掉 → 若原文本以句末标点结尾，补回句号保持可读
  if (stripped && /[。！？!?]$/.test(s) && !/[。！？!?]$/.test(stripped)) return `${stripped}。`;
  return stripped;
}

/**
 * 核心判断超长收口（2026-12-23）：LLM 偶尔多写几个字，此前 L4 直接判整份失败并触发兜底。
 * 改为落层前按句界确定性收口到上限内（不因字数问题回退整份判断层）。
 * 优先切在最后一个句末标点（保留标点）；无句界则硬裁并清掉悬空连词/标点，保证 ≤ 上限。
 */
export function fitCoreJudgment(raw: string): string {
  const s = (raw ?? "").trim();
  const cs = [...s];
  if (cs.length <= JUDGE_CORE_MAX_CHARS) return s;
  const max = JUDGE_CORE_MAX_CHARS;
  const head = cs.slice(0, max);
  // 优先：句末标点收口（保留标点），且裁后仍 ≥ 下限
  for (let i = head.length - 1; i >= 0; i--) {
    if (/[。！？!?]/.test(head[i])) {
      const cut = head.slice(0, i + 1).join("").trim();
      if ([...cut].length >= JUDGE_CORE_MIN_CHARS) return cut;
    }
  }
  // 次选：分号处收口（补句号）
  for (let i = head.length - 1; i >= 0; i--) {
    if (/[；;]/.test(head[i])) {
      const cut = head.slice(0, i).join("").trim();
      if ([...cut].length >= JUDGE_CORE_MIN_CHARS && [...cut].length < max) return `${cut}。`;
    }
  }
  // 兜底：硬裁到上限内，清掉尾部残缺标点/悬空连词/未闭合引号
  let cut = head
    .join("")
    .trim()
    .replace(/[，,、；;：:。！？!?\s]+$/u, "")
    .replace(/(?:同时|此外|但是|不过|而且|并且|以及|并|且|而|与|和|及)$/u, "")
    .replace(/[「『“”"'（(【\[]$/u, "")
    .trim();
  if ([...cut].length < max) cut += "。";
  return cut;
}

export interface JudgeV2Candidate extends BriefCandidate {
  /** 同簇成员标题（≤4 条，供 LLM 理解簇事实；不参与引用） */
  clusterMembers?: string[];
  /** 当日新鲜度：fresh = 当日新增/有进展；seen = 近几日已播续报（缺省 = 无记忆基线，不标注） */
  freshness?: "fresh" | "seen";
}

/** 商机候选（sN）：当日终稿里未进重点/同簇其他成员事件的条目，专供 insights 选用。 */
export interface InsightCandidate extends JudgeV2Candidate {
  /** 商机候选固定引用前缀 s */
  ref: string;
  freshness?: "fresh" | "seen";
}

/** 商机候选引用前缀（s = side/商机）。 */
export const JUDGE_INSIGHT_REF_PREFIX = "s";

/** 库存遗珠候选引用（2026-12-20「新鲜优先，遗珠补位」）：与今日候选 mN 区分，统一用 kN。 */
export interface JudgeCarryRef {
  ref: string;
  cand: CarryCandidate;
}

/** 遗珠引用前缀（k = 库存）。 */
export const JUDGE_CARRY_REF_PREFIX = "k";

/**
 * 外省区域性同业个案判定（2026-12-20 sc 反馈：青海银行合并重组这类个案「算是一个信息，
 * 但跟我们广州有什么关系？怎么配上重大？」）——只拦判断层（经营重点/必读/商机），
 * 条目本身仍留在普通板块当信息展示。
 * 口径：领域=区域同业、非广州本地、标题/摘要点名外省且不含广东锚（含深圳）。
 */
const OUT_REGION_RE =
  /北京|天津|河北|山西|内蒙古|辽宁|吉林|黑龙江|上海|江苏|浙江|安徽|福建|江西|山东|河南|湖北|湖南|广西|海南|重庆|四川|贵州|云南|西藏|陕西|甘肃|青海|宁夏|新疆/;
const GD_ANCHOR_RE = /广东|广州|粤|深圳|大湾区|珠三角/;
export function isOutOfRegionPeerItem(
  it: Pick<ReportItem, "title_cn" | "title_orig" | "summary" | "primary_domain" | "locale">,
): boolean {
  if (it.primary_domain !== "regional_peer") return false;
  if (it.locale === "gz") return false;
  const text = `${it.title_cn ?? ""} ${it.title_orig ?? ""} ${it.summary ?? ""}`;
  if (GD_ANCHOR_RE.test(text)) return false;
  return OUT_REGION_RE.test(text);
}

/** 收集判断层候选（终稿 sections 聚类 top8 簇代表；剔除外省区域性同业个案）。 */
export function collectJudgeV2Candidates(report: DailyReport): JudgeV2Candidate[] {
  const sections: DailyReport["sections"] = { ...(report.sections ?? {}) };
  for (const key of Object.keys(sections) as Array<keyof DailyReport["sections"]>) {
    const list = sections[key];
    if (!Array.isArray(list)) continue;
    sections[key] = list.filter((it) => !isOutOfRegionPeerItem(it)) as typeof list;
  }
  return collectClusterBriefCandidates(
    { ...report, sections },
    { topN: JUDGE_V2_TOP_N },
  );
}

/** 当日新鲜度：new/changed → fresh；followup → seen；无事件记忆基线 → undefined。 */
function freshnessOf(
  it: { title: string; summary?: string; url?: string },
  store: EventMemoryStore | undefined,
  date: string,
): "fresh" | "seen" | undefined {
  if (!store) return undefined;
  const d = deltaOf(
    { title: it.title, text: `${it.title} ${it.summary ?? ""}`, ...(it.url ? { url: it.url } : {}) },
    store,
    { excludeDate: date },
  );
  return d.state === "new" || d.state === "changed" ? "fresh" : "seen";
}

/**
 * 商机候选（sN，2026-12-29 方案 A′）：当日终稿里「簇代表之外」的条目 ——
 * 包括同簇内其他成员（不同事件）与未进 top8 簇的条目，专供 insights 选用。
 * 每条标注当日新鲜度（有事件记忆基线时），供 LLM 遵守「至少 2 条当日新增」。
 */
export function collectInsightCandidates(
  report: DailyReport,
  mCands: readonly JudgeV2Candidate[],
  opts: { eventMemory?: EventMemoryStore; date?: string; limit?: number } = {},
): InsightCandidate[] {
  const mUrls = new Set(mCands.map((c) => c.url).filter((u): u is string => !!u));
  const clusters = clusterSections(report).filter((c) => !c.tabs.includes("ipo"));
  const date = opts.date ?? report.date;
  const limit = opts.limit ?? 10;
  const rows: Array<{
    it: ReportItem;
    clusterId: string;
    count: number;
    tabs: string[];
    imp: number;
    order: number;
  }> = [];
  for (const c of clusters) {
    for (const m of c.members) {
      const title = (m.title_cn || m.title_orig || "").trim();
      if (!title || !m.url) continue;
      if (mUrls.has(m.url)) continue; // 簇代表已在 mN 候选里
      if (isOutOfRegionPeerItem(m)) continue;
      rows.push({
        it: m,
        clusterId: c.id,
        count: c.count,
        tabs: c.tabs,
        imp: m.importance ?? 0,
        order: rows.length,
      });
    }
  }
  rows.sort((a, b) => b.imp - a.imp || a.order - b.order);
  const out: InsightCandidate[] = [];
  for (const r of rows.slice(0, limit)) {
    const title = (r.it.title_cn || r.it.title_orig || "").trim();
    const fresh = freshnessOf({ title, summary: r.it.summary, url: r.it.url }, opts.eventMemory, date);
    out.push({
      ref: `${JUDGE_INSIGHT_REF_PREFIX}${out.length + 1}`,
      title,
      url: r.it.url,
      why: "",
      fact: clip((r.it.summary ?? "").trim(), 180),
      impact: "",
      clusterId: r.clusterId,
      clusterCount: r.count,
      clusterTabs: r.tabs,
      ...(fresh ? { freshness: fresh } : {}),
    });
  }
  return out;
}

/** 构造 lint 上下文（sections URL 集 + url→簇 id + 簇数）。 */
export function judgeLintContext(
  report: DailyReport,
  clusters?: ReportCluster[],
  carryUrls?: ReadonlySet<string>,
  freshUrls?: ReadonlySet<string>,
  freshItems?: ReadonlyArray<{ url: string; title: string; clusterId?: string }>,
): JudgeLintContext {
  // IPO 只属于 IPO 板块：判断层只认非 IPO 簇（与 collectClusterBriefCandidates 同口径）
  const cs = (clusters ?? clusterSections(report)).filter((c) => !c.tabs.includes("ipo"));
  const clusterByUrl = new Map<string, string>();
  for (const c of cs) for (const u of c.urls) clusterByUrl.set(u, c.id);
  return {
    sectionsUrls: sectionsUrlSet(report),
    ...(carryUrls && carryUrls.size ? { carryUrls } : {}),
    ...(freshUrls && freshUrls.size ? { freshUrls } : {}),
    ...(freshItems && freshItems.length ? { freshItems } : {}),
    clusterByUrl,
    clusterCount: cs.length,
    targetPriorities: targetPrioritySlots(cs.length),
  };
}

/** 现有报告判断层 → draft（shadow 体检用）。 */
export function draftFromReport(report: DailyReport): JudgeDraft {
  const brief = report.brief;
  return {
    hero_line: report.hero_line ?? "",
    core_judgment: brief?.core_judgment ?? "",
    ...(brief?.core_takeaway ? { core_takeaway: brief.core_takeaway } : {}),
    priorities: brief?.priorities ?? [],
    must_read: report.must_read ?? [],
    insights: report.insights ?? [],
  };
}

/** shadow 体检：只读校验现有判断层，返回问题清单（零 LLM、零副作用）。 */
export function auditJudgeReport(report: DailyReport): JudgeLintIssue[] {
  return validateJudge(draftFromReport(report), judgeLintContext(report));
}

export interface BuildJudgePromptOpts {
  date?: string;
  risk?: { topic: string; evidence?: string; impact?: string };
  /** 上一轮 lint 失败回填（格式见 formatJudgeFeedback） */
  feedback?: string;
  targetPriorities?: number;
  /** 库存遗珠候选（仅配额 > 0 时传入；引用写 kN） */
  carry?: ReadonlyArray<JudgeCarryRef>;
  /** 本期遗珠补位配额（最多用几条） */
  carryQuota?: number;
  /** 商机候选（sN，2026-12-29 方案 A′：未进重点的当日其他线索 / 同簇其他成员事件） */
  insightCands?: ReadonlyArray<InsightCandidate>;
}

/** 同源生成提示词：一次输出 hero + core + priorities + must_read + insights。 */
export function buildJudgeV2Prompt(
  cands: JudgeV2Candidate[],
  opts: BuildJudgePromptOpts = {},
): { system: string; prompt: string } {
  const target = opts.targetPriorities ?? Math.min(4, Math.max(1, cands.length));
  const carry = opts.carry ?? [];
  const carryQuota = opts.carryQuota ?? 0;
  const insightCandsForRule = opts.insightCands ?? [];
  // 2026-12-30 口径：有新鲜用新鲜、没有不硬凑、要求条数 = min(2, 新鲜候选数)。
  // 提示词必须与 lint 同口径，否则「本期 0 条新鲜却要求至少 2 条」会逼模型乱引 / 反复失败。
  const freshCandCount = [...cands, ...insightCandsForRule].filter(
    (c) => c.freshness === "fresh" && c.url,
  ).length;
  const freshRule =
    freshCandCount === 0
      ? "本期没有标「新」的当日新增候选，洞察不必凑新（全用标「已播」的续报也合规）"
      : `本期标「新」的候选共 ${freshCandCount} 条：若 ≥2 条则至少 2 条洞察来自标「新」的候选；仅 1 条则至少 1 条来自它；若部分与经营重点同事件被占用，按剩余可用数有多少用多少`;
  const sys: string[] = [
    "你是股份制银行分行零售业务的情报总编辑，服务对象是分行经营管理者。",
    "你要把当天已定稿的候选簇，一次写成「30 秒总览 + 核心判断 + 经营重点 + 今日必读 + 商机洞察」同源稿件。",
    "",
    "硬性要求：",
    "1. 只能使用给定候选里的事实，不得引入外部信息，不得编造数字、机构或政策条款；不得虚构本行经营数据。",
    "2. 除 priorities[].impact（「经营应对建议」，可写「建议…」「接下来可…」等应对措辞）外，全篇只写事实、判断与影响，**不写操作建议/行动指令**（禁止「建议」「应当」「应该」「尽快」「需尽快」「需要尽快」「务必」「抓紧」「重点推进」「应立即」等），不得出现「值得关注」「值得重视」「详见报告」「持续跟踪」这类空转句。",
    "3. 所有引用只能用候选的 ref（mN / sN / kN），不得输出 URL，不得自造 ref；priorities 与 must_read 只能引用 mN，insights 可引用 mN 与 sN（及配额内的 kN）。",
    `4. priorities（今日经营重点）：固定 ${target} 条（候选簇少于 4 时按实际簇数）；按簇分从高到低排序；**每簇最多 1 槽**（同一候选 ref/clusterId 不得出现两条）；**两段式**：what = 发生了什么（主体/事件/关键数字，不复述 short），impact = 经营应对建议（对广州分行零售经营意味着什么 + 建议如何应对、接下来重点看什么；合并原「影响」与「关注点」，不再单独输出 watch）；short 是标题级短句（≤18字，只留事实主干，不写完整句、不带标点结尾、不展开）。**经营重点必须与广东/广州分行零售经营相关**（本地政策、本地同业、全国性政策或市场变化）；外省区域性同业个案（如某省城商行合并重组）与广州经营无直接关系，只能当普通信息留在板块列表，不得进入 priorities / must_read / insights。`,
    "5. 每簇同簇材料只作事实参考，不得另占一槽；**不得把「同簇材料还显示/还提到…」写进 what / impact / short / insights 文案**（那是给判断层的内部参考，写给读者/听众会变成旁支噪音）。",
    "6. must_read（今日必读）：选 1~4 条（优先 4 条），只能从候选 ref 选；**不得与 priorities 完全同集合**（至少 1 条来自不同候选）；只输出 ref，why 由系统回填。",
    `7. hero_line（今日定调）：${JUDGE_HERO_MIN_CHARS}~${JUDGE_HERO_MAX_CHARS} 字，用「今天主要看N个方面：方面1；方面2；…」句式，用「；」分 2~4 个方面，**每个方面必须对应一个重点候选的主题**（至少覆盖 2 个重点簇）；不复述 core_judgment，不写建议。`,
    `8. core_judgment（核心判断）：只做今日主判断，**${JUDGE_CORE_MIN_CHARS}~${JUDGE_CORE_MAX_CHARS} 字**（30 秒能读完）；4 条重点时必须覆盖至少 3 个重点簇的主题，重点不足 4 条时至少覆盖 2 个重点簇的主题；不得与 hero_line 雷同（相似度须 <0.6，禁止把 hero 改几个字重复）；**不得把 priorities 的 what / impact 原句搬进来复述**（细节交给经营重点，判断层只说判断）；不要写成分点清单。`,
    "9. core_takeaway：一句话业务落点（≤50 字），主题必须是 core_judgment 里已经出现的，数字须在判断与重点里有出处，不得引入判断里没有的新主题、新数字，不编造统一主线；可留空。",
    `10. insights（商机洞察）：4~${JUDGE_INSIGHTS_MAX} 条；每条 {topic, basis, impact, tag, segments, group, refs}；topic 一句话主题（≥4字），basis 交代事实由头（20~30字），impact 说明对客群/业务的影响；refs 至少 1 个候选 ref（来源链接由系统回填）；**不重事（2026-12-29 口径）**：洞察不得与 priorities 讲同一事件——不得与任一 priority 同 URL 或同一事件，禁止把重点事件换个说法再写一遍，不得从重点簇的代表条（mN）派生；同一重点簇最多 1 条洞察，且必须引用该簇内**另一篇材料**（商机候选 sN 里的同簇成员，另一个事实/事件），单条材料的簇不得出洞察；**优先从商机候选 sN 里选**（标「新」=当日新增/有进展，标「已播」=近几日已播续报）：${freshRule}；${freshCandCount === 0 ? "" : "标「已播」的续报最多占半数；"}也可选未进重点的 mN（标「新」的优先）；不得是纯市场观点（券商研判/估值/配置建议类）。`,
    "11. 只输出严格 JSON，不要解释文字；字段缺失或长度不符会被校验拒绝。",
    "12. **自指称谓零废话**：除引用外部同业机构名外，全文（尤其 priorities[].impact / short、insights、core_takeaway）不得出现「广州分行」「广州分行零售条线」「广州分行财富条线」「分行零售条线」「我行」「本行」这类自指称谓——读者就是本行零售条线，写了既耗字数又占口播时长。建议直接写动作：写「建议梳理…」而不是「建议广州分行零售条线梳理…」。涉及外部同业（如中行广东分行）仍须点名，不受此限。",
  ];
  if (carry.length && carryQuota > 0) {
    sys.push(
      `13. 库存遗珠补位（本期配额最多 ${carryQuota} 条）：候选里的 [k...] 是近 3 日终稿中未播过的高分存量线索，按优先级排序。insights 除今日候选（mN）外，可按需补入至多 ${carryQuota} 条遗珠；refs 只能引用下方列出的 kN，不得自造；今日新鲜线索已够用时可不用，宁缺毋滥。写到遗珠时必须在 topic / basis / impact 中如实写明来源日（「昨天」或「前天」，例如「前天…」），**严禁写成今天/今日/今日新增**；也不得与今日候选讲成同一件事。`,
    );
  }
  const system = sys.join("\n");

  const lines: string[] = [];
  if (opts.date) lines.push(`【报告日期】${opts.date}`);
  const freshTag = (f?: "fresh" | "seen"): string => (f === "fresh" ? "〔新〕" : f === "seen" ? "〔已播〕" : "");
  lines.push("【今日候选（按簇分降序，一簇一条；引用写 mN）】");
  for (const c of cands) {
    const meta = c.clusterId
      ? `｜簇:${c.clusterId}（${c.clusterCount ?? 1}条材料·最高重要度${c.clusterMaxImp ?? "?"}·${(c.clusterTabs ?? []).join("/") || "?"}）` +
        (c.clusterMembers?.length ? `｜同簇材料：${c.clusterMembers.join("；")}` : "")
      : "";
    lines.push(
      `[${c.ref}]${freshTag(c.freshness)} 标题：${c.title}${meta}｜必读理由：${c.why || "无"}｜正文事实：${c.fact || "无"}｜商机影响：${c.impact || "无"}`,
    );
  }
  const insightCands = opts.insightCands ?? [];
  if (insightCands.length) {
    lines.push("");
    lines.push(
      "【商机候选（一条目一 ref，引用写 sN；专供 insights 选用：避开与 priorities 同事件者；「新」=当日新增/有进展，「已播」=近几日已播续报）】",
    );
    for (const c of insightCands) {
      const cl = c.clusterId ? `｜簇:${c.clusterId}` : "";
      lines.push(`[${c.ref}]${freshTag(c.freshness)} 标题：${c.title}${cl}｜正文事实：${c.fact || "无"}`);
    }
  }
  if (carry.length && carryQuota > 0) {
    lines.push("");
    lines.push(
      `【库存遗珠候选（近 3 日未播的高分线索；引用写 kN；本期最多补 ${carryQuota} 条，可不用；禁写成「今天」）】`,
    );
    for (const k of carry) {
      lines.push(
        `[${k.ref}] 来源日：${k.cand.when}（${k.cand.entry.date}）｜板块：${k.cand.entry.section}｜标题：${k.cand.entry.title}｜摘要：${clip(k.cand.entry.summary, 220)}`,
      );
    }
  }
  if (opts.risk) {
    lines.push("");
    lines.push(
      `【风险候选（仅用于 core_judgment 判断主线，不得写入 priorities/must_read/insights 的 ref）】${opts.risk.topic}｜事实：${clip(opts.risk.evidence ?? "", 160)}｜影响：${clip(opts.risk.impact ?? "", 140)}`,
    );
  }
  lines.push("");
  lines.push("【输出格式】严格 JSON：");
  lines.push(
    JSON.stringify({
      hero_line: "今天主要看N个方面：方面1；方面2；方面3。",
      core_judgment: `核心判断，${JUDGE_CORE_MIN_CHARS}~${JUDGE_CORE_MAX_CHARS}字，覆盖至少2个重点簇，不得与hero雷同`,
      core_takeaway: "可选的一句话业务落点",
      priorities: [
        {
          ref: "m1",
          short: "标题级短句，≤18字，只留事实主干",
          what: "发生了什么，40~100字",
          impact: "经营应对建议，50~120字",
        },
      ],
      must_read: [{ ref: "m5" }],
      insights: [
        {
          topic: "洞察主题（≥4字）",
          basis: "事实由头，20~30字",
          impact: "对客群/业务的影响，30~90字",
          tag: ["财富"],
          segments: ["零售AUM"],
          group: "财富管理",
          refs: ["s1"],
        },
      ],
    }),
  );
  lines.push(
    `【字数】hero_line ${JUDGE_HERO_MIN_CHARS}~${JUDGE_HERO_MAX_CHARS} 字；core_judgment ${JUDGE_CORE_MIN_CHARS}~${JUDGE_CORE_MAX_CHARS} 字；short 5~18 字（标题级，非完整句）；what 40~100 字；impact（经营应对建议）50~120 字；must_read 1~${JUDGE_MUST_READ_MAX} 条；insights 4~${JUDGE_INSIGHTS_MAX} 条。`,
  );
  if (opts.feedback) {
    lines.push("");
    lines.push(opts.feedback);
  }
  return { system, prompt: lines.join("\n") };
}

/** 解析 LLM 输出 → draft（宽松解析；合法性由 validateJudge 判定）。 */
export function parseJudgeV2(
  raw: string,
  cands: JudgeV2Candidate[],
  opts: {
    carry?: ReadonlyArray<JudgeCarryRef>;
    carryQuota?: number;
    /** 商机候选（sN）：仅 insights 可引用，priorities/must_read 仍只能 mN */
    insightCands?: ReadonlyArray<InsightCandidate>;
  } = {},
): JudgeDraft | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(extractJson(raw));
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object") return undefined;
  const o = parsed as Record<string, unknown>;
  const byRef = new Map(cands.map((c) => [c.ref, c]));
  // insights 可引用 mN + sN（商机候选）；priorities/must_read 仍只认 mN
  const insightByRef = new Map<string, JudgeV2Candidate>(
    [...cands, ...(opts.insightCands ?? [])].map((c) => [c.ref, c]),
  );
  const carryRefs = opts.carry ?? [];
  const carryByRef = new Map(carryRefs.map((k) => [k.ref, k.cand]));
  const carryUrls = new Set(carryRefs.map((k) => k.cand.entry.url));

  const priorities: ReportBriefPriority[] = [];
  const seenUrl = new Set<string>();
  for (const x of Array.isArray(o.priorities) ? o.priorities : []) {
    if (!x || typeof x !== "object") continue;
    const p = x as Record<string, unknown>;
    const c = byRef.get(str(p.ref));
    if (!c) continue;
    const short = cutPlain(stripClusterLeak(str(p.short)), 18);
    const what = cutClean(stripClusterLeak(str(p.what)), 110);
    const impact = cutClean(stripClusterLeak(str(p.impact)), 130);
    // watch 已合并进 impact（2026-12-20 两段式）；旧模型若仍输出则保留在字段里兼容，不参与校验必填
    const watch = cutPlain(stripClusterLeak(str(p.watch)), 80);
    if (!short || !what || !impact) continue;
    if (c.url && seenUrl.has(c.url)) continue;
    if (c.url) seenUrl.add(c.url);
    priorities.push({
      title: c.title,
      ...(c.url ? { url: c.url } : {}),
      short,
      what,
      impact,
      ...(watch ? { watch } : {}),
      ...(c.clusterId ? { clusterId: c.clusterId } : {}),
    });
  }

  const must_read: ReportMustRead[] = [];
  const seenMr = new Set<string>();
  for (const x of Array.isArray(o.must_read) ? o.must_read : []) {
    if (!x || typeof x !== "object") continue;
    const c = byRef.get(str((x as Record<string, unknown>).ref));
    if (!c || !c.url || seenMr.has(c.url)) continue;
    seenMr.add(c.url);
    // 2026-12-23：c.why 缺省时用候选事实（c.fact），不再用「簇内 N 条材料指向「<截断标题>」」
    // 模板句（旧模板生硬且带「…」截断；12-21~12-23 每期必读理由都在漏）。
    const why = cutClean((c.why || c.fact || c.title || "").trim(), 120);
    must_read.push({ title: c.title, url: c.url, why });
  }

  // 2026-12-29 方案 A′「不重事」：洞察不得与任一 priority 同事件（同 URL / 标题互含，
  // 统一走 event-same::sameEvent）；与重点同簇但引用簇内另一篇材料（不同事件）允许。
  const insights: ReportInsight[] = [];
  for (const x of Array.isArray(o.insights) ? o.insights : []) {
    if (!x || typeof x !== "object") continue;
    const it = x as Record<string, unknown>;
    const topic = stripClusterLeak(str(it.topic));
    const impact = stripClusterLeak(str(it.impact));
    if (!topic || !impact) continue;
    const refs = Array.isArray(it.refs) ? it.refs : [];
    const sources: Array<{ title: string; url: string }> = [];
    let carriedFrom: string | undefined;
    for (const r of refs) {
      const key = str(r);
      const c = insightByRef.get(key);
      if (c?.url) {
        if (!sources.some((s) => s.url === c.url)) sources.push({ title: c.title, url: c.url });
        continue;
      }
      // 库存遗珠引用（kN）：来源回填库存条目 URL，并记 carried_from = 原终稿日期
      const k = carryByRef.get(key);
      if (k?.entry.url) {
        if (!sources.some((s) => s.url === k.entry.url)) {
          sources.push({ title: k.entry.title, url: k.entry.url });
        }
        if (!carriedFrom) carriedFrom = k.entry.date;
      }
    }
    if (!sources.length) continue;
    const srcUrls = sources.map((s) => s.url);
    if (
      priorities.some((p) => sameEvent(topic, srcUrls, p.title ?? "", p.url ? [p.url] : []))
    ) {
      continue;
    }
    const tags = Array.isArray(it.tag) ? it.tag.map(str).filter(Boolean).slice(0, 2) : [];
    const segments = Array.isArray(it.segments) ? it.segments.map(str).filter(Boolean) : [];
    insights.push({
      topic,
      tags,
      impact,
      ...(str(it.basis) ? { basis: cutClean(stripClusterLeak(str(it.basis)), 60) } : {}),
      ...(segments.length ? { segments } : {}),
      ...(str(it.group) ? { group: str(it.group) } : {}),
      sources,
      ...(carriedFrom ? { carried_from: carriedFrom } : {}),
    });
  }

  // 落层校验（不靠 LLM 自觉）：遗珠只留配额内前 N 条，并统一挪到新鲜条目之后；
  // 只认真正喂过候选（含配额）的路径，未喂候选时不存在 k 引用，天然不放行。
  const afterCarry = carryRefs.length
    ? enforceCarryInsights(insights, { maxCarry: opts.carryQuota ?? 0, carryUrls }).insights
    : insights;
  // 2026-12-30 结构化收口（不再把「LLM 多写 = 整份兜底」留给 lint）：
  // ① 同一重点簇最多 1 条洞察（保留先出现者；与 L5 同口径）；
  // ② 超过上限（6 条）时裁剪，优先保留引用当日新鲜候选的洞察。
  const allCands = [...cands, ...(opts.insightCands ?? [])];
  const urlCluster = new Map<string, string>();
  const freshUrlSet = new Set<string>();
  for (const c of allCands) {
    if (!c.url) continue;
    if (c.clusterId) urlCluster.set(c.url, c.clusterId);
    if (c.freshness === "fresh") freshUrlSet.add(c.url);
  }
  const priorityClusterSet = new Set<string>();
  for (const p of priorities) {
    const cid = p.clusterId ?? (p.url ? urlCluster.get(p.url) : undefined);
    if (cid) priorityClusterSet.add(cid);
  }
  const usedPriorityClusters = new Set<string>();
  let finalInsights = afterCarry.filter((ins) => {
    const hit = new Set<string>();
    for (const src of ins.sources ?? []) {
      const cid = src.url ? urlCluster.get(src.url) : undefined;
      if (cid && priorityClusterSet.has(cid)) hit.add(cid);
    }
    if ([...hit].some((cid) => usedPriorityClusters.has(cid))) return false;
    for (const cid of hit) usedPriorityClusters.add(cid);
    return true;
  });
  if (finalInsights.length > JUDGE_INSIGHTS_MAX) {
    const isFresh = (ins: ReportInsight): boolean =>
      (ins.sources ?? []).some((src) => !!src.url && freshUrlSet.has(src.url));
    const indexed = finalInsights.map((ins, i) => ({ ins, i, fresh: isFresh(ins) }));
    const keep = new Set<number>();
    let slots = JUDGE_INSIGHTS_MAX;
    for (const x of indexed) if (slots > 0 && x.fresh) { keep.add(x.i); slots--; }
    for (const x of indexed) if (slots > 0 && !x.fresh) { keep.add(x.i); slots--; }
    finalInsights = indexed.filter((x) => keep.has(x.i)).map((x) => x.ins);
  }

  const core = fitCoreJudgment(str(o.core_judgment));
  // 2026-12-29 方案 B：落点出处校验 —— 无出处（引入判断/重点都没出现的主题或数字）直接丢弃，
  // 落点是可选字段，不因它整份判断层回退。
  const rawTakeaway = str(o.core_takeaway);
  const takeaway =
    rawTakeaway && takeawayProblems(rawTakeaway, core, priorities).length === 0 ? rawTakeaway : "";
  return {
    hero_line: str(o.hero_line),
    core_judgment: core,
    ...(takeaway ? { core_takeaway: takeaway } : {}),
    priorities,
    must_read,
    insights: finalInsights,
  };
}

/** 兜底文案清洗：源摘要/旧洞察可能带建议词或空转句，兜底稿不得继承（否则 L7 不过）。 */
function scrub(s: string): string {
  return (s ?? "")
    .replace(/值得关注/g, "受关注")
    .replace(/值得重视/g, "受重视")
    .replace(/详见报告/g, "见正文")
    .replace(/持续跟踪/g, "后续观察")
    .replace(/建议/g, "可参考")
    .replace(/应当|应该/g, "或将")
    .replace(/需尽快|需要尽快|尽快/g, "及时")
    .replace(/务必|抓紧/g, "及时")
    .replace(/重点推进/g, "推进")
    .replace(/应立即/g, "或");
}

/** 簇主题标签（供兜底导语方面词与回检 K6 的主题词对齐）。 */
const FALLBACK_THEME_LABELS: ReadonlyArray<readonly [RegExp, string]> = [
  [/消保|投诉|黑灰产|代理维权|征信修复|整改不到位/, "合规消保"],
  [/欧央行|欧洲央行|美联储|英国央行|日本央行|加息|央行周/, "海外央行"],
  [/楼市|房价|住房|房地产|涉宅|拿地|房企|按揭|商品住宅|地产|土地市场/, "楼市住房"],
  [/养老金|缴存|养老/, "养老金融"],
  [/理财|净值|破净|募集|固收|债基|债市|国债|收益率|存款|QDII|黄金|分红险|银保|货基|基金|AUM|货架/, "财富理财"],
  [/跨境|外汇|外债|汇率|结售汇|出海|横琴|涉外交易/, "跨境外汇"],
  [/逆回购|M2|流动性|买断式|货币政策|降准|降息/, "流动性与货币"],
  [/支付牌照|牌照|收单|支付机构/, "支付牌照"],
  [/信用卡|持卡量|ATM/, "信用卡"],
  [/REITs/i, "REITs"],
  [/社零|消费|零售|以旧换新|服务消费/, "社会消费"],
  [/广州|本地|广东省|省金融系统|小微融资机制/, "广州本地"],
  [/六大行|国有大行|六张网/, "六大行"],
];

function themeLabelOf(title: string): string {
  for (const [re, label] of FALLBACK_THEME_LABELS) if (re.test(title)) return label;
  return cutPlain(title, 8);
}

function fallbackPriority(c: JudgeV2Candidate): ReportBriefPriority {
  // 2026-12-23：用户可见字段一律去省略号截断；模板不得泄漏内部枚举（policy_market / biz_insight）
  const short = cutPlain(stripClusterLeak(scrub(c.title)), 18);
  const what = cutClean(stripClusterLeak(scrub((c.fact || c.title).trim())), 100);
  const tabs = tabsLabelOf(c.clusterTabs);
  const impact = cutClean(
    scrub(
      c.impact && !/值得关注|值得重视|详见报告|持续跟踪/.test(c.impact)
        ? c.impact
        : `该事项涉及${tabs}板块，可能影响对应客群的需求结构与渠道服务体验。`,
    ).trim(),
    120,
  );
  return {
    title: c.title,
    ...(c.url ? { url: c.url } : {}),
    short,
    what,
    impact,
    ...(c.clusterId ? { clusterId: c.clusterId } : {}),
  };
}

function fallbackHero(priorities: ReportBriefPriority[]): string {
  if (!priorities.length) return "";
  const labels = priorities.map((p) => themeLabelOf(p.title));
  const text = `今天主要看${CN_NUM[priorities.length] ?? priorities.length}个方面：${labels.join("；")}。`;
  if (text.length >= JUDGE_HERO_MIN_CHARS && text.length <= JUDGE_HERO_MAX_CHARS) return text;
  // 过短（如单簇标签仅 2 字）或过长：补/裁标题片段（不产生「…」）
  if (text.length < JUDGE_HERO_MIN_CHARS) {
    const withTitles = `今天主要看${CN_NUM[priorities.length] ?? priorities.length}个方面：${priorities
      .map((p) => `${themeLabelOf(p.title)}（${cutPlain(p.title, 8)}）`)
      .join("；")}。`;
    return endWithPeriod(cutClean(withTitles, JUDGE_HERO_MAX_CHARS));
  }
  return endWithPeriod(
    cutClean(
      `今天主要看${CN_NUM[priorities.length] ?? priorities.length}个方面：${labels.join("；")}。`,
      JUDGE_HERO_MAX_CHARS,
    ),
  );
}

function endWithPeriod(s: string): string {
  const t = (s ?? "").trim();
  if (!t) return t;
  return /[。！？!?]$/.test(t) ? t : `${t}。`;
}

/**
 * 确定性兜底：按簇分选 4 槽 + 必读（不与重点同集合）+ 模板 hero/core + 簇来源洞察。
 * 永不为空、永不复读 hero（core 由重点事实另行拼装，相似度 <0.6）。
 */
export function fallbackJudge(
  report: DailyReport,
  cands?: JudgeV2Candidate[],
  insightCandsArg?: readonly InsightCandidate[],
): JudgeDraft {
  // 过滤残缺候选（标题 <4 码点/无 url 的条目由 D4 素材门禁最终拦截；兜底先保证不选它）
  const rawPool = cands ?? collectJudgeV2Candidates(report);
  const pool = rawPool.filter((c) => !!c.url && [...(c.title ?? "").trim()].length >= 4);
  // 未由 runJudgeV2 传入时自行构造商机候选（单测/离线兜底路径）
  const insightCands = insightCandsArg ?? collectInsightCandidates(report, pool);
  const clusters = clusterSections(report).filter((c) => !c.tabs.includes("ipo"));
  const target = targetPrioritySlots(clusters.length, 4);
  const pCands = pool.slice(0, Math.min(target, pool.length));
  const priorities = pCands.map(fallbackPriority);
  const hero_line = fallbackHero(priorities);

  // 2026-12-29 方案 B：兜底核心覆盖前 3 个重点簇（4 槽时 L4 要求 ≥3）；
  // 用 short 原文拼装，既保证 mentionsPriority 命中，也把长度压在 120 字内。
  const top = priorities.slice(0, Math.min(3, priorities.length));
  const core_judgment = (() => {
    if (!top.length) return "";
    const parts = top
      .map((p) => cutPlain(scrub(p.short || p.title || ""), 18).replace(/[，,、；;：:。！？\s]+$/u, ""))
      .filter(Boolean);
    const labels = top.map((p) => themeLabelOf(p.title));
    let raw = parts.length ? `今日主线：${parts.join("；")}（${labels.join("、")}）。` : "";
    raw = scrub(raw);
    if ([...raw].length < JUDGE_CORE_MIN_CHARS) raw += "相关变化牵动客群需求与产品供给，后续以官方口径与数据更新为准。";
    return fitCoreJudgment(raw);
  })();
  const core_takeaway = top.length
    ? cutClean(
        scrub(`业务落点集中在${top.map((p) => cutPlain(p.short, 18)).join("、")}相关方向。`),
        50,
      )
    : undefined;

  const rest = pool.slice(pCands.length);
  const mrPool = rest.length ? [...rest, ...pCands] : pool.slice(0, Math.max(1, pool.length - 1));
  const must_read: ReportMustRead[] = [];
  const seenMr = new Set<string>();
  for (const c of mrPool) {
    if (must_read.length >= JUDGE_MUST_READ_MAX) break;
    if (!c.url || seenMr.has(c.url)) continue;
    seenMr.add(c.url);
    must_read.push({
      title: c.title,
      url: c.url,
      // 2026-12-23：用候选事实（c.fact）替代「簇内 N 条材料指向「…」」模板句（去省略号）
      why: cutClean(scrub((c.why || c.fact || c.title || "").trim()), 120),
    });
  }
  // K5 守卫：若恰好同集合，去掉最低簇分一条（保持非空由 L3 校验；候选≥2 时不会同集合）
  {
    const pr = new Set(priorities.map((p) => p.url).filter(Boolean));
    if (must_read.length && must_read.length === pr.size && must_read.every((m) => pr.has(m.url))) {
      must_read.pop();
    }
  }

  // 2026-12-29 方案 A′「不重事」：兜底洞察取自商机候选 sN（当日新增优先）与非重点 mN，
  // 不从重点簇代表派生、不与任一重点同事件；与重点同簇的洞察合计最多 1 条。
  const insights: ReportInsight[] = [];
  const priorityUrls = new Set(pCands.map((c) => c.url).filter((u): u is string => !!u));
  const priorityClusters = new Set(pCands.map((c) => c.clusterId).filter((x): x is string => !!x));
  const usedPriorityCluster = new Set<string>();
  const pushInsight = (c: JudgeV2Candidate): void => {
    if (!c.url) return;
    if (priorityUrls.has(c.url)) return;
    if (insights.some((x) => (x.sources ?? []).some((s) => s.url === c.url))) return;
    const topic = cutPlain(stripClusterLeak(c.title.trim()), 40);
    if (topic.length < 4) return;
    if (priorities.some((p) => sameEvent(topic, [c.url as string], p.title ?? "", p.url ? [p.url] : []))) return;
    // 每个重点簇最多 1 条洞察（且须为簇内另一篇材料的不同事件，不同 URL 已由上面保证）
    if (c.clusterId && priorityClusters.has(c.clusterId)) {
      if (usedPriorityCluster.has(c.clusterId)) return;
    }
    if (c.clusterId && priorityClusters.has(c.clusterId)) usedPriorityCluster.add(c.clusterId);
    const tabs = tabsLabelOf(c.clusterTabs);
    insights.push({
      topic: scrub(topic),
      // 2026-12-23：tags 会渲染到页面（洞见卡标签），兜底不得直出 clusterTabs 内部枚举
      tags: (c.clusterTabs ?? [])
        .slice(0, 2)
        .map((t) => SECTION_LABELS[t as ReportSectionKey] ?? "")
        .filter(Boolean),
      impact: cutClean(
        scrub(
          (c.impact || `该事项涉及${tabs}板块，可能影响对应客群的需求与渠道服务体验。`).trim(),
        ),
        90,
      ),
      basis: cutClean(stripClusterLeak(scrub((c.fact || c.title).trim())), 60),
      sources: [{ title: c.title, url: c.url }],
    });
  };
  const sFresh = insightCands.filter((c) => c.freshness !== "seen");
  const sSeen = insightCands.filter((c) => c.freshness === "seen");
  for (const c of [...sFresh, ...rest, ...sSeen]) {
    if (insights.length >= JUDGE_INSIGHTS_MAX) break;
    pushInsight(c);
  }

  return {
    hero_line,
    core_judgment,
    ...(core_takeaway ? { core_takeaway } : {}),
    priorities,
    must_read,
    insights,
  };
}

export type JudgeSource = "llm" | "llm-repaired" | "llm-salvaged" | "fallback";

/** 判断层每次 LLM 原始返回的写前留档（2026-12-30：付费产物先落盘，失败也不丢）。 */
export interface JudgeAttemptTrace {
  attempt: number;
  phase: "initial" | "retry" | "repair";
  raw: string;
}

export interface JudgeV2Result {
  draft: JudgeDraft;
  source: JudgeSource;
  attempts: number;
  /** 最后一轮 LLM 产物的 lint 问题（成功则为空；兜底时为触发兜底的问题） */
  issues: JudgeLintIssue[];
  /** 字段级兜底时被替换的字段组（为空 = 未触发字段级兜底）。 */
  salvagedFields?: string[];
  /** 库存遗珠补位漏斗（inStock / candidates / prompted / quota / selected；未开库存时也返回零值口径） */
  carry?: InsightCarryFunnel;
}

type DraftField = "priorities" | "hero_line" | "core_judgment" | "must_read" | "insights";
const DRAFT_FIELDS: readonly DraftField[] = ["priorities", "hero_line", "core_judgment", "must_read", "insights"];

function badDraftFields(issues: readonly JudgeLintIssue[]): Set<DraftField> {
  const bad = new Set<DraftField>();
  for (const x of issues) {
    const w = x.where;
    if (w === "hero_line") bad.add("hero_line");
    else if (w === "core_judgment" || w === "core_takeaway") bad.add("core_judgment");
    else if (w === "priorities" || w.startsWith("priorities")) bad.add("priorities");
    else if (w === "must_read" || w.startsWith("must_read")) bad.add("must_read");
    else if (w === "insights" || w.startsWith("insights")) bad.add("insights");
    else for (const f of DRAFT_FIELDS) bad.add(f);
  }
  return bad;
}

/**
 * L0 免费清理（不调用 LLM）：把 LLM 产物里机械可修的毛病直接修掉，保留其内容 ——
 * 去「同簇材料」泄漏、清禁建议词、按字数上限按句界收口。只做清理，不做字段替换。
 */
export function sanitizeJudgeDraftFields(d: JudgeDraft): JudgeDraft {
  const clean = (s: unknown): string => scrub(stripClusterLeak(str(s ?? ""))).trim();
  const out: JudgeDraft = {
    hero_line: cutClean(clean(d.hero_line), JUDGE_HERO_MAX_CHARS),
    core_judgment: fitCoreJudgment(clean(d.core_judgment)),
    priorities: (d.priorities ?? []).map((p) => ({
      ...p,
      short: cutPlain(clean(p.short), 18),
      what: cutClean(clean(p.what), 110),
      // impact 是「经营应对建议」：允许建议词，只做泄漏清理与长度收口
      impact: cutClean(stripClusterLeak(str(p.impact ?? "")).trim(), 130),
      ...(p.watch ? { watch: cutPlain(clean(p.watch), 80) } : {}),
    })),
    must_read: (d.must_read ?? []).map((m) => ({
      ...m,
      why: cutClean(clean(m.why), 120),
    })),
    insights: (d.insights ?? []).map((i) => ({
      ...i,
      topic: clean(i.topic),
      impact: clean(i.impact),
      ...(i.basis ? { basis: cutClean(clean(i.basis), 60) } : {}),
    })),
  };
  if (d.core_takeaway) out.core_takeaway = clean(d.core_takeaway);
  return out;
}

/**
 * 字段级兜底（2026-12-30）：校验仍不过时，**只把出问题的字段组**换成确定性兜底稿，
 * 其余已由 LLM 产出且合格的字段原样保留 —— 不再像旧逻辑那样「一处不过 / 整份覆盖」。
 * 每次替换后重新校验（例如 priorities 换掉可能影响 hero/core 覆盖），最多 8 轮收敛。
 */
export function salvageJudgeDraft(
  draft: JudgeDraft,
  fallback: JudgeDraft,
  ctx: JudgeLintContext,
): { draft: JudgeDraft; replaced: DraftField[]; residual: JudgeLintIssue[] } {
  let cur = sanitizeJudgeDraftFields(draft);
  const replaced: DraftField[] = [];
  for (let round = 0; round < 8; round++) {
    const issues = validateJudge(cur, ctx);
    if (!issues.length) break;
    const bad = badDraftFields(issues);
    let changed = false;
    for (const f of DRAFT_FIELDS) {
      if (!bad.has(f)) continue;
      if (f === "priorities") cur = { ...cur, priorities: fallback.priorities };
      else if (f === "hero_line") cur = { ...cur, hero_line: fallback.hero_line };
      else if (f === "core_judgment") {
        const { core_takeaway: _drop, ...rest } = cur;
        cur = { ...rest, core_judgment: fallback.core_judgment, ...(fallback.core_takeaway ? { core_takeaway: fallback.core_takeaway } : {}) };
      } else if (f === "must_read") cur = { ...cur, must_read: fallback.must_read };
      else if (f === "insights") cur = { ...cur, insights: fallback.insights };
      if (!replaced.includes(f)) replaced.push(f);
      changed = true;
    }
    if (!changed) break;
  }
  return { draft: cur, replaced, residual: validateJudge(cur, ctx) };
}

/** 把已解析 draft 还原成 refs 形式的 JSON（供 L1 定向修补 prompt 用）；映射不全返回 undefined。 */
function draftToRefJson(
  draft: JudgeDraft,
  cands: readonly JudgeV2Candidate[],
  insightCands: readonly InsightCandidate[] | undefined,
  carryFeed: readonly JudgeCarryRef[],
): string | undefined {
  const refByUrl = new Map<string, string>();
  for (const c of [...cands, ...(insightCands ?? [])]) if (c.url) refByUrl.set(c.url, c.ref);
  for (const k of carryFeed) if (k.cand.entry.url) refByUrl.set(k.cand.entry.url, k.ref);
  const priorities: Array<Record<string, unknown>> = [];
  for (const p of draft.priorities) {
    const ref = p.url ? refByUrl.get(p.url) : undefined;
    if (!ref) return undefined;
    priorities.push({ ref, short: p.short, what: p.what, impact: p.impact, ...(p.watch ? { watch: p.watch } : {}) });
  }
  const must_read: Array<Record<string, unknown>> = [];
  for (const m of draft.must_read) {
    const ref = m.url ? refByUrl.get(m.url) : undefined;
    if (!ref) return undefined;
    must_read.push({ ref, why: m.why });
  }
  const insights: Array<Record<string, unknown>> = [];
  for (const ins of draft.insights) {
    const refs: string[] = [];
    for (const s of ins.sources ?? []) {
      const ref = s?.url ? refByUrl.get(s.url) : undefined;
      if (!ref) return undefined;
      refs.push(ref);
    }
    if (!refs.length) return undefined;
    insights.push({
      topic: ins.topic,
      impact: ins.impact,
      ...(ins.basis ? { basis: ins.basis } : {}),
      ...(ins.tags?.length ? { tag: ins.tags } : {}),
      refs,
    });
  }
  return JSON.stringify({
    hero_line: draft.hero_line,
    core_judgment: draft.core_judgment,
    ...(draft.core_takeaway ? { core_takeaway: draft.core_takeaway } : {}),
    priorities,
    must_read,
    insights,
  });
}

/** 执行判断层 v2：LLM 生成 → lint → 带问题重试 1 次 → 仍失败走兜底。 */
export async function runJudgeV2(
  report: DailyReport,
  opts: {
    llm?: LlmPort;
    log?: Logger;
    date?: string;
    maxAttempts?: number;
    /**
     * 写前留档（2026-12-30）：每次 LLM 返回原始文本后**立即**回调，供组合根落盘保留。
     * 付费产物先保存、再校验：无论后续是否通过，这份输出都不丢（失败诊断 / 重跑复用）。
     */
    onAttempt?: (a: JudgeAttemptTrace) => void | Promise<void>;
    /**
     * 商机库存（2026-12-20「新鲜优先，遗珠补位」）：
     * 账本 + 交付记录 + 原文摘录（组合根读入传参；服务层不读盘/不读 env）。
     */
    insightStock?: {
      stock?: InsightStockStore;
      deliveries?: readonly DeliveryLike[];
      excerptByUrl?: ReadonlyMap<string, string> | Record<string, string>;
    };
    /**
     * 事件记忆库（2026-12-29 方案 A′）：用于给候选标「当日新增 / 近几日已播」，
     * 让洞察优先选当日新鲜线索，避免全盘落回续报旧料。组合根读盘传入。
     */
    eventMemory?: EventMemoryStore;
  },
): Promise<JudgeV2Result> {
  const clusters = clusterSections(report);
  const dateKey = opts.date ?? report.date;
  const cands: JudgeV2Candidate[] = collectJudgeV2Candidates(report).map((c) => {
    const fresh = freshnessOf({ title: c.title, summary: c.fact, url: c.url }, opts.eventMemory, dateKey);
    return fresh ? { ...c, freshness: fresh } : c;
  });
  // 商机候选（sN）：当日终稿里簇代表之外的条目（同簇其他成员 / 未进 top8 簇）
  const insightCands = collectInsightCandidates(report, cands, {
    ...(opts.eventMemory ? { eventMemory: opts.eventMemory } : {}),
    date: dateKey,
  });
  const freshPool = [...cands, ...insightCands].filter((c) => c.freshness === "fresh" && c.url);
  const freshUrls = new Set<string>(freshPool.map((c) => c.url as string));
  // 2026-12-30：可行性门槛需要候选明细（标题/簇），用于剔除与重点同事件、写不出合规洞察的 fresh 候选
  const freshItems = freshPool.map((c) => ({
    url: c.url as string,
    title: c.title,
    ...(c.clusterId ? { clusterId: c.clusterId } : {}),
  }));
  // 遗珠计划：今日新鲜质量 → 配额；库存 T-1/T-2 未消费 → 候选（≤4）
  const carryPlan = planInsightCarry(report, opts.insightStock?.stock, {
    today: dateKey,
    ...(opts.insightStock?.deliveries ? { deliveries: opts.insightStock.deliveries } : {}),
    ...(opts.insightStock?.excerptByUrl ? { excerptByUrl: opts.insightStock.excerptByUrl } : {}),
  });
  const carryFeed: JudgeCarryRef[] =
    carryPlan.quota > 0
      ? carryPlan.candidates.map((cand, i) => ({ ref: `${JUDGE_CARRY_REF_PREFIX}${i + 1}`, cand }))
      : [];
  const carryUrls = new Set(carryFeed.map((k) => k.cand.entry.url));
  const ctx = judgeLintContext(report, clusters, carryUrls, freshUrls, freshItems);
  const carryFunnel = (selected: number): InsightCarryFunnel => ({
    inStock: carryPlan.stats.inStock,
    candidates: carryPlan.stats.candidates,
    prompted: carryFeed.length,
    quota: carryPlan.quota,
    selected,
  });
  const maxAttempts = Math.min(2, Math.max(1, opts.maxAttempts ?? 2));

  if (opts.llm && cands.length > 0) {
    const llm = opts.llm;
    const fbBase = fallbackJudge(report, cands, insightCands);
    const parseOpts = {
      ...(carryFeed.length ? { carry: carryFeed, carryQuota: carryPlan.quota } : {}),
      ...(insightCands.length ? { insightCands } : {}),
    };
    const trace = async (attempt: number, phase: JudgeAttemptTrace["phase"], raw: string): Promise<void> => {
      try {
        await opts.onAttempt?.({ attempt, phase, raw });
      } catch {
        // 写前留档失败不得影响主流程
      }
    };
    const logCarry = (draft: JudgeDraft): void => {
      const carried = draft.insights.filter((i) => !!i.carried_from).length;
      if (carryFeed.length || carryPlan.stats.candidates > 0) {
        opts.log?.info(
          "judge-v2",
          `库存遗珠：在库 ${carryPlan.stats.inStock} / 候选 ${carryPlan.stats.candidates} / 喂入 ${carryFeed.length} / 配额 ${carryPlan.quota} / 采用 ${carried}（今日新鲜达标 ${carryPlan.stats.freshOkCount} 条）`,
        );
      }
    };
    const finish = (
      draft: JudgeDraft,
      source: JudgeSource,
      attempts: number,
      issues: JudgeLintIssue[],
      salvagedFields?: string[],
    ): JudgeV2Result => {
      logCarry(draft);
      return {
        draft,
        source,
        attempts,
        issues,
        ...(salvagedFields?.length ? { salvagedFields } : {}),
        carry: carryFunnel(draft.insights.filter((i) => !!i.carried_from).length),
      };
    };
    const buildPromptFor = (feedback?: JudgeLintIssue[]) => {
      const freshRisk =
        report.risk && (!report.risk.delta || report.risk.delta.state !== "followup") ? report.risk : undefined;
      return buildJudgeV2Prompt(cands, {
        date: opts.date ?? report.date,
        ...(freshRisk ? { risk: { topic: freshRisk.topic, evidence: freshRisk.evidence, impact: freshRisk.impact } } : {}),
        ...(feedback?.length ? { feedback: formatJudgeFeedback(feedback) } : {}),
        targetPriorities: targetPrioritySlots(clusters.length, 4),
        ...(carryFeed.length ? { carry: carryFeed, carryQuota: carryPlan.quota } : {}),
        ...(insightCands.length ? { insightCands } : {}),
      });
    };
    const callFull = async (attempt: number, feedback?: JudgeLintIssue[]): Promise<string> => {
      const { system, prompt } = buildPromptFor(feedback);
      const raw = await llm.complete({
        system,
        prompt,
        expectJson: true,
        temperature: 0.25,
        maxTokens: 2200,
        stage: "brief",
      });
      await trace(attempt, attempt > 1 ? "retry" : "initial", raw);
      return raw;
    };
    const formatIssues = (issues: readonly JudgeLintIssue[]): string =>
      issues
        .slice(0, 6)
        .map((x) => `${x.rule}:${x.where}${x.reason ? `（${clip(x.reason, 90)}）` : ""}`)
        .join(" / ");
    // L1 定向修补（2026-12-30）：只带原草稿 + 失败字段清单，让 LLM 在**已付费产物上**改，
    // 不再整份候选重灌 → 输入更小、保留已合格字段，钱不白花。
    const tryTargetedRepair = async (base: JudgeDraft, issues: JudgeLintIssue[]): Promise<JudgeDraft | undefined> => {
      const refJson = draftToRefJson(base, cands, insightCands, carryFeed);
      if (!refJson) return undefined;
      const repairPrompt = [
        "【上一版未通过校验，必须逐条修正后重新输出完整 JSON】",
        ...issues.slice(0, 20).map((x) => `- [${x.rule}] ${x.where}：${x.reason}`),
        "",
        "【待修正草稿（保留其余字段原样，只改有问题的字段）】",
        refJson,
        "",
        "只输出修正后的完整 JSON：字段结构同草稿，refs 沿用草稿里的 mN/sN/kN，不要解释、不要新增事实。",
      ].join("\n");
      let rawRepair = "";
      try {
        rawRepair = await llm.complete({
          system:
            "你是判断层校对编辑。只修正问题清单指出的字段，其余字段原样保留，不新增事实、不新增引用。",
          prompt: repairPrompt,
          expectJson: true,
          temperature: 0.15,
          maxTokens: 2200,
          stage: "brief",
        });
      } catch (e) {
        opts.log?.warn("judge-v2", `定向修补调用失败：${e instanceof Error ? e.message : String(e)}`);
        return undefined;
      }
      await trace(2, "repair", rawRepair);
      const fixed = parseJudgeV2(rawRepair, cands, parseOpts);
      if (!fixed) opts.log?.warn("judge-v2", "定向修补输出解析失败");
      return fixed;
    };
    /** 从一份已解析草稿收口：免费清理 → 定向修补 → 字段级兜底（保留 LLM 合格字段）。 */
    const settle = async (draft: JudgeDraft): Promise<JudgeV2Result | undefined> => {
      const rawIssues = validateJudge(draft, ctx);
      if (!rawIssues.length) {
        opts.log?.info(
          "judge-v2",
          `判断层 v2 生成通过：hero ${draft.hero_line.length} 字 / core ${draft.core_judgment.length} 字 / 重点 ${draft.priorities.length} 条 / 必读 ${draft.must_read.length} 条 / 洞察 ${draft.insights.length} 条`,
        );
        return finish(draft, "llm", 1, []);
      }
      const cleaned = sanitizeJudgeDraftFields(draft);
      const cleanIssues = validateJudge(cleaned, ctx);
      if (!cleanIssues.length) {
        opts.log?.info("judge-v2", `判断层 v2 免费清理后通过（未再调 LLM）：${formatIssues(rawIssues)}`);
        return finish(cleaned, "llm-salvaged", 1, rawIssues, ["sanitize"]);
      }
      // L1 定向修补：保留已付费草稿，只让 LLM 修失败字段
      const repaired = await tryTargetedRepair(cleaned, cleanIssues);
      let best = cleaned;
      let usedAttempts = 1;
      if (repaired) {
        best = sanitizeJudgeDraftFields(repaired);
        usedAttempts = 2;
        const repairedIssues = validateJudge(best, ctx);
        if (!repairedIssues.length) {
          opts.log?.info("judge-v2", `判断层 v2 定向修补通过（在原草稿上修正，未重跑完整候选）`);
          return finish(best, "llm-repaired", 2, []);
        }
        opts.log?.warn("judge-v2", `定向修补后仍未通过（${repairedIssues.length} 条）：${formatIssues(repairedIssues)}`);
      }
      // 字段级兜底：只替换仍不合格的字段组，保留其余 LLM 产物
      const sal = salvageJudgeDraft(best, fbBase, ctx);
      if (!sal.residual.length) {
        const allReplaced = DRAFT_FIELDS.every((f) => sal.replaced.includes(f));
        if (!allReplaced) {
          opts.log?.warn(
            "judge-v2",
            `字段级兜底：保留 LLM 合格字段，仅替换 ${sal.replaced.join("/")}（残留 0 条 lint）`,
          );
          return finish(sal.draft, "llm-salvaged", usedAttempts, cleanIssues, sal.replaced);
        }
      }
      opts.log?.warn(
        "judge-v2",
        `判断层 v2 未通过且字段级兜底仍有残留（${sal.residual.length} 条），回退完整确定性兜底`,
      );
      return undefined;
    };

    let lastIssues: JudgeLintIssue[] = [];
    let draft1: JudgeDraft | undefined;
    try {
      const raw1 = await callFull(1);
      draft1 = parseJudgeV2(raw1, cands, parseOpts);
      if (!draft1) {
        lastIssues = [{ rule: "PARSE", where: "json", reason: "输出不是可解析的 JSON（或结构不符）" }];
        opts.log?.warn("judge-v2", "第 1 次输出解析失败");
      }
    } catch (e) {
      lastIssues = [
        { rule: "PARSE", where: "llm", reason: `LLM 调用失败：${e instanceof Error ? e.message : String(e)}` },
      ];
      opts.log?.warn("judge-v2", `第 1 次生成失败：${lastIssues[0].reason}`);
    }
    if (draft1) {
      const settled = await settle(draft1);
      if (settled) return settled;
      lastIssues = validateJudge(sanitizeJudgeDraftFields(draft1), ctx);
    }

    // 无可用草稿（解析失败/LLM 抛错）：保留旧行为 —— 带问题清单完整重试 1 次
    if (maxAttempts > 1) {
      try {
        const raw2 = await callFull(2, lastIssues);
        const draft2 = parseJudgeV2(raw2, cands, parseOpts);
        if (draft2) {
          const settled2 = await settle(draft2);
          if (settled2) {
            if (settled2.source === "llm" || settled2.source === "llm-repaired" || settled2.source === "llm-salvaged") {
              return { ...settled2, attempts: 2 };
            }
          }
        } else {
          lastIssues = [{ rule: "PARSE", where: "json", reason: "输出不是可解析的 JSON（或结构不符）" }];
          opts.log?.warn("judge-v2", "第 2 次输出解析失败");
        }
      } catch (e) {
        lastIssues = [
          { rule: "PARSE", where: "llm", reason: `LLM 调用失败：${e instanceof Error ? e.message : String(e)}` },
        ];
        opts.log?.warn("judge-v2", `第 2 次生成失败：${lastIssues[0].reason}`);
      }
    }

    const fbIssues = validateJudge(fbBase, ctx);
    opts.log?.warn(
      "judge-v2",
      `判断层 v2 未通过，走确定性兜底（fallbackJudge，重点 ${fbBase.priorities.length} / 必读 ${fbBase.must_read.length} / 洞察 ${fbBase.insights.length}` +
        `${fbIssues.length ? `；兜底残留 lint ${fbIssues.length} 条` : ""}）：${formatIssues(lastIssues)}`,
    );
    return finish(fbBase, "fallback", maxAttempts, lastIssues, ["priorities", "hero_line", "core_judgment", "must_read", "insights"]);
  }

  const fb = fallbackJudge(report, cands, insightCands);
  const fbIssues = validateJudge(fb, ctx);
  opts.log?.warn(
    "judge-v2",
    `无可用 LLM 或候选，直接走兜底（fallbackJudge${fbIssues.length ? `；残留 lint ${fbIssues.length} 条` : ""}）`,
  );
  return {
    draft: fb,
    source: "fallback",
    attempts: 0,
    issues: [{ rule: "PARSE", where: "llm", reason: "无可用 LLM 或候选" }],
    carry: carryFunnel(0),
  };
}

/** 把判断层 v2 产物写回 report（纯函数，返回新对象；保留 risk/attention/stock 等其它字段）。 */
export function applyJudgeDraft(report: DailyReport, draft: JudgeDraft): DailyReport {
  return {
    ...report,
    hero_line: draft.hero_line,
    brief: {
      core_judgment: draft.core_judgment,
      ...(draft.core_takeaway ? { core_takeaway: draft.core_takeaway } : {}),
      priorities: draft.priorities,
    },
    must_read: draft.must_read,
    insights: draft.insights,
  };
}

/**
 * 兜底稿写回（2026-12-23）：fallbackJudge 只是「LLM 不可用时的保底」，
 * **不得覆盖已经成功的旧执行摘要**（定调 / 必读 / 商机；risk 本就不动）。
 * brief（core_judgment / priorities）是判断层专属字段，才由兜底稿填充。
 */
export function applyJudgeFallbackDraft(report: DailyReport, draft: JudgeDraft): DailyReport {
  const keepHero = (report.hero_line ?? "").trim();
  const keepMust = report.must_read?.length ? report.must_read : draft.must_read;
  const keepInsights = report.insights?.length ? report.insights : draft.insights;
  return {
    ...report,
    hero_line: keepHero || draft.hero_line,
    brief: {
      core_judgment: draft.core_judgment,
      ...(draft.core_takeaway ? { core_takeaway: draft.core_takeaway } : {}),
      priorities: draft.priorities,
    },
    must_read: keepMust,
    insights: keepInsights,
  };
}
