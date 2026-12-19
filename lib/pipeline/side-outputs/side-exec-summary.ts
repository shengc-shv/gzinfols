/**
 * 必读 / 商机 / hero_line 执行摘要（PR4 引入，PR6 SKIP_AI 模式统一收口）。
 *
 * 模式自适应：
 * - AI 模式：先读 store.json（若已有 → 复用，零 LLM）；否则用 buildTwoDayExecPool +
 *   generateExecutiveSummary 拼 2 天窗口 → 覆盖 PASS2 产出 → writeStore 持久化
 * - SKIP_AI 模式：仅从 store.json 复用（无 LLM 路径）
 *
 * 行为完全对齐原 daily.ts main 200-220 行的双分支。
 */

import type { ArticleInput } from "../../contracts/article";
import type { DailyReport, InsightFunnel, MustReadFunnel, ReportItem } from "../../contracts/report";
import { applyDisplayCaps } from "../../services/assemble/display-cap";
import { sectionsUrlSet } from "../../services/assemble/judge-trace";
import {
  buildExecutiveFromScores,
  applyRelevanceGuardrail,
  dedupeExecutiveCrossSection,
  type ExecutiveSummary,

  generateExecutiveSummary,
  writeHeroLine,
} from "../../services/enrich/executive-summary";
import { mergeStoredExecutive } from "../../services/assemble/merge-executive";
import { loadExecStore, writeExecStore } from "../../adapters/persistence";
import { dedupeExecAgainstSections } from "../../services/enrich/dedupe-sections";
import { buildTwoDayExecPool, collectTwoDayArticles } from "../../services/enrich/exec-pool";
// 二期：动态经营重点（加载/降级在 pipeline/focus-context，匹配评分在服务层）
import { loadFocusForRun } from "../focus-context";
import type { HistoryStore } from "../../services/memory/history";
import type { FilterResult, PipelineDeps } from "../../contracts/pipeline";
import type { PipelineContext } from "../../contracts/pipeline";
// 内容记忆与去重（2026-09-02）：生成前注入提示、生成后确定性过滤
import { buildMemoryBrief, formatMemoryBrief } from "../../services/memory/event-memory";
import { applyMemoryGuard } from "../../services/memory/exec-guard";
import { loadEventMemory, saveEventMemory } from "../../adapters/persistence";
// 口播逐条拼接口径（2026-09-25 下沉到服务层，与跨段收敛层共用同一份实现）
import {
  MR_CONNECTORS,
  groupedInsightsSpeech,
  heroSpeechLine,
  insightSpeechAligned,
  mustReadSpeechLine,
  riskSpeechLine,
} from "../../services/voice/speech-lines";

/**
 * 口播记忆对齐（2026-09-09）：去重之后、写盘之前，把 spoken_* 整块文本改为
 * 「由去重后的卡面数组确定性派生」，保证「几条卡面 → 几句口播」1:1 由构造保证，
 * 杜绝 HTML 卡面与音频条数分叉；同时修复 risk 被去重后口播仍念的孤儿口播。
 * 纯函数、零 LLM；connectors 轮换衔接缓解逐条拼接的生硬感。
 *
 * （2026-09-25）逐条拼接的口径下沉到 `services/voice/speech-lines.ts`：
 * 口播跨段收敛层（`services/voice/condense.ts`）要按**同一口径**定位重复片段，
 * 两处各写一套必然漂移，故单一实现在服务层，此处只做编排。
 */
