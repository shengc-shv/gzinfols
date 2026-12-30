/**
 * 管道编排（C1→C9 顺序）：把各服务按阶段串起来。
 *
 * 编排层只「调用服务 + 传递 deps」，不实现业务逻辑；业务规则全在各 lib/services/*。
 * B3 起编排顺序与 gzinfo 对齐（lib/pipeline/ai.ts + history-step + side-outputs）：
 *   采集 → 归一化 → 过滤 → AI 两阶段 → 组装 → 历史回流+滚动并入 → 旁路（必读/商机/广东IPO）
 *   → 口播稿/TTS → 渲染 → 发布。
 * 历史库：管线开头 load（跨天判重/prefill 用），history-step 中 merge+persist（gzinfo 同位）。
 */
import type { DailyReport, ReportItem } from "../contracts/report";
import type { PipelineContext, PipelineDeps } from "../contracts/pipeline";
import { ingestAll } from "../services/collect";
import { serializeIngest, deserializeIngest } from "./snapshot";
import { normalize } from "../services/normalize";
import { select } from "../services/select";
import { enrich } from "../services/enrich";
import { assembleReport } from "../services/assemble";
import { applySectionCaps, applyStockNewsCaps } from "../services/assemble/display-cap";
import { filterJudgeRefs, sectionsUrlSet } from "../services/assemble/judge-trace";
import { annotateDeltas } from "../services/assemble/delta";
import { applyCrossDayGate, type CrossDayHistoryDay } from "../services/enrich/cross-day-gate";
import { attachInsightAudit, auditInsights } from "../services/assemble/insight-consistency";
import { buildAttention } from "../services/assemble/attention";
import { buildBrief, promoteCriticalRisk } from "../services/assemble/brief";
import { fallbackRiskOf } from "../services/assemble/risk-fallback";
import { applyJudgeDraft, applyJudgeFallbackDraft, auditJudgeReport, runJudgeV2 } from "../services/assemble/judge-v2";
import { generateCoreTakeaway } from "../services/assemble/takeaway";
import { recalibrateImportance } from "../services/assemble/importance";
import { stripSelfOrgRefsInReport } from "../services/assemble/self-ref";
import { linkCoreRisk } from "../services/assemble/core-risk";
import { annotateMaturity } from "../services/assemble/maturity";
import { annotateItemMetadata } from "../services/assemble/item-metadata";
import { annotateFocus, collectSemanticCandidates } from "../services/assemble/focus-metadata";
import { refineFocusWithAi, type FocusSemanticMap } from "../services/business-focus/focus-semantic";
import { loadFocusForRun } from "./focus-context";
import { productCoverageOf, productCoverageSummary } from "../services/assemble/product-coverage";
import { mergeRollingAndSaveHistory } from "./history-step";
import { buildSideOutputs } from "./side-outputs/side-outputs";
import { renderHtml, renderMarkdown } from "../services/render";
import {
  assembleBriefingScript,
  assembleDecisionBriefingScript,
  type AudioMeta,
} from "../services/voice";
import { publishReport } from "../services/publish";
import { qualityGateIssues } from "../services/publish/quality-gate";
import {
  companyNameOf,
  pickSpokenItems,
  buildGdIpoPushLine,
  isIpoDisplayFocus,
} from "../services/classify/gd-ipo-spoken";
import { loadHistoryStore, loadExecStore, loadEventMemory, saveEventMemory, writeExecHeroLineStore, writeIpoPushLineStore, loadRecentReportSections, loadInsightStock, saveInsightStock } from "../adapters/persistence";
import { INSIGHT_STOCK_DAYS, INSIGHT_STOCK_MIN_SCORE, updateInsightStock } from "../services/select/insight-stock";
import { selectGlanceItems } from "../services/assemble/glance";
import { llmCallStats } from "../adapters/llm-log";
// 2026-12-09 B 方案：跨模块行情方向一致性（以 stock_recap 为准剔除冲突文章条目）
import { enforceMarketConsistency } from "../services/assemble/market-consistency";
import { dayGap, prevDateKey } from "../utils/time";
import {
  recordIpoVoicing,
  ipoShouldSkip,
  ipoPushExcludedCompanies,
} from "../services/memory/event-memory";

export interface RunOutput {
  report: DailyReport;
  html: string;
  markdown: string;
  speech: string;
  /** 旧版音频元数据（TTS 成功时才有；旧版播放器用） */
  audio?: AudioMeta;
  /** 新版「重点经营情报」独立音频（仅腾讯、单独文件名；失败则无播放器） */
  decisionAudio?: AudioMeta;
  paths: { reportPath: string; htmlPath: string; mdPath: string };
}

