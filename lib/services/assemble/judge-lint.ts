/**
 * 判断层 v2 确定性 lint（整改 D3，2026-12-19）。
 *
 * 对应计划 §2.3 L1~L8 与口径台账 C7：
 *  - L1 所有判断层 URL ∈ 当日终稿 sections ∪ 库存遗珠允许集（商机补位，2026-12-20；
 *       遗珠只可能出现在 insights.sources，来源可回溯到近 3 日终稿）
 *  - L2 重点固定 4 槽（簇数 <4 取实际数），每簇 ≤1 槽
 *  - L3 必读与重点不得完全同集合（2026-12-19 拍板 B=①；不强制重合 ≤2）
 *  - L4 hero 方面 ∩ 重点 ≥2（N≥3 时 ≥2/3）；core 非空、60~120 字（2026-12-20 允许上限，
 *       防止判断层把重点细节再讲一遍）、与 hero 相似度 <0.6、覆盖 ≥2 个重点簇
 *  - L5 每条洞察 ≥1 个来源且 ∈ sections
 *  - L6 洞察不得为纯市场观点（沿用 `isMarketViewInsight`）
 *  - L7 禁建议词 / 空转句（沿用既有禁建议口径）
 *  - L8 标题/摘要不得为空、单字、截断（D4 素材门禁前的兜底）
 *
 * 纯函数、零 LLM、零 IO：输入解析后的 draft + 当日 sections，输出问题清单（空 = 通过）。
 */
import type { ReportBriefPriority, ReportInsight, ReportMustRead } from "../../contracts/report";
import { isMarketViewInsight } from "../enrich/executive-summary";
import { sameEvent } from "./event-same";

export type JudgeLintRule = "L1" | "L2" | "L3" | "L4" | "L5" | "L6" | "L7" | "L8" | "PARSE";

export interface JudgeLintIssue {
  rule: JudgeLintRule;
  where: string;
  reason: string;
}

export interface JudgeDraft {
  hero_line: string;
  core_judgment: string;
  core_takeaway?: string;
  priorities: ReportBriefPriority[];
  must_read: ReportMustRead[];
  insights: ReportInsight[];
}

export interface JudgeLintContext {
  /** 终稿 sections URL 全集。 */
  sectionsUrls: ReadonlySet<string>;
  /** 库存遗珠补位允许的 URL（近 3 日终稿里被选作遗珠候选的 URL；仅 insights 来源可引用） */
  carryUrls?: ReadonlySet<string>;
  /** url → 簇 id（用于重点槽同簇判定；缺省时用 priority.clusterId / url）。 */
  clusterByUrl?: ReadonlyMap<string, string>;
  /** 终稿簇数（决定固定槽位 target = min(4, 簇数)）；缺省按 4。 */
  clusterCount?: number;
  targetPriorities?: number;
  /**
   * 当日新增/有进展候选的 URL 集（2026-12-29 方案 A′：洞察至少 2 条来自当日新增）。
   * 缺省（无事件记忆基线）时不强制，避免单测/离线场景误杀。
   */
  freshUrls?: ReadonlySet<string>;
  /**
   * 当日新增候选明细（2026-12-30 修复）：用于可行性门槛按「可用」口径折算 ——
   * 与任一 priority 同事件（sameEvent）、或即 priority 本身的候选，不可能写出合规洞察，
   * 不能计入可凑出的新鲜条数，否则阈值可能无解（两轮必败 → fallback → 质量门拦发布）。
   * 缺省时退回按 freshUrls 集合估算（兼容单测/旧调用）。
   */
  freshItems?: ReadonlyArray<{ url: string; title: string; clusterId?: string }>;
}

export const JUDGE_CORE_MIN_CHARS = 60;
/** 2026-12-20：核心判断上限 120 字（30 秒读完的定位；避免把 4 件事在判断层再讲一遍）。 */
export const JUDGE_CORE_MAX_CHARS = 120;
export const JUDGE_CORE_MAX_SIMILARITY = 0.6;
export const JUDGE_HERO_MIN_CHARS = 15;
export const JUDGE_HERO_MAX_CHARS = 90;
export const JUDGE_MUST_READ_MAX = 4;
export const JUDGE_INSIGHTS_MAX = 6;