export function syncNarration(
  exec: ExecutiveSummary,
  opts?: {
    /**
     * 商机候选里**未入选**的 topic（记忆判重跳过 + 选满即停未评估）。
     * 2026-10-24 实测：LLM 稿会讲这些已被去重挡掉的条目（「理财规模重回扩容」），
     * 导致口播与卡片不一致 —— 拿这个清单做「防讲被去重内容」判据。
     */
    unplayedInsightTopics?: readonly string[];
  },
): ExecutiveSummary {
  const out: ExecutiveSummary = { ...exec };

  // hero（2026-09-26）：**LLM 产出优先** —— 它比卡面 hero_line 多出建议动作句（09-25 实证），
  // 故此处不像 insights/must_read/risk 那样 1:1 覆盖卡面。
  // 仅在 spoken_hero 缺失时兜底派生 —— 定调被「池内补位」后 exec-guard 会清空 spoken_hero，
  // 若无兜底，「今日定调」口播段会整段消失（实证：09-24 / 09-26 两期皆缺）。
  const heroFallback = heroSpeechLine(exec.hero_line);
  out.spoken_hero = exec.spoken_hero?.trim() ? exec.spoken_hero : heroFallback || undefined;

  // ---- 必读段先算（商机口播要用它做「事实锚去重」的兜底）----
  const mr = exec.must_read ?? [];
  out.spoken_must_read = mr.length
    ? mr
        .map((m, i) =>
          mustReadSpeechLine(m, i === 0 ? "" : MR_CONNECTORS[(i - 1) % MR_CONNECTORS.length]),
        )
        .join("")
    : undefined;

  // 商机口播（2026-09-28 sc 口径）：**LLM 的 spoken_insights 优先** —— 它按客群归并成
  // 3~4 条、不念商户名（「哪类客群、什么方向」）；缺失时才由卡面按客群归并兜底派生。
  //
  // 🔴 2026-10-23 sc 修订：LLM 稿不再**无条件**采用 —— 必须先与最终卡片**对齐**
  //（`insightSpeechAligned`：防漏 + 防多讲）。10-23 事故：稿子讲了 6 条、卡片经互斥过滤
  // 只剩 1 条，领导听到 6 条翻手机只看到 1 条 → 口播与卡面不同源。
  // 不对齐时回退确定性派生，并把「必读已念的数字事实」从商机段剔除（B 修订版：
  // 同一事件双视角都保留，但事实本身不重复念）。
  const ins = exec.insights ?? [];
  const detSpeech = ins.length ? groupedInsightsSpeech(ins, { mustReadSpeech: out.spoken_must_read }) : "";
  if (!ins.length) {
    out.spoken_insights = undefined; // 无商机卡 → 口播同步置空（与 risk 同口径，不留孤儿口播）
  } else {
    const llmSpeech = exec.spoken_insights?.trim() ?? "";
    if (llmSpeech && insightSpeechAligned(llmSpeech, ins, opts?.unplayedInsightTopics)) {
      out.spoken_insights = llmSpeech;
    } else {
      // 回退确定性派生；若剔除事实锚后整段为空 → 保持 undefined（不产出孤儿口播）
      out.spoken_insights = detSpeech || undefined;
    }
  }

  // risk 1:1（去重清空则口播同步清空，消除孤儿口播）
  if (exec.risk) {
    out.spoken_risk = riskSpeechLine(exec.risk);
  } else {
    out.spoken_risk = undefined;
  }

  return out;
}

/**
 * B-1：从 keyword-funnel 的 filterResults 提取 risk_tracker 命中的条目，
 * 作为 LLM risk 段的"已识别候选"输入。
 * 取最高 priority（风险 S > A > B）作为条目的 priority 字段。
 *
 * 2026-11-28 规格修复：原实现 title = r.matched.join(" / ") || url，
 * 即拿「命中的关键词拼接串」或「URL」冒充新闻标题（articles 参数还被闲置），
 * LLM 据此写出的风险 topic 会失真。改为：
 *  - title 一律取原始文章真实标题（title_cn 优先，其次 title）；
 *  - 关键词命中降级为独立 matched 字段（规则线索，非事实）；
 *  - evidence 取原文 excerpt/summary 前 120 字（可溯源片段）；
 *  - 只有 articles 里确实找不到该 url 时才用 url 兜底，且显式标注，不冒充标题。
 */
export type RiskCandidate = {
  title: string;
  url?: string;
  trackers: string[];
  matched: string[];
  evidence?: string;
  priority: string;
};

