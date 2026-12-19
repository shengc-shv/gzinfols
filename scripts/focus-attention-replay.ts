/**
 * D6 重点专题提级管理层关注 · 真实产物回放（2026-12-20）。
 *
 * 读 history/<date>/<date>.json（12-18 / 12-19 真实产物），按 D6 口径确定性合并：
 *  - 命中「年度/季度 + S 级 + M3」的条目提级置顶（LLM 已覆盖用 LLM 条，未覆盖用规则条）；
 *  - 原 LLM 管理关注顺延；页面与口播多条并列。
 * 输出页面/口播前后对照。零 LLM、零写盘。
 *
 * Usage: npm run judge:focus-replay
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { DailyReport } from "../lib/contracts/report";
import { focusPromotionTargets, mergeFocusAttention } from "../lib/services/assemble/focus-attention";
import { assembleDecisionBriefingScript } from "../lib/services/voice/decision-briefing";
import { renderHtml } from "../lib/services/render";

const DATES = ["2026-12-18", "2026-12-19"];

function load(date: string): DailyReport {
  return JSON.parse(readFileSync(join(process.cwd(), "history", date, `${date}.json`), "utf8")) as DailyReport;
}

function attentionLine(report: DailyReport, multi: boolean): string {
  const b = assembleDecisionBriefingScript(report, { attentionMulti: multi });
  return (b?.script ?? "").split("\n").find((l) => l.startsWith("管理层关注方面")) ?? "（无管理层关注）";
}

function pageAttention(report: DailyReport): { top: number; items: number; promoted: number; topics: string[] } {
  // renderHtml 内部会打印渲染提示（baseUrl / 摘要去重），回放表只需 DOM 计数 → 静音
  const log = console.log;
  const warn = console.warn;
  console.log = () => {};
  console.warn = () => {};
  let html: string;
  try {
    html = renderHtml(report, { attentionMulti: true });
  } finally {
    console.log = log;
    console.warn = warn;
  }
  const i = html.indexOf('id="dv-attention"');
  const j = html.indexOf('id="dv-priorities"', i);
  const seg = i >= 0 ? html.slice(i, j > i ? j : i + 6000) : "";
  const topics = [...seg.matchAll(/<h3[^>]*>([\s\S]*?)<\/h3>/g)]
    .map((m) => m[1].replace(/<[^>]+>/g, "").trim())
    .filter(Boolean);
  return {
    top: (seg.match(/class="dv-attn-top"/g) ?? []).length,
    items: (seg.match(/class="dv-attn-item"/g) ?? []).length,
    promoted: (seg.match(/dv-chip-focus/g) ?? []).length,
    topics,
  };
}

const rows: string[] = [];
rows.push("| 日期 | 提级命中目标 | 原 attention（条数 / 是否覆盖命中） | 合并后 attention（条数 / 顺序） | 页面（主卡+后续 / 提级标） | 口播（前 → 后） |");
rows.push("|---|---|---|---|---|---|");

let hitDays = 0;
let surfacedDays = 0;
let voicedDays = 0;

for (const date of DATES) {
  const report = load(date);
  const targets = focusPromotionTargets(report);
  const original = report.attention ?? [];
  const covered = targets.filter((t) => original.some((a) => (a.source_urls ?? []).includes(t.url)));
  const merged = mergeFocusAttention(report, original);
  const next: DailyReport = { ...report, attention: merged };
  const beforeVoice = attentionLine(report, false);
  const afterVoice = attentionLine(next, true);
  const page = pageAttention(next);

  const targetText = targets.length
    ? targets
        .map((t) => `${t.hits[0].name}（${t.hits[0].layer === "annual" ? "年度" : "季度"}/${t.hits[0].grade}/${t.hits[0].level}）`)
        .join("；")
    : "无";
  const mergedText = merged.length
    ? `${merged.length} 条：${merged
        .map((a, i) => `${i + 1}.${(a.topic ?? "").slice(0, 24)}${a.promoted_focus?.length ? "〔提级〕" : "〔原关注〕"}`)
        .join(" → ")}`
    : "0 条";
  const beforeBrief = original.length
    ? `${original.length} 条 / ${covered.length ? `已覆盖 ${covered.length}` : "未覆盖命中"}（首条：${(original[0].topic ?? "").slice(0, 20)}…）`
    : "0 条 / 未覆盖";

  if (targets.length) hitDays++;
  if (targets.length && merged.some((a) => (a.promoted_focus?.length ?? 0) > 0)) surfacedDays++;
  if (targets.length && afterVoice.includes("一是")) voicedDays++;

  rows.push(
    `| ${date} | ${targetText} | ${beforeBrief} | ${mergedText} | top ${page.top} + item ${page.items} / 提级标 ${page.promoted} | 前：${beforeVoice.slice(0, 60)}…<br>后：${afterVoice.slice(0, 110)}… |`,
  );
}

console.log(rows.join("\n"));
console.log("");
console.log(
  `回检汇总：命中年度/季度 S 级 M3 天数 ${hitDays}/2；提级进入管理层关注 ${surfacedDays}/2；口播多条覆盖命中 ${voicedDays}/2`,
);
