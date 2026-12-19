/**
 * 判断层回检（D0 基准 · 纯函数 + 夹具读取，零 LLM、零线上写入）。
 *
 * 依据：`docs/plan-2026-12-19-judge-layer-remediation.md` §3。
 * 金标夹具：`fixtures/judge-replay/<date>.json`
 *   - sections   = 当期终稿入选材料（读者能看到的 5 个 tab，原样）
 *   - champion   = 当期真实报告判断层快照（hero / brief / must_read / insights / risk / attention / stock_news）
 *   - challenger = 4 日对照实验中「AI 全量材料重做」结果（簇表 + 重点 + 必读 + 洞察 + 硬伤）
 *
 * 口径说明（实现即口径，测试锁定）：
 *  - K1 不可回溯率：insights 中「至少 1 个 source 不在 sections URL 集」的条数 / insights 总数；
 *    另附 K1-refs：判断层全部 URL 引用（priorities / must_read / insights.sources /
 *    risk.sources / attention.source_urls）越界条数 / 总引用数（L1 的完整口径）。
 *  - K2 最大簇进重点：簇分 = sections 内成员条数 × 成员最高 importance（同分：条数多者优先，
 *    再按簇 id 字典序）；最高分簇是否被任一重点槽的 clusterIds / URL 命中。
 *    D0 基准阶段 K2/K3 以夹具里的挑战者金标簇表为锚；D2 后用生产 cluster 结果替换。
 *  - K3 同簇重复占槽：每个重点槽取「主簇」（显式 clusterIds[0]，否则首个 URL 所属簇），
 *    同一主簇出现 ≥2 槽即记一次重复。
 *  - K4 重点 tab 分布：重点主 URL → tab；跨日旧稿（如 12-17 的 4509521）按全夹具历史解析，
 *    解析不到记 unknown。
 *  - K5 必读≡重点：must_read URL 集 vs priorities 主 URL 集；同集合 / 重合条数。
 *  - K6 导语∩重点：hero 按「；」拆方面，方面主题词 ∩ 重点（标题+short）主题词 ≥1 记为覆盖；
 *    全方面覆盖才算一致。
 *  - K7 核心判断健康（2026-12-19 拍板 C=③ 后口径）：core_judgment 空 / 与 hero 复读
 *    （bigram dice ≥0.6）/ 不足 60 字（不设上限）/ core_takeaway 空。
 *  - K8 残缺/噪音：非中文标题、标题 <4 字、空摘要、摘要截断、stock_news 英文源/外语稿/「附股」。
 *  - K9 IPO/tech：IPO importance 不同档数 ≥2 记为分层；tech 条数 = 0 记空 tab。
 */
import fs from "node:fs";
import path from "node:path";
import { dice, titleBigrams } from "../../lib/services/select/filters/dedup-similar";

// ───────────────────────────── 类型 ─────────────────────────────

export interface JudgeSectionItem {
  url: string;
  title_cn?: string;
  title_orig?: string;
  source?: string;
  date?: string;
  summary?: string;
  /** D4 拍板 D=② 清空摘要留痕（`degrade()` 写入）：K8 不把这类条目记为 empty-summary。 */
  summaryCleared?: boolean;
  importance?: number;
  tags?: string[];
  [k: string]: unknown;
}

export interface JudgePriority {
  title?: string;
  url: string;
  short?: string;
  what?: string;
  impact?: string;
  watch?: string;
  /** 仅夹具/候选扩展字段：簇内全部 URL 与簇 id（报告原字段只有 url）。 */
  urls?: string[];
  clusterIds?: string[];
}

export interface JudgeInsight {
  topic?: string;
  impact?: string;
  sources?: Array<{ url: string; title?: string }>;
  [k: string]: unknown;
}

export interface JudgeReportLike {
  date?: string;
  hero_line?: string;
  brief?: {
    core_judgment?: string;
    core_takeaway?: string;
    priorities?: JudgePriority[];
  };
  must_read?: Array<{ title?: string; url: string; why?: string }>;
  insights?: JudgeInsight[];
  risk?: { sources?: Array<{ url: string; title?: string }> } | null;
  attention?: Array<{ topic?: string; source_urls?: string[] }> | unknown;
  stock_news?: Array<{ source?: string; title?: string; title_cn?: string; url?: string }>;
  sections?: Record<string, JudgeSectionItem[]>;
}

export interface JudgeCluster {
  id: string;
  label: string;
  urls: string[];
}

export interface JudgeReplayFixture {
  date: string;
  note?: string;
  sections: Record<string, JudgeSectionItem[]>;
  champion: JudgeReportLike;
  challenger: {
    hero_line?: string;
    core_judgment?: string;
    core_takeaway?: string;
    clusters: JudgeCluster[];
    priorities: Array<{ topic: string; clusterIds: string[]; urls: string[] }>;
    must_read: Array<{ topic: string; url: string }>;
    insights: Array<{ topic: string; urls: string[] }>;
    defects?: string[];
  };
}

