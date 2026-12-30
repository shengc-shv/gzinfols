/**
 * 企业微信消息推送 — 简报外发渠道（自 gzinfo lib/notify/wecom.ts 移植，2026-09-15）。
 *
 * ⚠️ 单一通道（2026-09-17 定案）：仅保留**群机器人 Webhook**。
 *    自建应用 message/send 与公众号已**永久移除**（用户确认不再使用）。
 *    群机器人自带 key 鉴权，不受「企业可信 IP」白名单限制，从 CI 直接 POST 即可。
 *
 * 架构定位：本文件在 **adapters 层**（唯一副作用出口）；只依赖全局 fetch，
 * 由 scripts/notify-daily.ts 编排调用。
 *
 * 设计约束：
 *   - 发送失败不中断整体（try/catch 收集 failed）
 *   - 任何阶段失败都返回 { ok:false, error }，不抛异常 → 调用方决定是否阻断
 *   - fetch 可注入（fetchImpl），测试零 mock 全局
 */

import { QUOTE_FETCH_FAILED_REASON } from "../../contracts/market";
import { stripHeroPrefix } from "../../utils/hero-text";

export interface WecomNotifyResult {
  ok: boolean;
  targets: number;
  sent: number;
  failed: { userid: string; reason: string }[];
  /** 整体失败原因（token/发送失败等），逐条失败则只进 failed */
  error?: string;
}

const WEEKDAY_CN = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];

/**
 * 广东IPO 摘要行（可选）：把当日「广东IPO」精简行（store.json 的
 * executive.guangdong_ipo.push_line）压缩成一行随推送发出——否则领导必须点开简报
 * 才知道当天有没有可跟进的 IPO 商机。
 *
 * 2026-11-10 sc：该字段由组合根在 voice 拼装后写回，企业集与音频/横滑卡同源，
 * 但已去掉「今天的」/工商全称/「XX行业」等口播体裁（sc：要精简）。
 * 此前读 exec LLM 稿，会另挑一拨企业。空串 → 整行消失。
 */
function ipoLineOf(ipoLine?: string): string {
  const t = (ipoLine || "").replace(/\s+/g, " ").trim();
  if (!t) return "";
  return `🏦 广东IPO｜${t.length > 80 ? `${t.slice(0, 80)}…` : t}`;
}

/**
 * 红筹简讯行（2026-12-01 sc 五段口径新增；2026-12-02 收紧为「只发真更新」）。
 *
 * 🔴 口径红线（sc 2026-12-02）：**没有更新信息的都不用通知出来**。
 *    页面台账入口「无动向也显示在册 M 家」是**留档查询**逻辑，⛔ 不得搬到推送——
 *    12-02 实况：entries=0 / 快照还是昨天的，却推了「无新动向 · 在册 39 家」，
 *    拿存量冒充今日增量。
 *
 * 判定「有更新」= 以下任一（全部按北京时间当天）：
 *   1. entries 中有 `isNew=true` 或 `changedAt` 是当天；
 *   2. gdAdjacent 中有 `submitDate` 是当天递表。
 * ⛔ `ledgerCount`（在册）、`lastChangedAt`（历史变更）、`capturedAt`（当天跑过抓取）
 *   都**不**触发推送，也**不**输出「今日无新增」这类空提示——
 *   sc 2026-12-03：没信息就整段拿掉，不用告诉用户今天没有。
 * 其余情况返回空串 → 整段消失。
 */
