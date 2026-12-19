/**
 * 单独重合成新版「重点经营情报」音频（`decision-briefing-<date>.mp3`）。
 *
 * 场景（2026-12-09 外科手术式修复）：报告 JSON 被人工修正后，页面与口播稿已更新，
 * 但 mp3 仍是修改前的播报内容 —— 页面念 A、音频念 B。本脚本按**当前 JSON**
 * 重新拼稿并合成，产物路径与 daily 完全一致（适配器负责双写 daily_reports/ 与 site/）。
 *
 * 不做的事：不改 JSON、不重渲染 HTML、不重跑采集/LLM。
 *
 * Usage:
 *   REPORT_DATE=2026-12-09 npm run tts:decision
 *   （需要 TENCENTCLOUD_SECRET_ID / KEY；与 daily 的新版播报同一条链路）
 */
import "./_env";
import { NodeFsAdapter, SystemClock } from "../lib/adapters";
import { TtsAdapter } from "../lib/adapters/tts";
import type { DailyReport } from "../lib/contracts/report";
import { assembleDecisionBriefingScript } from "../lib/services/voice/decision-briefing";
import { renderInjectionFromEnv } from "../lib/orchestrator";
import { setReportLocale } from "../lib/services/render/locale";

async function main() {
  const fs = new NodeFsAdapter();
  const date = process.env.REPORT_DATE || new SystemClock().todayKey();
  setReportLocale(process.env.REPORT_LOCALE);

  const report = await fs.readJson<DailyReport>(`daily_reports/${date}/${date}.json`);
  if (!report) throw new Error(`未找到 daily_reports/${date}/${date}.json（先准备该期产物）`);

  const briefing = assembleDecisionBriefingScript(report, {
    attentionMulti: renderInjectionFromEnv().attentionMulti,
  });
  if (!briefing) throw new Error(`${date} 无可用 brief 内容，无法拼口播稿`);

  // 稿子与音频必须同源：先落稿，再按同一份 script 合成
  await fs.writeText(`daily_reports/${date}/decision_audio_script.txt`, briefing.script);

  const tts = new TtsAdapter();
  const r = await tts.synthesize(briefing.script, date, {
    backendChain: "tencent",
    fileBase: `decision-briefing-${date}`,
  });
  console.log(
    `[tts:decision] ✅ ${date} 已重新合成：${r.bytes} bytes / ${r.backend} / 稿 ${briefing.script.length} 字`,
  );
}

main().catch((e) => {
  console.error(`[tts:decision] ❌ 失败：${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
});
