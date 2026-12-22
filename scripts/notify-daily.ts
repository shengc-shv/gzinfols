/**
 * 简报外发：**企业微信群机器人（Webhook）** 单一通道。
 * （自 gzinfo scripts/notify-daily.ts 移植，2026-09-15；2026-09-17 移除公众号与自建应用）
 *
 * 用法：npm run notify（由 .github/workflows/notify.yml 人工触发调用）
 *
 * ⚠️ **唯一外发通道（2026-09-17 定案）**：公众号（微信测试号模板消息）与企业微信
 *    自建应用（message/send）已**永久移除**——用户确认今后不再使用。仅保留群机器人
 *    Webhook：自带 key 鉴权，不受企业可信 IP 白名单限制，从 CI 直接 POST 即可。
 *
 * ⚠️ **记忆结算闸门**：群机器人真正送达 → notify 退出 0 → notify.yml 写当日交付信号
 *    并**立即结算**进长期记忆（见 mark-delivered.ts）。未送达 → 退出 1，**不结算**
 *    （宁漏勿误：未触达客户的内容不得进记忆，否则会误冷却后续真实新闻）。
 *
 * env（CI secrets / vars）：
 *     WECOM_WEBHOOK          必填 群机器人 Webhook 完整 URL（含 ?key=）
 *     WECOM_WEBHOOK_MSGTYPE  可选 text（默认，个人微信可直接读）/ markdown（仅企业微信 App 可读）
 *     REPORT_BASE_URL        可选 报告根 URL，默认 https://shengc-shv.github.io/gzinfols
 *     REPORT_TZ              可选 报告时区，默认 Asia/Shanghai
 *
 * 数据源（2026-12-01 sc 五段口径；2026-12-20 加回管理层关注）：
 *   history/<date>/store.json       → executive.hero_line（核心缺省时的回退）/ risk / guangdong_ipo.push_line
 *   history/<date>/<date>.json      → brief.core_judgment（今日核心，优先）/ attention（管理层关注）/ redchipPanel（红筹简讯）
 *   推送六段：今日核心 → 管理层关注 → 股市讯息 → 风险简讯 → 广东IPO 简讯 → 红筹简讯 → 链接。
 *   各段缺失自动收缩：关注/风险/红筹为空整段不出现、股市无数据则各市场一行「暂无数据」、核心缺失回退定调。
 *   ⚠️ 企业微信 text 上限 2048 字节：当前六段实测约 1.1KB，余量仍足（关注最多 3 条，每条截 72 字）。
 *
 * ⚠️ guangdong_ipo.push_line 于 2026-11-10 起由组合根在口播拼装后写回：与口播同一批企业，
 *    但已压成「简称+阶段标签」的精简行（不带「今天的」/工商全称）。老 store 无该字段时
 *    回退读 spoken（exec 的 LLM 稿）。改这里的取值口径会重新造成「推送与口播讲两拨公司」。
 *
 * 退出码：群机器人送达 → 0（触发结算记忆）；未配置或推送失败 → 1。
 */
import "./_env";
import fs from "node:fs";
import path from "node:path";
import type { WecomAttentionItem } from "../lib/adapters/notify/wecom";
import {
  buildWecomMarkdown,
  buildWecomText,
  marketLinesOf,
  pushWecomWebhook,
  redchipBriefOf,
  riskBriefOf,
} from "../lib/adapters/notify/wecom";
import { selectGlanceItems } from "../lib/services/assemble/glance";
import { isSameDigestTopic } from "../lib/services/select/filters/digest-dedup";
import type { DailyReport } from "../lib/contracts/report";
import { REPORT_TZ } from "../lib/utils/time";

function log(msg: string) {
  console.log(`[notify] ${msg}`);
}

/**
 * 读 store.json 的推送素材（宽松解析，缺字段返回空，绝不抛错）。
 * - heroLine：今日定调（推送正文主体）；
 * - ipoLine：当日「广东IPO」**推送精简行**（推送正文补一行广东IPO，
 *   否则领导必须点开简报才知道当天有没有可跟进的 IPO 商机）。
 *   2026-11-10 起由组合根在 voice 拼装后写回，企业集与音频/横滑卡同源、体裁更短；
 *   空串则整行不出现；
 * - riskTopic：风险**一句话**（2026-10-20 sc：要「谁 + 什么事情 + 影响什么」，
 *   由 `riskBriefOf` 从 evidence + impact 落点提炼；此前只取 topic 15 字，读不出主体与影响）；
 * - stockRecap：股市复盘（2026-10-07 sc 口径，**可选**：A股/港股/美股各一行涨跌总结，
 *   未开市的市场由数据自带的 marketStatus.fresh 判定后写「未开市」）。
 */