export function redchipBriefOf(
  panel?: {
    entries?: Array<{
      nameCn?: string;
      nameEn?: string;
      label?: string;
      isNew?: boolean;
      changedAt?: string;
    }>;
    gdAdjacent?: Array<{ nameCn?: string; nameEn?: string; submitDate?: string }>;
    capturedAt?: string;
    today?: string;
  } | null,
): string {
  if (!panel) return "";
  // today 由调用方注入（报告日，北京时间）；缺省不猜系统日期（R1/R6），
  // 退化用 capturedAt 的日期作为锚 —— 这样「快照是昨天的」天然判为无更新。
  const day = panel.today?.slice(0, 10) || (panel.capturedAt ? panel.capturedAt.slice(0, 10) : "");
  if (!day) return "";
  const entries = Array.isArray(panel.entries) ? panel.entries : [];
  const adj = Array.isArray(panel.gdAdjacent) ? panel.gdAdjacent : [];

  const freshEntries = entries.filter(
    (e) => e.isNew === true || (e.changedAt ? e.changedAt.slice(0, 10) === day : false),
  );
  const freshAdj = adj.filter((a) => a.submitDate?.slice(0, 10) === day);
  if (!freshEntries.length && !freshAdj.length) return "";

  const parts: string[] = [];
  if (freshEntries.length) {
    const names = freshEntries
      .slice(0, 2)
      .map((e) => (e.nameCn || e.nameEn || "").replace(/\s+/g, " ").trim())
      .filter(Boolean)
      .map((n) => (n.length > 14 ? `${n.slice(0, 14)}…` : n));
    parts.push(`今日动向 ${freshEntries.length} 家${names.length ? `（${names.join("、")}${freshEntries.length > names.length ? "等" : ""}）` : ""}`);
  }
  if (freshAdj.length) {
    const names = freshAdj
      .slice(0, 2)
      .map((a) => (a.nameCn || a.nameEn || "").replace(/\s+/g, " ").trim())
      .filter(Boolean);
    parts.push(`今日新增广东相关申请 ${freshAdj.length} 家（非红筹）${names.length ? `：${names.join("、")}` : ""}`);
  }
  return `🚩 红筹简讯｜${parts.join(" · ")}`;
}

/** 风险一句话上限（2026-10-20 sc：要「谁 + 什么事情 + 影响什么」，30 字装不下）。 */
export const RISK_BRIEF_MAX = 90;

/** 影响段的「落点」：取最后一个逗号/分号之后的分句（通常是「分行…面临…」那一句）。 */
function impactTailOf(impact: string): string {
  const t = (impact || "").replace(/\s+/g, " ").trim().replace(/[。；;]\s*$/, "");
  if (!t) return "";
  const parts = t
    .split(/[，,；;]/)
    .map((s) => s.trim())
    .filter(Boolean);
  return parts.length ? parts[parts.length - 1] : t;
}

/** 超长时优先在标点处断开（避免半句话），标点太靠前才硬切。 */
function clampClause(s: string, max: number): string {
  if (s.length <= max) return s;
  const cut = s.slice(0, max);
  const p = Math.max(cut.lastIndexOf("，"), cut.lastIndexOf("；"), cut.lastIndexOf("。"));
  return `${p >= max * 0.5 ? cut.slice(0, p) : cut}…`;
}

/**
 * 风险提示的「一句话」（2026-10-20 sc 反馈：只给 topic 太简洁）。
 *
 * 口径：**谁 + 什么事情 + 影响什么**，一句读完即可判断要不要点进去。
 * 取材：`evidence`（LLM 产的「事件本身」，自带主体与事件）+ `impact` 的落点分句（影响面）。
 *   实测 10-20：金融监管总局局长丁向群表示将研究完善差异化考核评价体系，考核导向存在调整可能；
 *              分行指标分解与资源配置面临重估
 *
 * ⛔ 不要再退回「只取 topic」——15 字的主题读不出主体与影响，行长无从判断这件事跟自己什么关系。
 * `topic` 仅作为老数据（缺 evidence/impact）的兜底。
 */
export function riskBriefOf(
  risk?: { topic?: string; evidence?: string; impact?: string } | null,
): string {
  if (!risk) return "";
  const ev = (risk.evidence || "").replace(/\s+/g, " ").trim().replace(/[。；;]\s*$/, "");
  const tail = impactTailOf(risk.impact || "");
  const tp = (risk.topic || "").replace(/\s+/g, " ").trim();
  if (ev && tail) return clampClause(`${ev}；${tail}`, RISK_BRIEF_MAX);
  if (ev) return clampClause(ev, RISK_BRIEF_MAX);
  if (tail) return clampClause(`${tp ? `${tp}；` : ""}${tail}`, RISK_BRIEF_MAX);
  return tp;
}

