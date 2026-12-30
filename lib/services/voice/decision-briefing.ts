/**
 * 新版「重点经营情报」语音稿（2026-11-30；2026-12-20 顺序对齐 + 两段式 + IPO 归位）。
 *
 * 口径（sc 11-30 拍板，12-20 修订）：
 *  - **另起一条链路**，不读旧版 exec.spoken_*；只读新版 `report.brief` / `priorities`
 *    / attention / insights / risk / stock_recap，做到「看到的三段式」与「听到的」同源。
 *  - **顺序 = 页面顺序**（2026-12-20 sc：「先想好优先级，再调整一致」）：
 *    核心判断 → 今日经营重点 → 管理层关注 → 风险预警 → 商机洞察 → 值得一扫 → 股市行情 → IPO 线索。
 *  - **确定性改写，不新增 LLM**：从两段式字段抽第一分句、压掉模板前缀、加口语过渡。
 *    同一份报告每次生成同样的稿；字段缺失就跳过，不造数。
 *  - **不念导航语**：禁「先看30秒总览 / 接下来用3分钟 / 再看深度信息 / 按页面顺序」。
 *  - 管理的重点专题命中不念「S级 / 重点专题」等系统分级标签，只以「{专题名}方面」带出。
 *  - 股市只播 fresh 市场；三地都不新鲜则整段不出现。风险缺失时不播。
 *  - 「值得一扫」只念标题（同源选择器 `selectGlanceItems`）。
 *  - IPO 只属于 IPO 板块：只念 `isIpoDisplayFocus` 且落在 2 天口播窗（`IPO_VOICE_WINDOW_DAYS`）
 *    的线索；7 天留档只展示不播（`buildGdIpoSpoken` 自带窗口与跨天去重）。
 *
 * 本模块纯函数、零副作用；TTS 合成由 pipeline + adapter 负责。
 */
import type { DailyReport, ReportAttention, ReportBriefPriority } from "../../contracts/report";
import { formatCnDateShort } from "../market/market-status";
import { selectOpportunities } from "../assemble/opportunity-selection";
import { selectGlanceItems } from "../assemble/glance";
import { stripSystemGradeLabels } from "../assemble/attention";
import { ipoSectionUrls } from "../assemble/ipo-isolation";
import { carryRelativeDay } from "../select/insight-stock";
import { MAX_TAKEAWAY } from "../assemble/takeaway";
import { JUDGE_CORE_MAX_CHARS } from "../assemble/judge-lint";
import { stripSelfOrgRefs } from "../assemble/self-ref";
import { buildGdIpoSpoken, isIpoDisplayFocus } from "../classify/gd-ipo-spoken";

const CHARS_PER_SEC = 5.2;
const ORDINALS = ["第一件", "第二件", "第三件", "第四件", "第五件"];
/** 并列项枚举（商机多条用「一是…二是…」，与「第一件」的序号体系区分开）。 */
const CN_ORDINALS = ["一", "二", "三", "四", "五"];

export interface DecisionAudioBuild {
  script: string;
  parts: Record<string, string>;
  durationSec: number;
}

export interface DecisionBriefingOptions {
  /** 管理层关注多条并列（D6）；false 回退只念第 1 条。 */
  attentionMulti?: boolean;
  /** IPO 口播跨天去重（来自事件记忆，组合根注入）；不传则不做跨天去重。 */
  ipo?: { skipCompanies?: Set<string> };
}

/** 去 URL / Markdown / 易碎符号，压缩空白与重复句号。听不清的东西一律不念。 */
function stripTrailingPeriod(s: string): string {
  return s.replace(/[。.!！？?；;、,，]+$/g, "").trim();
}

