/**
 * 新版经营情报首页 · 三层内容生成（2026-11-28）。
 *
 * 只做**一次批量 LLM**：输入是已定稿的 must_read（标题 / why / 正文 summary /
 * 同 URL 商机 impact），输出：
 *   - core_judgment：不超过 90 字的核心判断；
 *   - priorities：3~5 条「今日经营重点」三段式（short / what / impact / watch）。
 *
 * 边界（与 attention 同口径）：
 *  - 只使用给定候选事实，不得引入外部信息、不得编造数字/机构；
 *  - 不给操作建议/行动指令；
 *  - 不输出 URL、领域、状态、重要性 —— 这些由既有报告字段回填；
 *  - 任何解析/校验失败 → 返回 undefined，渲染层回退到 hero_line + must_read，
 *    绝不阻断发布。
 */
import type {
  DailyReport,
  ReportBrief,
  ReportBriefPriority,
  ReportInsight,
  ReportItem,
} from "../../contracts/report";
import type { LlmPort, Logger } from "../../contracts/pipeline";
import { extractJson } from "../enrich/json-util";
import { clusterSections } from "./cluster";
import { ipoSectionUrls } from "./ipo-isolation";

export const BRIEF_MIN_PRIORITIES = 3;
export const BRIEF_MAX_PRIORITIES = 5;
/** D2 簇分槽：重点固定 4 槽（候选簇 ≥4 时；不足按实际簇数）。 */
export const BRIEF_CLUSTER_TARGET_PRIORITIES = 4;
/** D2 簇分槽：送入 brief LLM 的候选簇上限（按簇分取前 N 簇，控制 prompt 体积）。 */
export const BRIEF_CLUSTER_TOP_N = 8;
const CORE_MAX = 90;
const SHORT_MIN = 5;
const SHORT_MAX = 50;
const PART_MIN = 15;
const PART_MAX = 110;
const WATCH_MIN = 8;
const WATCH_MAX = 80;

export interface BriefCandidate {
  ref: string;
  title: string;
  url?: string;
  why: string;
  fact: string;
  impact: string;
  /** D2 簇分槽：所属簇 id（c1.. 按簇分降序）；旧 must_read 候选缺省 */
  clusterId?: string;
  /** 簇成员条数 */
  clusterCount?: number;
  /** 簇内最高 importance */
  clusterMaxImp?: number;
  /** 簇覆盖板块 */
  clusterTabs?: string[];
  /** 同簇其余材料标题（≤4 条，辅助 LLM 理解簇事实） */
  clusterMembers?: string[];
}

function clip(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
}

function str(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}

/** 候选 = must_read（最多 5 条）；正文/商机按 URL 回填，找不到就用 why。 */
export function collectBriefCandidates(report: DailyReport): BriefCandidate[] {
  const bodyMap = new Map<string, ReportItem>();
  for (const sec of Object.values(report.sections ?? {})) {
    for (const it of sec ?? []) if (it.url) bodyMap.set(it.url, it);
  }
  const impactMap = new Map<string, ReportInsight>();
  for (const ins of report.insights ?? []) {
    for (const s of ins.sources ?? []) if (s?.url) impactMap.set(s.url, ins);
  }
  const out: BriefCandidate[] = [];
  const ipoUrls = ipoSectionUrls(report);
  for (const m of (report.must_read ?? []).slice(0, 5)) {
    // IPO 只属于 IPO 板块：不进入判断层候选（必读/重点/洞察）
    if (m.url && ipoUrls.has(m.url)) continue;
    const body = m.url ? bodyMap.get(m.url) : undefined;
    const title = (m.title || body?.title_cn || "").trim();
    if (!title) continue;
    out.push({
      ref: `m${out.length + 1}`,
      title,
      url: m.url,
      why: clip((m.why ?? "").trim(), 120),
      fact: clip((body?.summary ?? "").trim(), 180),
      impact: clip((m.url ? impactMap.get(m.url)?.impact ?? "" : "").trim(), 160),
    });
  }
  return out;
}