export interface K1Detail {
  kind: string;
  url: string;
  title: string;
}

export interface K6Aspect {
  text: string;
  themes: string[];
  hits: Array<{ index: number; title: string }>;
}

export interface K8Issue {
  kind: "non-zh-title" | "title-too-short" | "empty-summary" | "truncated-summary";
  url: string;
  title: string;
  tail?: string;
}

export interface JudgeDayAudit {
  date: string;
  counts: { total: number; byTab: Record<string, number> };
  k1: {
    insightOut: number;
    insightTotal: number;
    insightRatePct: number;
    refOut: number;
    refTotal: number;
    refRatePct: number;
    details: K1Detail[];
  };
  k2: {
    topCluster: {
      id: string;
      label: string;
      count: number;
      maxImp: number;
      score: number;
    } | null;
    covered: boolean;
    hitSlots: number[];
    allClusters: Array<{ id: string; label: string; count: number; maxImp: number; score: number }>;
  };
  k3: {
    duplicate: boolean;
    duplicateClusters: Array<{
      clusterId: string;
      label: string;
      slots: Array<{ index: number; title: string; url: string }>;
    }>;
  };
  k4: {
    total: number;
    policyCount: number;
    tabs: Record<string, number>;
    slotTabs: Array<{ index: number; tab: string; url: string }>;
  };
  k5: {
    sameSet: boolean;
    overlap: number;
    priorityCount: number;
    mustReadCount: number;
  };
  k6: {
    aspects: K6Aspect[];
    covered: number;
    total: number;
    ratio: string;
    fullCover: boolean;
  };
  k7: {
    coreLen: number;
    heroCoreSim: number;
    issues: string[];
  };
  k8: {
    sectionIssues: K8Issue[];
    stockTotal: number;
    stockNoise: number;
    stockNoiseItems: Array<{ index: number; source: string; title: string; reason: string }>;
  };
  k9: {
    ipoCount: number;
    ipoImpLevels: number[];
    ipoLayered: boolean;
    techCount: number;
    techEmpty: boolean;
  };
}

export interface JudgeAuditSummary {
  target: string;
  dates: string[];
  perDay: JudgeDayAudit[];
  kpi: {
    k1: {
      insightOut: number;
      insightTotal: number;
      insightRatePct: number;
      refOut: number;
      refTotal: number;
      refRatePct: number;
    };
    k2: { coveredDays: number; totalDays: number };
    k3: { duplicateDays: number; totalDays: number };
    k4: { policySlots: number; totalSlots: number; policyRatePct: number; byTab: Record<string, number> };
    k5: { sameSetDays: number; totalDays: number; overlaps: number[] };
    k6: {
      inconsistentDays: number;
      totalDays: number;
      fullCoverDays: number;
      belowTwoThirdsDays: number;
      ratios: string[];
    };
    k7: {
      coreEmptyDays: number;
      coreIssueDays: number;
      takeawayEmptyDays: number;
      daysWithIssues: number;
    };
    k8: {
      sectionIssueCount: number;
      daysWithSectionIssue: number;
      stockNoise: number;
      stockTotal: number;
      daysWithNoise: number;
    };
    k9: {
      ipoLayeredDays: number;
      ipoTotalDays: number;
      techEmptyDays: number;
      techTotalDays: number;
    };
  };
}

// ───────────────────────────── 常量 ─────────────────────────────

/**
 * 主题词表（仅用于 K6「导语方面 ↔ 重点」语义对齐，不参与写稿/分类）。
 * 顺序即优先级：先命中者先入集（多标签并存）；「券商」单独成 broker 以免把券商跨境并进外汇跨境。
 */
const THEME_RULES: Array<[string, RegExp]> = [
  ["compliance", /消保|投诉|黑灰产|代理维权|征信修复|消费投诉|互金协会|整改不到位/],
  ["fraud", /骗贷|空壳公司|非法期货/],
  ["overseas_cb", /欧央行|欧洲央行|美联储|英国央行|加息|央行周|鹰/],
  ["property", /楼市|房价|住房|房地产|涉宅|拿地|房企|按揭|商品住宅|70城|地产|土地市场/],
  ["pension", /养老金|缴存|养老/],
  ["wealth", /理财|净值|破净|募集|固收|债基|债市|国债|收益率|存款|QDII|黄金|分红险|银保|货基|基金|纪念金币|AUM|货架/],
  ["crossborder", /跨境|外汇|外债|汇率|结售汇|出海|横琴|涉外交易/],
  ["liquidity", /逆回购|M2|流动性|买断式|货币政策|降准|降息/],
  ["payment", /支付牌照|牌照|收单|支付机构/],
  ["card", /信用卡|持卡量|ATM/],
  ["reits", /REITs/i],
  ["consumer", /社零|消费|零售|以旧换新|服务消费/],
  ["local", /广州|本地|广东省|省金融系统|小微融资机制/],
];

