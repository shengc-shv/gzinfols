/**
 * 核心判断的业务落点（core_takeaway，≤50 字）。
 *
 * 2026-12-04 sc 授权突破零 LLM；2026-12-06 从 scripts/takeaway.ts 前移到管线：
 * 🔴 必须在 **C8 口播/TTS 之前**生成 —— 否则音频先合成、takeaway 后补，
 *    结果「页面有、口播稿有、mp3 里没有」，且事后重渲染会丢掉 audio meta
 *    （2026-12-06 实听：页面播放器整块消失）。
 *
 * 边界：
 *  - 只读 brief.priorities / hero_line，不新增事实、不写数字、不给操作建议；
 *  - 已有非空 core_takeaway（人工版本）→ 不覆盖，直接返回；
 *  - 无 priorities / LLM 空输出 / 超长 / 含建议词 / 抛错 → null（调用方原样降级）；
 *  - 本模块纯服务：不读 env、不写盘、不打 console。
 */
import type { DailyReport } from "../../contracts/report";
import type { LlmPort, Logger } from "../../contracts/pipeline";

export const MAX_TAKEAWAY = 50;

export interface TakeawayDeps {
  llm: LlmPort;
  log?: Logger;
}

/** 归纳纪律（sc 2026-12-03）：只归纳真实关联，无共性分簇列述，⛔ 不编统一主线/不反向。 */
export function buildTakeawayPrompt(report: DailyReport): string {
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
export function validateTakeaway(raw: string): string | null {
  const t = (raw ?? "")
    .replace(/^[\s"「『]+|[\s"」』]+$/g, "")
    .replace(/\r?\n/g, "")
    .trim();
  if (!t || t.length > MAX_TAKEAWAY) return null;
  if (/建议|应当|应尽快|需要立即|务必/.test(t)) return null;
  return t;
}

/** 是否需要生成：有 brief.priorities 且尚无人工版本。 */
export function needsCoreTakeaway(report: DailyReport): boolean {
  return !!report.brief?.priorities?.length && !(report.brief?.core_takeaway ?? "").trim();
}

/**
 * 生成 core_takeaway。失败一律返回 null（绝不抛错、绝不阻断发布）。
 */
export async function generateCoreTakeaway(
  report: DailyReport,
  deps: TakeawayDeps,
): Promise<string | null> {
  if (!needsCoreTakeaway(report)) return null;
  try {
    const raw = await deps.llm.complete({
      system: "你是银行零售决策简报编辑，只做事实归纳，不给操作建议。",
      prompt: buildTakeawayPrompt(report),
      stage: "brief",
      temperature: 0.2,
      maxTokens: 220,
    });
    const takeaway = validateTakeaway(raw);
    if (!takeaway) {
      deps.log?.warn(
        "takeaway",
        `LLM 输出未通过校验（空/超长/含建议词），跳过：${(raw ?? "").slice(0, 80)}`,
      );
      return null;
    }
    deps.log?.info("takeaway", `业务落点判断已生成：${takeaway}`);
    return takeaway;
  } catch (e) {
    deps.log?.warn(
      "takeaway",
      `LLM 调用失败，跳过（不阻断发布）：${e instanceof Error ? e.message : String(e)}`,
    );
    return null;
  }
}