/** 完整管线：采集 → 归一化 → 漏斗 → 富集 → 组装 → 历史回流/滚动并入 → 旁路 → 口播/TTS → 渲染 → 发布。 */
export async function runPipeline(
  ctx: PipelineContext,
  deps: PipelineDeps,
): Promise<RunOutput> {
  // LLM 调用计数基线：末尾取差值 = 本次运行的调用次数
  // （适配器维护进程级计数，见 adapters/llm-log.ts；此前 ctx.stats.llmCalls 从未被写入 → 恒打印 0）
  const llmBase = llmCallStats();
  // 2026-12-30（省钱改造）：质量门内嵌到**付费步骤之前** —— 判断层后（attention/takeaway 之前）
  // 与落点后（TTS 之前）各查一次；不过直接抛错中止，后续付费步骤一分钱不花；同时把已生成的
  // 产物（含已付费 LLM 输出）落盘为 *.failed.json 供诊断/复用，不丢已花的钱。
  const assertPublishable = async (report: DailyReport, stage: string): Promise<void> => {
    let storeHeroLine: string | undefined;
    try {
      storeHeroLine = loadExecStore(ctx.date)?.hero_line;
    } catch {
      storeHeroLine = undefined;
    }
    const issues = qualityGateIssues(report, { ...(storeHeroLine ? { storeHeroLine } : {}) });
    if (!issues.length) return;
    ctx.log.warn(
      "quality-gate",
      `${stage} 阶段未过质量门（${issues.length} 项），中止后续付费步骤：` +
        issues.slice(0, 6).map((x) => `[${x.code}] ${x.where}`).join(" / "),
    );
    try {
      await deps.fs.writeJson(`daily_reports/${ctx.date}/${ctx.date}.failed.json`, {
        date: ctx.date,
        stage,
        issues,
        report,
      });
    } catch {
      // 诊断落盘失败不覆盖原始失败原因
    }
    throw new Error(
      `[quality-gate] ${ctx.date} ${stage} 阶段未通过（${issues.length} 项）：` +
        issues.slice(0, 6).map((x) => `[${x.code}] ${x.where}：${x.detail}`).join(" / "),
    );
  };
  // 输入快照（2026-12-30 P1）：同日重跑复用首次抓取结果 —— 同一批输入才能让 LLM 缓存命中，
  // 且不重复抓取；REUSE_SNAPSHOT=off 可强制刷新。
  let ingest: Awaited<ReturnType<typeof ingestAll>> | null = null;
  const snapshotPath = `data/snapshots/${ctx.date}.json`;
  if (ctx.config.reuseSnapshot !== false) {
    try {
      const snap = await deps.fs.readJson<unknown>(snapshotPath);
      ingest = deserializeIngest(snap);
      if (ingest) {
        ctx.log.info(
          "collect",
          `复用输入快照 ${snapshotPath}：${ingest.articles.length} 条（跳过重新抓取；REUSE_SNAPSHOT=off 可刷新）`,
        );
      }
    } catch {
      ingest = null;
    }
  }
  if (!ingest) {
    ingest = await ingestAll(ctx, { http: deps.http, crawlers: deps.crawlers });
    try {
      await deps.fs.writeJson(snapshotPath, serializeIngest(ingest));
    } catch {
      // 快照写入失败不影响本次运行
    }
  }
  const { articles, dropped } = normalize(ingest.articles, ctx);

  // 历史库先读（跨天标题判重 stage6 / prefillCache / exec 两天池共用同一份）
  const history = loadHistoryStore();
  const selected = await select(articles, ctx, { fs: deps.fs, history });

  const enriched = await enrich(selected.articles, ctx, { llm: deps.llm, history });
  const report = assembleReport(enriched, ctx);

  // —— gzinfo history-step：PASS2 摘要回流 → merge+persist → buildRolling → 滚动并入 ——
  const histStep = mergeRollingAndSaveHistory(report, selected.articles, history, ctx);

  // —— 增量三态基线快照（2026-11-28 修 A3 恒为续报）——
  // 🔴 必须在 buildSideOutputs **之前**读取：exec-guard 在里面会把本次播报写进 today
  // 暂存区并落盘（side-exec-summary 的 persistMemory）。若等到 ⑦.7 再读，读到的记忆库
  // 已含「本期自己」→ 每条命中自己 → 全站恒为续报（实测近 30 期：新增 0 / 有进展 0 / 续报 36）。
  // 这里拿的是一份「本次运行开始前」的快照，只给三态标注用，不参与判重与写入。
  const deltaBaseline = ctx.config.eventMemory ? loadEventMemory() : null;

  // —— gzinfo side-outputs：必读/商机/风险旁路（2 日窗口）+ 广东IPO 板块（绕过相关性 LLM）——
  // 股市复盘三卡 / 股市消息清单随 B4 接入。
  // —— ⑦ 展示限额（gzinfo daily.ts 第⑦步）：每源≤4 按价值排序、板块上限、gz 保底 ——
  // D1（2026-12-19）**enforce** 时板块限额前移到判断层之前：`buildSideOutputs` 里的 exec /
  // guard / 必读只看「读者最终能看到的板块清单」，被展示限额砍掉的条目不再进判断层候选。
  // shadow/off 仍走旧路径（先旁路、后限额），保证可随时回退（默认 enforce，2026-12-19 22:20 用户拍板）。
  // 股市面板限额始终留在末尾（`applyStockNewsCaps`），不影响判断层。
  // —— 商机库存（2026-12-20「新鲜优先，遗珠补位」）——
  // 开关 INSIGHT_STOCK（默认开）：账本读入、评分用原文摘录（S5 口径）、交付记录判消费。
  const insightStockOn = ctx.config.insightStock !== false;
  const articleExcerpt = new Map<string, string>();
  if (insightStockOn) {
    for (const a of [...(selected.articles ?? []), ...(articles ?? [])]) {
      if (a?.url && a.excerpt && !articleExcerpt.has(a.url)) articleExcerpt.set(a.url, a.excerpt);
    }
  }
  const traceGate = ctx.config.judgeTraceGate ?? "enforce";
  const sectionCapped = traceGate === "enforce" ? applySectionCaps(histStep.report, ctx) : histStep.report;
  const withSides = await buildSideOutputs(
    sectionCapped,
    histStep.history,
    selected.articles,
    articles,
    ingest.crawled,
    ctx,
    selected.filterResults,
    { llm: deps.llm, http: deps.http },
  );
  let capped = applyStockNewsCaps(withSides, ctx);
  // —— ⑦.4b 判断层 v2（整改 D3，2026-12-19）——
  // 开关 JUDGE_V2（默认 enforce，2026-12-19 23:00 用户拍板）：enforce 走同源生成（一次 LLM 产出
  // hero / core / priorities / must_read / insights，校验失败重试 1 次，再失败走 fallbackJudge
  // 确定性兜底），并跳过 ⑦.13 旧 brief 调用；shadow 只做确定性 lint 体检（见 ⑦.16b），不改产物；
  // off 回旧 exec + brief 双路径。
  const judgeV2Gate = ctx.config.judgeV2 ?? "enforce";
  let judgeV2Applied = false;
  if (judgeV2Gate === "enforce") {
    try {
      const res = await runJudgeV2(capped, {
        llm: deps.llm,
        log: ctx.log,
        date: ctx.date,
        // 写前留档：每次 LLM 原始输出先落盘（无论校验是否通过都不丢；CI 也用 artifact 保留）
        onAttempt: async (a) => {
          await deps.fs.writeText(`daily_reports/${ctx.date}/judge/${a.phase}-${a.attempt}.raw.txt`, a.raw);
          await deps.fs.writeJson(`daily_reports/${ctx.date}/judge/${a.phase}-${a.attempt}.json`, {
            date: ctx.date,
            attempt: a.attempt,
            phase: a.phase,
            raw: a.raw,
          });
        },
        // 2026-12-29 方案 A′：候选标「当日新增 / 近几日已播」，洞察优先当日新鲜线索
        ...(deltaBaseline ? { eventMemory: deltaBaseline } : {}),
        ...(insightStockOn
          ? {
              insightStock: {
                stock: loadInsightStock(),
                deliveries: loadEventMemory().deliveries ?? [],
                excerptByUrl: articleExcerpt,
              },
            }
          : {}),
      });
      if (res.draft.core_judgment || res.draft.priorities.length) {
        if (res.source === "fallback") {
          // 2026-12-23：兜底不得覆盖已成功的旧 exec 摘要（定调/必读/商机），并打醒目告警
          const keepExec = !!((capped.hero_line ?? "").trim() || capped.must_read?.length || capped.insights?.length);
          ctx.log.warn(
            "judge-v2",
            `⚠️ 判断层 v2 触发确定性兜底（${res.issues.length} 个 lint 问题）：` +
              `${keepExec ? "保留既有 exec 摘要（定调/必读/商机），仅 brief 由兜底填充" : "既有 exec 摘要为空，使用兜底完整产物"}；` +
              `问题：${res.issues.slice(0, 4).map((x) => `${x.rule}:${x.where}${x.reason ? `（${x.reason.slice(0, 90)}）` : ""}`).join(" / ") || "无"}`,
          );
          // 质量降级标记（2026-12-23）：落盘到 report.qualityWarnings → `npm run quality:gate` 发布前拦截
          capped = { ...capped, qualityWarnings: [...(capped.qualityWarnings ?? []), "judge-fallback"] };
        }
        capped = res.source === "fallback" ? applyJudgeFallbackDraft(capped, res.draft) : applyJudgeDraft(capped, res.draft);
        if (res.carry) {
          const baseFunnel = capped.insightFunnel ?? {
            candidates: capped.insights.length,
            played: capped.insights.length,
            skippedByMemory: 0,
            dualCandidates: 0,
            sameAsMustRead: 0,
            target: capped.insights.length,
          };
          capped = { ...capped, insightFunnel: { ...baseFunnel, carry: res.carry } };
        }
        judgeV2Applied = true;
        // 2026-12-29 方案 B · 定调单一真源：判断层定调落盘后同步回 store.executive.hero_line，
        // 消除「report.hero_line ≠ store.executive.hero_line」两套定调并存（12-22~12-29 连续 8 天不一致）。
        try {
          const prevExec = loadExecStore(ctx.date);
          if (prevExec && prevExec.hero_line !== capped.hero_line) {
            // ⚠️ 必须字段级写回：整份覆盖会抹掉同日的 stock_recap / stock_news（12-30 事故根因）
            writeExecHeroLineStore(ctx.date, capped.hero_line ?? "");
          }
        } catch {
          // 回填失败不阻断主流程；发布前质量门会兜底拦 HERO_SPLIT
        }
        ctx.log.info(
          "judge-v2",
          `判断层 v2 已写入（${
            res.source === "llm"
              ? "LLM 同源"
              : res.source === "llm-repaired"
                ? "LLM 定向修补"
                : res.source === "llm-salvaged"
                  ? `LLM 字段级兜底（替换 ${(res.salvagedFields ?? []).join("/")}）`
                  : "确定性兜底"
          }，尝试 ${res.attempts} 次）：` +
            `hero ${res.draft.hero_line.length} 字 / core ${res.draft.core_judgment.length} 字 / 重点 ${res.draft.priorities.length} 条 / ` +
            `必读 ${res.draft.must_read.length} 条 / 洞察 ${res.draft.insights.length} 条`,
        );
      } else {
        ctx.log.warn("judge-v2", "判断层 v2 无可用候选（sections 为空），保持旧判断层");
      }
    } catch (e) {
      ctx.log.warn(
        "judge-v2",
        `判断层 v2 接线异常（保持旧判断层，不影响发布）：${e instanceof Error ? e.message : String(e)}`,
      );
      // 质量降级标记（2026-12-23）：接线异常同样落标记，交给发布前质量门判断
      capped = { ...capped, qualityWarnings: [...(capped.qualityWarnings ?? []), "judge-v2-error"] };
    }
  }
  // 门禁 #1（判断层后）：不过就不进 attention/takeaway（LLM）与 TTS —— 先验收，后花钱
  if (ctx.config.earlyQualityGate) await assertPublishable(capped, "judge");

  // A5（2026-09-16 数据戳颗粒度）：把 select 算出的「每源 抓取 → 收录」带进报告，
  // 供渲染层透明展示覆盖度（复用同一次漏斗统计，口径一致，不额外计算）。
  if (selected.sourceStats?.length) capped.sourceStats = selected.sourceStats;

  // —— ⑦.5 广东IPO 健康度（gzinfo 同位；此前函数已定义但漏接线，2026-09-13 修复）——
  checkIpoHealth(capped, ctx);

  // —— ⑦.6 主板块覆盖度（2026-09-14 P0-2）：四主板块合计为 0 → 显式告警 ——
  // D5 tech 漏斗诊断（2026-12-19）：落一行「采集 → 漏斗保留 → 终稿 sections」定位是源里没有
  // 还是被关键词漏斗砍了；离线排查可用 `npm run tech:funnel`。
  {
    const techIn = articles.filter((a) => a.category === "tech").length;
    const techSel = selected.articles.filter((a) => a.category === "tech").length;
    const techOut = capped.sections.tech?.length ?? 0;
    ctx.log.info(
      "tech-funnel",
      `科技前沿漏斗：采集 ${techIn} 条（category=tech）→ 漏斗保留 ${techSel} 条 → 终稿 sections ${techOut} 条`,
    );
  }
  checkSectionCoverage(capped, ctx);

  // —— ⑦.7 A3 增量三态（2026-09-17）：标注「新增 / 有进展 / 续报」——
  // 复用**同一份事件记忆判重链**（findMatchingEvent + computeNovelty），不另立规则；
  // 记忆开关由组合根注入 ctx.config.eventMemory（服务层不直读 env）。关时跳过（页面不显示徽章）。
  //
  // 🔴 2026-11-28 校准：用**运行前快照** deltaBaseline（见上），并把「当天」排除出历史
  // （excludeDate）—— 否则本次播报命中自己，恒判续报；当天已 settle 进长期记忆的记录同理排除。
  // 同一天重跑同一份内容时，按真实历史重新判定（不锁首次结果，也不把自己当历史）。
  const deltaStore = deltaBaseline;
  let annotated = deltaStore ? annotateDeltas(capped, deltaStore, { excludeDate: ctx.date }) : capped;
  if (deltaStore) {
    const tally: Record<string, number> = { new: 0, changed: 0, followup: 0 };
    const lowConfidence: string[] = [];
    const marks = [
      annotated.heroDelta,
      ...annotated.must_read.map((m) => m.delta),
      ...annotated.insights.map((i) => i.delta),
      annotated.risk?.delta,
    ];
    for (const d of marks) {
      if (!d) continue;
      tally[d.state] = (tally[d.state] ?? 0) + 1;
      if (d.confidence === "low") lowConfidence.push(d.state);
    }
    ctx.log.info(
      "delta",
      `A3 增量三态：新增 ${tally.new} / 有进展 ${tally.changed} / 续报 ${tally.followup}` +
        `（基线=运行前快照，当天排除；低置信 ${lowConfidence.length} 条）`,
    );
  }

  // —— ⑦.7b D4 跨日重复门禁（CROSS_DAY_ACTION=mark|drop|off，默认 mark；IPO 恒 mark，D5 联动）——
  // 判定：非 IPO 条目 URL / 归一化标题在近 3 日 history sections 出现过 → 标续报（或按开关删除）；
  // IPO 7 天滚动重复属正常形态 → 只标续报不删。放在 A3 之后：强制续报标覆盖记忆判定。
  {
    const crossAction = ctx.config.crossDayAction ?? "mark";
    const ipoMark = ctx.config.ipoLayer !== false;
    if (crossAction !== "off" || ipoMark) {
      const recent = loadRecentReportSections(ctx.date, 3) as unknown as CrossDayHistoryDay[];
      const gated = applyCrossDayGate(annotated, recent, {
        action: crossAction,
        ipoMark,
        onMatch: (m) =>
          ctx.log.info(
            "cross-day",
            `${m.action === "drop" ? "🗑️ 删除" : "🏷️ 续报标"} [${m.section}]「${m.title.slice(0, 30)}」← ${m.matchedDate} [${m.matchedSection}]（${m.by === "url" ? "URL" : "标题"}）`,
          ),
      });
      if (gated.matches.length > 0) {
        annotated = gated.report;
        const dropped = gated.matches.filter((m) => m.action === "drop").length;
        ctx.log.info(
          "cross-day",
          `跨日重复门禁（${crossAction}）：命中 ${gated.matches.length} 条（丢 ${dropped} / 标续报 ${gated.matches.length - dropped}）`,
        );
      }
    }
  }

  // —— ⑦.8 C4 产品条线覆盖（2026-09-17）：按揭 / 信用卡 / 代发 三条线的命中情况 ——
  // 纯函数统计（零 LLM），页面把「本期无」显式标注出来；**不为了凑覆盖而补内容**（相关性红线）。
  annotated.productCoverage = productCoverageOf(annotated);
  ctx.log.info("coverage", `C4 产品条线覆盖：${productCoverageSummary(annotated.productCoverage)}`);

  // —— ⑦.9 C2 商机成熟度（2026-09-17）：线索 / 推进 / 落地 + 按阶段给出的下一步 ——
  // **零 LLM**：阶段由确定性词表判定（可核对），下一步走「阶段 × 客群」动作库。
  // 之所以不让 LLM 写：成熟度必须可追溯（读者要能回原文验证），而 LLM 看不到行内状态。
  const withMaturity = annotateMaturity(annotated);
  // 就地更新（与上方 productCoverage 同风格）：后续渲染/发布/口播读的都是同一个 annotated。
  annotated.insights = withMaturity.insights;
  {
    const tally: Record<string, number> = { clue: 0, progress: 0, landed: 0 };
    for (const it of withMaturity.insights) {
      const s = it.maturity?.stage;
      if (s) tally[s] = (tally[s] ?? 0) + 1;
    }
    ctx.log.info(
      "maturity",
      `C2 商机成熟度：线索 ${tally.clue} / 推进 ${tally.progress} / 落地 ${tally.landed}（零 LLM 词表判定）`,
    );
  }

  // —— ⑦.9b D5 洞察审计（INSIGHT_CONSIST 默认开）：来源∈sections + 矛盾检查 → insightFunnel.audit ——
  // 与 K1（D1 白名单）同源口径：来源必须 ∈ 终稿 sections；矛盾检查只标 watch/记日志、不丢条。
  if (ctx.config.insightConsist !== false) {
    // 商机库存补位：遗珠洞察来源 ∈ 近 3 日终稿 → 纳入可回溯来源集，不误报越界
    const traceableUrls = new Set<string>();
    if (insightStockOn) {
      for (const d of loadRecentReportSections(ctx.date, INSIGHT_STOCK_DAYS - 1)) {
        for (const arr of Object.values(d.sections ?? {})) {
          for (const it of (arr ?? []) as Array<{ url?: string }>) if (it?.url) traceableUrls.add(it.url);
        }
      }
    }
    const audit = auditInsights(annotated, {
      consistency: true,
      ...(traceableUrls.size ? { traceableUrls } : {}),
    });
    annotated = attachInsightAudit(annotated, audit);
    ctx.log.info(
      "insight-audit",
      `洞察审计：${audit.total} 条，来源 ${audit.sourcesInSections}/${audit.sourcesTotal} ∈ sections（全来源可回溯 ${audit.grounded} 条 / 越界 ${audit.outOfSections} 条），矛盾 watch ${audit.contradicted} 条` +
        (audit.items.length ? `：${audit.items.map((i) => i.topic).join(" / ")}` : ""),
    );
  }

  // —— ⑦.10 条目元数据（第一期规格工作包 2）：published_at + 六大经营领域 ——
  // 纯函数、零 LLM；published_at 只取真实发布时间（绝不兜底抓取时间），
  // 领域归属由 config/business-domains.json 词表判定，与五大分类正交。
  // 放在口播/渲染/发布之前，两处都读到同一份补丁。
  annotated = annotateItemMetadata(annotated, selected.articles);
  {
    const items = Object.values(annotated.sections ?? {}).flat();
    const withDomain = items.filter((it) => it.primary_domain).length;
    const withPub = items.filter((it) => it.published_at).length;
    ctx.log.info(
      "metadata",
      `条目元数据：${withPub}/${items.length} 有真实发布时间 / ${withDomain}/${items.length} 命中经营领域`,
    );
  }

  // —— ⑦.11 经营重点命中（二期）：条目级 focus_hits + 报告级 focus 汇总 ——
  // 必须排在 ⑦.10 之后：复用已回填的 primary_domain/related_domains，省一次词表扫描，
  // 也保证「展示标签」与「排序加权」用同一份领域判定。
  // 只打标、不改排序（排序在 exec 池与必读护栏里已完成）；M1 不入库（宽泛关联不贴标签）。
  //
  // 🔴 打标口径只认**年度三大重点**（sc 2026-11-28 定）：季度/临时专项仍参与上方排序加权
  // （那是「本季度怎么打」），但不进首页模块、也不贴卡片标签（那是「今年三个方向」）。
  // 否则一次命中会出现「卡片挂本季主攻标签、首页重点列表里却没有这条」的死链。
  {
    const fc = loadFocusForRun(ctx.date, ctx.config.focusEngine); // 日志在 side 侧已打印一次
    const displayFocus = fc.items.filter((f) => f.layer === "annual");

    // 二期 WP11（可选 · 默认关）：对「规则判为 M1/M2」的候选做一次批量语义复核。
    // 任何异常都退回规则结果 —— 这是增强项，绝不能让日报因为它挂掉。
    let semantic: FocusSemanticMap | undefined;
    if (ctx.config.focusAiMatch && displayFocus.length) {
      try {
        const cands = collectSemanticCandidates(annotated, displayFocus);
        if (cands.length) {
          semantic = await refineFocusWithAi({
            candidates: cands,
            focuses: displayFocus,
            llm: deps.llm,
            log: ctx.log,
          });
        } else {
          ctx.log.info("focus", "AI 语义细化：无 M1/M2 候选，跳过调用");
        }
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        ctx.log.warn("focus", `AI 语义细化异常，退回规则判定：${msg}`);
      }
    }

    annotated = annotateFocus(annotated, displayFocus, fc.version, semantic?.size ? { semantic } : {});
    if (fc.items.length) {
      const secItems = (Object.values(annotated.sections ?? {}) as ReportItem[][]).flat();
      const tagged = secItems.filter((it) => (it.focus_hits?.length ?? 0) > 0).length;
      const strong = secItems.reduce(
        (n, it) => n + (it.focus_hits ?? []).filter((h) => h.level === "M3").length,
        0,
      );
      ctx.log.info(
        "focus",
        `经营重点命中：${tagged}/${secItems.length} 条资讯带年度重点标签（M3 精准 ${strong} 处）｜` +
          `加权池 ${fc.items.length} 条（年度 ${displayFocus.length} 条参与展示）｜` +
          (annotated.focus?.items ?? [])
            .map((f) => `${f.name} ${f.count}${f.high ? `(实质${f.high})` : ""}`)
            .join("、"),
      );
    }
    // WP7 台账**不在这里写**：管线也被 replay/测试直接调用，写在这里会往真实台账
    // 记进「2026-09-11 测试日」这类假数据。台账记的是**真实运行**，调用点在运行入口
    // `scripts/daily.ts`（那里 report 已定稿，`inMustRead/inInsights/isRisk` 才有意义）。
  }

  // —— ⑦.12 管理关注独立研判（2026-11-28 · sc 定向修订任务书 任务二）——
  // 必须排在 ⑦.10 之后：候选要带 primary_domain 才能判「跨条线」（≥2 个不同经营领域）。
  // 1 次批量 LLM 提炼 + 确定性校验（来源必须来自候选、领域必须合法、不做必读复述）；
  // 失败 / 无独立议题 → 空数组，页面整块不展示 —— **绝不阻断发布**。
  if (ctx.config.attentionEngine) {
    try {
      const attention = await buildAttention(annotated, {
        llm: deps.llm,
        log: ctx.log,
        focusAttention: ctx.config.focusAttention !== false,
      });
      annotated = { ...annotated, attention };
    } catch (e) {
      // buildAttention 内部已兜底；这里是最外层保险（模块缺失好过整份日报发不出去）
      ctx.log.warn(
        "attention",
        `管理关注接线异常，本期不展示该模块：${e instanceof Error ? e.message : String(e)}`,
      );
      annotated = { ...annotated, attention: [] };
    }
  } else {
    ctx.log.info("attention", "管理关注：ATTENTION_ENGINE=0，本期不生成（模块不展示）");
  }

  // —— ⑦.13 新版首页 brief（2026-11-28）：核心判断 + 今日经营重点三段式 ——
  // 1 次批量 LLM；失败/关闭 → undefined，渲染层回退 hero_line + must_read。
  // 必须在 attention 之后：候选只读定稿 must_read，不再二次筛选。
  if (ctx.config.briefEngine && !judgeV2Applied) {
    try {
      const brief = await buildBrief(annotated, {
        llm: deps.llm,
        log: ctx.log,
        clusterGate: ctx.config.judgeCluster ?? "enforce",
      });
      if (brief) annotated = { ...annotated, brief };
    } catch (e) {
      ctx.log.warn(
        "brief",
        `新版首页 brief 接线异常，回退 must_read：${e instanceof Error ? e.message : String(e)}`,
      );
    }
  } else {
    ctx.log.info("brief", "新版首页 brief：BRIEF_ENGINE=0，本期不生成（渲染层回退 must_read）");
  }

  // —— ⑦.13.5 判断层引用白名单（整改 D1，2026-12-19）——
  // 硬边界：priorities / must_read / insights.sources / risk / attention / promotedRisk
  // 的每个 URL 必须 ∈ 当日终稿 sections；越界即剥离（洞察整条丢 / 风险保留正文剥引用）。
  // 开关 JUDGE_TRACE_GATE：off（不跑）/ shadow（只记日志）/ enforce（真的剥离，默认）。
  // shadow 时产物仍走旧路径（sections 未前移限额），白名单集用「enforce 将看到的终稿
  // sections」只读模拟（同一 applySectionCaps，静音日志），保证日志与 enforce 一致。
  // 注：「先过滤候选再选」的下游闸门（guard 的 tier 校验、LLM 输入池收窄）在 D1 的
  //     side-exec-summary 里同步落地（enforce 时生效），这里是最外层的确定性硬边界。
  {
    const gate = ctx.config.judgeTraceGate ?? "enforce";
    if (gate === "shadow" || gate === "enforce") {
      let allowed: ReadonlySet<string> | undefined;
      if (gate === "shadow") {
        const quietCtx = {
          ...ctx,
          log: { ...ctx.log, info() {}, warn() {} },
        } as PipelineContext;
        allowed = sectionsUrlSet(applySectionCaps(annotated, quietCtx));
      }
      // 商机库存补位（2026-12-20）：遗珠洞察来源 ∈ 近 3 日终稿 → 白名单扩为近 2 日终稿 sections 并集，
      // 否则刚被 LLM 选中的遗珠会在最外层被 D1 整条剥掉（与 L1 同口径）。
      if (insightStockOn) {
        const base = new Set(allowed ?? sectionsUrlSet(annotated));
        for (const d of loadRecentReportSections(ctx.date, INSIGHT_STOCK_DAYS - 1)) {
          for (const arr of Object.values(d.sections ?? {})) {
            for (const it of (arr ?? []) as Array<{ url?: string }>) {
              if (it?.url) base.add(it.url);
            }
          }
        }
        allowed = base;
      }
      const { report: gated, dropped } = filterJudgeRefs(annotated, allowed);
      if (dropped.length) {
        const detail = dropped
          .map((d) => `${d.kind}:${(d.title || d.url).slice(0, 20)}`)
          .join(" / ");
        if (gate === "enforce") {
          annotated = gated;
          ctx.log.warn("judge", `判断层引用越界 ${dropped.length} 条（enforce：已剥离）：${detail}`);
        } else {
          ctx.log.warn("judge", `判断层引用越界 ${dropped.length} 条（shadow：仅记录，未改动）：${detail}`);
        }
      }
    }
  }

  // —— ⑦.14a 风险栏兜底（2026-12-29 方案 C）：exec 未产出 risk 时从当日终稿确定性回填 1 条，
  //    避免页面「今日暂无重大风险预警」与当日罚单/漏洞类素材矛盾（12-29 实测：22家银行被罚却无风险）。
  if (!annotated.risk) {
    const fbRisk = fallbackRiskOf(annotated);
    if (fbRisk) {
      annotated = { ...annotated, risk: fbRisk };
      ctx.log.info("risk", `exec 未产出风险 → 从终稿兜底回填「${fbRisk.topic}」`);
    }
  }

  // —— ⑦.14 重大风险硬兜底：确定性前置校验，不受 LLM 是否选中影响 ——
  // 极高风险未被核心判断/第二层纳入 → 挂 `promotedRisk`，渲染层置顶第二层并加红色徽标。
  const beforeRiskPromotion = annotated.promotedRisk;
  annotated = promoteCriticalRisk(annotated);
  if (annotated.promotedRisk && !beforeRiskPromotion) {
    ctx.log.warn("brief", `重大风险硬兜底：${annotated.promotedRisk.title} 已强制置顶第二层`);
  }

  // —— ⑦.15 核心判断 × 风险联动（2026-11-30 最小补丁）——
  // 核心判断以某条风险为主线时，确定性判定关联并落 coreRiskLink，
  // 供渲染层在第一层输出「风险事实摘要 + 等级 + 来源 + 查看入口」。
  // 只读不改：不升风险等级、不触发置顶、不影响排序；证据不足则不落字段。
  annotated = { ...annotated, coreRiskLink: linkCoreRisk(annotated) };
  if (annotated.coreRiskLink) {
    ctx.log.info(
      "brief",
      `核心判断关联风险：命中 ${annotated.coreRiskLink.anchors.join("/") || "完整标题"}` +
        `${annotated.coreRiskLink.priorityIndex ? `（已进经营重点 #${annotated.coreRiskLink.priorityIndex}，摘要条只给引用）` : ""}`,
    );
  }

  // —— ⑦.15.5 跨模块行情方向一致性（2026-12-09 sc 授权 B 方案）——
  // 🔴 必须在 core_takeaway(⑦.16) **之前**：清空冲突条目后，⑦.16 会基于干净的
  //    must_read / priorities 重算核心总结。放在之后会导致 takeaway 清空却无人重算。
  //    文章侧与行情复盘方向相反 → 以行情为准剔除文章侧条目（不从正文删除）。
  {
    const checked = enforceMarketConsistency(annotated);
    if (checked.removed.length) {
      annotated = checked.report;
      ctx.log.warn(
        "consistency",
        `行情方向冲突：剔除 ${checked.removed.length} 条文章侧条目（以 stock_recap 为准，正文保留）：${checked.removed
          .map((r) => `${r.where}:${r.title.slice(0, 18)}`)
          .join(" / ")}`,
      );
    }
  }

  // —— ⑦.16 业务落点判断（core_takeaway，2026-12-06 前移至管线）——
  // 🔴 必须在 C8 口播/TTS **之前**：30 秒核心 = 核心判断 + 这句落点，
  //    放到音频合成之后再补（旧 npm run takeaway 的事后路径）会得到
  //    「页面/口播稿有、mp3 里没有」，且事后重渲染丢掉 audio meta → 整块播放器消失。
  // 已有非空值（人工/补写）不覆盖；LLM 空输出/失败 → 保持缺失，页面与口播自动降级。
  if (ctx.config.briefEngine) {
    const takeaway = await generateCoreTakeaway(annotated, { llm: deps.llm, log: ctx.log });
    if (takeaway && annotated.brief) {
      annotated = { ...annotated, brief: { ...annotated.brief, core_takeaway: takeaway } };
    }
  }

  // —— ⑦.16d 自指称谓清理（2026-12-20 sc）：建议/影响里的「广州分行」「广州分行零售条线」等
  // 是零信息量废话（耗生成 token、占口播时长）；装配完成后确定性清一遍，页面/口播/存档/库存同源。
  annotated = stripSelfOrgRefsInReport(annotated);

  // 门禁 #2（文本定稿后）：TTS 之前最后一次验收 —— 不过则 TTS 一次都不调
  if (ctx.config.earlyQualityGate) await assertPublishable(annotated, "pre-tts");

  // —— ⑦.16c 展示口径统一：重要度重标定前移到口播之前（2026-12-20）——
  // 此前只有 renderHtml 内部重标定（Top3=3 / 中段30%=2 / 末段70%=1），口播与存档 JSON
  // 仍用 LLM 自评的旧 importance → 同一份报告出现「口播值得一扫 6 条、页面 2 条」。
  // 这里先重标定一次：口播 / 渲染（幂等）/ Markdown / 落盘 / 库存 glanceUrls 全用同一口径。
  annotated = recalibrateImportance(annotated);

  // —— ⑦.16a 商机库存收尾入账（2026-12-20；仅正式发布 run，与内容记忆同口径）——
  // 用最终定稿（含判断层 + 遗珠补位 + 管理关注等）刷新账本：新稿达标入账、今天用到的记 usedOn；
  // 次日生成时据此筛「T-1/T-2 未消费遗珠」。验证 run（PUBLISH_RUN !== "true"）不写盘。
  if (insightStockOn && process.env.PUBLISH_RUN === "true") {
    try {
      const prevStock = loadInsightStock();
      const glanceUrls = selectGlanceItems(annotated)
        .map((it) => it.url)
        .filter((u): u is string => Boolean(u));
      const nextStock = updateInsightStock(prevStock, {
        date: ctx.date,
        report: annotated,
        deliveries: loadEventMemory().deliveries ?? [],
        excerptByUrl: articleExcerpt,
        glanceUrls,
      });
      saveInsightStock(nextStock);
      ctx.log.info(
        "insight-stock",
        `商机库存入账：在库 ${prevStock.entries.length} → ${nextStock.entries.length} 条（门槛 ≥${INSIGHT_STOCK_MIN_SCORE}，保留 ${INSIGHT_STOCK_DAYS} 个报告日，上限 30）`,
      );
    } catch (e) {
      ctx.log.warn(
        "insight-stock",
        `商机库存写回异常（不阻断发布）：${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }

  // —— ⑦.16b 判断层 v2 shadow 体检（JUDGE_V2=shadow 时；零 LLM、只记日志、不改产物）——
  if (judgeV2Gate === "shadow") {
    try {
      const issues = auditJudgeReport(annotated);
      if (issues.length) {
        ctx.log.info(
          "judge-v2",
          `shadow 体检：现有判断层命中 ${issues.length} 条 lint（不改产物）：` +
            issues
              .slice(0, 8)
              .map((x) => `${x.rule}:${x.where}`)
              .join(" / "),
        );
      } else {
        ctx.log.info("judge-v2", "shadow 体检：现有判断层通过 L1~L8");
      }
    } catch (e) {
      ctx.log.warn(
        "judge-v2",
        `shadow 体检异常（不影响产物）：${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }

  // —— C8 旧版语音（2026-12-07 sc：老版本下线，默认不执行）——
  // 🔴 LEGACY_BRIEFING=1 才跑：旧版口播稿拼装 / 旧版 TTS / audio_script.txt / audio_parts.json。
  //    采集、跑分、LLM 旁路、事件记忆等两版共用链路**不受影响**，见下方独立 IPO 段。
  const exec = ctx.config.legacyBriefing ? loadExecStore(ctx.date) : null;

  // IPO 口播事件记忆（gzinfo ipoVoicing）：读库算今日应跳过的企业；写回仅正式发布 run。
  // 这是**业务正确性**（防同一企业连续两天被播报），与旧版开关无关，两版共用。
  const memoryOn = ctx.config.eventMemory;
  const ipoMem = memoryOn ? loadEventMemory() : null;
  const ipoSkip = new Set<string>();
  if (ipoMem) {
    for (const it of capped.sections.ipo ?? []) {
      const c = companyNameOf(it.title_cn || "");
      if (c && ipoShouldSkip(ipoMem, c, ctx.date)) ipoSkip.add(c);
    }
  }
  const onVoiced = (companies: string[]) => {
    if (ipoMem && process.env.PUBLISH_RUN === "true") {
      saveEventMemory(recordIpoVoicing(ipoMem, companies, ctx.date), { today: ctx.date });
      ctx.log.info("voice", `IPO 口播记忆写回：${companies.join("、")}`);
    }
  };

  const briefing = exec
    ? await assembleBriefingScript(capped, {
        exec,
        // 记忆写回统一由下方新版 IPO 段负责，避免回退时同一企业写两次
        ipoMemory: ipoMem ? { skip: ipoSkip, onVoiced: () => {} } : undefined,
      })
    : null;
  if (!exec) {
    ctx.log.info(
      "voice",
      ctx.config.legacyBriefing
        ? "无执行摘要（store.json 缺失），跳过旧版语音播报生成（gzinfo 同款降级）"
        : "旧版口播已关闭（LEGACY_BRIEFING 默认 0），跳过；共用链路照常执行",
    );
  }
  const speech = briefing?.script ?? "";
  let audio: AudioMeta | undefined;
  if (deps.tts && briefing) {
    try {
      const r = await deps.tts.synthesize(briefing.script, ctx.date);
      audio = {
        src: `audio/briefing-${ctx.date}.mp3`,
        duration: formatDurationLabel(r.durationSec),
        backend: r.backend,
        segments: briefing.segments,
      };
      ctx.log.info("voice", `TTS 完成（${r.backend}）：${r.bytes} bytes`);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      ctx.log.warn("voice", `TTS 失败，降级为无播放器（不阻断发布）：${msg}`);
    }
  } else if (briefing) {
    ctx.log.info("voice", `口播稿已拼装（${briefing.script.length} 字）；未启用 TTS（AUDIO_ENABLED !== "true"）`);
  }
  // 旧版口播稿与段落落盘（仅旧版专属；关掉后不再产生）
  if (briefing) {
    await deps.fs.writeText(`daily_reports/${ctx.date}/audio_script.txt`, briefing.script);
    await deps.fs.writeJson(`daily_reports/${ctx.date}/audio_parts.json`, {
      date: ctx.date,
      parts: briefing.parts,
      segments: briefing.segments,
    });
  }

  // —— 企微推送「广东IPO」行（2026-12-07 起归新版，与 LEGACY_BRIEFING 无关）——
  // 旧版关掉后推送不能断行：这里独立按新版口径生成。
  // 企业集/顺序/候选总数来自 pickSpokenItems（与展示横滑同源）；新版口播已有 IPO 段
  // （2 天窗，见下方 decisionBriefing 的 opts.ipo），推送行仍按 7 天去重单独收敛。
  // 旧版开启时优先沿用旧版 briefing 的 ipoPushLine，保证回退行为逐字一致。
  // ⚠️ 仍需 store.json 存在才写（与旧版同口径：exec 缺失时本就没有可写回的 store）。
  // 旧版关闭时 loadExecStore 被跳过，这里单独读一次仅作存在性守卫（不参与任何业务逻辑）。
  const storeExists = exec !== null || loadExecStore(ctx.date) !== null;
  if (storeExists) {
    // 🔴 2026-12-17 sc（IPO 优化后「微信触达也要改」）：企微推送 IPO 行与页面同白名单 ——
    //    只推对业务最有帮助的阶段（辅导备案/辅导完成/注册发行）；在审/已上市/例行不进推送。
    const ipoPushPool = (annotated.sections.ipo ?? []).filter(isIpoDisplayFocus);
    const ipoPick = pickSpokenItems(ipoPushPool, {
      skipCompanies: ipoSkip,
      today: ctx.date,
    });
    // 🔴 推送行专用 7 天去重（2026-12-14 sc 拍板方案③）：近 7 天播过的企业不进推送行，
    //    避免同一里程碑跨周重发被当成今日动态（华普微 12-04/12-11/12-14 连播事故）。
    //    口播/横滑仍用 ipoPick（2 天窗），不受影响。
    const allNames = ipoPick.selected.map((it) => companyNameOf(it.title_cn || ""));
    const pushExcluded = ipoPushExcludedCompanies(ipoMem, allNames, ctx.date);
    const pushSelected = ipoPick.selected.filter(
      (it) => !pushExcluded.has(companyNameOf(it.title_cn || "")),
    );
    const ipoPushLine = briefing?.ipoPushLine
      ?? buildGdIpoPushLine(pushSelected, {
          totalCandidates: pushSelected.length,
        });
    writeIpoPushLineStore(ctx.date, ipoPushLine);
    if (pushExcluded.size) {
      ctx.log.info(
        "voice",
        `广东IPO 推送行剔除 ${pushExcluded.size} 家近 7 天已播企业：${[...pushExcluded].join("、")}`,
      );
    }
    if (pushSelected.length) onVoiced(pushSelected.map((it) => companyNameOf(it.title_cn || "")));
    ctx.log.info("voice", `🔗 广东IPO 推送行（新版口径，精简 ${ipoPushLine.length} 字）`);
  }

  // —— C8.5 新版「重点经营情报」独立语音（2026-11-30 sc）——
  // 🔴 与旧版彻底分开：稿子只读新版 brief/priorities（确定性改写、零新增 LLM），
  //    音频只走腾讯（百炼/Piper 已于 2026-12-23 下线），腾讯三级音色全失败 → 本期不出播放器、
  //    不阻断发布；文件名独立 decision-briefing-<date>.mp3，旧版 briefing-<date>.mp3 原样保留。
  //    读 annotated（含 brief / promotedRisk）而非 capped，保证「听到的」与页面三段式同源。
  const decisionBriefing = assembleDecisionBriefingScript(annotated, {
    attentionMulti: ctx.config.focusAttention !== false,
    // IPO 只属于 IPO 板块：口播段按 2 天窗口 + 跨天去重，与页面 7 天留档分开
    ipo: { skipCompanies: ipoSkip },
  });
  let decisionAudio: AudioMeta | undefined;
  if (decisionBriefing) {
    await deps.fs.writeText(
      `daily_reports/${ctx.date}/decision_audio_script.txt`,
      decisionBriefing.script,
    );
    if (deps.tts) {
      try {
        const r = await deps.tts.synthesize(decisionBriefing.script, ctx.date, {
          fileBase: `decision-briefing-${ctx.date}`,
        });
        decisionAudio = {
          src: `audio/decision-briefing-${ctx.date}.mp3`,
          duration: formatDurationLabel(r.durationSec),
          backend: r.backend,
        };
        ctx.log.info(
          "voice",
          `新版播报 TTS 完成（${r.backend}）：${r.bytes} bytes / 稿 ${decisionBriefing.script.length} 字`,
        );
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        ctx.log.warn("voice", `新版播报腾讯合成失败，本期不出播放器（不阻断发布）：${msg}`);
      }
    } else {
      ctx.log.info(
        "voice",
        `新版播报稿已拼装（${decisionBriefing.script.length} 字）；未启用 TTS（AUDIO_ENABLED !== "true"）`,
      );
    }
  } else {
    ctx.log.info("voice", "新版播报：无可用 brief 内容，本期不生成语音");
  }

  // 渲染注入（P0-4）：分享基址 / Web 模式取自 ctx.config，渲染时刻取 ctx.startTime
  // （服务层不读 env、不读隐式时钟）。
  const html = renderHtml(annotated, {
    audio,
    decisionAudio,
    baseUrl: ctx.config.reportBaseUrl,
    webMode: ctx.config.webMode,
    techEmpty: ctx.config.techEmpty,
    attentionMulti: ctx.config.focusAttention !== false,
    now: ctx.startTime,
  });
  const markdown = renderMarkdown(annotated, { techEmpty: ctx.config.techEmpty });
  // gzinfo render-and-write ②③：sidecar（滚动列表）+ 全量池导出（漏斗后条目）
  const paths = await publishReport(
    {
      report: annotated,
      html,
      markdown,
      rolling: histStep.rolling,
      pool: selected.articles,
    },
    ctx,
    { fs: deps.fs },
  );

  ctx.log.info(
    "pipeline",
    `完成：原始 ${ingest.articles.length} / 归一化 ${articles.length}（丢 ${dropped}）/ 漏斗 ${selected.articles.length} / 历史库 ${Object.keys(histStep.history).length} → 发布 ${paths.htmlPath}${audio ? " + audio" : ""}${decisionAudio ? " + decision audio" : ""}`,
  );
  const llmNow = llmCallStats();
  const llmCalls = llmNow.calls - llmBase.calls;
  const llmFailures = llmNow.failures - llmBase.failures;
  // 按 stage 拆分明细：与运行起点快照做差值，定位「14 次 / 12 次」的波动来自哪个阶段。
  const stageDelta: Record<string, number> = {};
  for (const [stage, n] of Object.entries(llmNow.byStage)) {
    const d = n - (llmBase.byStage[stage] ?? 0);
    if (d > 0) stageDelta[stage] = d;
  }
  const stageDetail = Object.entries(stageDelta)
    .sort((a, b) => b[1] - a[1])
    .map(([s, n]) => `${s}=${n}`)
    .join(" · ");
  ctx.log.info(
    "pipeline",
    `观测汇总：LLM 调用 ${llmCalls} 次（失败 ${llmFailures}）｜明细：${stageDetail || "无"}`,
  );
  return { report: annotated, html, markdown, speech, audio, decisionAudio, paths };
}

/**
 * 广东IPO 健康度检查（gzinfo scripts/daily.ts ⑦.5 同款）：
 *  - 打印分类计数 + 每源条数（一眼看出哪个源当天是暗的）；
 *  - 广东条目 0 条 / 最新条目滞后 > 3 天 → ::warning::（GitHub Actions 高亮 + 注解区展示）。
 * 用 console 直写（非 ctx.log）：`::warning::` 必须位于行首才会被 Actions 识别为注解。
 */
function checkIpoHealth(report: DailyReport, ctx: PipelineContext): void {
  try {
    const ipoItems = report.sections?.ipo ?? [];
    const gdItems = ipoItems.filter((it) => (it.tags ?? []).includes("粤"));
    const bySource = new Map<string, number>();
    for (const it of gdItems) {
      const k = it.source || "未知源";
      bySource.set(k, (bySource.get(k) ?? 0) + 1);
    }
    const breakdown = [...bySource.entries()].map(([s, n]) => `${s} ${n}`).join(" / ") || "（无）";
    ctx.log.info(
      "ipo-health",
      `🏦 广东IPO：板块 ${ipoItems.length} 条 → 广东 ${gdItems.length} 条（${breakdown}）`,
    );
    if (gdItems.length === 0) {
      console.warn(
        "::warning:: [daily] 广东IPO 今日 0 条（7 天窗口）：可能确无动态，也可能是源抓取失败/字段改版 —— " +
          "请对照各源输出的「新鲜度告警」定位",
      );
    } else {
      const newest = gdItems.reduce((a, b) => (b.date > a ? b.date : a), "");
      if (/^\d{2}\/\d{2}$/.test(newest)) {
        const year = ctx.date.slice(0, 4);
        const gap = dayGap(`${year}-${newest.replace("/", "-")}`, ctx.date);
        if (gap > 3) {
          console.warn(
            `::warning:: [daily] 广东IPO 最新条目 ${newest} 已滞后 ${gap} 天：窗口内可能只剩历史存量，建议核查各源`,
          );
        }
      }
    }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    ctx.errors.push({ stage: "ipo-health", message: msg });
    ctx.log.warn("ipo-health", `健康度检查异常（不阻断）：${msg}`);
  }
}

/**
 * 主板块覆盖度检查（2026-09-14 P0-2 新增）。
 *
 * 动机：归档 2026-09-14 报告时，`sections` 的 gz_local / biz_insight / policy_market / tech
 * **全部为 0 条**（产物 HTML 只剩 3 个 tab），但当时没有任何告警——静默归档到次日才被人工发现。
 * 「四个主板块合计为 0」意味着这期简报的主体是空的，必须显式可见。
 *
 * 根因（已修）：SKIP_AI 的 PASS1 allow-list 为空集时旧实现判为「全部无关」→ 一条不留。
 * 本检查作为**兜底观测**保留：无论未来何种原因导致主体为空，都必须在 CI 日志亮出来。
 *
 * 用 console 直写（非 ctx.log）：`::warning::` 必须位于行首才会被 GitHub Actions 识别为注解。
 */
function checkSectionCoverage(report: DailyReport, ctx: PipelineContext): void {
  try {
    const MAIN = ["gz_local", "biz_insight", "policy_market", "tech"] as const;
    const counts = MAIN.map((k) => ({ k, n: report.sections?.[k]?.length ?? 0 }));
    const total = counts.reduce((s, c) => s + c.n, 0);
    const breakdown = counts.map((c) => `${c.k} ${c.n}`).join(" / ");
    ctx.log.info("coverage", `📄 主板块覆盖：合计 ${total} 条（${breakdown}）`);
    if (total === 0) {
      console.warn(
        "::warning:: [daily] 四个主板块合计 0 条 —— 本期简报主体为空（只剩股市/IPO tab）。" +
          "请检查：① SKIP_AI 的 PASS1 allow-list 是否为空集（历史库 ai_relevant 是否已打标）；" +
          "② 全 AI 模式下 PASS1 是否整体 drop / LLM 是否降级；③ 采集与漏斗是否异常。详阅 docs/review-2026-09-14-arch.md P0-2",
      );
    }
    // D5（2026-12-19）：tech 连续 2 日 0 条 → ::warning::（此前 tech 空 tab 静默消失、无任何告警）
    const techCount = report.sections?.tech?.length ?? 0;
    if (techCount === 0) {
      const recent = loadRecentReportSections(ctx.date, 2);
      const prevKey = prevDateKey(ctx.date, 1);
      const prevDay = recent.find((d) => d.date === prevKey);
      const prevTech = prevDay ? ((prevDay.sections.tech as unknown[] | undefined)?.length ?? 0) : null;
      const consecutive = prevTech === 0 ? 2 : 1;
      ctx.log.info(
        "coverage",
        `科技前沿今日 0 条（连续 ${consecutive} 日空${prevTech === null ? "，无昨日历史" : ""}）`,
      );
      if (consecutive >= 2) {
        console.warn(
          "::warning:: [daily] 科技前沿板块连续 2 日 0 条：请用 `npm run tech:funnel -- --dates <日期>` " +
            "核对是源里没有 tech 稿，还是被关键词漏斗/过滤链砍掉（tech 现为 alwaysShow 空态展示，不再静默消失）",
        );
      }
    }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    ctx.errors.push({ stage: "coverage", message: msg });
    ctx.log.warn("coverage", `主板块覆盖度检查异常（不阻断）：${msg}`);
  }
}

/** 时长文案（gzinfo formatDuration 同口径；独立小函数避免跨服务导出耦合）。 */
function formatDurationLabel(secs: number): string {
  if (secs < 60) return `约 ${secs} 秒`;
  const m = Math.floor(secs / 60);
  const s = secs % 60;
  return `约 ${m} 分 ${s} 秒`;
}

/** 仅验证采集链路（fetch + 归一化 + 漏斗），不调 LLM、不渲染、不落盘。 */
export async function runDryRun(ctx: PipelineContext, deps: PipelineDeps) {
  const ingest = await ingestAll(ctx, { http: deps.http, crawlers: deps.crawlers });
  const { articles, dropped } = normalize(ingest.articles, ctx);
  const selected = await select(articles, ctx, { fs: deps.fs });
  ctx.log.info(
    "dry-run",
    `采集 ${ingest.articles.length} → 归一化 ${articles.length}（丢 ${dropped}）→ 漏斗 ${selected.articles.length}`,
  );
  return { raw: ingest.articles.length, normalized: articles.length, dropped, passed: selected.articles.length };
}