const TRUNCATED_SUMMARY_RE = /(?:[-—…]|\.{3}|（?\d{4}[-/]\d{1,2}[-/]?)$/;
const STOCK_NOISE_SOURCE_RE = /investing\.com|cnbc/i;
const CJK_RE = /[\u4e00-\u9fff]/;
const LATIN_WORD_RE = /[A-Za-z]{4,}/;

// ───────────────────────────── 工具 ─────────────────────────────

function roundPct(n: number, d: number): number {
  if (d === 0) return 0;
  return Math.round((n / d) * 1000) / 10;
}

function codePointLen(s: string): number {
  return [...s].length;
}

function flattenSections(sections: Record<string, JudgeSectionItem[] | undefined>): Array<JudgeSectionItem & { tab: string }> {
  const out: Array<JudgeSectionItem & { tab: string }> = [];
  for (const tab of Object.keys(sections || {})) {
    for (const it of sections[tab] || []) out.push({ ...it, tab });
  }
  return out;
}

export function themesOfJudgeText(text: string): string[] {
  if (!text) return [];
  const out: string[] = [];
  if (/券商/.test(text)) out.push("broker");
  for (const [id, re] of THEME_RULES) if (re.test(text)) out.push(id);
  return out;
}

/** hero_line → 三方面文本（按首个「：」后、按「；」拆）。 */
export function parseHeroAspects(hero: string): string[] {
  if (!hero) return [];
  const idx = hero.indexOf("：");
  const body = idx >= 0 ? hero.slice(idx + 1) : hero;
  return body
    .split(/[；;]+/)
    .map((s) => s.replace(/[。.]\s*$/, "").trim())
    .filter(Boolean);
}

/** 从全部夹具建 URL → tab 查询表（当日优先；跨日旧稿回退历史）。 */
export function buildTabLookup(fixtures: JudgeReplayFixture[]): Map<string, { tab: string; date: string }> {
  const map = new Map<string, { tab: string; date: string }>();
  for (const f of fixtures) {
    for (const tab of Object.keys(f.sections)) {
      for (const it of f.sections[tab] || []) {
        if (!map.has(it.url)) map.set(it.url, { tab, date: f.date });
      }
    }
  }
  return map;
}

export function loadFixtures(dir = path.resolve("fixtures/judge-replay")): JudgeReplayFixture[] {
  const files = fs
    .readdirSync(dir)
    .filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f))
    .sort();
  return files.map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")) as JudgeReplayFixture);
}

/** 把夹具里的挑战者金标映射成「报告形状」，供同一套 auditDay 打分。 */
export function challengerAsReport(fixture: JudgeReplayFixture): JudgeReportLike {
  const c = fixture.challenger;
  return {
    date: fixture.date,
    hero_line: c.hero_line || "",
    brief: {
      core_judgment: c.core_judgment || "",
      core_takeaway: c.core_takeaway || "",
      priorities: c.priorities.map((p) => ({
        title: p.topic,
        url: p.urls[0] || "",
        short: p.topic,
        urls: p.urls,
        clusterIds: p.clusterIds,
      })),
    },
    must_read: c.must_read.map((m) => ({ title: m.topic, url: m.url })),
    insights: c.insights.map((i) => ({
      topic: i.topic,
      sources: i.urls.map((u) => ({ url: u })),
    })),
    risk: null,
    attention: [],
    stock_news: [],
    sections: fixture.sections,
  };
}

export function championAsReport(fixture: JudgeReplayFixture): JudgeReportLike {
  return { ...fixture.champion, date: fixture.date, sections: fixture.sections };
}

// ───────────────────────────── 单日审计 ─────────────────────────────

export interface AuditDayOptions {
  /** 全部夹具的 URL→tab 表（跨日旧稿解析用）；缺省只用当日。 */
  tabLookup?: Map<string, { tab: string; date: string }>;
}