/**
 * D2 簇分槽候选：终稿 sections 全量聚类 → 按簇分取前 N 簇，每簇 1 个代表。
 * 与 `collectBriefCandidates`（must_read 前 5）不同：候选来自读者能看到的全部板块，
 * priorities 不再等价于 must_read（K5 解耦）；同簇只留 1 个候选（K3 不重复占槽）。
 */
export function collectClusterBriefCandidates(
  report: Pick<DailyReport, "sections" | "must_read" | "insights">,
  opts?: { topN?: number },
): BriefCandidate[] {
  const topN = opts?.topN ?? BRIEF_CLUSTER_TOP_N;
  // 🔴 IPO 只属于 IPO 板块（2026-12-20）：sections.ipo 的簇不进入判断层候选 —
  //    否则 7 天内留档的 IPO 会以「经营重点 / 商机洞察」身份被播报（龙行天下 12/15 事故）。
  const clusters = clusterSections(report)
    .filter((c) => !c.tabs.includes("ipo"))
    .slice(0, Math.max(1, topN));
  const whyMap = new Map<string, string>();
  for (const m of report.must_read ?? []) if (m?.url && m.why) whyMap.set(m.url, m.why);
  const impactMap = new Map<string, string>();
  for (const ins of report.insights ?? []) {
    for (const s of ins.sources ?? []) {
      if (s?.url && ins.impact && !impactMap.has(s.url)) impactMap.set(s.url, ins.impact);
    }
  }
  const out: BriefCandidate[] = [];
  for (const c of clusters) {
    const rep = c.rep;
    const title = (rep.title_cn || rep.title_orig || "").trim();
    if (!title) continue;
    const why = clip((c.urls.map((u) => whyMap.get(u)).find(Boolean) ?? "").trim(), 120);
    const impact = clip((c.urls.map((u) => impactMap.get(u)).find(Boolean) ?? "").trim(), 160);
    const fact = clip((rep.summary ?? "").trim(), 180);
    const clusterMembers = c.members
      .filter((m) => m.url !== rep.url)
      .slice(0, 4)
      .map((m) => (m.title_cn || m.title_orig || "").trim())
      .filter(Boolean);
    out.push({
      ref: `m${out.length + 1}`,
      title,
      url: rep.url,
      why,
      fact,
      impact,
      clusterId: c.id,
      clusterCount: c.count,
      clusterMaxImp: c.maxImp,
      clusterTabs: c.tabs,
      ...(clusterMembers.length ? { clusterMembers } : {}),
    });
  }
  return out;
}