const THEME_RULES: ReadonlyArray<readonly [string, RegExp]> = [
  ["compliance", /消保|投诉|黑灰产|代理维权|征信修复|消费投诉|互金协会|整改不到位/],
  ["overseas", /欧央行|欧洲央行|美联储|英国央行|日本央行|加息|央行周/],
  ["property", /楼市|房价|住房|房地产|涉宅|拿地|房企|按揭|商品住宅|地产|土地市场/],
  ["pension", /养老金|缴存|养老/],
  ["wealth", /理财|净值|破净|募集|固收|债基|债市|国债|收益率|存款|QDII|黄金|分红险|银保|货基|基金|纪念金币|AUM|货架/],
  ["crossborder", /跨境|外汇|外债|汇率|结售汇|出海|横琴|涉外交易/],
  ["liquidity", /逆回购|M2|流动性|买断式|货币政策|降准|降息/],
  ["payment", /支付牌照|牌照|收单|支付机构/],
  ["card", /信用卡|持卡量|ATM/],
  ["reits", /REITs/i],
  ["consumer", /社零|消费|零售|以旧换新|服务消费/],
  ["local", /广州|本地|广东省|省金融系统|小微融资机制/],
  ["bigsix", /六大行|国有大行|六张网/],
];

const ADVICE_RE = /(?:建议|应当|应该|尽快|务必|抓紧|需尽快|需要尽快|重点推进|应立即|值得关注|值得重视|详见报告|持续跟踪)/;
/** 内部参考话术（2026-12-29 方案 C）：同簇材料只供判断层理解事实，不得进读者可见字段。 */
const CLUSTER_LEAK_RE = /同簇材料/;
const TRUNCATED_RE = /(?:[-—…]|\.{3}|（?\d{4}[-/]\d{1,2}[-/]?|[：:]\s*\d{4}-)$/;

function textOf(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}

function codePointLen(s: string): number {
  return [...s].length;
}

function clean(s: string): string {
  return (s ?? "").toLowerCase().replace(/[\s，。！？、；：“”‘’（）()《》\-—·.,:;!?%]/g, "");
}

function bigrams(s: string): string[] {
  const c = clean(s);
  const out: string[] = [];
  for (let i = 0; i + 1 < c.length; i++) out.push(c.slice(i, i + 2));
  return out;
}

/** 字符 bigram Dice 相似度（防复读口径与回检 K7 一致）。 */
export function bigramDice(a: string, b: string): number {
  const ba = bigrams(a);
  const bb = bigrams(b);
  if (!ba.length || !bb.length) return 0;
  const pool = new Map<string, number>();
  for (const g of ba) pool.set(g, (pool.get(g) ?? 0) + 1);
  let hit = 0;
  for (const g of bb) {
    const n = pool.get(g) ?? 0;
    if (n > 0) {
      hit++;
      pool.set(g, n - 1);
    }
  }
  return (2 * hit) / (ba.length + bb.length);
}

function themesOf(text: string): string[] {
  if (!text) return [];
  const out: string[] = [];
  for (const [id, re] of THEME_RULES) if (re.test(text)) out.push(id);
  return out;
}

function mentionsPriority(text: string, p: ReportBriefPriority): boolean {
  if (!text) return false;
  const tt = new Set(themesOf(text));
  const pt = themesOf(`${p.title ?? ""} ${p.short ?? ""}`);
  if (pt.some((t) => tt.has(t))) return true;
  const tb = new Set(bigrams(text));
  let hit = 0;
  for (const g of new Set(bigrams(p.title ?? ""))) if (tb.has(g)) hit++;
  return hit >= 2;
}

/** hero_line 按「；」拆方面（去掉前缀说明）。 */
export function heroAspects(hero: string): string[] {
  if (!hero) return [];
  const idx = Math.max(hero.indexOf("："), hero.indexOf(":"));
  const body = idx >= 0 ? hero.slice(idx + 1) : hero;
  return body
    .split(/[；;]+/)
    .map((s) => s.replace(/[。.\s]+$/, "").trim())
    .filter(Boolean);
}

/** 导语方面覆盖：返回被至少一个重点槽命中的方面数。 */
export function heroCoveredAspects(
  hero: string,
  priorities: ReadonlyArray<ReportBriefPriority>,
): { aspects: string[]; covered: number } {
  const aspects = heroAspects(hero);
  const covered = aspects.filter((a) => priorities.some((p) => mentionsPriority(a, p))).length;
  return { aspects, covered };
}

/** core_judgment 覆盖的重点簇数（按标题/主题词命中）。 */
export function coreCoveredPriorities(
  core: string,
  priorities: ReadonlyArray<ReportBriefPriority>,
): number {
  return priorities.filter((p) => mentionsPriority(core, p)).length;
}

