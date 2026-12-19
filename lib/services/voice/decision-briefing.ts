/**
 * 新版「重点经营情报」语音稿（2026-11-30）。
 *
 * 口径（sc 11-30 拍板）：
 *  - **另起一条链路**，不读旧版 exec.spoken_*；只读新版 `report.brief` / `priorities`
 *    / attention / insights / risk / stock_recap，做到「看到的三段式」与「听到的」同源。
 *  - **确定性改写，不新增 LLM**：从三段式字段抽第一分句、压掉模板前缀、加口语过渡。
 *    同一份报告每次生成同样的稿；字段缺失就跳过，不造数。
 *  - **不念导航语**：禁「先看30秒总览 / 接下来用3分钟 / 再看深度信息 / 按页面顺序」。
 *  - 股市只播 fresh 市场；三地都不新鲜则整段不出现。风险与股市缺失时不播。
 *  - 「值得一扫」只念标题（同源选择器 `selectGlanceItems`），排在结尾前作为收尾速览。
 *
 * 本模块纯函数、零副作用；TTS 合成由 pipeline + adapter 负责。
 */
import type { DailyReport, ReportBriefPriority } from "../../contracts/report";
import { formatCnDateShort } from "../market/market-status";
import { selectOpportunities } from "../assemble/opportunity-selection";
import { selectGlanceItems } from "../assemble/glance";
import { MAX_TAKEAWAY } from "../assemble/takeaway";

const CHARS_PER_SEC = 5.2;
const ORDINALS = ["第一件", "第二件", "第三件", "第四件", "第五件"];
/** 并列项枚举（商机多条用「一是…二是…」，与「第一件」的序号体系区分开）。 */
const CN_ORDINALS = ["一", "二", "三", "四", "五"];

export interface DecisionAudioBuild {
  script: string;
  parts: Record<string, string>;
  durationSec: number;
}