function loadStoreDigest(storePath: string): {
  heroLine: string;
  coreLine: string;
  ipoLine: string;
  riskTopic: string;
  riskHeadline: string;
  stockRecap: unknown;
  redchipLine: string;
} {
  const empty = { heroLine: "", coreLine: "", ipoLine: "", riskTopic: "", riskHeadline: "", stockRecap: null, redchipLine: "" };
  if (!fs.existsSync(storePath)) {
    log(`未找到 ${storePath}，使用默认数据`);
    return empty;
  }
  try {
    const store = JSON.parse(fs.readFileSync(storePath, "utf8")) as {
      executive?: {
        hero_line?: string;
        guangdong_ipo?: { spoken?: string; push_line?: string };
        risk?: { topic?: string; evidence?: string; impact?: string };
      };
      stock_recap?: unknown;
    };
    return {
      heroLine: store.executive?.hero_line ?? "",
      // 今日核心（2026-12-01）：取自报告 JSON 的 brief（见 mergeReportDigest），store 侧无值。
      coreLine: "",
      // push_line 存在即优先（含空串 = 口播没念 IPO → 整行消失）；老 store 才回退 LLM 稿
      ipoLine: store.executive?.guangdong_ipo?.push_line ?? store.executive?.guangdong_ipo?.spoken ?? "",
      riskTopic: riskBriefOf(store.executive?.risk),
      riskHeadline: (store.executive?.risk?.topic ?? "").trim(),
      stockRecap: store.stock_recap ?? null,
      redchipLine: "",
    };
  } catch (e) {
    log(`store.json 解析失败，使用默认数据: ${e instanceof Error ? e.message : String(e)}`);
    return empty;
  }
}

/**
 * 补新版字段（2026-12-01 五段口径；2026-12-20 加回管理层关注）：`history/<date>/<date>.json` 的
 * - `brief.core_judgment` → 今日核心（优先于 store 的 hero_line）
 * - `brief.priorities`    → 经营重点（本期推送暂不展开，留作后续）
 * - `attention`           → 管理层关注（与页面/口播同源；最多 3 条，只取 topic 一句话）
 * - `redchipPanel`        → 红筹简讯
 * 文件缺失/解析失败一律静默降级（推送不能因新字段挂掉）。
 */
/** 值得一扫标题截断上限（2026-12-21 sc：原始标题截到 30 字，超出加省略号）。 */
const GLANCE_TITLE_MAX = 30;

interface ReportDigest {
  coreLine: string;
  attention: WecomAttentionItem[];
  redchipLine: string;
  focusLines: string[];
  glanceLines: string[];
  takeawayLine: string;
  remainingCount: number;
}