/** 重点槽目标数：簇数 < 4 取实际簇数；否则 4。 */
export function targetPrioritySlots(clusterCount?: number, configured = 4): number {
  if (typeof clusterCount === "number" && clusterCount > 0 && clusterCount < configured) return clusterCount;
  return configured;
}

/**
 * 落点（core_takeaway）出处校验（2026-12-29 方案 B）：
 *  - 落点主题必须出现在 core_judgment 里（落点 = 判断的落点；12-29 事故：core 只说理财+降准，
 *    落点却写「本地场景扩容」，属于判断里没有的新主线）；
 *  - 落点里出现的数字必须在判断/重点里有出处。
 * 返回问题列表（空 = 有出处）。纯函数，供 lint 与 parse 清洗共用。
 */
export function takeawayProblems(
  takeaway: string,
  core: string,
  priorities: ReadonlyArray<ReportBriefPriority>,
): string[] {
  const tk = textOf(takeaway);
  if (!tk) return [];
  const issues: string[] = [];
  const coreThemes = new Set(themesOf(core));
  const missing = themesOf(tk).filter((t) => !coreThemes.has(t));
  if (missing.length) issues.push(`落点引入了核心判断里没有的主题：${missing.join("、")}`);
  const numberCorpus = [
    core,
    ...priorities.map((p) => `${p.title ?? ""} ${p.short ?? ""} ${p.what ?? ""} ${p.impact ?? ""}`),
  ].join(" ");
  const nums = (tk.match(/\d+(?:\.\d+)?%?/g) ?? []).filter((n) => n.length >= 2 || n.includes("%"));
  const badNums = nums.filter((n) => !numberCorpus.includes(n));
  if (badNums.length) issues.push(`落点数字无出处：${badNums.join("、")}`);
  return issues;
}

/**
 * 判断层 v2 确定性校验：返回问题清单（空 = 通过）。
 */