/**
 * 风险预警行（可选）。入参已是 `riskBriefOf` 算好的**一句话**（谁/什么事/影响什么）。
 *
 * 为什么不再在这里截 30 字：截断发生在「一句话」之后会把影响面砍掉，等于回到只报主题。
 * 真正的长度控制由 `riskBriefOf` 在**分句边界**完成。风险为空 → 整行不出现。
 */
export function riskLineOf(riskBrief?: string, max = RISK_BRIEF_MAX): string {
  const t = (riskBrief || "").replace(/\s+/g, " ").trim();
  if (!t) return "";
  return `🚨 风险提示｜${clampClause(t, max)}`;
}

/** 指数名简写（推送里每个字都值钱，统一用市场俗称）。 */
const INDEX_SHORT: Record<string, string> = {
  上证指数: "上证",
  深证成指: "深成",
  创业板指: "创业板",
  恒生指数: "恒指",
  恒生科技: "恒生科技",
  道琼斯: "道指",
  纳斯达克: "纳指",
  标普500: "标普",
};

/** 三市场固定顺序（与页面「股市复盘」栏一致：A股 → 港股 → 美股）。 */
const MARKET_SLOTS: Array<{ key: string; label: string }> = [
  { key: "aShare", label: "A股" },
  { key: "hk", label: "港股" },
  { key: "us", label: "美股" },
];

/** 推送载体（决定涨跌怎么表达色）。 */
export type WecomStyle = "text" | "markdown";

/**
 * 涨跌 token（2026-10-08 sc 口径：**三角形不着色、数字带颜色**）。
 *
 * 载体差异（硬约束，不是选择）：
 *   - **text 消息不支持任何富文本**（只有 content + mentioned_list）→ 数字**无法真着色**；
 *     唯一可行解是用**彩色 emoji 圆点**给数字做颜色标记（emoji 自带颜色，text 也能显示）；
 *   - **markdown 消息**支持 `<font color>`，但企业微信**只认三个值**：
 *     `info`（绿）/ `warning`（橙红）/ `comment`（灰）—— 正好用于「红涨绿跌」。
 *
 * @param style markdown → 三角保持默认色、数字包 `<font>`；text → `🔴/🟢` 圆点 + 三角 + 数字。
 */
function arrowToken(changePct: string | undefined, style: WecomStyle): string {
  const s = (changePct ?? "").trim();
  if (!s) return "";
  const up = !s.startsWith("-");
  const pct = s.startsWith("-") || s.startsWith("+") ? s.slice(1) : s;
  const tri = up ? "▲" : "▼";
  if (style === "markdown") {
    // 三角**不着色**；颜色落在数字上（涨 = 红 warning、跌 = 绿 info）
    return `${tri}<font color="${up ? "warning" : "info"}">${pct}</font>`;
  }
  // text：三角同样不着色；用彩色圆点为数字标色（🔴 涨 / 🟢 跌）
  return `${up ? "🔴" : "🟢"}${tri}${pct}`;
}

/**
 * 股市通报行（可选，2026-10-07 sc 口径）：**每个市场一行**，只给涨跌。
 *
 * 状态（口径来自数据本身，不自己造判据；2026-12-28 sc：未开市隐藏展示）：
 *   - `marketStatus.markets[key].reason === "因网络异常未获取成功"`（取数故障）→ 同文案；
 *   - `marketStatus.markets[key].fresh === false`（假期/无隔夜行情）→ **不输出该行**；
 *   - 有 `indices` → 拼结构化涨跌（最多 3 个指数，用 ▲/▼）；
 *   - 只有 `overview` → 用它（截 50 字）；都没有 → 「暂无数据」（仅无 marketStatus 的老数据）。
 *
 * 整个 `stock_recap` 缺失 → 返回空数组（整块不出现）。
 * 入参放宽为 `unknown`（调用方从 store.json 读，天然是 unknown）→ 内部窄化。
 */