function loadReportDigest(reportPath: string, dateStr: string, riskHeadline = ""): ReportDigest {
  const empty: ReportDigest = {
    coreLine: "",
    attention: [],
    redchipLine: "",
    focusLines: [],
    glanceLines: [],
    takeawayLine: "",
    remainingCount: 0,
  };
  if (!fs.existsSync(reportPath)) {
    log(`未找到 ${reportPath}（新版字段降级：核心回退定调、关注/红筹段不出）`);
    return empty;
  }
  try {
    const r = JSON.parse(fs.readFileSync(reportPath, "utf8")) as DailyReport & {
      redchipPanel?: Parameters<typeof redchipBriefOf>[0];
    };
    const attention = (Array.isArray(r.attention) ? r.attention : [])
      .filter((a) => (a?.topic ?? "").trim().length > 0)
      .slice(0, 3);
    // 导读素材（2026-12-21）：焦点 = AI 标题级 short（已浓缩，不再截断）；
    // 值得一扫 = 原始标题截 30 字；落点 = core_takeaway；其余 = 去重后的总条数 - 已展示条数。
    // ① 焦点：去掉与「最该留意」同主题的（如今天罚单既置顶又在重点）
    const focusLines = (r.brief?.priorities ?? [])
      .map((p) => (p.short ?? "").replace(/\s+/g, " ").trim())
      .filter(Boolean)
      .filter((t) => !riskHeadline || !isSameDigestTopic(t, riskHeadline));
    // ② 值得一扫：补位取更多候选，去掉与风险/焦点同主题的（如今天 LPR 在焦点和扫一扫各一次），
    //    再截 30 字、取前 3；不足 3 条就少列，不硬凑。
    const glanceRaw = selectGlanceItems(r, { limit: 8 })
      .map((it) => String(it.title_cn ?? "").replace(/\s+/g, " ").trim())
      .filter(Boolean)
      .filter(
        (t) =>
          (!riskHeadline || !isSameDigestTopic(t, riskHeadline)) &&
          !focusLines.some((f) => isSameDigestTopic(t, f)),
      )
      .slice(0, 3);
    const glanceLines = glanceRaw.map((t) => (t.length > GLANCE_TITLE_MAX ? `${t.slice(0, GLANCE_TITLE_MAX)}…` : t));
    const takeawayLine = (r.brief?.core_takeaway ?? "").replace(/\s+/g, " ").trim();
    const allCount =
      (r.must_read?.length ?? 0) +
      (r.brief?.priorities?.length ?? 0) +
      (r.insights?.length ?? 0) +
      Object.values(r.sections ?? {}).reduce((n, arr) => n + (Array.isArray(arr) ? arr.length : 0), 0);
    const shown = new Set([...focusLines, ...glanceLines]).size;
    const remainingCount = Math.max(0, allCount - shown);
    return {
      coreLine: (r.brief?.core_judgment ?? "").trim(),
      attention,
      // 报告日从 store 顶层取（北京时间），⛔ 不用系统时钟 —— 快照/变更的「今天」判定要可复现
      redchipLine: redchipBriefOf({ ...(r.redchipPanel ?? {}), today: dateStr }),
      focusLines,
      glanceLines,
      takeawayLine,
      remainingCount,
    };
  } catch (e) {
    log(`报告 JSON 解析失败，新版字段降级: ${e instanceof Error ? e.message : String(e)}`);
    return empty;
  }
}

async function pushWecomViaWebhook(cfg: {
  webhookUrl: string;
  heroLine: string;
  ipoLine?: string;
  coreLine?: string;
  attention?: WecomAttentionItem[];
  riskTopic?: string;
  riskHeadline?: string;
  stockRecap?: unknown;
  redchipLine?: string;
  focusLines?: string[];
  glanceLines?: string[];
  takeawayLine?: string;
  remainingCount?: number;
  dateStr: string;
  reportUrl: string;
}): Promise<boolean> {
  // 默认 text：markdown 在个人微信显示「暂不支持此消息类型，请在企业微信中查看」，
  // text 才能在个人微信直接阅读。想要企业微信内的富文本排版时设 WECOM_WEBHOOK_MSGTYPE=markdown。
  const msgtype = (process.env.WECOM_WEBHOOK_MSGTYPE || "text").toLowerCase() === "markdown" ? "markdown" : "text";
  const extra = {
    coreLine: cfg.coreLine,
    attention: cfg.attention,
    riskTopic: cfg.riskTopic,
    riskHeadline: cfg.riskHeadline,
    stockRecap: cfg.stockRecap,
    redchipLine: cfg.redchipLine,
    focusLines: cfg.focusLines,
    glanceLines: cfg.glanceLines,
    takeawayLine: cfg.takeawayLine,
    remainingCount: cfg.remainingCount,
  };
  const content =
    msgtype === "markdown"
      ? buildWecomMarkdown(cfg.heroLine, cfg.dateStr, cfg.reportUrl, cfg.ipoLine, extra)
      : buildWecomText(cfg.heroLine, cfg.dateStr, cfg.reportUrl, cfg.ipoLine, extra);
  const result = await pushWecomWebhook(cfg.webhookUrl, content, cfg.reportUrl, undefined, msgtype);
  log(`消息格式: ${msgtype}`);
  if (result.error) {
    log(`❌ 企业微信(群机器人)推送失败: ${result.error}`);
    return false;
  }
  if (result.ok) {
    log(`✅ 企业微信(群机器人)推送完成：成功 ${result.sent}`);
    return true;
  }
  log(`❌ 企业微信(群机器人)部分失败：成功 ${result.sent}/${result.targets}`);
  for (const f of result.failed) log(`   失败 ${f.userid}: ${f.reason}`);
  return false;
}