export function buildBriefPrompt(
  cands: BriefCandidate[],
  risk?: { topic: string; evidence: string; impact: string },
  opts?: { clusterMode?: boolean; mustRead?: ReadonlyArray<{ title?: string; url?: string }> },
): { system: string; prompt: string } {
  const clusterMode = !!opts?.clusterMode;
  const mustRead = opts?.mustRead ?? [];
  const system = [
    "你是股份制银行分行零售业务的情报编辑，服务对象是分行经营管理者。",
    "你要把当天已定稿的必读素材，压缩成「30 秒总览 + 3 分钟重点阅读」两段文字。",
    "",
    "硬性要求：",
    "1. 只能使用给定候选里的事实，不得引入外部信息，不得编造数字、机构或政策条款。",
    "2. 不得虚构本行经营数据；不得把外部变化表述为本行已经受到影响。",
    "3. 不写操作建议、行动指令、目标或「建议尽早布局」这类话。",
    "4. 不写「值得关注」「详见报告」「持续跟踪」这类空转句；每句必须有信息量。",
    "5. 三段式分工：what = 发生了什么（主体/事件/关键数字）；impact = 对广州分行零售经营意味着什么；watch = 接下来值得观察的变量（不是动作）。",
    "6. impact 尽量落到六个方向之一：财富管理与AUM、客户经营与客群增长、零售信贷与住房金融、渠道经营/数字化/AI、风险管理与消费者保护、区域经济与同业竞争。",
    clusterMode
      ? "7. priorities 固定 4 条（候选簇 ≥4 时；不足按实际簇数，不许凑）；按簇分从高到低排序（候选已按簇分排序）；**每簇最多 1 槽**（同一 clusterId 不得出现两条）；同簇材料只作事实参考，不得另占一槽。"
      : "7. priorities 按真实重要度排序，3~5 条；不足 3 条不要凑；同一事件不得拆成多条。",
    ...(clusterMode && mustRead.length
      ? [
          "7b. 【今日必读】已定稿；priorities 不得与必读完全同集合：若你选出的 4 条与必读恰好完全相同，保留其中 3 条，第 4 条改选簇分最高、且不在必读清单中的候选簇。",
        ]
      : []),
    "8. core_judgment 只做今日主判断，不超过 90 字；不要复述某一条候选，不要写成分点清单。",
    "9. ref 只能填候选的 mN 编号，不得自造；只输出 JSON，不要解释文字。",
    "10. 若【风险候选】比必读更重大，core_judgment 可以直接点出该风险；但 priorities 仍只能从 mN 选，不得把风险编号写进 ref。",
    "11. 自指称谓零废话：impact / what / core_judgment 不得出现「广州分行」「广州分行零售条线」「分行零售条线」「我行」「本行」这类自指称谓（读者就是本行零售条线，写了耗字数又占口播时长）；直接写动作，如「建议梳理…」。外部同业仍须点名。",
  ].join("\n");

  const lines: string[] = [];
  if (clusterMode && mustRead.length) {
    lines.push("【今日必读（已定稿，不占重点槽，仅供参考避免同集合）】");
    for (const m of mustRead.slice(0, 6)) lines.push(`- ${(m.title ?? "").trim()}`);
    lines.push("");
  }
  lines.push(clusterMode ? "【今日候选（按簇分降序，一簇一条）】" : "【今日候选】");
  for (const c of cands) {
    const clusterMeta =
      clusterMode && c.clusterId
        ? `｜簇:${c.clusterId}（${c.clusterCount ?? 1}条材料·最高重要度${c.clusterMaxImp ?? "?"}·${(c.clusterTabs ?? []).join("/") || "?"}）` +
          (c.clusterMembers?.length ? `｜同簇材料：${c.clusterMembers.join("；")}` : "")
        : "";
    lines.push(
      `[${c.ref}] 标题：${c.title}${clusterMeta}｜必读理由：${c.why || "无"}｜正文事实：${c.fact || "无"}｜商机影响：${c.impact || "无"}`,
    );
  }
  if (risk) {
    lines.push("");
    lines.push(`【风险候选】${risk.topic}｜事实：${clip(risk.evidence, 160)}｜影响：${clip(risk.impact, 140)}`);
    lines.push("（仅用于 core_judgment；priorities 不得引用风险候选。）");
  }
  lines.push("");
  lines.push("【输出格式】严格 JSON：");
  lines.push(
    '{"core_judgment":"核心判断，≤90字","priorities":[{"ref":"m1","short":"一句话变化，≤40字","what":"发生了什么，≤90字","impact":"对经营意味着什么，≤90字","watch":"接下来关注什么，≤60字"}]}',
  );
  lines.push("");
  lines.push("【字数】core_judgment ≤90 字（只限上限，越短越精炼）；short 15~40 字；what/impact 各 30~90 字；watch 15~60 字。");
  return { system, prompt: lines.join("\n") };
}

/** 解析 + 确定性校验（纯函数，不信任 LLM）。 */
export interface ParseBriefOpts {
  /** D2 簇分槽：同簇只取首条、上限 4 条、不足 4 簇所需条数视为不合格 */
  clusterMode?: boolean;
  /** 目标条数（缺省 clusterMode=4 / 旧口径 BRIEF_MAX_PRIORITIES） */
  target?: number;
}