/** 去 URL / Markdown / 易碎符号，压缩空白与重复句号。听不清的东西一律不念。 */
function clean(s: string): string {
  return (s ?? "")
    .replace(/https?:\/\/\S+/g, "")
    .replace(/`|\*|#|>|↑|↓/g, "")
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

/** 三段式的「发生了什么」：标题已覆盖的部分不再复读，只取后半句。 */
function whatOf(p: ReportBriefPriority, spokenHead: string): string {
  const raw = clean(p.what ?? "");
  if (!raw) return "";
  const title = clean(spokenHead || p.title || "");
  const clauses = raw.split(/[，。；]/).filter(Boolean);
  const rest = clauses.filter((c) => {
    if (!title) return true;
    if (c === title) return false;
    // 「央行就X发布重要内容」是旧版导语，不是新版事实
    if (/^央行就.{2,20}发布/.test(c)) return false;
    // 与标题同起点的半句（如「国常会稳市部署获券商首席解读」）只是标题的另一种写法
    if (c.length >= 7 && title.length >= 7 && c.slice(0, 7) === title.slice(0, 7)) return false;
    // 标题已讲过的口径调整句（「个人存款计息与服务规则口径发生调整」）
    if (c.length >= 12 && title.length >= 12 && c.slice(0, 12) === title.slice(0, 12)) return false;
    if (c.length >= 8 && (title.includes(c) || c.includes(title))) return false;
    return true;
  });
  const kept = clip(rest.join("，"), 60);
  // 与标题重复的导语被剥掉后只剩半句 → 不念，交给 impact 承接，避免「搬运卡片正文」
  return kept.length >= 36 ? kept : "";
}

/** 影响句：去掉「落到财富管理与AUM：」等卡片模板前缀；只留第一分句。 */
function impactOf(p: ReportBriefPriority): string {
  return clip(
    clean(p.impact ?? "")
      .replace(/^落到[^：:]{0,24}[：:]/, "")
      .replace(/[，。]属外部[^。]*$/, ""),
    62,
  );
}

/** 关注句：去掉「后续」前缀，避免与外层的「后续重点看」重复。 */
function watchOf(p: ReportBriefPriority): string {
  return clip(clean(p.watch ?? "").replace(/^后续/, ""), 40);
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
  opts: { attentionMulti?: boolean } = {},
): DecisionAudioBuild | null {
  const brief = report.brief;
  const priorities = (brief?.priorities ?? []).slice(0, 5);
  const parts: string[] = [];
  const partMap: Record<string, string> = {};
  const date = formatCnDateShort(report.date);
  parts.push(`早上好，这是${date}的重点经营情报。`);

  // —— 核心判断：直接来自 brief；「今日主判断在」改成口播更自然的「今天的主线在」——
  // ⚠️ 用 `||` 而非 `??`：core_judgment 可能是**空串**（AI 没产出），
  //    `??` 只在 null/undefined 时回退，空串会让整段核心判断静默消失
  //    （2026-12-02 实听：稿子第一句直接是「管理层关注」，听众缺了主线）。
  const coreFromBrief = clean(brief?.core_judgment || "");
  const core = (coreFromBrief || clean(report.hero_line || "")).replace(/^今日主判断在/, "今天的主线在");
  if (core) {
    // 30 秒核心（2026-12-03）：核心判断 + 业务落点判断（takeaway 由 WorkBuddy 逐日写，管线只读）
    const takeaway = clean(brief?.core_takeaway || "");
    // hero_line 兜底时常常没有句尾标点 → 先补句号再接 takeaway，避免粘成一句
    const coreClause = clip(core, 96).replace(/[。！？；;]+$/, "") + "。";
    const spokenCore = takeaway ? `${coreClause}${clip(takeaway, MAX_TAKEAWAY)}。` : coreClause;
    parts.push(spokenCore);
    partMap.core_judgment = spokenCore;
  }

  // —— 管理层关注：紧跟核心判断（2026-12-02 sc：**必须**在「三件重点变化」之前）——
  // 🔴 反面教材（12-02 实听）：先播「今天最值得关注的是 A、B、C」，紧接着插「管理层关注…」，
  //    然后才「第一件、第二件、第三件」重新数一遍 —— 序号被板块切断，听众完全对不上。
  //    现在把「三件变化」压成**紧邻经营重点的引导语**（不提前念短标题），序号体系唯一。
  // D6（2026-12-20）：管理层关注多条并列播报（一是/二是…，与页面同源，最多 3 条）；
  //    attentionMulti=false 回退为只念第 1 条（旧行为）。
  const attAll = (report.attention ?? []).filter((a) => (a?.topic ?? "").trim());
  const atts = opts.attentionMulti === false ? attAll.slice(0, 1) : attAll.slice(0, 3);
  if (atts.length === 1) {
    const att = atts[0];
    const sig = clip(att.significance ?? "", 72);
    parts.push(`管理层关注方面，${clip(att.topic, 40)}${sig ? `。${sig}` : ""}。`);
    partMap.management_attention = att.topic;
  } else if (atts.length > 1) {
    const lines = atts.map((att, i) => {
      const sig = clip(att.significance ?? "", 72);
      return `${CN_ORDINALS[i] ?? `其${i + 1}`}是${clip(att.topic, 40)}${sig ? `。${sig}` : ""}`;
    });
    parts.push(`管理层关注方面，${lines.join("；")}。`);
    partMap.management_attention = atts.map((a) => a.topic).join("；");
  }

  // —— 三件重点变化 = 经营重点的第一层：只作引导语，短标题在下面逐条展开时念 ——
  // ⛔ 不再单独串一遍 short 列表：同一批内容念两遍是 12-02「听起来乱」的首要原因。
  const focus = priorities.slice(0, 3).map((p) => clip(p.short || p.title, 34));
  if (focus.length) {
    // 核心判断回退到 hero_line 时，那句本身就是「今天主要看三个方面」的提纲，
    // 再说「下面说今天三件重点变化」会撞车 → 换成「具体来看」承接。
    const lead = coreFromBrief ? `下面说今天${focus.length === 3 ? "三件" : `${focus.length} 件`}重点变化。` : "具体来看。";
    parts.push(lead);
    partMap.key_changes = focus.join("、");
  }

  // —— 经营重点：三段式压缩成「标题 + 影响 + 后续看」；不逐字念卡片 ——
  const priorityTexts: string[] = [];
  for (let i = 0; i < priorities.length; i++) {
    const p = priorities[i];
    const head = clip(p.short || p.title, 42);
    if (!head) continue;
    const segments = [head];
    const what = whatOf(p, head);
    const impact = impactOf(p);
    const watch = watchOf(p);
    if (what) segments.push(clip(what, 54));
    if (impact) segments.push(impact);
    if (watch) segments.push(`后续重点看${watch}`);
    const spoken = segments.join("。") + "。";
    priorityTexts.push(spoken);
    parts.push(`${ORDINALS[i] ?? `第${i + 1}件`}，${spoken}`);
  }
  if (priorityTexts.length) partMap.priorities = priorityTexts.join("");

  // —— 商机线索：只取未进入经营重点的新事件，最多 5 条 ——
  // 🔴 2026-12-03 sc 原则：口播主体必须与页面一致 —— 用共享选择器（单一真源），
  //    ⛔ 不再在此处自建筛选/去重（此前与页面各自实现，导致播了页面看不到的条目）。
  // 2026-12-01 sc：页面把商机/风险移到股市之前，口播必须同序（「顺序对齐」铁律）。
  const insightLines: string[] = [];
  for (const it of selectOpportunities(report)) {
    const topic = clip(it.topic, 26);
    // 2026-12-01 sc：商机加事实由头 —— 先说「发生了什么」再说影响，
    // 让听的人有来龙去脉；basis 缺省时退回旧口径（历史报告兼容）。
    const basis = clip(it.basis ?? "", 40);
    const impact = clip(clean(it.impact ?? ""), 70);
    if (!topic) continue;
    insightLines.push(`${topic}${basis ? `。${basis}` : ""}${impact ? `，${impact}` : ""}`);
  }
  if (insightLines.length) {
    // 2026-12-02 sc：多条商机用「一是/二是」分条念 —— 上一版三条挤在一句里（180+ 字），
    // 听众听不出有几条、也分不清边界。
    const enumerated = insightLines
      .map((line, i) => `${CN_ORDINALS[i] ?? `其${i + 1}`}是${line}`)
      .join("；");
    parts.push(`商机线索方面，${enumerated}。`);
    partMap.insights = insightLines.join("；");
  }

  // —— 风险：同源但只讲事实 + 影响，不念「今天有1个需要警惕」模板句 ——
  // 去重基准 = priorities + 已选商机（原 seen 由商机循环维护，现改用共享选择结果重建）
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
    const duplicated = riskSeen.some((s) => sameEvent(risk.topic, riskUrls, s.title, s.urls));
    if (!duplicated) {
      const evidence = clip(risk.evidence ?? "", 58);
      const impact = clip(risk.impact ?? "", 58);
      parts.push(`风险方面，${clip(risk.topic, 36)}${evidence ? `。${evidence}` : ""}${impact ? `，${impact}` : ""}。`);
      partMap.risk = risk.topic;
    }
  }

  // —— 股市：排在商机/风险之后（2026-12-01 页面同序）；只播 fresh 市场，
  //    三地全 stale 则整段消失 ——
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
    const lines: string[] = [];
    for (const m of freshMarkets) {
      const card = recap[m.key];
      const body = clip(card?.overview || card?.spoken || card?.sectors?.[0] || "", 86);
      if (body) lines.push(`${m.label}${body}`);
    }
    if (lines.length) {
      parts.push(`股市方面，${lines.join("；")}。`);
      partMap.stock_recap = lines.join("；");
    }
  }

  // —— 值得一扫：低一档但新鲜的当日要闻，只念标题（2026-12-20 sc）——
  // 🔴 与页面共用单一真源 `selectGlanceItems`（同一排重集合、同一排序、同一上限），
  //    听众听到的标题 = 页面「值得一扫」里列出的那几条。
  const glanceItems = selectGlanceItems(report);
  if (glanceItems.length) {
    const titles = glanceItems
      .map((it) => clip(it.title_cn || "", 30))
      .filter(Boolean);
    if (titles.length) {
      parts.push(`最后是几条值得一扫的今日要闻：${titles.join("；")}。`);
      partMap.glance = titles.join("；");
    }
  }

  if (parts.length <= 1) return null;
  parts.push("以上是今天的重点经营情报，感谢收听。");
  const script = parts.join("\n");
  return { script, parts: partMap, durationSec: Math.max(1, Math.round(script.length / CHARS_PER_SEC)) };
}
