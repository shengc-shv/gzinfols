/**
 * 核心判断的业务落点（core_takeaway，≤80 字）。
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
import { takeawayProblems } from "./judge-lint";

export const MAX_TAKEAWAY = 80;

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
  // 同源约束（2026-12-15 sc 拍板）：落点必须看着核心判断写，恢复 12-03 手写时的协同关系。
  // 12-04 改 CI 自动生成后两块各看各的材料 → 核心讲旧风险、落点讲当日三条重点，各说一套。
  const core = report.brief?.core_judgment?.trim() || "（本期无核心判断）";
  return `你是某股分行零售决策简报的编辑。请读下面的核心判断与当日重点，写一句「业务落点判断」，让行长 30 秒内知道这些变化合起来意味着什么、该盯哪条线。

【必须遵守】
0. 🔴 **必须与【核心判断】同源**：落点是核心判断的业务落点，不得另起一套主线或引入与之无关的主题；核心判断没提的方向，落点也不得凭空拔高为主线。
1. 🔴 **优先归纳成一句**：先找几条重点之间的共同经营含义，能用一句话说清就只写一句。**分簇是最后手段**——只有在几条确实分属不同经营条线、且找不到任何共同落点时才用（如「财富端…；信贷端…」），**不得因为要点多就习惯性分簇**。
1b. ⛔ **不要复述事项**：分簇时每簇写的是「该盯什么/意味着什么」的判断，不是把当天重点换个说法再念一遍；不得逐条罗列「变化＋事实」，也不得照抄重点里的主体和数字。落点比重点高一层，读完应得到重点里没有的一句判断。
2. ⛔ 不得编造统一主线，不得得出与单条证据相反的结论（例：稳市信号 + 存款定期化 + 风险指数回落，不能说"风险偏好全面回升"——存款定期化恰是风险偏好下降）。
3. 只写事实归纳与经营落点，⛔ 不写操作建议/行动指令（如"建议…""应当…"）。
4. 只用给定的信息，不新增事实、不写具体数字、不出现具体银行名称（含「广州分行」「我行」「本行」等自指称谓）。
5. 输出**一行纯文本**，${MAX_TAKEAWAY} 字以内（含标点），不要引号、不要前缀、不要解释。

【当日定调】${hero}
【核心判断（落点必须与它同源）】${core}
【今日重点】
${pri}

直接输出这一句判断：`;
}

/** 严格校验：单行、≤80 字、无换行、无操作建议词。 */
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
        `LLM 输出未通过校验（空/超长/含建议词），跳过：${(raw ?? "").slice(0, 120)}`,
      );
      return null;
    }
    // 2026-12-29 方案 B：出处校验与判断层同一真源（主题须在 core_judgment 出现、数字须有出处）
    const problems = takeawayProblems(takeaway, report.brief?.core_judgment ?? "", report.brief?.priorities ?? []);
    if (problems.length) {
      deps.log?.warn("takeaway", `落点出处校验未通过（${problems.join("；")}），跳过：${takeaway}`);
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