export function auditDay(fixture: JudgeReplayFixture, report: JudgeReportLike, opts: AuditDayOptions = {}): JudgeDayAudit {
  const sections = report.sections ?? fixture.sections;
  const items = flattenSections(sections);
  const urlSet = new Set(items.map((x) => x.url));
  const byTab: Record<string, number> = {};
  for (const tab of Object.keys(sections)) byTab[tab] = (sections[tab] || []).length;

  const priorities = report.brief?.priorities ?? [];
  const mustRead = report.must_read ?? [];
  const insights = report.insights ?? [];
  const riskSources = (report.risk && (report.risk as { sources?: Array<{ url: string; title?: string }> }).sources) || [];
  const attention = Array.isArray(report.attention) ? report.attention : [];
  const stockNews = report.stock_news ?? [];

  // ── K1 ──
  const insightOut = insights.filter((ins) => (ins.sources || []).some((s) => !urlSet.has(s.url))).length;
  const details: K1Detail[] = [];
  const addRef = (kind: string, url: string, title: string) => {
    if (!urlSet.has(url)) details.push({ kind, url, title });
  };
  let refTotal = 0;
  for (const p of priorities) {
    refTotal += 1;
    addRef("priority", p.url, p.title || p.short || "");
  }
  for (const m of mustRead) {
    refTotal += 1;
    addRef("must_read", m.url, m.title || "");
  }
  for (const ins of insights) {
    for (const s of ins.sources || []) {
      refTotal += 1;
      addRef("insight", s.url, s.title || ins.topic || "");
    }
  }
  for (const s of riskSources) {
    refTotal += 1;
    addRef("risk", s.url, s.title || "");
  }
  for (const a of attention) {
    for (const u of a.source_urls || []) {
      refTotal += 1;
      addRef("attention", u, a.topic || "");
    }
  }

  // ── 簇表（金标） ──
  const clusters = fixture.challenger?.clusters ?? [];
  const itemByUrl = new Map(items.map((x) => [x.url, x]));
  const clusterScores = clusters.map((c) => {
    const members = c.urls.filter((u) => urlSet.has(u));
    const maxImp = members.reduce((m, u) => Math.max(m, Number(itemByUrl.get(u)?.importance ?? 0)), 0);
    const count = members.length;
    return { id: c.id, label: c.label, count, maxImp, score: count * maxImp };
  });
  const sortedScores = [...clusterScores].sort(
    (a, b) => b.score - a.score || b.count - a.count || a.id.localeCompare(b.id),
  );
  const top = sortedScores.find((c) => c.score > 0) ?? null;

  const clusterOfUrl = new Map<string, string>();
  for (const c of clusters) for (const u of c.urls) if (!clusterOfUrl.has(u)) clusterOfUrl.set(u, c.id);
  const clusterLabel = new Map(clusters.map((c) => [c.id, c.label]));

  const slotClusters = (p: JudgePriority): string[] => {
    if (p.clusterIds && p.clusterIds.length) return [...p.clusterIds];
    const ids = new Set<string>();
    for (const u of p.urls && p.urls.length ? p.urls : [p.url]) {
      const cid = clusterOfUrl.get(u);
      if (cid) ids.add(cid);
    }
    return [...ids];
  };

  // ── K2 ──
  const hitSlots: number[] = [];
  priorities.forEach((p, i) => {
    if (top && slotClusters(p).includes(top.id)) hitSlots.push(i + 1);
  });
  const k2 = {
    topCluster: top ? { ...top } : null,
    covered: hitSlots.length > 0,
    hitSlots,
    allClusters: sortedScores,
  };

  // ── K3 ──
  const byCluster = new Map<string, Array<{ index: number; title: string; url: string }>>();
  priorities.forEach((p, i) => {
    const primary = slotClusters(p)[0];
    if (!primary) return;
    if (!byCluster.has(primary)) byCluster.set(primary, []);
    byCluster.get(primary)!.push({ index: i + 1, title: p.title || p.short || "", url: p.url });
  });
  const duplicateClusters = [...byCluster.entries()]
    .filter(([, slots]) => slots.length >= 2)
    .map(([clusterId, slots]) => ({ clusterId, label: clusterLabel.get(clusterId) || clusterId, slots }));

  // ── K4 ──
  const lookup = opts.tabLookup;
  const tabOfUrl = (url: string): string => {
    for (const tab of Object.keys(sections)) {
      if ((sections[tab] || []).some((x) => x.url === url)) return tab;
    }
    const hit = lookup?.get(url);
    return hit ? hit.tab : "unknown";
  };
  const slotTabs = priorities.map((p, i) => ({ index: i + 1, tab: tabOfUrl(p.url), url: p.url }));
  const tabs: Record<string, number> = {};
  for (const s of slotTabs) tabs[s.tab] = (tabs[s.tab] || 0) + 1;
  const k4 = {
    total: priorities.length,
    policyCount: tabs.policy_market || 0,
    tabs,
    slotTabs,
  };

  // ── K5 ──
  const priSet = new Set(priorities.map((p) => p.url));
  const mustSet = new Set(mustRead.map((m) => m.url));
  let overlap = 0;
  for (const u of priSet) if (mustSet.has(u)) overlap += 1;
  const sameSet = priSet.size > 0 && priSet.size === mustSet.size && overlap === priSet.size;
  const k5 = { sameSet, overlap, priorityCount: priSet.size, mustReadCount: mustSet.size };

  // ── K6 ──
  const heroAspects = parseHeroAspects(report.hero_line || "");
  const priorityThemes = priorities.map((p) => new Set(themesOfJudgeText(`${p.title || ""} ${p.short || ""}`)));
  const aspects: K6Aspect[] = heroAspects.map((text) => {
    const themes = themesOfJudgeText(text);
    const hits: Array<{ index: number; title: string }> = [];
    priorities.forEach((p, i) => {
      const overlapThemes = themes.filter((t) => priorityThemes[i].has(t));
      if (overlapThemes.length > 0) hits.push({ index: i + 1, title: p.title || p.short || "" });
    });
    return { text, themes, hits };
  });
  const coveredAspects = aspects.filter((a) => a.hits.length > 0).length;
  const k6 = {
    aspects,
    covered: coveredAspects,
    total: aspects.length,
    ratio: aspects.length ? `${coveredAspects}/${aspects.length}` : "0/0",
    fullCover: aspects.length > 0 && coveredAspects === aspects.length,
  };

  // ── K7 ──
  const core = report.brief?.core_judgment || "";
  const hero = report.hero_line || "";
  const heroCoreSim = core && hero ? Math.round(dice(titleBigrams(core), titleBigrams(hero)) * 1000) / 1000 : 0;
  const coreIssues: string[] = [];
  if (!core.trim()) coreIssues.push("core_judgment 为空");
  else {
    if (core.trim() === hero.trim() || heroCoreSim >= 0.6) coreIssues.push(`core_judgment 复读导语（dice=${heroCoreSim}）`);
    if (codePointLen(core.trim()) < 60) coreIssues.push(`core_judgment 不足 60 字（${codePointLen(core.trim())}）`);
  }
  if (!(report.brief?.core_takeaway || "").trim()) coreIssues.push("core_takeaway 为空");
  const k7 = { coreLen: codePointLen(core), heroCoreSim, issues: coreIssues };

  // ── K8 ──
  const sectionIssues: K8Issue[] = [];
  for (const it of items) {
    const title = it.title_cn || "";
    const trimmedTitle = title.trim();
    const summary = (it.summary || "").trim();
    if (!CJK_RE.test(trimmedTitle) && LATIN_WORD_RE.test(trimmedTitle)) {
      sectionIssues.push({ kind: "non-zh-title", url: it.url, title: trimmedTitle.slice(0, 80) });
    } else if (codePointLen(trimmedTitle) < 4) {
      sectionIssues.push({ kind: "title-too-short", url: it.url, title: trimmedTitle });
    }
    if (!summary) {
      // 拍板 D=②（2026-12-19）：截断摘要经 D4 保留标题、清空摘要（summaryCleared 留痕）→ 不算残缺
      if (!it.summaryCleared) sectionIssues.push({ kind: "empty-summary", url: it.url, title: trimmedTitle });
    } else if (TRUNCATED_SUMMARY_RE.test(summary)) {
      sectionIssues.push({ kind: "truncated-summary", url: it.url, title: trimmedTitle, tail: summary.slice(-24) });
    }
  }
  const stockNoiseItems: Array<{ index: number; source: string; title: string; reason: string }> = [];
  stockNews.forEach((s, i) => {
    const title = s.title || s.title_cn || "";
    const source = s.source || "";
    let reason = "";
    if (STOCK_NOISE_SOURCE_RE.test(source)) reason = "英文源黑名单";
    else if (/附股/.test(title)) reason = "A股题材附股";
    else if (!CJK_RE.test(title) && LATIN_WORD_RE.test(title)) reason = "非中文稿";
    if (reason) stockNoiseItems.push({ index: i + 1, source, title: title.slice(0, 80), reason });
  });
  const k8 = {
    sectionIssues,
    stockTotal: stockNews.length,
    stockNoise: stockNoiseItems.length,
    stockNoiseItems,
  };

  // ── K9 ──
  const ipoItems = sections.ipo || [];
  const ipoImpLevels = [...new Set(ipoItems.map((x) => Number(x.importance)))].sort((a, b) => a - b);
  const techCount = (sections.tech || []).length;
  const k9 = {
    ipoCount: ipoItems.length,
    ipoImpLevels,
    ipoLayered: ipoImpLevels.length >= 2,
    techCount,
    techEmpty: techCount === 0,
  };

  return {
    date: fixture.date,
    counts: { total: items.length, byTab },
    k1: {
      insightOut,
      insightTotal: insights.length,
      insightRatePct: roundPct(insightOut, insights.length),
      refOut: details.length,
      refTotal,
      refRatePct: roundPct(details.length, refTotal),
      details,
    },
    k2,
    k3: { duplicate: duplicateClusters.length > 0, duplicateClusters },
    k4,
    k5,
    k6,
    k7,
    k8,
    k9,
  };
}

