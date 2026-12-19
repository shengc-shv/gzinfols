/**
 * 入口：为核心判断补一句「业务落点判断」（core_takeaway，≤80 字）。
 *
 * 2026-12-04 sc 授权突破零 LLM：daily 是 CI 无人值守跑的，
 * 「等 WorkBuddy 在场手写」的机制每天都不成立 → 改由 CI 内 LLM 生成。
 *
 * 2026-12-06 前移：正常路径已由管线在 **TTS 之前**生成（lib/pipeline/index.ts ⑦.16，
 * 服务见 lib/services/assemble/takeaway.ts）→ 音频与页面天然同源。
 * 本脚本降级为**补跑/兜底工具**（历史日期补写、管线 LLM 失败后重试）：
 *   读 daily_reports/<date>/<date>.json → LLM → 写回 JSON
 *   → 重渲染 HTML/MD → 重写口播稿（decision_audio_script.txt）。
 *
 * ⚠️ 重渲染必须**接回已有音频元数据**：daily 已产出 mp3 时，旧的 renderHtml 未传
 *    audio/decisionAudio → 播放器整块消失（2026-12-06 线上事故）。
 *    因此重渲染前从上一版 HTML 恢复 src / 时长 / 段落，且只在 mp3 实际存在时接回。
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
import { generateCoreTakeaway, needsCoreTakeaway } from "../lib/services/assemble/takeaway";
import { recoverAudioMeta, recoverRenderTime } from "./lib/audio-meta";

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
  // TAKEAWAY_FORCE=1：已有值也重渲染（跳过 LLM）—— 用于修复「页面丢了音频」这类
  // 产物级事故（2026-12-06：事后重渲染未接回 audio → 播放器消失）。
  const force = process.env.TAKEAWAY_FORCE === "1";
  const existing = (report.brief?.core_takeaway ?? "").trim();
  if (existing && !force) {
    console.log(`[takeaway] ${date} 已有 core_takeaway，保留人工版本，跳过`);
    return;
  }

  let takeaway = existing;
  if (!existing) {
    if (!needsCoreTakeaway(report)) {
      console.warn(`[takeaway] ${date} 无 priorities，跳过（不造判断）`);
      return;
    }
    if (backend === "dump" || backend === "replay") {
      console.warn(`[takeaway] LLM_BACKEND=${backend}（无真实 LLM），跳过；CI 需设 deepseek`);
      return;
    }

    const llm = new LlmAdapter(backend as never);
    const generated = await generateCoreTakeaway(report, {
      llm,
      log: {
        info: (stage, msg) => console.log(`[${stage}] ${msg}`),
        warn: (stage, msg) => console.warn(`[${stage}] ${msg}`),
        error: (stage, msg) => console.error(`[${stage}] ${msg}`),
      },
    });
    if (!generated) return; // 生成失败 / 校验不过：原样保留，不发任何产物
    takeaway = generated;

    // 1) 写回 JSON（单一真源）
    report.brief!.core_takeaway = takeaway;
    await fs.writeText(path, JSON.stringify(report, null, 2));
  } else {
    console.log(`[takeaway] ${date} 已有 core_takeaway，TAKEAWAY_FORCE=1 → 仅重渲染并接回音频`);
  }
  if (!takeaway) return;

  // 2) 重渲染 HTML / MD / 详情页（与 npm run render 同源）
  //    ⚠️ 必须接回 daily 已产出的音频，否则重渲染后播放器整块消失（2026-12-06 事故）。
  const prevHtml = await fs.readText(`daily_reports/${date}/${date}.html`);
  const restored = await recoverAudioMeta(fs, date, prevHtml);
  // 同时还原「数据截至」时刻：否则重渲染会写成本次执行的时刻，改写历史期元信息。
  const now = recoverRenderTime(date, prevHtml);
  const injection = now ? renderInjectionFromEnv(now) : renderInjectionFromEnv();
  const withIds = assignItemIds(report);
  const html = renderHtml(withIds, { ...injection, ...restored });
  const md = renderMarkdown(withIds);
  await fs.writeText(`daily_reports/${date}/${date}.html`, html);
  await fs.writeText(`daily_reports/${date}/${date}.md`, md);
  await fs.writeText(`site/${date}/${date}.html`, html);
  for (const p of detailPagesOf(withIds)) {
    await fs.writeText(`daily_reports/${date}/i/${p.id}.html`, p.html);
    await fs.writeText(`site/${date}/i/${p.id}.html`, p.html);
  }

  // 3) 重写口播稿（页面/口播同源；⛔ 不能只改 HTML）
  //    注意：脚本是事后补跑，已合成的 mp3 不会重录 —— 音频含 takeaway 由管线 ⑦.16 保证。
  const script = assembleDecisionBriefingScript(report, { attentionMulti: injection.attentionMulti });
  if (script) await fs.writeText(`daily_reports/${date}/decision_audio_script.txt`, script.script);

  const restoredNote = restored.decisionAudio ? "（已接回已有音频）" : "";
  console.log(`[takeaway] ✅ ${date} 已写入并同步 HTML/MD/口播稿${restoredNote}：${takeaway}`);
}

main().catch((e) => {
  // 顶层兜底：本脚本永远不阻断 daily 发布
  console.warn(`[takeaway] 未预期错误，跳过（不阻断发布）：${e instanceof Error ? e.message : String(e)}`);
});