export function extractRiskCandidates(
  filterResults: Map<string, FilterResult>,
  articles: ArticleInput[],
  _report: DailyReport,
): RiskCandidate[] {
  const byUrl = new Map<string, ArticleInput>();
  for (const a of articles) if (a.url && !byUrl.has(a.url)) byUrl.set(a.url, a);
  const out: RiskCandidate[] = [];
  const PRIO: Record<string, number> = { S: 0, A: 1, B: 2 };
  for (const [url, r] of filterResults) {
    if (!r.risks || r.risks.length === 0) continue;
    const trackers = r.risks.map((x) => x.tracker);
    const priority = r.risks.reduce(
      (best, x) => (PRIO[x.priority] < PRIO[best] ? x.priority : best),
      "B",
    );
    const article = byUrl.get(url);
    const realTitle = article?.title_cn?.trim() || article?.title?.trim() || "";
    const evidence = (article?.excerpt || article?.summary || "").trim().slice(0, 120);
    out.push({
      title: realTitle || url,
      ...(url ? { url } : {}),
      trackers,
      matched: r.matched,
      ...(evidence ? { evidence } : {}),
      priority,
    });
  }
  // 按 priority S > A > B 排序，最多取 5 条
  out.sort((a, b) => PRIO[a.priority] - PRIO[b.priority]);
  return out.slice(0, 5);
}

/**
 * 定调审计的「展示清单」素材（2026-10-06 sc 口径）。
 *
 * sc 口径原文：「他的内容，虽然不一定出现在必读和商机里面，但还是得出现在展示出来的
 * 资讯清单里面的。」
 *
 * 组成（与页面最终呈现同口径）：
 *  - 板块卡：`applyDisplayCaps` 的**预测结果** —— exec 摘要生成在展示限额**之前**，
 *    这一步让素材面等于最终页面，避免拿「将被限额砍掉的条目」当作出处（纯函数，无副作用）；
 *  - 必读 / 商机 / 风险：用**本次定稿**的（它们同样展示在页面上）。
 */
function buildDisplayGroundingTexts(
  report: DailyReport,
  ex: ExecutiveSummary,
  ctx: PipelineContext,
): string[] {
  const out: string[] = [];
  const capped = applyDisplayCaps(report, ctx);
  for (const arr of Object.values(capped.sections as unknown as Record<string, ReportItem[]>)) {
    for (const it of arr ?? []) out.push(`${it.title_cn ?? ""} ${it.summary ?? ""}`);
  }
  for (const m of ex.must_read ?? []) out.push(`${m.title ?? ""} ${m.why ?? ""}`);
  for (const it of ex.insights ?? []) out.push(`${it.topic ?? ""} ${it.impact ?? ""}`);
  if (ex.risk) out.push(`${ex.risk.topic ?? ""} ${ex.risk.evidence ?? ""} ${ex.risk.impact ?? ""}`);
  return out.filter((t) => t.trim());
}

/**
 * 应用执行摘要到 report。
 * 返回新 report（不 mutate 入参）。
 * 失败不抛错（与原 main 一致：生成失败时沿用 PASS2 产出）。
 */