export function parseBrief(
  raw: string,
  cands: BriefCandidate[],
  log?: Logger,
  opts?: ParseBriefOpts,
): ReportBrief | undefined {
  const clusterMode = !!opts?.clusterMode;
  const target = opts?.target ?? (clusterMode ? BRIEF_CLUSTER_TARGET_PRIORITIES : BRIEF_MAX_PRIORITIES);
  let parsed: unknown;
  try {
    parsed = JSON.parse(extractJson(raw));
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object") return undefined;
  const o = parsed as Record<string, unknown>;
  const core = str(o.core_judgment);
  const coreOk = core.length > 0 && core.length <= CORE_MAX;
  // 🔴 拒收可观测（2026-12-17）：此前核心被拒收完全静默，只有一句「核心判断 无」，
  // 无法判断是缺字段 / 超长 / 格式错。打原始值与长度便于下次定位（不打整段 raw，避免刷屏）。
  if (!coreOk) {
    log?.warn(
      "brief",
      `核心判断未通过校验（长度 ${core.length}，要求 1~${CORE_MAX}），本期整块 brief 回退 must_read+定调：${core.slice(0, 120) || "（空串/字段缺失）"}`,
    );
    // 🔴 2026-12-17 sc 拍板：核心空/超长 → 整块 brief 不用（渲染层天然回退 must_read+定调），
    // 不再留「空核心配 3 条重点」让页面拿定调冒充核心。
    return undefined;
  }
  const arr = Array.isArray(o.priorities) ? o.priorities : [];
  const byRef = new Map(cands.map((c) => [c.ref, c]));
  const seen = new Set<string>();
  const seenCluster = new Set<string>();
  const seenUrl = new Set<string>();
  const priorities: ReportBriefPriority[] = [];

  for (const x of arr) {
    if (!x || typeof x !== "object") continue;
    const p = x as Record<string, unknown>;
    const ref = str(p.ref);
    const c = byRef.get(ref);
    if (!c || seen.has(ref)) continue;
    if (clusterMode && c.clusterId && seenCluster.has(c.clusterId)) {
      log?.warn("brief", `重点同簇重复：${ref}（簇 ${c.clusterId}）已占槽，本条丢弃`);
      continue;
    }
    if (c.url && seenUrl.has(c.url)) continue;
    const short = str(p.short);
    const what = str(p.what);
    const impact = str(p.impact);
    const watch = str(p.watch);
    if (short.length < SHORT_MIN || short.length > SHORT_MAX) continue;
    if (what.length < PART_MIN || what.length > PART_MAX) continue;
    if (impact.length < PART_MIN || impact.length > PART_MAX) continue;
    if (watch.length < WATCH_MIN || watch.length > WATCH_MAX) continue;
    seen.add(ref);
    if (c.url) seenUrl.add(c.url);
    if (c.clusterId) seenCluster.add(c.clusterId);
    priorities.push({
      title: c.title,
      url: c.url,
      short,
      what,
      impact,
      watch,
      ...(c.clusterId ? { clusterId: c.clusterId } : {}),
    });
    if (priorities.length >= target) break;
  }

  // 簇分槽：候选簇 ≥4 时必须凑满 4 槽（不足视为不合格）；旧口径保持「3 条以上候选至少 3 条」。
  const clusterCount = clusterMode ? new Set(cands.map((c) => c.clusterId ?? c.ref)).size : cands.length;
  const min = clusterMode
    ? Math.min(target, clusterCount)
    : Math.min(BRIEF_MIN_PRIORITIES, cands.length);
  if (priorities.length < min) {
    if (clusterMode) {
      log?.warn("brief", `重点不足：${priorities.length}/${min} 槽（簇 ${clusterCount} 个），本期只保留核心判断`);
    }
    return { core_judgment: core, priorities: [] };
  }
  return { core_judgment: core, priorities };
}

/**
 * 风险硬兜底（2026-11-28）：极高优先级风险 = 官方源 T1 且非纯续报。
 * 这是确定性下限，不依赖 LLM 是否选中；口径集中在这里，后续可调。
 */
/**
 * 是否为「非续报」风险（2026-12-15 事故后从 isCriticalRisk 抽出共用）。
 *
 * 事件记忆给旧事件打 `delta.state="followup"`；续报风险不该主导今日核心判断 ——
 * 12-15 一条 12-14 已播、累计播报 6 次的旧稿，被当成今日风险写进核心判断，
 * 与当日必读/定调脱节。这里把「是不是续报」的判定抽成单一真源，
 * 同时供风险置顶（isCriticalRisk）与核心判断输入过滤（buildBrief）使用。
 */
export function isFreshRisk(risk: DailyReport["risk"]): boolean {
  return !!risk?.topic && (!risk.delta || risk.delta.state !== "followup");
}

export function isCriticalRisk(risk: DailyReport["risk"]): boolean {
  if (!risk?.topic) return false;
  if (risk.source !== "T1") return false;
  return isFreshRisk(risk);
}

export function flatTitle(s: string): string {
  return (s ?? "").toLowerCase().replace(/[\s，。！？、；：“”‘’（）()《》\-—·]/g, "");
}

function sameEvent(title: string, urls: string[], otherTitle: string, otherUrls: string[]): boolean {
  if (urls.some((u) => u && otherUrls.includes(u))) return true;
  const a = flatTitle(title);
  const b = flatTitle(otherTitle);
  if (!a || !b) return false;
  if (a === b && a.length >= 4) return true;
  if (a.length < 8 || b.length < 8) return false;
  return a.includes(b) || b.includes(a);
}

function criticalRiskPriority(risk: NonNullable<DailyReport["risk"]>): ReportBriefPriority {
  const url = risk.url || (risk.sources ?? []).find((s) => s?.url)?.url;
  const topic = risk.topic.trim();
  return {
    title: topic,
    url,
    short: clip(topic.length >= 5 ? topic : `风险预警：${topic}`, 50),
    what: risk.evidence?.trim() || topic,
    impact: risk.impact?.trim() || "需关注监管口径、客户影响与声誉风险。",
    watch: "关注后续监管口径、客户投诉与同业跟进。",
    riskLevel: "critical",
  };
}

/**
 * 组装层前置校验：极高风险若未被核心判断/第二层纳入，挂到 `promotedRisk`，
 * 由渲染层强制置顶。返回新对象，不 mutate 入参。
 */
export function promoteCriticalRisk(report: DailyReport): DailyReport {
  const risk = report.risk;
  if (!risk || !isCriticalRisk(risk)) return report;
  const core = flatTitle(report.brief?.core_judgment || report.hero_line || "");
  const riskTitle = flatTitle(risk.topic);
  if (riskTitle.length >= 8 && core.includes(riskTitle)) return report;

  const priorities = report.brief?.priorities ?? [];
  const idx = priorities.findIndex((p) =>
    sameEvent(p.title, p.url ? [p.url] : [], risk.topic, [
      risk.url ?? "",
      ...(risk.sources ?? []).map((s) => s?.url ?? ""),
    ]),
  );
  if (idx >= 0) {
    const next = priorities.map((p, i) => (i === idx ? { ...p, riskLevel: "critical" as const } : p));
    return { ...report, brief: { ...(report.brief as ReportBrief), priorities: next } };
  }
  return { ...report, promotedRisk: criticalRiskPriority(risk) };
}

/** 确定性兜底重点条（仅在「重点与必读完全同集合」触发时使用；事实取自候选本身）。 */
export function fallbackPriorityFromCandidate(c: BriefCandidate): ReportBriefPriority {
  const short = clip((c.title || "").trim(), 40);
  const what = clip((c.fact || c.why || c.title || "").trim(), 90);
  const impact = clip((c.impact || c.why || "对相关客群与业务条线的影响需结合该簇材料研判。").trim(), 90);
  return {
    title: c.title,
    url: c.url,
    short,
    what,
    impact,
    watch: "关注后续政策落地、同业动作与客户反馈变化。",
    ...(c.clusterId ? { clusterId: c.clusterId } : {}),
  };
}

/**
 * K5 守卫（C5 / 拍板 B=①）：重点与必读**不得完全同集合**。
 * 命中时把最后一条（最低簇分槽）换成簇分最高的「非必读且未入选」候选簇（确定性兜底）；
 * 无可用候选时保持原样并记告警（留给 D3 同源生成解决）。
 */
export function divergePriorityFromMustRead(
  brief: ReportBrief,
  cands: BriefCandidate[],
  mustRead: ReadonlyArray<{ url?: string }> | undefined,
  log?: Logger,
): ReportBrief {
  const mr = new Set((mustRead ?? []).map((m) => m.url).filter((u): u is string => !!u));
  if (!mr.size || !brief.priorities.length) return brief;
  const pr = brief.priorities.map((p) => p.url).filter((u): u is string => !!u);
  if (pr.length !== brief.priorities.length) return brief;
  if (pr.length !== mr.size || !pr.every((u) => mr.has(u))) return brief;
  const selected = new Set(pr);
  const alt = cands.find((c) => c.url && !mr.has(c.url) && !selected.has(c.url));
  if (!alt) {
    log?.warn("brief", "⚠️ 重点与必读完全同集合，且无可用非必读候选簇（保持原样，待 D3 同源重生成）");
    return brief;
  }
  const next = [...brief.priorities.slice(0, -1), fallbackPriorityFromCandidate(alt)];
  log?.warn(
    "brief",
    `⚠️ 重点与必读完全同集合（${pr.length} 条完全相同）→ 第 ${pr.length} 槽确定性替换为簇分最高的非必读候选 ${alt.clusterId ?? alt.ref}「${alt.title.slice(0, 26)}」`,
  );
  return { ...brief, priorities: next };
}

/**
 * 生成新版首页 brief。任何失败返回 undefined；调用方不得因它阻断发布。
 */
export async function buildBrief(
  report: DailyReport,
  opts: {
    llm?: LlmPort;
    log?: Logger;
    /** D2 开关：off 旧口径 / shadow 只记簇候选差异 / enforce 走簇分槽候选 */
    clusterGate?: "off" | "shadow" | "enforce";
  },
): Promise<ReportBrief | undefined> {
  const gate = opts.clusterGate ?? "off";
  let cands = collectBriefCandidates(report);
  let clusterMode = false;
  if (gate === "shadow" || gate === "enforce") {
    const cc = collectClusterBriefCandidates(report);
    if (gate === "enforce") {
      cands = cc;
      clusterMode = true;
    } else {
      // shadow：只记录簇候选与旧候选的差异，产物零变化
      const oldUrls = new Set(collectBriefCandidates(report).map((c) => c.url));
      const inOld = cc.filter((c) => c.url && oldUrls.has(c.url)).length;
      opts.log?.info(
        "brief",
        `🧩 簇候选（shadow，不改产物）：旧 ${oldUrls.size} 条 must_read → 簇候选 ${cc.length} 个（命中旧候选 ${inOld}/${cc.length}；` +
          `最高簇 ${cc[0]?.clusterId ?? "-"}「${(cc[0]?.title ?? "").slice(0, 26)}」×${cc[0]?.clusterCount ?? 0}条）`,
      );
    }
  }
  if (cands.length < 1 || !opts.llm) return undefined;
  // 🔴 续报风险不进核心判断的材料（2026-12-15 事故）：事件记忆已标 followup 的旧事件
  // 只能影响风险置顶显示，不得主导「今日主判断」。判定与 isCriticalRisk 共用 isFreshRisk。
  const riskForCore = isFreshRisk(report.risk) ? report.risk : undefined;
  const { system, prompt } = buildBriefPrompt(
    cands,
    riskForCore,
    clusterMode ? { clusterMode: true, mustRead: report.must_read ?? [] } : undefined,
  );
  try {
    const raw = await opts.llm.complete({
      system,
      prompt,
      expectJson: true,
      temperature: 0.25,
      maxTokens: clusterMode ? 1600 : 1200,
      stage: "brief",
    });
    const brief = parseBrief(raw, cands, opts.log, clusterMode ? { clusterMode: true } : undefined);
    if (!brief) {
      opts.log?.warn("brief", "新版首页 brief 校验未通过，渲染层回退 must_read");
      return undefined;
    }
    const finalBrief = clusterMode
      ? divergePriorityFromMustRead(brief, cands, report.must_read, opts.log)
      : brief;
    opts.log?.info(
      "brief",
      `新版首页 brief：候选 ${cands.length} ${clusterMode ? "簇" : "条"} → 核心判断 ${finalBrief.core_judgment ? "有" : "无"} / 重点 ${finalBrief.priorities.length} 条${clusterMode ? "（簇分槽）" : ""}`,
    );
    return finalBrief;
  } catch (e) {
    opts.log?.warn(
      "brief",
      `新版首页 brief 生成失败，回退 must_read（不影响发布）：${e instanceof Error ? e.message : String(e)}`,
    );
    return undefined;
  }
}