function clean(s: string): string {
  return (s ?? "")
    .replace(/https?:\/\/\S+/g, "")
    .replace(/`|\*|#|>|↑|↓/g, "")
    // 2026-12-29：全角/半角竖线会被 TTS 误读成「数线」，统一换成逗号
    .replace(/[｜|]/g, "，")
    .replace(/\s+/g, "")
    .replace(/[。．.]{2,}/g, "。")
    .replace(/[，,]{2,}/g, "，")
    .replace(/^[，。、：:；;]+|[，。、：:；;]+$/g, "")
    .trim();
}

/** 取前 n 字，并在句界处收口；不硬切半句（口径与旧版 truncateAtSentence 一致）。 */
function clip(s: string, n: number): string {
  const t = clean(s);
  if (t.length <= n) return t;
  const cut = t.slice(0, n);
  const boundary = Math.max(cut.lastIndexOf("，"), cut.lastIndexOf("。"), cut.lastIndexOf("；"));
  return (boundary >= Math.floor(n * 0.55) ? cut.slice(0, boundary) : cut).replace(/[，。；]$/, "");
}

/** 经营应对建议：新数据 impact 已是合并后的两段式；旧归档仍带 watch 时合并为一句（与页面同口径）。 */
function adviceOf(p: ReportBriefPriority): string {
  // 2026-12-20 sc：建议里不带「广州分行 / 广州分行零售条线」等自指称谓（省口播字数，直接念动作）
  const impact = stripSelfOrgRefs(clean(p.impact ?? ""));
  const legacyWatch = clean(p.watch ?? "").replace(/^后续/, "接下来");
  const merged =
    impact && legacyWatch
      ? `${impact.replace(/[。；;]+$/, "")}；${legacyWatch}`
      : impact || (legacyWatch ? `接下来${legacyWatch}` : "");
  return clip(
    merged
      .replace(/^落到[^：:]{0,24}[：:]/, "")
      .replace(/[，。]属外部[^。]*$/, ""),
    96,
  );
}

/**
 * 发生了什么：直接取 what（两段式的事实段）；缺省退回 short/title。
 * 2026-12-29：确定性剥离句尾「同簇材料…」——它是给判断层的内部事实参考，
 * 曾被 LLM 写进 what 并念成「同促材料」，车上听众无法理解，且会把同簇旧闻重复播一遍。
 */
function whatOf(p: ReportBriefPriority): string {
  const raw = p.what || p.short || p.title || "";
  const main = raw.replace(/[，,；;。]?\s*同簇材料[^。]*。?$/g, "");
  return clip(stripSelfOrgRefs(main), 90);
}

/**
 * 判断 overview 是否只是「指数名 + 点位 + 涨跌幅」的指标罗列（锚定行情通道合成）。
 * 页面上指标一眼可见；口播不该把三四个指数的点位逐个念一遍，应改说方向总结 + 特殊板块。
 */
export function isIndicatorOnlyOverview(overview: string): boolean {
  const s = clean(overview).replace(/[。.]$/, "");
  if (!s) return false;
  const clauses = s.split(/[；;]/).map((x) => x.trim()).filter(Boolean);
  if (clauses.length < 2) return false;
  return clauses.every(
    (c) =>
      /^[^，,。；;]{2,14}(?:收报|报收|收于|收在)?\s*[\d,]+(?:\.\d+)?\s*点?\s*[（(]\s*[+-]?\d+(?:\.\d+)?\s*%\s*[）)]$/.test(c) ||
      /^[^，,。；;]{2,14}(?:涨|跌)\s*\d+(?:\.\d+)?\s*%$/.test(c),
  );
}

function parsePct(v: unknown): number | null {
  const m = String(v ?? "").match(/([+-]?\d+(?:\.\d+)?)\s*%/);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) ? n : null;
}

/**
 * 指标罗列 → 口播总结（2026-12-30 sc）：不念指数明细，改「方向总结 + 当日特殊板块」，
 * 例如「A股三大指数小幅收涨，网络安全概念掀涨停潮」「港股主要指数小幅收涨，光通信板块强势」。
 * 方位/幅度来自 indices（与页面同源），特殊内容取 sectors；无指数数据返回空串由旧路径兜底。
 */
export function summarizeIndexMove(
  card: { overview?: string; indices?: Array<{ changePct?: string }>; sectors?: string[] } | undefined,
  label: string,
): string {
  let pcts = (card?.indices ?? []).map((i) => parsePct(i.changePct)).filter((n): n is number => n !== null);
  if (!pcts.length && card?.overview) {
    // 兼容只有 overview、没有 indices 的旧卡（如历史归档）：直接从指标句里取百分比
    pcts = [...card.overview.matchAll(/[+-]?\d+(?:\.\d+)?\s*%/g)]
      .map((m) => Number(m[0].replace(/[^0-9.+-]/g, "")))
      .filter((n) => Number.isFinite(n));
  }
  if (!pcts.length) return "";
  const up = pcts.filter((p) => p > 0).length;
  const down = pcts.filter((p) => p < 0).length;
  const maxAbs = Math.max(...pcts.map(Math.abs));
  let dir: string;
  if (up === 0 && down === 0) dir = "基本收平";
  else if (up > 0 && down === 0) dir = maxAbs <= 0.8 ? "小幅收涨" : "收涨";
  else if (down > 0 && up === 0) dir = maxAbs <= 0.8 ? "小幅收跌" : "收跌";
  else dir = "涨跌互现";
  // 调用方会在行首拼「A股/港股/美股」，这里只给主体，避免念成「A股A股三大指数」
  const subject = label === "A股" ? "三大指数" : "主要指数";
  const parts = [`${subject}${dir}`];
  for (const raw of (card?.sectors ?? []).map((x) => clean(x)).filter(Boolean).slice(0, 2)) {
    parts.push(stripTrailingPeriod(raw));
  }
  return `${parts.join("，")}。`;
}

/** 股市段口语化（2026-12-29）：去指数单位「点」与括号正负号，改「跌/涨x%」，杜绝「点 负百分之」。 */
function spokenStockBody(body: string): string {
  return clean(body)
    .replace(
      /(\d+(?:\.\d+)?)点\s*[（(]\s*([+-])(\d+(?:\.\d+)?)%\s*[）)]/g,
      (_, v: string, sign: string, pct: string) => `${v}，${sign === "-" ? "跌" : "涨"}${pct}%`,
    )
    .replace(
      /[（(]\s*([+-])(\d+(?:\.\d+)?)%\s*[）)]/g,
      (_, sign: string, pct: string) => `，${sign === "-" ? "跌" : "涨"}${pct}%`,
    );
}

/** 管理关注口播行（2026-12-20）：去掉系统分级标签；命中重点专题只以「{专题名}方面」带出。 */
function attentionLine(att: ReportAttention): string {
  let topic = stripSelfOrgRefs(stripSystemGradeLabels(clean(att.topic ?? "")));
  const focusNames = [...new Set((att.promoted_focus ?? []).filter(Boolean))];
  let lead = "";
  if (focusNames.length) {
    lead = `${focusNames.join("、")}方面`;
    // topic 若本身以专题名开头，避免「小微普惠方面，小微普惠……」；连同其后「方面：」一起剥掉，
    // 避免出现「小微普惠方面，方面：……」（2026-12-20 实测）
    for (const n of focusNames) {
      if (topic.startsWith(n)) {
        topic = topic.slice(n.length).replace(/^(?:方面)?[：:，,、\s]+/, "");
        break;
      }
    }
  }
  topic = clip(topic, 40);
  const sig = clip(stripSelfOrgRefs(stripSystemGradeLabels(clean(att.significance ?? ""))), 72);
  const head = lead ? `${lead}${topic ? `，${topic}` : ""}` : topic;
  return `${head}${sig ? `。${sig}` : ""}`;
}

function flat(s: string): string {
  return clean(s).toLowerCase().replace(/[^\p{L}\p{N}%]+/gu, "");
}

function sameEvent(title: string, urls: string[], other: string, otherUrls: string[]): boolean {
  if (urls.some((u) => u && otherUrls.includes(u))) return true;
  const a = flat(title);
  const b = flat(other);
  if (a.length < 6 || b.length < 6) return false;
  return a === b || a.includes(b) || b.includes(a);
}

/**
 * 生成新版语音稿。没有可用内容时返回 null（调用方据此不出播放器）。
 */
export function assembleDecisionBriefingScript(
  report: DailyReport,
  opts: DecisionBriefingOptions = {},
): DecisionAudioBuild | null {
  const brief = report.brief;
  // IPO 只属于 IPO 板块（2026-12-20）：归档 brief/attention/risk 若残留 IPO 条目（如 12-15
  // 注册生效的龙行天下被选进 12-20 经营重点），口播与页面一样按 sections.ipo URL 集剔除。
  const ipoUrls = ipoSectionUrls(report);
  const isIpoHit = (urls: Array<string | undefined>) => urls.some((u) => Boolean(u && ipoUrls.has(u)));
  const priorities = (brief?.priorities ?? [])
    .filter((p) => !isIpoHit([p.url]))
    .slice(0, 5);
  const parts: string[] = [];
  const partMap: Record<string, string> = {};
  const date = formatCnDateShort(report.date);
  parts.push(`早上好，这是${date}的重点经营情报。`);

  // —— ① 核心判断：直接来自 brief；「今日主判断在」改成口播更自然的「今天的主线在」——
  // ⚠️ 用 `||` 而非 `??`：core_judgment 可能是**空串**（AI 没产出），
  //    `??` 只在 null/undefined 时回退，空串会让整段核心判断静默消失。
  const coreFromBrief = clean(brief?.core_judgment || "");
  const core = (coreFromBrief || clean(report.hero_line || "")).replace(/^今日主判断在/, "今天的主线在");
  if (core) {
    // 30 秒核心（2026-12-03）：核心判断 + 业务落点判断（takeaway 由 WorkBuddy 逐日写，管线只读）
    const takeaway = clean(brief?.core_takeaway || "");
    // 2026-12-20 修复：核心判断上限已放宽到 JUDGE_CORE_MAX_CHARS=120（判断层契约），
    // 口播仍按旧 96 字截 → 12-20 实测 119 字的判断被腰斩在「同时，」并粘上 takeaway
    // （念成「…更趋稳健。同时。区域信用排查…」）。与契约同口径，不再提前截断。
    // 历史/超限长文截断后若停在悬空连词（同时/此外/但…）上，去掉该半句，避免念出残句。
    const coreClipped = clip(core, JUDGE_CORE_MAX_CHARS).replace(
      /[，,、；;。]\s*(?:同时|此外|另外|以及|并且|而且|但是|然而|不过|因此|所以|其中|进而|从而|但|而|且|并|或)$/,
      "",
    );
    // hero_line 兜底时常常没有句尾标点 → 先补句号再接 takeaway，避免粘成一句
    const coreClause = coreClipped.replace(/[。！？；;]+$/, "") + "。";
    const spokenCore = takeaway ? `${coreClause}${clip(takeaway, MAX_TAKEAWAY)}。` : coreClause;
    parts.push(spokenCore);
    partMap.core_judgment = spokenCore;
  }

  // —— ② 今日经营重点：页面顺序第一（核心之后）——
  // 两段式（2026-12-20）：发生了什么（what）+ 经营应对建议（impact 合并原影响/关注点）；
  // 不再单独念 short 摘要（避免与 what 重复），序号只在这里出现一次。
  const priorityTexts: string[] = [];
  for (let i = 0; i < priorities.length; i++) {
    const p = priorities[i];
    const what = whatOf(p);
    const advice = adviceOf(p);
    if (!what && !advice) continue;
    const segments = [what, advice].filter(Boolean);
    const spoken = segments.join("。") + "。";
    priorityTexts.push(spoken);
    parts.push(`${ORDINALS[i] ?? `第${i + 1}件`}，${spoken}`);
  }
  if (priorityTexts.length) {
    const n = priorityTexts.length;
    // 引导语紧邻「第一件」，中间不插其他板块（序号体系唯一）
    parts.splice(parts.length - priorityTexts.length, 0, `下面说今天的${n}件经营重点。`);
    partMap.priorities = priorityTexts.join("");
  }

  // —— ③ 管理层关注：紧跟经营重点之后（与页面顺序一致）——
  // D6：多条并列播报（一是/二是…，与页面同源，最多 3 条）；attentionMulti=false 回退只念第 1 条。
  const attAll = (report.attention ?? []).filter(
    (a) => (a?.topic ?? "").trim() && !isIpoHit(a.source_urls ?? []),
  );
  const atts = opts.attentionMulti === false ? attAll.slice(0, 1) : attAll.slice(0, 3);
  if (atts.length === 1) {
    parts.push(`管理层关注方面，${attentionLine(atts[0])}。`);
    partMap.management_attention = atts[0].topic;
  } else if (atts.length > 1) {
    const lines = atts.map((att, i) => `${CN_ORDINALS[i] ?? `其${i + 1}`}是${attentionLine(att)}`);
    parts.push(`管理层关注方面，${lines.join("；")}。`);
    partMap.management_attention = atts.map((a) => a.topic).join("；");
  }

  // —— ④ 风险预警：页面在经营重点/管理关注之后、商机之前 ——
  // 同源但只讲事实 + 影响，不念「今天有1个需要警惕」模板句
  const riskSeen = [
    ...priorities.map((p) => ({ title: p.title, urls: p.url ? [p.url] : [] })),
    ...selectOpportunities(report).map((it) => ({
      title: it.topic,
      urls: (it.sources ?? []).map((s) => s?.url ?? "").filter(Boolean),
    })),
  ];
  const risk = report.risk;
  if (risk?.topic) {
    const riskUrls = [risk.url ?? "", ...(risk.sources ?? []).map((s) => s?.url ?? "")].filter(Boolean);
    const duplicated =
      isIpoHit(riskUrls) || riskSeen.some((s) => sameEvent(risk.topic, riskUrls, s.title, s.urls));
    if (!duplicated) {
      const evidence = clip(risk.evidence ?? "", 58);
      const impact = clip(risk.impact ?? "", 58);
      parts.push(`风险方面，${clip(risk.topic, 36)}${evidence ? `。${evidence}` : ""}${impact ? `，${impact}` : ""}。`);
      partMap.risk = risk.topic;
    }
  }

  // —— ⑤ 商机洞察：与页面商机同源（单一选择器）——
  // 2026-12-29 方案 A′：与经营重点同事件的洞察已由选择器剔除（不重事），
  // 此处每条都念完整「主题 + 事实由头 + 影响」，无需再按同簇省略 basis。
  const insightLines: string[] = [];
  const carryLines: string[] = [];
  for (const it of selectOpportunities(report)) {
    const topic = clip(it.topic, 26);
    const basis = clip(it.basis ?? "", 40);
    const impact = clip(clean(it.impact ?? ""), 70);
    if (!topic) continue;
    const line = `${topic}${basis ? `。${basis}` : ""}${impact ? `，${impact}` : ""}`;
    if (it.carried_from) {
      // 库存遗珠补位（2026-12-20）：用真实相对日单独成句，排在全部新鲜线索之后
      const rel = carryRelativeDay(it.carried_from, report.date) || "此前";
      carryLines.push(`另外补一条${rel}的存量高分线索：${line}`);
    } else {
      insightLines.push(line);
    }
  }
  if (insightLines.length) {
    const enumerated = insightLines
      .map((line, i) => `${CN_ORDINALS[i] ?? `其${i + 1}`}是${line}`)
      .join("；");
    parts.push(`商机线索方面，${enumerated}。`);
    partMap.insights = [...insightLines, ...carryLines].join("；");
  }
  if (carryLines.length) {
    if (insightLines.length) {
      for (const l of carryLines) parts.push(`${l}。`);
    } else {
      const enumerated = carryLines.map((l) => l.replace(/^另外/, "")).join("；");
      parts.push(`商机线索方面，${enumerated}。`);
      partMap.insights = carryLines.join("；");
    }
  }

  // —— ⑥ 值得一扫：页面在商机之后、股市之前；只念标题，与页面共用单一选择器 ——
  // 2026-12-29：① 主副标题以「｜」分隔时只念主标题（竖线曾被 TTS 读成「数线」）；
  // ② 标题级去重：与经营重点/商机同主题的条目不念第二遍（URL 去重由选择器负责，此处补标题维度）。
  const spokenHeads = [
    ...priorities.map((p) => p.title),
    ...selectOpportunities(report).map((it) => it.topic),
  ];
  const glanceItems = selectGlanceItems(report).filter(
    (it) => !spokenHeads.some((h) => sameEvent(it.title_cn, [it.url], h, [])),
  );
  if (glanceItems.length) {
    const titles = glanceItems
      .map((it) => clip((it.title_cn || "").split(/[｜|]/)[0], 30))
      .filter(Boolean);
    if (titles.length) {
      parts.push(`简讯速览方面，${titles.join("；")}。`);
      partMap.glance = titles.join("；");
    }
  }

  // —— ⑦ 股市行情：只播 fresh 市场；三地全 stale 则整段消失（页面在值得一扫之后）——
  const recap = report.stock_recap;
  const ms = recap?.marketStatus;
  const marketDefs: Array<{ key: "aShare" | "hk" | "us"; label: string }> = [
    { key: "aShare", label: "A股" },
    { key: "hk", label: "港股" },
    { key: "us", label: "美股" },
  ];
  const freshMarkets = marketDefs.filter((m) =>
    !ms?.markets ? true : !!ms.markets[m.key]?.fresh,
  );
  if (recap && freshMarkets.length) {
    // 2026-12-29：带上真实收盘日期（与 marketStatus.spokenNote 同源），避免听众误当今日收盘；
    // 括号正负号交 spokenStockBody 口语化，长点位数字交 TTS 边界 spokenNumbers 转中文读法。
    const dates = freshMarkets
      .map((m) => ms?.markets?.[m.key]?.dataDate)
      .filter((d): d is string => Boolean(d));
    const sameDate = dates.length > 0 && dates.every((d) => d === dates[0]);
    const lead = sameDate ? `${formatCnDateShort(dates[0]!)}收盘，` : "";
    const lines: string[] = [];
    for (const m of freshMarkets) {
      const card = recap[m.key];
      const overview = clean(card?.overview || "");
      let body = "";
      // 2026-12-30 sc：锚定行情合成的纯指标 overview（A股/港股常见）不再逐个念指数点位，
      // 改成方向总结 + 特殊板块；LLM 总结型 overview（如美股）保持原样。
      if (isIndicatorOnlyOverview(overview)) {
        const summary = summarizeIndexMove(card, m.label);
        if (summary) body = spokenStockBody(clip(summary, 86));
      }
      if (!body) {
        body = spokenStockBody(clip(overview || card?.spoken || card?.sectors?.[0] || "", 86));
      }
      if (!body) continue;
      const d = ms?.markets?.[m.key]?.dataDate;
      const perMarketDate = !sameDate && d ? `${formatCnDateShort(d)}收盘，` : "";
      lines.push(`${perMarketDate}${m.label}${body}`);
    }
    if (lines.length) {
      parts.push(`股市方面，${lead}${lines.join("；")}。`);
      partMap.stock_recap = lines.join("；");
    }
  }

  // —— ⑧ IPO 线索：只属于 IPO 板块，只在 2 天口播窗内播（页面展示保留 7 天）——
  // 白名单与页面一致（isIpoDisplayFocus）；跨天去重走 skipCompanies；无窗口内线索整段不播。
  const ipoItems = (report.sections?.ipo ?? []).filter(isIpoDisplayFocus);
  const ipoSpoken = buildGdIpoSpoken(ipoItems, {
    skipCompanies: opts.ipo?.skipCompanies,
    today: report.date,
  });
  if (ipoSpoken) {
    parts.push(`IPO线索方面，近两日有IPO动态的广东企业：${ipoSpoken}。`);
    partMap.ipo = ipoSpoken;
  }

  if (parts.length <= 1) return null;
  parts.push("以上是今天的重点经营情报，感谢收听。");
  const script = parts.join("\n");
  return { script, parts: partMap, durationSec: Math.max(1, Math.round(script.length / CHARS_PER_SEC)) };
}