export async function buildExecutiveSummary(
  report: DailyReport,
  history: HistoryStore,
  articles: ArticleInput[],
  ctx: PipelineContext,
  filterResults: Map<string, FilterResult> | undefined,
  deps?: Pick<PipelineDeps, "llm">,
): Promise<DailyReport> {
  const date = ctx.date;
  // 跨层级去重：必读头条已涵盖的事件，资讯板块不再重复展开（2026-08-30 用户）。
  // 包住所有 return，确保各分支（SKIP_AI 复用/兜底、REGEN=0、AI 生成）统一生效。
  const finalize = (r: DailyReport): DailyReport => dedupeExecAgainstSections(r);
  const stored = loadExecStore(date);
  // 两天（今天 + 昨天）可评分池：兜底与护栏都基于它。
  // 必要性：用户 6-8 点跑，跨天判重后「今天」常只剩十余条低信号新条目，
  // 只看今天会让兜底产出空必读；昨日白天的重要条目须从历史库捞回（2026-08-29）。
  // D1（2026-12-19）：enforce（默认）下判断层材料边界 = 当日终稿 sections（读者能看到的板块清单）。
  // shadow/off 不改变行为（仍用完整两日池），保证回检对比与可回滚。
  const traceEnforce = (ctx.config.judgeTraceGate ?? "enforce") === "enforce";
  const sectionsAllowed = traceEnforce ? sectionsUrlSet(report) : null;
  const inSections = (u: unknown): boolean => !sectionsAllowed || (typeof u === "string" && sectionsAllowed.has(u));
  const twoDayPool = (() => {
    const raw = collectTwoDayArticles({ history, articles, today: date });
    return sectionsAllowed ? raw.filter((a) => inSections(a.url)) : raw;
  })();

  /**
   * 二期：本期生效的经营重点（动态加权）。
   *
   * 加载与降级都在 `pipeline/focus-context` 里做（同一份也被首页打标取用）：
   * 开关关闭 / 配置缺失 / JSON 损坏 / 全部过期 → 空数组 → 池内排序与必读重排
   * 完全退回一期口径（两者内部都不进入匹配）。
   */
  const focusCtx = loadFocusForRun(date, ctx.config.focusEngine, ctx.log);
  const focusItems = focusCtx.items;

  // —— 内容记忆与去重（2026-09-02）——
  // 解决「同一事件连续多天重复口播」：生成前把近期已播报事件告诉 LLM（含建议
  // 切入角度），生成后再用确定性闸门过滤掉无增量的重复表述。
  // 总开关 EVENT_MEMORY=0 可整体关闭（回滚用；由组合根注入 ctx.config）。
  const memoryOn = ctx.config.eventMemory;
  let memStore = memoryOn ? loadEventMemory() : null;
  /**
   * 记忆写入绑定「上线 run」（2026-09-03）：只有会被 publish 到 gh-pages 的 run
   * （schedule 首发 / dispatch publish=true）才把播报落盘 ——
   *   - today 暂存区恒等于 gh-pages 实际内容（此前 = 当天最后一次 build run，
   *     可能与用户真正收到的版本不一致，结算口径失真）；
   *   - 本地 / 验证 / schedule 同日后续 build（PUBLISH_RUN 非 true）只读不写：
   *     预分析本地 SKIP_AI daily 不再污染 data/event-memory.json；
   *     测试重试不覆盖正式版 today。
   * 结算（beginDay）不受影响：它发生在 guard 内，结算结果随上线 run 的
   * saveEventMemory 一起落盘（每天首个上线 run 结算昨天 → 当天必然发生）。
   */
  const publishRun = process.env.PUBLISH_RUN === "true";
  /** 把本次播报写回记忆库（幂等：同一天重跑结果一致，见 beginDay）。 */
  const persistMemory = (): void => {
    if (publishRun && memoryOn && memStore) {
      // 给暂存区盖上「本 run」指纹（2026-09-03）：today.runId 与 mark-delivered
      // 记录的 deliveries.reportRunId 对账，次日结算前可证明「将结算的内容 =
      // 人工推送时 gh-pages 上的版本」（见 deliverySettlementGate）。
      const runId = process.env.GITHUB_RUN_ID ?? "";
      if (runId) {
        memStore = {
          ...memStore,
          today: { ...(memStore.today ?? { date, entries: [] }), runId },
        };
      }
      saveEventMemory(memStore, { today: date });
    }
  };
  /**
   * 对一份 ExecutiveSummary 跑记忆去重 + 兜底；失败一律放行原产出。
   *
   * 2026-10-03（sc 同意的「方案 A：二次 LLM 定调」）：定调若被**规则**改写过
   * （`heroRewriteNeeded` —— 悬空维度剔除 / 全悬空重归纳），且有 LLM 可用，就带着
   * **定稿后的必读 / 商机 + 各自的分行相关性分值**再请它写一次（质量对齐正常路径）。
   * 重写结果仍须通过「维度可回溯」校验；任一环节失败都保留规则产出 —— **绝不阻断发布**。
   */
  /** 商机漏斗埋点（guard 内产生，写 report 时落盘；2026-10-23 sc）。 */
  let lastInsightFunnel: InsightFunnel | undefined;
  /** 必读漏斗埋点（2026-10-27 sc）。 */
  let lastMustReadFunnel: MustReadFunnel | undefined;
  const guard = async (ex: ExecutiveSummary): Promise<ExecutiveSummary> => {
    // 去重后统一对齐口播（1:1 由卡面派生，零 LLM）——记忆关闭时也不放过，保证预览一致
    if (!memoryOn || !memStore) return syncNarration(ex);
    // 展示清单素材（2026-10-06 sc 口径）：定调只能引用**页面真的会展示**的内容。
    // 板块卡用 `applyDisplayCaps` 的预测结果（纯函数，与最终页面同口径，宁准勿多）；
    // 必读/商机/风险用**本次定稿**的（也在页面上展示）。
    const displayTexts = buildDisplayGroundingTexts(report, ex, ctx);
    try {
      const g = applyMemoryGuard({
        exec: ex,
        store: memStore,
        today: date,
        // 必读段按 url 回查池内 summary 重算关联度（定调兜底已改为「必读+商机归纳」，不再用池）
        pool: twoDayPool,
        // 定调审计素材面 = 展示清单（更严；缺省时 exec-guard 退回两天池口径）
        displayTexts,
        // D1 方案 2：基础 3 条必读收可读档位（enforce 时生效）
        requireReadableTier: traceEnforce,
        // 2026-09-14（C-3）：播报时刻由组合根注入的时刻显式换算（服务层不隐式读时钟）
        now: ctx.startTime,
      });
      memStore = g.store;
      if (g.insightFunnel) lastInsightFunnel = g.insightFunnel;
      if (g.mustReadFunnel) lastMustReadFunnel = g.mustReadFunnel;
      for (const line of g.log) ctx.log.info("exec", line);
      let out = g.exec;
      if (g.heroRewriteNeeded) {
        const llm = deps?.llm;
        const better = llm
          ? await writeHeroLine(
              { ...out, displayTexts },
              (systemPrompt: string, userPrompt: string) =>
                llm.complete({ system: systemPrompt, prompt: userPrompt, stage: "executive" }),
            )
          : "";
        if (better) {
          out = { ...out, hero_line: better, spoken_hero: undefined };
          ctx.log.info("exec", `🧠 定调：标记重写 → 二次 LLM 重写 → ${better}`);
        } else {
          ctx.log.info(
            "exec",
            "🧠 定调：二次 LLM 重写未采用（LLM 不可用 / 重写后仍有方面在展示清单里找不到出处）→ 保留原定调",
          );
        }
      }
      return syncNarration(out, { unplayedInsightTopics: g.unplayedInsightTopics });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      ctx.log.warn("exec", `⚠️ 内容记忆去重异常（放行原产出）: ${msg}`);
      return syncNarration(ex);
    }
  };

  // SKIP_AI 分支：仅复用 store，不调 LLM
  if (ctx.mode.kind === "skip-ai") {
    if (stored && (stored.must_read?.length || stored.insights?.length)) {
      const before = { must: report.must_read.length, ins: report.insights.length };
      const next = mergeStoredExecutive(report, await guard(stored));
      ctx.log.info(
        "exec",
        `🧠 SKIP_AI 复用 store.json 执行摘要：必读 ${before.must}→${next.must_read.length} / 商机 ${before.ins}→${next.insights.length}`,
      );
      persistMemory();
      return finalize(next);
    }
    ctx.log.info(
      "exec",
      `ℹ️ SKIP_AI 无 store.json 执行摘要可复用（history/${date}/store.json 缺失或为空）`,
    );
    // 评分层兜底：无 store 时用分行相关性评分器确定性生成必读/商机，
    // 保证 SKIP_AI 下报告也以客户为中心（不空、不靠运气、房贷40年型必然置顶）。
    // 输入用「今天+昨天」两天池（twoDayPool），覆盖凌晨突发与昨日白天重要条目。
    const fallback = buildExecutiveFromScores(twoDayPool, date, focusItems);
    if (fallback.must_read.length || fallback.insights.length) {
      const next = mergeStoredExecutive(report, await guard(fallback));
      ctx.log.info(
        "exec",
        `🧠 SKIP_AI 评分层兜底生成：必读 ${next.must_read.length} / 商机 ${next.insights.length}`,
      );
      persistMemory();
      return finalize(next);
    }
    persistMemory();
    return finalize(report);
  }

  // AI 模式：默认重新生成 LLM（更符合"AI 开 = AI 跑"的用户预期）
  // 仅当 REGEN_EXEC=0 时才复用 store.json（CI 去重 / 失败恢复等显式场景）
  // REGEN_EXEC=1 显式声明"重生成"，与默认行为等价（用于脚本可读性）
  const regenMode = process.env.REGEN_EXEC ?? "1";  // 默认 "1"（重新生成）
  if (regenMode === "0" && stored && (stored.hero_line || stored.must_read?.length || stored.insights?.length)) {
    const next = mergeStoredExecutive(report, await guard(stored));
    if (stored.hero_line) next.hero_line = stored.hero_line;
    ctx.log.info(
      "exec",
      `🧠 AI 模式 + REGEN_EXEC=0 复用 store.json 执行摘要：${stored.must_read?.length ?? 0} 必读 / ${stored.insights?.length ?? 0} 商机`,
    );
    persistMemory();
    return finalize(next);
  }

  // 生成新执行摘要
  try {
    const rawPool = buildTwoDayExecPool({
      history,
      articles,
      report,
      today: date,
      now: ctx.startTime,
      // 空数组（引擎关闭/无配置/异常降级）→ 池内排序 = 一期口径
      ...(focusItems.length ? { focus: focusItems } : {}),
    });
    // D1（enforce）：LLM 只看到终稿 sections 里的条目（旧口径下 2 日池/kept 兜底里的
    // 昨日旧稿也会被喂进去 → 12-17 把 12-16 的房价稿挑成重點第 1）。
    const pool = sectionsAllowed
      ? {
          ...rawPool,
          finance: rawPool.finance.filter((x) => inSections(x.url)),
          gz: rawPool.gz.filter((x) => inSections(x.url)),
          ipo: rawPool.ipo.filter((x) => inSections(x.url)),
        }
      : rawPool;
    if (sectionsAllowed) {
      ctx.log.info(
        "exec",
        `🔒 判断层白名单（enforce）：LLM 材料池收窄到终稿 sections —— finance ${rawPool.finance.length}→${pool.finance.length} / gz ${rawPool.gz.length}→${pool.gz.length} / ipo ${rawPool.ipo.length}→${pool.ipo.length}`,
      );
    }
    // B-1：从 filterResults 提取 risk_tracker 候选，喂给 LLM 作为 risk 段输入
    const riskAll = filterResults
      ? extractRiskCandidates(filterResults, articles, report)
      : [];
    const riskCandidates = sectionsAllowed
      ? riskAll.filter((c) => inSections(c.url))
      : riskAll;
    if (riskCandidates.length > 0) {
      ctx.log.info("exec", `🎯 关键词层风险候选 ${riskCandidates.length} 条（喂给 LLM）`);
    }
    // 2026-08-31：此前漏传 ipo，exec 提示词里的 guangdong_ipo 槽位从未拿到输入 →
    // LLM 按「无则 null、不要编造」的指令恒回 null，口播只能靠 audio.ts 确定性兜底。
    if (pool.ipo.length > 0) {
      ctx.log.info("exec", `🏦 广东IPO 候选 ${pool.ipo.length} 条（喂给 LLM 的 guangdong_ipo 槽位）`);
    }
    // 内容记忆提示（去重第一道闸）：把近期已播报事件 + 建议切入角度写给 LLM，
    // 让它在生成阶段就避开重复表述；生成后还有一道确定性闸门（guard）。
    let memoryBrief: string | undefined;
    if (memoryOn && memStore) {
      try {
        // limit 8 → 20（2026-09-11 用户要求）：库内近 10 天已播报事件达 27 条，
        // 原上限 8 只覆盖最近 8 条（09-10 当天 11 条里都进不全），去重提示覆盖面不足。
        const brief = buildMemoryBrief(memStore, date, { lookbackDays: 10, limit: 20 });
        // 2026-10-25 sc：把「昨日定调」也注入 —— 定调不走事件判重、不写事件记忆，
        // 上面的 brief 覆盖不到它（10-25 实测：定调第一个方面与昨日逐字相同）。
        memoryBrief = formatMemoryBrief(brief, memStore.lastHeroLine);
        if (brief.length > 0 || memStore.lastHeroLine) {
          ctx.log.info(
            "exec",
            `🧠 记忆提示：${brief.length} 个近期已播报事件已告知 LLM` +
              `${memStore.lastHeroLine ? "（含昨日定调）" : ""}`,
          );
        }
      } catch {
        memoryBrief = undefined;
      }
    }
    if (!deps?.llm) throw new Error("AI 模式缺少 LLM 端口（deps.llm 未注入），走评分兜底");
    const execRunner = (systemPrompt: string, userPrompt: string) =>
      deps.llm.complete({ system: systemPrompt, prompt: userPrompt, stage: "executive" });
    let exec = await generateExecutiveSummary(
      {
        date,
        finance: pool.finance,
        gz: pool.gz,
        ...(pool.ipo.length > 0 ? { ipo: pool.ipo } : {}),
        ...(riskCandidates.length > 0 ? { riskCandidates } : {}),
        ...(memoryBrief ? { memoryBrief } : {}),
        // D5 洞察-来源一致性（INSIGHT_CONSIST 默认开）；关闭时 exec 侧不检查/不标 watch
        insightConsist: ctx.config.insightConsist !== false,
      },
      execRunner,
    );

    // 兜底（2026-08-31 修复）：LLM 静默返回空（空池 / 网络异常被吞 / 只回 1 条 IPO 类弱信号）
    // → 用「今天 + 昨天」2 天评分池确定性生成必读/商机/定调，保证「今日分析/定调」永不空、
    // 且与下方展示条目一致。与 SKIP_AI 分支共用同一 scorer，两条路径口径统一。
    const llHasContent = !!exec && ((exec.must_read?.length ?? 0) > 0 || (exec.insights?.length ?? 0) > 0);
    if (!llHasContent) {
      // 2026-09-05 诊断：区分「LLM 返回 null（异常/解析失败）」与「返回内容空壳」两类失败，
      // 具体原因看上面的 [exec-llm] 原始响应/盘点日志。
      if (!exec) {
        ctx.log.warn("exec", "🩺 LLM 返回 null（runLlm 异常或 JSON 解析失败，见 [exec-llm] 日志），回退 2 天评分兜底");
      } else {
        ctx.log.warn(
          "exec",
          `🩺 LLM 返回内容空壳（must_read ${exec.must_read?.length ?? 0} / insights ${exec.insights?.length ?? 0}），回退 2 天评分兜底`,
        );
      }
      const fb = buildExecutiveFromScores(twoDayPool, date, focusItems);
      ctx.log.info(
        "exec",
        `🔁 LLM 执行摘要为空/过薄，回退 2 天评分兜底（finance ${pool.finance.length}+gz ${pool.gz.length} → 必读 ${fb.must_read.length}/商机 ${fb.insights.length}）`,
      );
      if (!exec) {
        exec = fb;
      } else {
        // LLM 只回了弱信号（如仅 1 条 IPO 类定调、必读/商机空）→ 必读/商机/定调
        // 全用 2 天评分兜底（保证非空 + 与下方展示一致），仅保留 LLM 可能有效的
        // 风险 / IPO 口播段
        exec = {
          ...fb,
          ...(exec.risk ? { risk: exec.risk } : {}),
          ...(exec.guangdong_ipo ? { guangdong_ipo: exec.guangdong_ipo } : {}),
        };
      }
    }

    if (exec) {
      // 评分护栏：LLM 生成后按分行相关性重排必读 + 强制顶入硬规则条目，
      // 让「客户中心」不依赖 LLM 临场发挥（房贷40年型不可能被埋）。
      exec = applyRelevanceGuardrail(exec, twoDayPool, focusItems);
      // B7 边界互斥守卫：同一事件不得既必读/商机又风险（确定性去重，不靠 LLM 自觉）。
      exec = dedupeExecutiveCrossSection(exec);
      // 内容记忆闸门：过滤「昨天刚说过、今天无增量」的重复表述，
      // 必须重播的强制换角度，板块被去重掏空时分三级兜底补齐。
      exec = await guard(exec);
      const next: DailyReport = { ...report };
      // 商机漏斗埋点（2026-10-23 sc）：直接落盘，下次定位「商机为什么变少」不用翻日志
      if (lastInsightFunnel) next.insightFunnel = lastInsightFunnel;
      if (lastMustReadFunnel) next.mustReadFunnel = lastMustReadFunnel;
      if (exec.hero_line) next.hero_line = exec.hero_line;
      const mustRead = exec.must_read
        .filter((m) => !!m.url)
        .map((m) => ({ title: m.title, why: m.why, url: m.url as string }));
      // 兜底条目（评分器生成）可能无 url；有 url 才写盘（ReportMustRead.url 必填），
      // 全部无 url 时保留 report 原值，避免必读被静默清空
      if (mustRead.length) next.must_read = mustRead;
      if (exec.insights.length) {
        next.insights = exec.insights.map((it) => ({
          topic: it.topic,
          tags: it.tag ?? [],
          impact: it.impact,
          // 事实由头（2026-12-01）：AI 主路径透传，与 SKIP_AI 复用 store 口径一致
          ...(typeof it.basis === "string" && it.basis.trim() ? { basis: it.basis.trim().slice(0, 60) } : {}),
          ...(it.action ? { action: it.action } : {}),
          ...(it.segments && it.segments.length ? { segments: it.segments } : {}),
          ...(it.sources && it.sources.length ? { sources: it.sources } : {}),
          ...(it.watch && it.watch.length ? { watch: it.watch } : {}),
        }));
      }
      // M 层：风险落地（ExecRisk → DailyReport.risk）
      if (exec.risk) {
        next.risk = {
          topic: exec.risk.topic,
          evidence: exec.risk.evidence,
          impact: exec.risk.impact,
          ...(exec.risk.action ? { action: exec.risk.action } : {}),
          ...(exec.risk.url ? { url: exec.risk.url } : {}),
          ...(exec.risk.source ? { source: exec.risk.source } : {}),
          ...(exec.risk.sources && exec.risk.sources.length
            ? { sources: exec.risk.sources }
            : {}),
        };
      }
      writeExecStore(date, exec);
      ctx.log.info(
        "exec",
        `🧠 必读/商机/风险(今昨2天窗口)生成：${exec.must_read.length} 必读 / ${exec.insights.length} 商机 / ${exec.risk ? 1 : 0} 风险（输入 finance ${pool.finance.length} + gz ${pool.gz.length}）`,
      );
      persistMemory();
      return finalize(next);
    }
    ctx.log.info("exec", `ℹ️ 2天窗口执行摘要为空（沿用 PASS2 产出）`);
    persistMemory();
    return finalize(report);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    ctx.log.warn("exec", `⚠️ 2天窗口执行摘要生成失败: ${msg}`);
    // 2026-08-31：LLM 抛错同样回退 2 天评分兜底 —— 与「LLM 返回空」同口径，
    // 保证「今日分析/定调」永不空且与下方展示一致（此前沿用 PASS2 会重现薄产出问题）。
    try {
      const fb = buildExecutiveFromScores(twoDayPool, date, focusItems);
      if (fb.must_read.length || fb.insights.length) {
        const next = mergeStoredExecutive(report, await guard(fb));
        ctx.log.info(
          "exec",
          `🔁 LLM 异常回退 2 天评分兜底：必读 ${next.must_read.length} / 商机 ${next.insights.length}`,
        );
        persistMemory();
        return finalize(next);
      }
    } catch (e2) {
      ctx.log.warn(
        "exec",
        `⚠️ 评分兜底也失败（沿用 PASS2）: ${e2 instanceof Error ? e2.message : String(e2)}`,
      );
    }
    persistMemory();
    return finalize(report);
  }
}