// ───────────────────────────── 汇总 ─────────────────────────────

export interface AuditFixturesOptions {
  target?: "champion" | "challenger" | "candidate" | string;
  /** 指定某日期的产物（候选回检）；未指定日期用 target 对应快照。 */
  reports?: Record<string, JudgeReportLike>;
}

export function auditFixtures(fixtures: JudgeReplayFixture[], opts: AuditFixturesOptions = {}): JudgeAuditSummary {
  const target = opts.target ?? "champion";
  const tabLookup = buildTabLookup(fixtures);
  const perDay = fixtures.map((f) => {
    const report =
      opts.reports?.[f.date] ??
      (target === "challenger" ? challengerAsReport(f) : championAsReport(f));
    return auditDay(f, report, { tabLookup });
  });
  const n = perDay.length;
  const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
  const insightOut = sum(perDay.map((d) => d.k1.insightOut));
  const insightTotal = sum(perDay.map((d) => d.k1.insightTotal));
  const refOut = sum(perDay.map((d) => d.k1.refOut));
  const refTotal = sum(perDay.map((d) => d.k1.refTotal));
  const policySlots = sum(perDay.map((d) => d.k4.policyCount));
  const totalSlots = sum(perDay.map((d) => d.k4.total));
  const byTab: Record<string, number> = {};
  for (const d of perDay) for (const [tab, cnt] of Object.entries(d.k4.tabs)) byTab[tab] = (byTab[tab] || 0) + cnt;
  const stockNoise = sum(perDay.map((d) => d.k8.stockNoise));
  const stockTotal = sum(perDay.map((d) => d.k8.stockTotal));
  const sectionIssueCount = sum(perDay.map((d) => d.k8.sectionIssues.length));
  const ratios = perDay.map((d) => d.k6.ratio);
  const belowTwoThirds = perDay.filter((d) => {
    if (d.k6.total === 0) return false;
    return d.k6.covered * 3 < d.k6.total * 2;
  }).length;

  return {
    target,
    dates: perDay.map((d) => d.date),
    perDay,
    kpi: {
      k1: {
        insightOut,
        insightTotal,
        insightRatePct: roundPct(insightOut, insightTotal),
        refOut,
        refTotal,
        refRatePct: roundPct(refOut, refTotal),
      },
      k2: { coveredDays: perDay.filter((d) => d.k2.covered).length, totalDays: n },
      k3: { duplicateDays: perDay.filter((d) => d.k3.duplicate).length, totalDays: n },
      k4: { policySlots, totalSlots, policyRatePct: roundPct(policySlots, totalSlots), byTab },
      k5: {
        sameSetDays: perDay.filter((d) => d.k5.sameSet).length,
        totalDays: n,
        overlaps: perDay.map((d) => d.k5.overlap),
      },
      k6: {
        inconsistentDays: perDay.filter((d) => !d.k6.fullCover).length,
        totalDays: n,
        fullCoverDays: perDay.filter((d) => d.k6.fullCover).length,
        belowTwoThirdsDays: belowTwoThirds,
        ratios,
      },
      k7: {
        coreEmptyDays: perDay.filter((d) => d.k7.issues.some((s) => s.includes("core_judgment 为空"))).length,
        coreIssueDays: perDay.filter((d) => d.k7.issues.some((s) => s.includes("core_judgment"))).length,
        takeawayEmptyDays: perDay.filter((d) => d.k7.issues.some((s) => s.includes("core_takeaway"))).length,
        daysWithIssues: perDay.filter((d) => d.k7.issues.length > 0).length,
      },
      k8: {
        sectionIssueCount,
        daysWithSectionIssue: perDay.filter((d) => d.k8.sectionIssues.length > 0).length,
        stockNoise,
        stockTotal,
        daysWithNoise: perDay.filter((d) => d.k8.sectionIssues.length > 0 || d.k8.stockNoise > 0).length,
      },
      k9: {
        ipoLayeredDays: perDay.filter((d) => d.k9.ipoLayered).length,
        ipoTotalDays: n,
        techEmptyDays: perDay.filter((d) => d.k9.techEmpty).length,
        techTotalDays: n,
      },
    },
  };
}