export function marketLinesOf(stockRecap?: unknown, style: WecomStyle = "text"): string[] {
  if (!stockRecap || typeof stockRecap !== "object") return [];
  const sr = stockRecap as Record<string, unknown>;
  const status = (sr.marketStatus ?? {}) as {
    markets?: Record<string, { fresh?: boolean; dataDate?: string; reason?: string }>;
  };
  const out: string[] = [];
  for (const { key, label } of MARKET_SLOTS) {
    const m = sr[key] as
      | { indices?: Array<{ name?: string; changePct?: string }>; overview?: string }
      | undefined;
    const st = status.markets?.[key];
    const prefix = `📈 ${label}｜`;
    // ① 取数故障（2026-12-25）：必须显示网络异常，不得误报「未开市」
    if (st?.reason === QUOTE_FETCH_FAILED_REASON) {
      out.push(`${prefix}${QUOTE_FETCH_FAILED_REASON}`);
      continue;
    }
    // ② 未开市 / 无隔夜行情 → 隐藏该市场行（2026-12-28 sc：没开市不展示）
    if (st && st.fresh === false) continue;
    // ③ 结构化涨跌（三角不着色，颜色落在数字上；由 arrowToken 按载体实现）
    const idx = (m?.indices ?? []).filter((i) => i && (i.name || i.changePct)).slice(0, 3);
    if (idx.length > 0) {
      out.push(
        prefix +
          idx
            .map((i) => `${INDEX_SHORT[i.name ?? ""] ?? i.name ?? ""} ${arrowToken(i.changePct, style)}`.trim())
            .join(" · "),
      );
      continue;
    }
    // ④ 退到 overview（已有成文一句）
    const ov = (m?.overview ?? "").replace(/\s+/g, " ").trim();
    if (ov) {
      out.push(`${prefix}${ov.length > 50 ? `${ov.slice(0, 50)}…` : ov}`);
      continue;
    }
    // ⑤ 该市场完全没有数据（数据源缺失，≠ 休市，故与②文案区分）
    out.push(`${prefix}暂无数据`);
  }
  return out;
}

/** 管理层关注条目（推送只取 `topic` 一句话；结构取自 `report.attention`）。 */
export interface WecomAttentionItem {
  topic?: string;
  significance?: string;
  promoted_focus?: string[];
}

/** 单条管理层关注在推送里的字数上限（推送是导读，细节点报告看）。 */
export const ATTENTION_BRIEF_MAX = 72;

/**
 * 管理层关注行（2026-12-20 sc：放回通知里）。
 *
 * 口径：与页面「管理层关注」同源（同一份 `report.attention`），只取 `topic`
 *（「值得管理层关注什么问题」已含事实与影响，`significance` 的展开留给页面/口播）。
 * 最多 3 条（数据侧上限）：
 *   - 1 条 → 单行 `🎯 管理层关注｜{topic}`；
 *   - 多条 → `🎯 管理层关注` 标题行 + `①②③ {topic}` 逐行；
 * 空/缺失 → 返回空数组（整段不出现，与风险/红筹一致）。
 */