async function main(): Promise<void> {
  // 时区固定北京时间（REPORT_TZ 单一真源，不接受 env 覆盖 —— 与全项目口径一致）
  const dateStr = new Intl.DateTimeFormat("en-CA", {
    timeZone: REPORT_TZ,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());

  const storeDigest = loadStoreDigest(path.join("history", dateStr, "store.json"));
  const { heroLine, ipoLine, riskTopic, riskHeadline, stockRecap } = storeDigest;
  // 新版六段口径（2026-12-20）：核心判断/管理层关注/红筹简讯来自报告 JSON，缺失则各自降级
  const { coreLine, attention, redchipLine, focusLines, glanceLines, takeawayLine, remainingCount } =
    loadReportDigest(path.join("history", dateStr, `${dateStr}.json`), dateStr, riskHeadline);
  if (coreLine) {
    log(`读取今日核心: ${coreLine.slice(0, 40)}${coreLine.length > 40 ? "…" : ""}`);
  } else if (heroLine) {
    log(`今日核心缺失 → 回退定调: ${heroLine.slice(0, 40)}${heroLine.length > 40 ? "…" : ""}`);
  }
  log(`导读素材：今日焦点 ${focusLines.length} 条 / 值得一扫 ${glanceLines.length} 条 / 落点 ${takeawayLine ? "有" : "无"} / 其余 ${remainingCount} 条`);
  log(attention.length ? `读取管理层关注: ${attention.length} 条` : "管理层关注为空 → 不出该段（可选）");
  log(redchipLine ? `读取红筹简讯: ${redchipLine}` : "红筹简讯为空 → 不出该段（可选）");
  if (ipoLine) {
    log(`读取广东IPO: ${ipoLine.slice(0, 40)}${ipoLine.length > 40 ? "…" : ""}`);
  }
  log(riskTopic ? `读取风险主题: ${riskTopic}` : "风险主题为空 → 不出风险行（可选）");
  if (stockRecap && typeof stockRecap === "object") {
    log(`读取股市复盘: ${marketLinesOf(stockRecap).length} 个市场 → 逐行输出`);
  } else {
    log("股市复盘缺失 → 不出股市行（可选）");
  }

  const base = (process.env.REPORT_BASE_URL || "https://shengc-shv.github.io/gzinfols").replace(/\/+$/, "");
  const reportUrl = `${base}/${dateStr}/${dateStr}.html`;

  // 唯一外发通道：企业微信群机器人（Webhook）。公众号 / 自建应用已于 2026-09-17 移除。
  const webhookUrl = process.env.WECOM_WEBHOOK ?? "";
  if (!webhookUrl) {
    log("❌ 未配置 WECOM_WEBHOOK（群机器人 Webhook 缺失）→ 无法外发，notify 退出 1");
    process.exitCode = 1;
    return;
  }
  const okWecomWebhook = await pushWecomViaWebhook({
    webhookUrl,
    heroLine,
    coreLine,
    attention,
    ipoLine,
    riskTopic,
    riskHeadline,
    stockRecap,
    redchipLine,
    focusLines,
    glanceLines,
    takeawayLine,
    remainingCount,
    dateStr,
    reportUrl,
  });

  log(`报告链接: ${reportUrl}`);

  // ⚠️ 记忆结算闸门：群机器人真正送达 → 退出 0，notify.yml 写交付信号并结算记忆；
  // 未送达 → 退出 1，不结算（宁漏勿误：未触达客户的内容不得进记忆）。
  if (okWecomWebhook) {
    log(`✅ 群机器人送达（客户渠道）→ notify 退出 0，notify.yml 将写交付信号并结算`);
  } else {
    log("❌ 群机器人未成功送达（推送失败）→ 未交付，notify 退出 1（不结算记忆）");
    process.exitCode = 1;
  }
}

main().catch((e) => {
  log(`❌ 未捕获异常: ${e instanceof Error ? e.message : String(e)}`);
  process.exitCode = 1;
});
