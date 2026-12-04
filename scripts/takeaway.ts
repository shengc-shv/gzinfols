/**
 * 入口：为核心判断补一句「业务落点判断」（core_takeaway，≤50 字）。
 *
 * 2026-12-04 sc 授权突破零 LLM：daily 是 CI 无人值守跑的，
 * 「等 WorkBuddy 在场手写」的机制每天都不成立 → 改由 CI 内 LLM 生成。
 *
 * 流程：读 daily_reports/<date>/<date>.json → LLM（stage=brief）→ 写回 JSON
 *      → 重渲染 HTML/MD → 重写口播稿（decision_audio_script.txt）。
 * ⚠️ 三处必须一起改：只写 JSON 重渲染 HTML 会让口播稿缺该句（页面/口播不一致）。
 *
 * 降级（不阻断发布）：
 *   - dump / replay 后端：跳过（无真实 LLM，避免空串覆盖）；
 *   - LLM 失败 / 空输出 / 超长 / 含换行：warn 后原样保留，不改任何产物；
 *   - 已有非空 core_takeaway：不覆盖（人工/补写优先）。
 *
 * Usage: npm run takeaway    （REPORT_DATE 可指定日期）
 */
import "./_env";
import { NodeFsAdapter, SystemClock } from "../lib/adapters";
import { LlmAdapter } from "../lib/adapters/llm";
import type { DailyReport } from "../lib/contracts/report";
import { renderHtml, renderMarkdown } from "../lib/services/render";
import { renderInjectionFromEnv } from "../lib/orchestrator";
import { assignItemIds } from "../lib/services/assemble/item-id";
import { detailPagesOf } from "../lib/services/render/detail";
import { assembleDecisionBriefingScript } from "../lib/services/voice/decision-briefing";
import { setReportLocale } from "../lib/services/render/locale";

const MAX_TAKEAWAY = 50;

/** 归纳纪律（sc 2026-12-03）：只归纳真实关联，无共性分簇列述，⛔ 不编统一主线/不反向。 */
function buildPrompt(report: DailyReport): string {
  const pri = (report.brief?.priorities ?? [])
    .slice(0, 5)
    .map((p, i) => `${i + 1}. 变化：${p.short}\n   事实：${p.what}\n   经营影响：${p.impact}`)
    .join("\n");
  const hero = report.hero_line?.trim() || "（无）";
  return `你是某股分行零售决策简报的编辑。请读下面的当日重点，写一句「业务落点判断」，让行长 30 秒内知道这些变化合起来意味着什么、该盯哪条线。

【必须遵守】
1. 只归纳当天真实存在的关联；有共性就合并成一句，无共性就分簇列述（如「财富端…；信贷端…」）。
2. ⛔ 不得编造统一主线，不得得出与单条证据相反的结论（例：稳市信号 + 存款定期化 + 风险指数回落，不能说"风险偏好全面回升"——存款定期化恰是风险偏好下降）。
3. 只写事实归纳与经营落点，⛔ 不写操作建议/行动指令（如"建议…""应当…"）。
4. 只用给定的信息，不新增事实、不写具体数字、不出现具体银行名称。
5. 输出**一行纯文本**，${MAX_TAKEAWAY} 字以内（含标点），不要引号、不要前缀、不要解释。

【当日定调】${hero}
【今日重点】
${pri}

直接输出这一句判断：`;
}

/** 严格校验：单行、≤50 字、无换行、无操作建议词。 */
function validateTakeaway(raw: string): string | null {
  const t = (raw ?? "")
    .replace(/^[\s"「『]+|[\s"」』]+$/g, "")
    .replace(/\r?\n/g, "")
    .trim();
  if (!t || t.length > MAX_TAKEAWAY) return null;
  if (/建议|应当|应尽快|需要立即|务必/.test(t)) return null;
  return t;
}

async function main() {
  const clock = new SystemClock();
  const date = process.env.REPORT_DATE || clock.todayKey();
  const backend = process.env.LLM_BACKEND || "dump";
  const fs = new NodeFsAdapter();
  setReportLocale(process.env.REPORT_LOCALE);

  const path = `daily_reports/${date}/${date}.json`;
  const report = await fs.readJson<DailyReport>(path);
  if (!report) {
    console.error(`[takeaway] 未找到 ${path}（先跑 npm run daily）；跳过，不阻断`);
    return;
  }
  if ((report.brief?.core_takeaway ?? "").trim()) {
    console.log(`[takeaway] ${date} 已有 core_takeaway，保留人工版本，跳过`);
    return;
  }
  if (!report.brief?.priorities?.length) {
    console.warn(`[takeaway] ${date} 无 priorities，跳过（不造判断）`);
    return;
  }
  if (backend === "dump" || backend === "replay") {
    console.warn(`[takeaway] LLM_BACKEND=${backend}（无真实 LLM），跳过；CI 需设 deepseek`);
    return;
  }

  let takeaway: string | null = null;
  try {
    const llm = new LlmAdapter(backend as never);
    const raw = await llm.complete({
      system: "你是银行零售决策简报编辑，只做事实归纳，不给操作建议。",
      prompt: buildPrompt(report),
      stage: "brief",
      temperature: 0.2,
      maxTokens: 220,
    });
    takeaway = validateTakeaway(raw);
    if (!takeaway) console.warn(`[takeaway] LLM 输出未通过校验（空/超长/含建议词），跳过：${raw.slice(0, 80)}`);
  } catch (e) {
    console.warn(`[takeaway] LLM 调用失败，跳过（不阻断发布）：${e instanceof Error ? e.message : String(e)}`);
    return;
  }
  if (!takeaway) return;

  // 1) 写回 JSON（单一真源）
  report.brief!.core_takeaway = takeaway;
  await fs.writeText(path, JSON.stringify(report, null, 2));

  // 2) 重渲染 HTML / MD / 详情页（与 npm run render 同源）
  const withIds = assignItemIds(report);
  const html = renderHtml(withIds, renderInjectionFromEnv());
  const md = renderMarkdown(withIds);
  await fs.writeText(`daily_reports/${date}/${date}.html`, html);
  await fs.writeText(`daily_reports/${date}/${date}.md`, md);
  await fs.writeText(`site/${date}/${date}.html`, html);
  for (const p of detailPagesOf(withIds)) {
    await fs.writeText(`daily_reports/${date}/i/${p.id}.html`, p.html);
    await fs.writeText(`site/${date}/i/${p.id}.html`, p.html);
  }

  // 3) 重写口播稿（页面/口播同源；⛔ 不能只改 HTML）
  const script = assembleDecisionBriefingScript(report);
  if (script) await fs.writeText(`daily_reports/${date}/decision_audio_script.txt`, script.script);

  console.log(`[takeaway] ✅ ${date} 已写入并同步 HTML/MD/口播稿：${takeaway}`);
}

main().catch((e) => {
  // 顶层兜底：本脚本永远不阻断 daily 发布
  console.warn(`[takeaway] 未预期错误，跳过（不阻断发布）：${e instanceof Error ? e.message : String(e)}`);
});
