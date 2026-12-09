/**
 * 跨模块行情方向一致性检查（2026-12-09 sc 授权 B 方案）。
 *
 * 事故：12-09 报告「必读/三件重点」引 12-08 旧稿说「美股收跌、费半-4%、特斯拉-10%」，
 * 而同一份报告的行情复盘（CNBC+新浪实时）说「三大指数集体收涨、纳指+0.84%」——
 * 同一份报告两处结论相反，口播先念「大跌」后念「收涨」。
 *
 * 口径（sc 2026-12-09 拍板）：
 *  - 只查**方向明确的行情条目**（美股/A股/港股/金价），政策/民生/IPO 不碰；
 *  - 同主题 + 方向相反 → **以 stock_recap 行情链路为准**，剔除文章侧冲突条目；
 *  - 剔除 = 从 must_read / priorities 移除，**不删正文卡片**（「一天跌 10 个点」仍值得看）；
 *  - 零 LLM、纯确定性词表；冲突记 warn 日志，可追溯。
 *
 * 放在 pipeline ⑦.15.5（core_takeaway ⑦.16 **之前**）：
 * 此时 must_read / priorities / stock_recap 齐备；剔除后 ⑦.16 基于干净数据重算 takeaway，
 * 杜绝「页面/口播稿已修正、30 秒结论还在说旧方向」。
 */

import type { DailyReport } from "../../contracts/report";

/** 主题锚：只在同主题内比对方向，避免「A股涨 vs 美股跌」被误判冲突。 */
type MarketTopic = "us" | "aShare" | "hk";

const TOPIC_RE: Record<MarketTopic, RegExp> = {
  // ⛔ 不放 QDII：那是产品类别不是市场指数，「QDII 额度扩容/净值大涨」不该被当成美股行情比对
  us: /美股|海外科技股|海外权益|纳斯达克|纳指|道琼斯|道指|标普|费城半导体|费半|特斯拉|英伟达/,
  aShare: /A股|沪指|上证|深证|创业板|沪深/,
  hk: /港股|恒生|恒指|恒生科技/,
};

/** 方向词：降/涨两档。「收报+数字」不带方向，靠括号里的正负号判。 */
const DOWN_RE = /收跌|收低|收官|重挫|大跌|暴跌|跳水|走弱|跌逾|跌超|下跌|跌幅|跌近|下滑|回落/;
const UP_RE = /收涨|收高|反弹|走强|飙升|大涨|涨逾|涨超|上涨|涨幅|领涨|新高|回升/;

function directionOf(text: string): "up" | "down" | "none" {
  if (!text) return "none";
  const down = (text.match(DOWN_RE) ?? []).length;
  const up = (text.match(UP_RE) ?? []).length;
  if (down > up) return "down";
  if (up > down) return "up";
  return "none";
}

/**
 * 行情链路的方向：以 **overview 为主**（它代表指数整体方向），spoken 只作补充。
 * ⚠️ 不能把 spoken 与 overview 等权拼接：spoken 里常混着「个股下滑/债券承压」，
 *    与 overall「三大指数收涨」形成 1:1 平局 → 误判 none（12-09 实测）。
 */
function recapDirection(recap: unknown): "up" | "down" | "none" {
  if (!recap || typeof recap !== "object") return "none";
  const r = recap as { overview?: string; spoken?: string };
  const overviewDir = directionOf(r.overview ?? "");
  if (overviewDir !== "none") return overviewDir;
  return directionOf(r.spoken ?? "");
}

/** 文章条目的主题 + 方向（标题 + why/what/short 一起看）。 */
function articleSignal(title: string, text: string): { topic?: MarketTopic; dir: "up" | "down" | "none" } {
  const all = `${title} ${text}`;
  const topic = (Object.keys(TOPIC_RE) as MarketTopic[]).find((k) => TOPIC_RE[k].test(all));
  if (!topic) return { dir: "none" };
  // 方向只在标题+正文里判；不看 stock_recap，避免自我印证
  return { topic, dir: directionOf(`${title} ${text}`) };
}

export interface MarketConsistencyResult {
  report: DailyReport;
  /** 被剔除的条目（供日志/测试追溯）。 */
  removed: { where: "must_read" | "priority"; title: string; topic: MarketTopic }[];
}

/**
 * 检查并剔除与行情复盘方向相反的文章侧条目。
 * 纯函数：不改入参，返回新 report。
 */
export function enforceMarketConsistency(report: DailyReport): MarketConsistencyResult {
  const removed: MarketConsistencyResult["removed"] = [];
  const recap = report.stock_recap as
    | { us?: unknown; aShare?: unknown; hk?: unknown }
    | undefined;
  if (!recap) return { report, removed };

  const recapDirs: Record<MarketTopic, "up" | "down" | "none"> = {
    us: recapDirection(recap.us),
    aShare: recapDirection(recap.aShare),
    hk: recapDirection(recap.hk),
  };
  // 三地都没有明确方向 → 无可比对基准，整轮跳过（宁可放过，不可误删）
  if (!Object.values(recapDirs).some((d) => d !== "none")) return { report, removed };

  const conflict = (title: string, text: string): boolean => {
    const sig = articleSignal(title, text);
    if (!sig.topic || sig.dir === "none") return false;
    const base = recapDirs[sig.topic];
    return base !== "none" && base !== sig.dir;
  };

  const mustRead = (report.must_read ?? []).filter((m) => {
    if (!conflict(m.title ?? "", m.why ?? "")) return true;
    removed.push({ where: "must_read", title: m.title ?? "", topic: articleSignal(m.title ?? "", m.why ?? "").topic! });
    return false;
  });

  const brief = report.brief;
  let nextBrief = brief;
  if (brief?.priorities?.length) {
    const kept = brief.priorities.filter((p) => {
      if (!conflict(p.title ?? "", `${p.what ?? ""} ${p.impact ?? ""}`)) return true;
      removed.push({
        where: "priority",
        title: p.title ?? "",
        topic: articleSignal(p.title ?? "", p.what ?? "").topic!,
      });
      return false;
    });
    if (kept.length !== brief.priorities.length) {
      nextBrief = { ...brief, priorities: kept };
    }
  }

  if (!removed.length) return { report, removed };

  // 🔴 必须清空 core_takeaway：⑦.13 可能已生成基于旧 priorities 的结论，
  // 而 ⑦.16 的 needsCoreTakeaway() 要求该字段为空才会重算。不清 = 旧结论残留。
  // 本检查在 ⑦.16 之前，清空后下游基于清理后的 priorities 重新生成，天然同源。
  if (nextBrief?.core_takeaway) {
    nextBrief = { ...nextBrief, core_takeaway: "" };
  }

  return { report: { ...report, must_read: mustRead, brief: nextBrief }, removed };
}