// ───────────────────────────── 输出 ─────────────────────────────

const KPI_TARGETS: Record<string, string> = {
  k1: "0（洞察 + 全引用）",
  k2: "4/4",
  k3: "0/4",
  k4: "policy ≤2/4",
  k5: "同集合 0 天，重合 ≤2",
  k6: "≥2/3 且 4/4；core 健康",
  k7: "0",
  k8: "0",
  k9: "IPO 4/4 分层、tech 空态可解释",
};

/** 生成固定格式的 Markdown 回检报告（CLI 写盘 & 测试可读）。 */
export function formatAuditMarkdown(summary: JudgeAuditSummary): string {
  const { kpi, perDay } = summary;
  const targetName =
    summary.target === "champion" ? "冠军（当期真实报告）" : summary.target === "challenger" ? "挑战者（金标）" : summary.target;
  const lines: string[] = [];
  lines.push(`# 判断层回检 · ${targetName} · ${summary.dates[0]} ~ ${summary.dates[summary.dates.length - 1]}`);
  lines.push("");
  lines.push(`- 数据源：\`fixtures/judge-replay/\`（${perDay.length} 期，合计 ${perDay.reduce((s, d) => s + d.counts.total, 0)} 条 sections）`);
  lines.push("- 口径与实现：`scripts/lib/judge-audit-lib.ts`（D0 基准，确定性、零 LLM）");
  lines.push("- 说明：D0 阶段 K2/K3 以夹具中的挑战者金标簇表为锚；D2 后用生产 cluster 结果替换。");
  lines.push("");
  lines.push("## 一、KPI 总表");
  lines.push("");
  lines.push("| KPI | 本期值 | 达标线 |");
  lines.push("|---|---|---|");
  lines.push(`| K1 洞察不可回溯 | ${kpi.k1.insightOut}/${kpi.k1.insightTotal} = ${kpi.k1.insightRatePct}% | ${KPI_TARGETS.k1} |`);
  lines.push(`| K1b 判断层引用越界 | ${kpi.k1.refOut}/${kpi.k1.refTotal} = ${kpi.k1.refRatePct}% | 0 |`);
  lines.push(`| K2 最大簇进重点 | ${kpi.k2.coveredDays}/${kpi.k2.totalDays} 天 | ${KPI_TARGETS.k2} |`);
  lines.push(`| K3 同簇重复占槽 | ${kpi.k3.duplicateDays}/${kpi.k3.totalDays} 天 | ${KPI_TARGETS.k3} |`);
  lines.push(`| K4 重点来自 policy | ${kpi.k4.policySlots}/${kpi.k4.totalSlots}（${kpi.k4.policyRatePct}%） tab=${JSON.stringify(kpi.k4.byTab)} | ${KPI_TARGETS.k4} |`);
  lines.push(`| K5 必读≡重点 | 同集合 ${kpi.k5.sameSetDays}/${kpi.k5.totalDays} 天；各日重合 ${kpi.k5.overlaps.join("/")} | ${KPI_TARGETS.k5} |`);
  lines.push(`| K6 导语∩重点 | 不一致 ${kpi.k6.inconsistentDays}/${kpi.k6.totalDays} 天；全方面覆盖 ${kpi.k6.fullCoverDays}/${kpi.k6.totalDays}；低于 2/3 有 ${kpi.k6.belowTwoThirdsDays} 天；各日 ${kpi.k6.ratios.join(" / ")} | ${KPI_TARGETS.k6} |`);
  lines.push(`| K7 核心判断健康 | 空 ${kpi.k7.coreEmptyDays} 天 / 有问题 ${kpi.k7.daysWithIssues} 天 / takeaway 空 ${kpi.k7.takeawayEmptyDays} 天 | ${KPI_TARGETS.k7} |`);
  lines.push(`| K8 残缺/噪音 | sections 问题 ${kpi.k8.sectionIssueCount} 条（${kpi.k8.daysWithSectionIssue} 天）；stock_news 噪音 ${kpi.k8.stockNoise}/${kpi.k8.stockTotal}；有噪音 ${kpi.k8.daysWithNoise} 天 | ${KPI_TARGETS.k8} |`);
  lines.push(`| K9 IPO/tech | IPO 分层 ${kpi.k9.ipoLayeredDays}/${kpi.k9.ipoTotalDays} 天；tech 空 tab ${kpi.k9.techEmptyDays}/${kpi.k9.techTotalDays} 天 | ${KPI_TARGETS.k9} |`);
  lines.push("");
  lines.push("## 二、逐日明细");
  lines.push("");
  lines.push("| 日期 | 条数（本地/业务/政策/科技/IPO） | K1 洞察 | K1b 引用 | K2 最大簇（分） | K3 同簇占槽 | K4 policy | K5 同集合/重合 | K6 导语∩重点 | K7 | K8 残缺/噪音 | K9 IPO档/tech |");
  lines.push("|---|---|---|---|---|---|---|---|---|---|---|---|");
  for (const d of perDay) {
    const c = d.counts.byTab;
    const counts = `${c.gz_local ?? 0}/${c.biz_insight ?? 0}/${c.policy_market ?? 0}/${c.tech ?? 0}/${c.ipo ?? 0}（${d.counts.total}）`;
    const top = d.k2.topCluster ? `${d.k2.topCluster.label}（${d.k2.topCluster.score}=${d.k2.topCluster.count}×${d.k2.topCluster.maxImp}）` : "—";
    const dups = d.k3.duplicate ? d.k3.duplicateClusters.map((x) => x.label).join("；") : "—";
    const k7 = d.k7.issues.length ? d.k7.issues.join("；") : "—";
    const k8 = `${d.k8.sectionIssues.length} 条${d.k8.sectionIssues.length ? `（${[...new Set(d.k8.sectionIssues.map((x) => x.kind))].join(",")}）` : ""}；sn ${d.k8.stockNoise}/${d.k8.stockTotal}`;
    const k9 = `[${d.k9.ipoImpLevels.join(",")}]/tech=${d.k9.techCount}`;
    lines.push(
      `| ${d.date} | ${counts} | ${d.k1.insightOut}/${d.k1.insightTotal} | ${d.k1.refOut}/${d.k1.refTotal} | ${top}${d.k2.covered ? " ✓" : " ✗"} | ${dups} | ${d.k4.policyCount}/${d.k4.total} | ${d.k5.sameSet ? "同集合" : "不同"}/${d.k5.overlap} | ${d.k6.ratio}${d.k6.fullCover ? " ✓" : ""} | ${k7} | ${k8} | ${k9} |`,
    );
  }
  lines.push("");
  lines.push("## 三、越界引用明细（K1）");
  lines.push("");
  for (const d of perDay) {
    if (!d.k1.details.length) {
      lines.push(`- **${d.date}**：0 条越界`);
      continue;
    }
    lines.push(`- **${d.date}**（${d.k1.details.length} 条）：`);
    for (const x of d.k1.details) lines.push(`  - [${x.kind}] ${x.title.slice(0, 50)} — ${x.url}`);
  }
  lines.push("");
  lines.push("## 四、导语方面 ↔ 重点命中（K6）");
  lines.push("");
  for (const d of perDay) {
    lines.push(`- **${d.date}**：${d.k6.ratio}`);
    for (const a of d.k6.aspects) {
      lines.push(`  - 方面「${a.text.slice(0, 46)}」 themes=[${a.themes.join(",")}] → ${a.hits.length ? a.hits.map((h) => `#${h.index} ${h.title.slice(0, 28)}`).join(" / ") : "0 命中"}`);
    }
  }
  lines.push("");
  lines.push("## 五、残缺与噪音明细（K8）");
  lines.push("");
  for (const d of perDay) {
    if (!d.k8.sectionIssues.length && !d.k8.stockNoiseItems.length) {
      lines.push(`- **${d.date}**：0`);
      continue;
    }
    lines.push(`- **${d.date}**：sections ${d.k8.sectionIssues.length} 条，stock_news ${d.k8.stockNoise}/${d.k8.stockTotal}`);
    for (const x of d.k8.sectionIssues) lines.push(`  - [sections/${x.kind}] ${x.title}${x.tail ? ` …${x.tail}` : ""}`);
    for (const x of d.k8.stockNoiseItems) lines.push(`  - [stock_news#${x.index}/${x.reason}] ${x.source} — ${x.title}`);
  }
  lines.push("");
  return lines.join("\n");
}

/** 文本摘要（CLI 的简短 stdout 也可直接用 markdown）。 */
export function formatAuditCompact(summary: JudgeAuditSummary): string {
  const k = summary.kpi;
  return [
    `target=${summary.target} dates=${summary.dates.join(",")}`,
    `K1 洞察越界 ${k.k1.insightOut}/${k.k1.insightTotal} (${k.k1.insightRatePct}%) | 全引用越界 ${k.k1.refOut}/${k.k1.refTotal} (${k.k1.refRatePct}%)`,
    `K2 最大簇进重点 ${k.k2.coveredDays}/${k.k2.totalDays} | K3 同簇重复 ${k.k3.duplicateDays}/${k.k3.totalDays}`,
    `K4 policy ${k.k4.policySlots}/${k.k4.totalSlots} | K5 同集合 ${k.k5.sameSetDays}/${k.k5.totalDays} 重合=${k.k5.overlaps.join("/")}`,
    `K6 不一致 ${k.k6.inconsistentDays}/${k.k6.totalDays} 比例=${k.k6.ratios.join("/")}`,
    `K7 core空 ${k.k7.coreEmptyDays}天 问题 ${k.k7.daysWithIssues}天 | K8 sections ${k.k8.sectionIssueCount}条 stock_news ${k.k8.stockNoise}/${k.k8.stockTotal}`,
    `K9 IPO分层 ${k.k9.ipoLayeredDays}/${k.k9.ipoTotalDays} tech空 ${k.k9.techEmptyDays}/${k.k9.techTotalDays}`,
  ].join("\n");
}