export function validateJudge(draft: JudgeDraft, ctx: JudgeLintContext): JudgeLintIssue[] {
  const issues: JudgeLintIssue[] = [];
  const push = (rule: JudgeLintRule, where: string, reason: string): void => {
    issues.push({ rule, where, reason });
  };
  const inSections = (u: unknown): boolean => typeof u === "string" && u.length > 0 && ctx.sectionsUrls.has(u);
  const inCarry = (u: unknown): boolean =>
    typeof u === "string" && u.length > 0 && !!ctx.carryUrls && ctx.carryUrls.has(u);

  const priorities = draft.priorities ?? [];
  const mustRead = draft.must_read ?? [];
  const insights = draft.insights ?? [];
  const hero = textOf(draft.hero_line);
  const core = textOf(draft.core_judgment);

  // ── L1 URL 白名单 ──
  for (const p of priorities) {
    if (!inSections(p.url)) push("L1", `priorities:${p.title ?? ""}`, `URL 不在当日终稿 sections：${p.url || "（空）"}`);
  }
  for (const m of mustRead) {
    if (!inSections(m.url)) push("L1", `must_read:${m.title ?? ""}`, `URL 不在当日终稿 sections：${m.url || "（空）"}`);
  }
  for (const ins of insights) {
    const srcs = ins.sources ?? [];
    if (srcs.length === 0) continue; // L5 报
    for (const s of srcs) {
      if (!inSections(s?.url) && !inCarry(s?.url)) {
        push("L1", `insights:${ins.topic ?? ""}`, `来源 URL 不在当日终稿 sections / 库存遗珠候选：${s?.url || "（空）"}`);
      }
    }
  }

  // ── L2 重点槽：固定 target 条 + 每簇 ≤1 槽 ──
  const target = targetPrioritySlots(ctx.clusterCount, ctx.targetPriorities ?? 4);
  if (priorities.length !== target) {
    push("L2", "priorities", `重点槽应为 ${target} 条（簇数 ${ctx.clusterCount ?? "?"}），实际 ${priorities.length} 条`);
  }
  const seenCluster = new Map<string, string>();
  for (const p of priorities) {
    const cid = p.clusterId ?? (p.url ? ctx.clusterByUrl?.get(p.url) : undefined) ?? p.url ?? "";
    if (!cid) continue;
    const prev = seenCluster.get(cid);
    if (prev) push("L2", `priorities:${p.title ?? ""}`, `同簇重复占槽（簇 ${cid}：「${prev}」与「${p.title ?? ""}」）`);
    else seenCluster.set(cid, p.title ?? "");
  }

  // ── L3 必读条数与「不得与重点完全同集合」 ──
  if (mustRead.length < 1 || mustRead.length > JUDGE_MUST_READ_MAX) {
    push("L3", "must_read", `必读应为 1~${JUDGE_MUST_READ_MAX} 条，实际 ${mustRead.length} 条`);
  }
  {
    const pr = priorities.map((p) => p.url).filter((u): u is string => !!u);
    const mr = mustRead.map((m) => m.url).filter((u): u is string => !!u);
    const sameSet =
      pr.length > 0 && mr.length > 0 && pr.length === mr.length && pr.every((u) => mr.includes(u));
    if (sameSet) push("L3", "must_read", `必读与重点完全同集合（${pr.length} 条完全相同）`);
  }

  // ── L4 导语/核心判断同源 ──
  if (hero.length < JUDGE_HERO_MIN_CHARS || hero.length > JUDGE_HERO_MAX_CHARS) {
    push("L4", "hero_line", `导语长度 ${hero.length}，要求 ${JUDGE_HERO_MIN_CHARS}~${JUDGE_HERO_MAX_CHARS} 字`);
  }
  {
    const { aspects, covered } = heroCoveredAspects(hero, priorities);
    if (aspects.length < 2) {
      push("L4", "hero_line", `导语方面数 ${aspects.length}（要求 ≥2，用「；」分方面）`);
    } else {
      const need =
        aspects.length >= 3 ? Math.max(2, Math.ceil((aspects.length * 2) / 3)) : Math.min(2, aspects.length);
      if (covered < need) {
        push("L4", "hero_line", `导语方面 ∩ 重点簇仅 ${covered}/${aspects.length}（要求 ≥${need}）`);
      }
    }
  }
  if (!core) {
    push("L4", "core_judgment", "核心判断为空");
  } else {
    const coreLen = codePointLen(core);
    if (coreLen < JUDGE_CORE_MIN_CHARS) {
      push("L4", "core_judgment", `核心判断长度 ${coreLen}，要求 ≥${JUDGE_CORE_MIN_CHARS} 字`);
    } else if (coreLen > JUDGE_CORE_MAX_CHARS) {
      push("L4", "core_judgment", `核心判断长度 ${coreLen}，要求 ≤${JUDGE_CORE_MAX_CHARS} 字（判断层不复述重点细节）`);
    }
    const sim = bigramDice(hero, core);
    if (sim >= JUDGE_CORE_MAX_SIMILARITY) {
      push("L4", "core_judgment", `核心判断与导语相似度 ${sim.toFixed(2)}（要求 <${JUDGE_CORE_MAX_SIMILARITY}，防复读）`);
    }
    const cover = coreCoveredPriorities(core, priorities);
    // 2026-12-29 方案 B：4 槽时要求覆盖 ≥3 个重点簇（此前 ≥2，12-29 判断漏掉第 1 车指标与第 4 银企直连）
    const need = priorities.length >= 4 ? 3 : Math.min(2, priorities.length);
    if (priorities.length > 0 && cover < need) {
      push("L4", "core_judgment", `核心判断仅覆盖 ${cover} 个重点簇（要求 ≥${need}）`);
    }
  }
  {
    const tk = textOf(draft.core_takeaway);
    if (tk) for (const reason of takeawayProblems(tk, core, priorities)) push("L4", "core_takeaway", reason);
  }

  // ── L5 洞察来源 + 同题不同视角（2026-12-29 方案 A）──
  if (insights.length > JUDGE_INSIGHTS_MAX) {
    push("L5", "insights", `洞察条数 ${insights.length} 超过上限 ${JUDGE_INSIGHTS_MAX}`);
  }
  if (insights.length === 0) {
    push(
      "L5",
      "insights",
      "洞察不得为空（若已写洞察，请检查是否与经营重点同事件、或 refs 未引用有效候选 sN/mN 导致解析阶段被丢弃）",
    );
  }
  // ── L5 洞察来源 + 「不重事」（2026-12-29 方案 A′）──
  // ① 洞察不得与经营重点同事件（同 URL / 标题互含，统一走 event-same::sameEvent）；
  // ② 同一重点簇最多 1 条洞察，且必须是簇内另一篇材料的不同事件；
  // ③ 有当日新鲜度基线时，至少 min(2, 可用新鲜候选数) 条来自当日新增/有进展
  //   （有多少用多少：可用 ≥2 → 至少 2 条；可用 1 → 至少 1 条；可用 0 → 不强制、不阻断）。
  // clusterOf：有 clusterByUrl 映射时找不到即视为 undefined（不能把 URL 当簇 id，
  // 否则「不在映射里的重点 URL」会伪造簇 id，把同簇 fresh 成员误判成非重点）。
  const clusterOf = (u?: string): string | undefined =>
    u ? (ctx.clusterByUrl ? ctx.clusterByUrl.get(u) : u) : undefined;
  const priorityClusters = new Set(
    priorities
      .map((p) => p.clusterId ?? clusterOf(p.url))
      .filter((x): x is string => !!x),
  );
  const sameClusterCounts = new Map<string, number>();
  insights.forEach((ins, i) => {
    const srcs = ins.sources ?? [];
    if (srcs.length < 1) push("L5", `insights[${i}]:${ins.topic ?? ""}`, "洞察缺少来源（至少 1 条且 ∈ sections）");
    const urls = srcs.map((s) => s?.url ?? "").filter(Boolean);
    const hit = priorities.find((p) =>
      sameEvent(ins.topic ?? "", urls, p.title ?? "", p.url ? [p.url] : []),
    );
    if (hit) {
      push(
        "L5",
        `insights[${i}]:${ins.topic ?? ""}`,
        `与经营重点同事件「${hit.short ?? hit.title ?? ""}」（不得把同一件事在重点与商机各讲一遍）`,
      );
    }
    const hitClusters = new Set(
      srcs
        .map((s) => clusterOf(s?.url))
        .filter((cid): cid is string => !!cid && priorityClusters.has(cid)),
    );
    for (const cid of hitClusters) sameClusterCounts.set(cid, (sameClusterCounts.get(cid) ?? 0) + 1);
  });
  const overClusters = [...sameClusterCounts.entries()].filter(([, n]) => n > 1);
  if (overClusters.length) {
    push(
      "L5",
      "insights",
      `重点簇 ${overClusters.map(([cid, n]) => `${cid}×${n}`).join("、")} 的洞察超过 1 条（每个重点簇最多 1 条，且须为簇内另一篇材料的不同事件）`,
    );
  }
  // 2026-12-30 口径（用户拍板）：有新鲜的就必须用，没有就不阻断；要求条数 = min(2, 实际可用数)。
  //   · 可用新鲜候选 0 条 → 不校验、绝不阻断；
  //   · 可用 1 条 → 至少用 1 条（有多少用多少）；
  //   · 可用 ≥2 条 → 至少用 2 条。
  // 可用新鲜候选 = 非重点簇的 fresh 候选数 + 每个重点簇的 fresh 成员各 1 个名额
  //（排除与 priorities 同 URL / 同事件的候选、按簇上限 1 条折算）。去掉旧的 `freshUrls.size >= 2`
  // 外层门——否则「只有 1 条新鲜」时整条规则被跳过，变成可用也不用。
  if (ctx.freshUrls && ctx.freshUrls.size > 0) {
    const priUrlSet = new Set(priorities.map((p) => p.url).filter((u): u is string => !!u));
    // 2026-12-30：优先用候选明细折算「可用」新鲜条数 —— 剔除与任一 priority 同事件的候选
    // （解析阶段会被 sameEvent 丢弃，写不出合规洞察），避免阈值无解导致必败。
    const usableFresh = ctx.freshItems
      ? ctx.freshItems.filter(
          (f) =>
            !!f.url &&
            !priUrlSet.has(f.url) &&
            !priorities.some((p) => sameEvent(f.title ?? "", [f.url], p.title ?? "", p.url ? [p.url] : [])),
        )
      : null;
    let availableFresh = 0;
    if (usableFresh) {
      if (ctx.clusterByUrl) {
        const freshMemberClusters = new Set<string>();
        for (const f of usableFresh) {
          const cid = f.clusterId ?? ctx.clusterByUrl.get(f.url);
          if (!cid || !priorityClusters.has(cid)) availableFresh++;
          else freshMemberClusters.add(cid); // 同一重点簇最多贡献 1 条
        }
        availableFresh += freshMemberClusters.size;
      } else {
        availableFresh = usableFresh.length;
      }
    } else if (ctx.clusterByUrl) {
      const freshMemberClusters = new Set<string>();
      for (const u of ctx.freshUrls) {
        if (priUrlSet.has(u)) continue;
        const cid = ctx.clusterByUrl.get(u);
        if (!cid || !priorityClusters.has(cid)) availableFresh++;
        else freshMemberClusters.add(cid); // 同一重点簇最多贡献 1 条
      }
      availableFresh += freshMemberClusters.size;
    } else {
      availableFresh = [...ctx.freshUrls].filter((u) => !priUrlSet.has(u)).length;
    }
    const needFresh = Math.min(2, availableFresh);
    if (needFresh > 0) {
      const freshCount = insights.filter((ins) =>
        (ins.sources ?? []).some((s) => !!s?.url && ctx.freshUrls!.has(s.url)),
      ).length;
      if (freshCount < needFresh) {
        push(
          "L5",
          "insights",
          `来自当日新增/有进展的洞察仅 ${freshCount} 条（要求 ≥${needFresh}` +
            `${availableFresh < 2 ? `，可用新鲜候选仅 ${availableFresh} 条` : ""}，不得全是近几日已播续报）`,
        );
      }
    }
  }

  // ── L6 非市场观点 ──
  insights.forEach((ins, i) => {
    if (isMarketViewInsight(ins.topic ?? "", ins.impact ?? "", ins.sources)) {
      push("L6", `insights[${i}]:${ins.topic ?? ""}`, "纯市场观点（机构研判/配置建议类），不得进入洞察");
    }
  });

  // ── L7 禁建议词 / 空转句（只查 LLM 撰写的文案字段，不查源标题）──
  const adviceFields: Array<[string, string]> = [
    ["hero_line", hero],
    ["core_judgment", core],
  ];
  priorities.forEach((p, i) => {
    // priorities[].impact 自 2026-12-20 起是「经营应对建议」：允许建议类措辞，不纳入禁建议词检查；
    // 其余字段（短摘要/事实/旧 watch）仍不得写操作建议或空转句。
    adviceFields.push([`priorities[${i}].short`, p.short ?? ""]);
    adviceFields.push([`priorities[${i}].what`, p.what ?? ""]);
    if (p.watch) adviceFields.push([`priorities[${i}].watch`, p.watch]);
  });
  insights.forEach((ins, i) => {
    adviceFields.push([`insights[${i}].topic`, ins.topic ?? ""]);
    adviceFields.push([`insights[${i}].impact`, ins.impact ?? ""]);
    adviceFields.push([`insights[${i}].basis`, ins.basis ?? ""]);
  });
  for (const [where, text] of adviceFields) {
    const m = ADVICE_RE.exec(text);
    if (m) push("L7", where, `出现禁止表述「${m[0]}」（经营应对建议字段以外不给操作建议 / 空转句）`);
    if (CLUSTER_LEAK_RE.test(text)) {
      push("L7", where, "出现内部参考话术「同簇材料」（不得写进读者可见文案）");
    }
  }

  // ── L8 残缺（空/单字/截断） ──
  priorities.forEach((p, i) => {
    const t = textOf(p.title);
    if (codePointLen(t) < 4) push("L8", `priorities[${i}].title`, `标题残缺：「${t}」`);
    for (const [k, v] of [
      ["short", p.short],
      ["what", p.what],
      ["impact", p.impact],
    ] as const) {
      if (!textOf(v)) push("L8", `priorities[${i}].${k}`, "重点字段为空");
      else if (k !== "short" && TRUNCATED_RE.test(textOf(v))) push("L8", `priorities[${i}].${k}`, "字段疑似截断");
    }
  });
  mustRead.forEach((m, i) => {
    if (codePointLen(textOf(m.title)) < 4) push("L8", `must_read[${i}].title`, `标题残缺：「${m.title ?? ""}」`);
    if (!textOf(m.why)) push("L8", `must_read[${i}].why`, "必读理由为空");
  });
  insights.forEach((ins, i) => {
    if (codePointLen(textOf(ins.topic)) < 4) push("L8", `insights[${i}].topic`, `主题残缺：「${ins.topic ?? ""}」`);
    if (!textOf(ins.impact)) push("L8", `insights[${i}].impact`, "影响为空");
    if (TRUNCATED_RE.test(textOf(ins.impact))) push("L8", `insights[${i}].impact`, "影响疑似截断");
  });

  return issues;
}

/** 把 lint 问题格式化为重试提示（附在 prompt 末尾）。 */
export function formatJudgeFeedback(issues: readonly JudgeLintIssue[]): string {
  if (!issues.length) return "";
  const lines = issues.slice(0, 20).map((x) => `- [${x.rule}] ${x.where}：${x.reason}`);
  return ['【上一版未通过校验，必须逐条修正后重新输出完整 JSON】', ...lines].join("\n");
}