export function attentionLinesOf(attention?: WecomAttentionItem[] | null): string[] {
  const items = (Array.isArray(attention) ? attention : [])
    .map((a) => (a?.topic ?? "").replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .slice(0, 3)
    .map((t) => clampClause(t, ATTENTION_BRIEF_MAX));
  if (!items.length) return [];
  if (items.length === 1) return [`🎯 管理层关注｜${items[0]}`];
  const ord = ["①", "②", "③"];
  return ["🎯 管理层关注", ...items.map((t, i) => `${ord[i] ?? `${i + 1}.`} ${t}`)];
}

/** 推送里可选的补充信息（都没有时整行/整块不出现）。 */
export interface WecomExtra {
  /**
   * 今日核心（2026-12-01 sc 五段口径）：优先 `report.brief.core_judgment`，
   * 缺省回退 `executive.hero_line`。与页面「核心判断」同源，比旧定调更实质。
   * ⚠️ 2026-12-21 导读改版后：coreLine 不再单独成段，只在「今日焦点」缺失时作兜底。
   */
  coreLine?: string;
  /** 管理层关注（2026-12-20 sc：放回通知）：直接传 `report.attention`，空/缺失不出现。 */
  attention?: WecomAttentionItem[] | null;
  /** 风险一句话（由 `riskBriefOf` 从 `executive.risk` 提炼：谁 + 什么事 + 影响什么）。 */
  riskTopic?: string;
  /** 风险短主题（2026-12-21：`risk.topic`，如「私募停兑引发代销投诉风险」）——导读置顶用它，标题级。 */
  riskHeadline?: string;
  /** 股市复盘（`store.stock_recap`），每市场一行。 */
  stockRecap?: unknown;
  /** 红筹简讯（`redchipBriefOf(report.redchipPanel)`），空则不出现。 */
  redchipLine?: string;
  /**
   * 今日焦点（2026-12-21 导读改版）：`brief.priorities[].short`（AI 标题级 ≤18 字）。
   * 标题级，已由 LLM 浓缩，⛔ 不再截断。空则整段不出现。
   */
  focusLines?: string[];
  /**
   * 简讯速览（2026-12-28 sc 保留，原「值得一扫」）：`selectGlanceItems()` 排名靠前的
   * 原始新闻标题，由调用方截到 30 字（长度口径统一在此，wecom 不做二次截断）。空则整段不出现。
   */
  glanceLines?: string[];
  /**
   * 商机洞察条目（2026-12-28 sc：替代原【落点】）：与页面「💡 商机洞察」同源
   * `selectOpportunities(report, { limit: 5 })` 的完整 topic 列表，**不再截 3 条**。
   * 2026-12-30 修复：页面 5 条、推送 3 条造成「数量和内容对不上」。空则不出现。
   */
  insightLines?: string[];
  /** @deprecated 2026-12-28 起推送不再展示【落点】，仅保留字段兼容旧调用。 */
  takeawayLine?: string;
  /** 其余条目数（导读收口：「其余 N 条见完整报告」）。0/缺省则不出现。 */
  remainingCount?: number;
}

/**
 * 组装 markdown 正文（不被 40 字截断；完整定调 + 跳转链接）。
 * 企业微信 markdown 语法有限：# 标题 / **加粗** / [链接](url) / > 引用 / <font color>。
 */
export function buildWecomMarkdown(
  heroLine: string,
  dateStr: string,
  url: string,
  ipoLine?: string,
  extra?: WecomExtra,
): string {
  const weekday = WEEKDAY_CN[new Date(`${dateStr}T12:00:00+08:00`).getDay()] ?? "";
  const title = `# 📢 今日重点经营情报 · ${dateStr}（${weekday}）`;
  const link = `[点击查看完整经营情报 →](${url})`;
  const assemble = (blocks: string[]) => [title, "", ...blocks, "", link].join("\n");
  const blocks = fitBlocks(
    extra,
    (e) => digestBlocks(heroLine, ipoLine, e, "markdown"),
    assemble,
  );
  return assemble(blocks);
}

/**
 * 组装**纯文本**正文（群机器人默认格式）。
 *
 * 为什么需要纯文本版：微信侧不支持渲染 markdown 消息——个人微信收到 markdown 会显示
 * 「暂不支持此消息类型，请在企业微信中查看」。text 消息在个人微信可正常阅读。
 *
 * 因此面向「个人微信可见」的群机器人通道默认用 text：
 *   - 不用 # / ** / []() 等 markdown 语法（微信端会原样显示成噪音字符）
 *   - 不用 <font color> 等企业微信专属 inline html（微信端会显示成字面标签）
 *   - URL 与引导语合并一行**明文**给出 → 微信/企业微信都会自动识别为可点链接
 *   - emoji 与全角标点在两端都能正常渲染，用于保留可读性
 */
export function buildWecomText(
  heroLine: string,
  dateStr: string,
  url: string,
  ipoLine?: string,
  extra?: WecomExtra,
): string {
  const weekday = WEEKDAY_CN[new Date(`${dateStr}T12:00:00+08:00`).getDay()] ?? "";
  const title = `📢 今日重点经营情报 · ${dateStr}（${weekday}）`;
  const assemble = (blocks: string[]) => [title, "", ...blocks, "", `👉 完整报告：${url}`].join("\n");
  const blocks = fitBlocks(
    extra,
    (e) => digestBlocks(heroLine, ipoLine, e, "text"),
    assemble,
  );
  return assemble(blocks);
}

/** 企业微信群机器人 text 内容上限 2048 字节（UTF-8）。 */
export const WECOM_TEXT_MAX_BYTES = 2048;

/**
 * 字节预算兜底：优先完整展示（与页面同源），只有整条消息超过企业微信 2048 字节上限时，
 * 才从尾部依次收起「简讯速览 → 商机洞察」最后一条，并把它计入「其余 N 条」——
 * 绝不静默丢内容（条数会体现在收口行里）。
 */
function fitBlocks(
  extra: WecomExtra | undefined,
  render: (e: WecomExtra) => string[],
  assemble: (blocks: string[]) => string,
): string[] {
  const e: WecomExtra = {
    ...extra,
    insightLines: [...(extra?.insightLines ?? [])],
    glanceLines: [...(extra?.glanceLines ?? [])],
  };
  let blocks = render(e);
  const over = () => Buffer.byteLength(assemble(blocks), "utf8") > WECOM_TEXT_MAX_BYTES;
  while (over() && (e.glanceLines?.length ?? 0) > 0) {
    e.glanceLines!.pop();
    e.remainingCount = (e.remainingCount ?? 0) + 1;
    blocks = render(e);
  }
  while (over() && (e.insightLines?.length ?? 0) > 0) {
    e.insightLines!.pop();
    e.remainingCount = (e.remainingCount ?? 0) + 1;
    blocks = render(e);
  }
  return blocks;
}

/**
 * 导读正文块（2026-12-28 sc 精简：推送 = 一屏扫完的信号清单）。
 *
 * 结构：🚨 今日最该留意 → 【今日焦点】 → 💡 商机洞察（替代落点）
 *      → 【简讯速览】（原「值得一扫」）→ 🎯 管理层关注（可选）→ 股市（仅开市/网络异常）
 *      → 广东IPO → 其余N条收口
 * 优化点：去掉【落点】、未开市市场整行隐藏、段间只留一个空行、链接与引导语合为一行。
 * 缺省降级：焦点为空时用 coreLine（核心判断/定调）兜底，避免整段空白。
 */
function digestBlocks(
  heroLine: string,
  ipoLineRaw: string | undefined,
  extra?: WecomExtra,
  style: WecomStyle = "text",
): string[] {
  const out: string[] = [];
  const pushBlock = (lines: string[]) => {
    if (!lines.length) return;
    if (out.length) out.push("");
    out.push(...lines);
  };
  const focus = (extra?.focusLines ?? []).map((s) => s.replace(/\s+/g, " ").trim()).filter(Boolean);
  const glance = (extra?.glanceLines ?? []).map((s) => s.replace(/\s+/g, " ").trim()).filter(Boolean);
  const insight = (extra?.insightLines ?? []).map((s) => s.replace(/\s+/g, " ").trim()).filter(Boolean);
  const remains = extra?.remainingCount ?? 0;

  // ① 今日最该留意：风险置顶（只取风险主干，不展开影响分句——标题级）
  const headline = (extra?.riskHeadline ?? "").replace(/\s+/g, " ").trim();
  const riskTop = headline || (extra?.riskTopic ?? "").replace(/\s+/g, " ").trim();
  if (riskTop) {
    const head = headline ? riskTop : riskTop.split(/[；;]/)[0].replace(/[。.]$/, "");
    const trimmed = head.length > 30 ? `${head.slice(0, 30)}…` : head;
    pushBlock([`🚨 今日最该留意｜${trimmed}`]);
  }

  // ② 今日焦点：AI 标题级 short（已浓缩，不截断）；缺则回退核心判断/定调
  pushBlock(
    focus.length
      ? ["【今日焦点】", ...focus.slice(0, 4).map((s) => `· ${s}`)]
      : [coreLineOf(heroLine, extra?.coreLine)],
  );

  // ③ 商机洞察：与页面「💡 商机洞察」同源（selectOpportunities 完整列表），不再截 3 条
  if (insight.length) pushBlock(["💡 商机洞察", ...insight.map((s) => `· ${s}`)]);

  // ④ 简讯速览：完整对齐页面「简讯速览」列表（调用方已按 30 字截断），不再截 3 条
  if (glance.length) pushBlock(["【简讯速览】", ...glance.map((s) => `· ${s}`)]);

  // ⑤ 管理层关注（可选，有才出）
  pushBlock(attentionLinesOf(extra?.attention));

  // ⑥ 收口信息块：仅开市/网络异常的股市行 + 广东IPO + 红筹（可选）+ 其余条数
  const tail: string[] = [...marketLinesOf(extra?.stockRecap, style)];
  const ipo = ipoLineOf(ipoLineRaw);
  if (ipo) tail.push(ipo);
  if (extra?.redchipLine) tail.push(extra.redchipLine);
  if (remains > 0) tail.push(`其余 ${remains} 条见完整报告`);
  pushBlock(tail);
  return out;
}

/**
 * 今日核心行：优先新版 `brief.core_judgment`（实质判断），缺省回退旧 `hero_line`（维度提纲）。
 * 两者都没有时才提示，避免空段。
 */
function coreLineOf(heroLine: string, coreLine?: string): string {
  const core = (coreLine || "").replace(/\s+/g, " ").trim();
  if (core) return `【今日核心】${core}`;
  const hero = (heroLine || "").replace(/\s+/g, " ").trim();
  if (hero) return `【今日核心】${stripHeroPrefix(hero)}`;
  return "【今日核心】今日暂无核心判断，请点击下方链接查看完整简报";
}

/**
 * ── 群机器人 Webhook 通道（唯一保留的外发通道）──
 *
 * 报送方式：企业微信任意群 → 群设置 → 群机器人 → 添加 → 复制
 *   https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=xxxxx
 * 把整串 URL 填进 WECOM_WEBHOOK 即可，无需 corpId/agentId/secret/userIds。
 */

/**
 * 群机器人支持的消息类型。
 * - text（默认）：**个人微信可直接阅读**。markdown 消息在微信端显示「暂不支持此消息
 *   类型，请在企业微信中查看」。
 * - markdown：排版更好（标题/加粗/引用/字体色），但**只能在企业微信 App 内查看**。
 */
export type WecomWebhookMsgType = "text" | "markdown";

/** 向群机器人 webhook 发送一条消息（失败抛错）。默认 text，保证个人微信可直接阅读。 */
export async function sendWecomWebhook(
  webhookUrl: string,
  content: string,
  fetchImpl: typeof fetch = fetch,
  msgtype: WecomWebhookMsgType = "text",
): Promise<void> {
  // 群机器人两种格式的字段层级不同：text → { text: { content } }；markdown → { markdown: { content } }
  const contentBody = msgtype === "markdown" ? { markdown: { content } } : { text: { content } };
  const payload = { msgtype, ...contentBody };
  const res = await fetchImpl(webhookUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  const body = (await res.json()) as { errcode?: number; errmsg?: string };
  if (body.errcode && body.errcode !== 0) {
    throw new Error(`企业微信群机器人发送失败(errcode=${body.errcode}): ${body.errmsg ?? JSON.stringify(body)}`);
  }
}

/** 群机器人主编排：组装正文 → 发送。 */
export async function pushWecomWebhook(
  webhookUrl: string,
  content: string,
  url: string,
  fetchImpl?: typeof fetch,
  msgtype: WecomWebhookMsgType = "text",
): Promise<WecomNotifyResult> {
  try {
    await sendWecomWebhook(webhookUrl, content, fetchImpl, msgtype);
    return { ok: true, targets: 1, sent: 1, failed: [] };
  } catch (e) {
    const reason = e instanceof Error ? e.message : String(e);
    return { ok: false, targets: 1, sent: 0, failed: [{ userid: "(webhook)", reason }] };
  }
}
