/**
 * D4/D5 确定性回放（零 LLM、零网络）：把 4 期金标夹具按真实装配顺序套上
 *  - D4 素材门禁：`lang-gate` R13/R14 丢条、R15 保留标题清空摘要（拍板 D=②，留痕 summaryCleared）、
 *    跨日重复门禁 `cross-day-gate`（mark 默认）、`stock_news` 噪音过滤；
 *  - D5 尾部治理：`ipo-stage` 状态分层（每日 imp=3 ≤1）、tech 空态渲染、`insight-consistency` 矛盾检查。
 *
 * 输出：
 *  1. 逐日前后计数 + 被拦/被清摘要/被标续报清单（供误杀逐条人工审）；
 *  2. IPO 状态分层逐日统计（importance 档位 / 状态分布 / tags）；
 *  3. 跨日重复命中（非 IPO vs IPO）；
 *  4. 洞察审计（矛盾命中 + 来源计数）；
 *  5. tech 空态 md 校验；
 *  6. 复用 `judge-audit-lib` 重算 K8/K9（D4/D5 后）。
 *
 * 用法：`npm run judge:d4d5`（可加 `--json` 输出机器可读 JSON）；导出 `replayD4D5()` 供单测锁定。
 */
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  auditFixtures,
  championAsReport,
  loadFixtures,
  type JudgeAuditSummary,
  type JudgeReplayFixture,
  type JudgeReportLike,
} from "./lib/judge-audit-lib";
import {
  isNonChinese,
  isTruncatedSummary,
  isValidTitle,
  stockNoiseReason,
  type StockNewsLike,
} from "../lib/services/enrich/lang-gate";
import {
  applyCrossDayGate,
  type CrossDayHistoryDay,
  type CrossDayMatch,
} from "../lib/services/enrich/cross-day-gate";
import { applyIpoLayer, ipoStatusOf } from "../lib/services/enrich/ipo-stage";
import { auditInsights } from "../lib/services/assemble/insight-consistency";
import { renderMarkdown } from "../lib/services/render/markdown";
import type { DailyReport, ReportItem, ReportSectionKey } from "../lib/contracts/report";

const SECTION_KEYS: ReportSectionKey[] = ["gz_local", "biz_insight", "policy_market", "tech", "ipo"];

export interface MaterialAction {
  date: string;
  section: ReportSectionKey;
  url: string;
  title: string;
  action: "drop-r13" | "drop-r14" | "clear-summary-r15";
  reason: string;
  tail?: string;
}

export interface StockBlocked {
  date: string;
  index: number;
  source: string;
  title: string;
  reason: string;
}

export interface DayReplay {
  date: string;
  countsBefore: Record<ReportSectionKey, number>;
  countsAfterD4: Record<ReportSectionKey, number>;
  materialActions: MaterialAction[];
  stockBefore: number;
  stockBlocked: StockBlocked[];
  stockAfter: number;
  crossMatches: CrossDayMatch[];
  ipoBeforeLevels: number[];
  ipoAfterLevels: number[];
  ipoImp3Count: number;
  ipoStatusDist: Record<string, number>;
  ipoTagged: number;
  insight: ReturnType<typeof auditInsights>;
  techMdEmptyState: boolean;
  techMdWithoutEmptyState: boolean;
}

export interface ReplayResult {
  replays: DayReplay[];
  beforeSummary: JudgeAuditSummary;
  afterSummary: JudgeAuditSummary;
}

function cloneSections(f: JudgeReplayFixture): Record<ReportSectionKey, ReportItem[]> {
  const out = {} as Record<ReportSectionKey, ReportItem[]>;
  for (const key of SECTION_KEYS) {
    const list = (f.sections?.[key] ?? []) as unknown as Array<Partial<ReportItem>>;
    out[key] = list.map((raw, idx) => ({
      ...(raw as ReportItem),
      url: raw.url ?? "",
      title_cn: raw.title_cn ?? "",
      source: raw.source ?? "",
      source_type: raw.source_type === "official" ? "official" : "media",
      date: raw.date ?? "",
      summary: raw.summary ?? "",
      importance: raw.importance === 1 || raw.importance === 3 ? raw.importance : 2,
      rank: raw.rank ?? idx + 1,
      tags: [...(raw.tags ?? [])],
      locale: raw.locale === "gz" ? "gz" : raw.locale === "overseas" ? "overseas" : "national",
    }));
  }
  return out;
}

/** 模拟 D4 素材门禁（validator R13/R14/R15 + degrade 兜底）：不 mutate 入参。 */
function applyMaterialGate(
  date: string,
  sections: Record<ReportSectionKey, ReportItem[]>,
): { sections: Record<ReportSectionKey, ReportItem[]>; actions: MaterialAction[] } {
  const out = {} as Record<ReportSectionKey, ReportItem[]>;
  const actions: MaterialAction[] = [];
  for (const key of SECTION_KEYS) {
    const kept: ReportItem[] = [];
    for (const it of sections[key] ?? []) {
      const title = (it.title_cn || it.title_orig || "").trim();
      if (isNonChinese(title)) {
        actions.push({
          date,
          section: key,
          url: it.url,
          title,
          action: "drop-r13",
          reason: "R13 非中文稿（无 CJK 且拉丁词 ≥4）→ 丢条",
        });
        continue;
      }
      if (!isValidTitle(title)) {
        actions.push({
          date,
          section: key,
          url: it.url,
          title,
          action: "drop-r14",
          reason: "R14 标题残缺（<4 码点/非文字）→ 丢条",
        });
        continue;
      }
      if (isTruncatedSummary(it.summary)) {
        actions.push({
          date,
          section: key,
          url: it.url,
          title,
          action: "clear-summary-r15",
          reason: "R15 摘要残缺/截断 → 保留标题、清空摘要（拍板 D=②）",
          tail: (it.summary ?? "").slice(-28),
        });
        kept.push({ ...it, summary: "", summaryCleared: true });
        continue;
      }
      kept.push(it);
    }
    out[key] = kept;
  }
  return { sections: out, actions };
}

function toReportLike(
  base: JudgeReportLike,
  sections: Record<ReportSectionKey, ReportItem[]>,
  stock?: unknown[],
): JudgeReportLike {
  return {
    ...base,
    sections: sections as unknown as JudgeReportLike["sections"],
    ...(stock ? { stock_news: stock as JudgeReportLike["stock_news"] } : {}),
  };
}

function sectionCounts(sections: Record<ReportSectionKey, ReportItem[]>): Record<ReportSectionKey, number> {
  const out = {} as Record<ReportSectionKey, number>;
  for (const k of SECTION_KEYS) out[k] = (sections[k] ?? []).length;
  return out;
}

export function replayD4D5(): ReplayResult {
  const fixtures = loadFixtures();
  const replays: DayReplay[] = [];
  const reportByDate: Record<string, JudgeReportLike> = {};
  const history: CrossDayHistoryDay[] = [];

  for (const f of fixtures) {
    const base = championAsReport(f);
    const before = cloneSections(f);
    const { sections: afterMaterial, actions } = applyMaterialGate(f.date, before);

    // D4 stock_news 噪音过滤
    const stockRaw = (f.champion.stock_news ?? []) as unknown as StockNewsLike[];
    const stockBlocked: StockBlocked[] = [];
    const stockKept: unknown[] = [];
    stockRaw.forEach((n, i) => {
      const reason = stockNoiseReason(n);
      if (reason) {
        stockBlocked.push({
          date: f.date,
          index: i + 1,
          source: n.source ?? "",
          title: (n.title_cn || n.title || "").slice(0, 80),
          reason,
        });
      } else {
        stockKept.push((f.champion.stock_news ?? [])[i]);
      }
    });

    // D5 IPO 状态分层
    const ipoBefore = afterMaterial.ipo ?? [];
    const ipoBeforeLevels = [...new Set(ipoBefore.map((x) => Number(x.importance)))].sort((a, b) => a - b);
    const ipoLayered = applyIpoLayer(ipoBefore);
    const afterIpo = { ...afterMaterial, ipo: ipoLayered };
    const ipoAfterLevels = [...new Set(ipoLayered.map((x) => Number(x.importance)))].sort((a, b) => a - b);
    const ipoImp3Count = ipoLayered.filter((x) => x.importance === 3).length;
    const ipoStatusDist: Record<string, number> = {};
    let ipoTagged = 0;
    for (const it of ipoLayered) {
      const st = ipoStatusOf(it);
      ipoStatusDist[st] = (ipoStatusDist[st] ?? 0) + 1;
      if ((it.tags ?? []).some((t) => t.startsWith("状态:"))) ipoTagged += 1;
    }

    // D4/D5 跨日重复门禁（mark 默认；IPO 恒 mark）
    const currentReport = toReportLike(base, afterIpo, stockKept);
    const histRecent = [...history].reverse().slice(0, 3);
    const gated = applyCrossDayGate(currentReport as unknown as DailyReport, histRecent, {
      action: "mark",
      ipoMark: true,
    });
    const postSections = gated.report.sections as unknown as Record<ReportSectionKey, ReportItem[]>;

    // D5 洞察-来源一致性
    const insight = auditInsights(
      { ...(championAsReport(f) as unknown as DailyReport), sections: postSections },
      { consistency: true },
    );

    // D5 tech 空态（md）
    const mdReport = {
      date: f.date,
      hero_line: f.champion.hero_line ?? "",
      must_read: (f.champion.must_read ?? []).map((m) => ({ ...m })),
      insights: f.champion.insights ?? [],
      sections: postSections,
    } as unknown as DailyReport;
    const mdOn = renderMarkdown(mdReport, f.date, { techEmpty: true });
    const mdOff = renderMarkdown(mdReport, f.date, { techEmpty: false });

    reportByDate[f.date] = toReportLike(base, postSections, stockKept);
    history.push({ date: f.date, sections: postSections });

    replays.push({
      date: f.date,
      countsBefore: sectionCounts(before),
      countsAfterD4: sectionCounts(afterIpo),
      materialActions: actions,
      stockBefore: stockRaw.length,
      stockBlocked,
      stockAfter: stockKept.length,
      crossMatches: gated.matches,
      ipoBeforeLevels,
      ipoAfterLevels,
      ipoImp3Count,
      ipoStatusDist,
      ipoTagged,
      insight,
      techMdEmptyState: mdOn.includes("## 科技前沿") && mdOn.includes("（今日暂无科技前沿）"),
      techMdWithoutEmptyState: mdOff.includes("## 科技前沿"),
    });
  }

  const afterSummary = auditFixtures(fixtures, { target: "candidate", reports: reportByDate });
  const beforeSummary = auditFixtures(fixtures, { target: "champion" });
  return { replays, beforeSummary, afterSummary };
}

function formatReplay(data: ReplayResult): string {
  const { replays, beforeSummary, afterSummary } = data;
  const out: string[] = [];
  out.push("# D4/D5 夹具回放（确定性，零 LLM）\n");
  out.push(
    "| 日期 | 条数(前→后) | D4 丢条 | D4 清摘要 | stock 噪音(前→后) | 非IPO续报标 | IPO续报标 | IPO 档位(前→后) | imp3 | 状态标签 | 矛盾命中 | tech md 空态 |",
  );
  out.push("|---|---|---|---|---|---|---|---|---|---|---|---|");
  for (const r of replays) {
    const totalBefore = SECTION_KEYS.reduce((s, k) => s + r.countsBefore[k], 0);
    const totalAfter = SECTION_KEYS.reduce((s, k) => s + r.countsAfterD4[k], 0);
    const drop = r.materialActions.filter((a) => a.action !== "clear-summary-r15").length;
    const clear = r.materialActions.filter((a) => a.action === "clear-summary-r15").length;
    const nonIpo = r.crossMatches.filter((m) => m.section !== "ipo").length;
    const ipo = r.crossMatches.filter((m) => m.section === "ipo").length;
    out.push(
      `| ${r.date} | ${totalBefore}→${totalAfter} | ${drop} | ${clear} | ${r.stockBlocked.length}/${r.stockBefore}→0/${r.stockAfter} | ${nonIpo} | ${ipo} | ${r.ipoBeforeLevels.join("/")}→${r.ipoAfterLevels.join("/")} | ${r.ipoImp3Count} | ${r.ipoTagged}/${r.countsAfterD4.ipo} | ${r.insight.contradicted}/${r.insight.total} | ${r.techMdEmptyState ? "✓" : "✗"} |`,
    );
  }

  out.push("\n## D4 素材门禁：被拦/被处置清单（误杀逐条人工审）\n");
  for (const r of replays) {
    for (const a of r.materialActions) {
      out.push(
        `- ${a.date} [${a.section}] ${a.action}「${a.title}」${a.tail ? ` 摘要尾「${a.tail}」` : ""} — ${a.reason}`,
      );
    }
  }

  out.push("\n## D4 stock_news 噪音清单（7/30 → 0）\n");
  for (const r of replays) {
    for (const b of r.stockBlocked) {
      out.push(`- ${b.date} #${b.index} [${b.reason}] ${b.source} — ${b.title}`);
    }
  }

  out.push("\n## D4/D5 跨日重复命中（mark）\n");
  for (const r of replays) {
    const nonIpo = r.crossMatches.filter((m) => m.section !== "ipo");
    out.push(`- ${r.date}：非 IPO ${nonIpo.length} 条 / IPO ${r.crossMatches.length - nonIpo.length} 条`);
    for (const m of nonIpo) {
      out.push(`  - [${m.section}]「${m.title}」← ${m.matchedDate} [${m.matchedSection}]（${m.by}）`);
    }
  }

  out.push("\n## D5 IPO 状态分层（逐日）\n");
  for (const r of replays) {
    const entries = Object.entries(r.ipoStatusDist)
      .map(([k, v]) => `${k}×${v}`)
      .join("、");
    out.push(
      `- ${r.date}：${r.countsAfterD4.ipo} 条，档位 ${r.ipoAfterLevels.join("/")}（imp3=${r.ipoImp3Count}），tags 状态覆盖 ${r.ipoTagged}/${r.countsAfterD4.ipo}；状态：${entries}`,
    );
  }

  out.push("\n## D5 洞察审计（四期）\n");
  for (const r of replays) {
    out.push(
      `- ${r.date}：${r.insight.total} 条，矛盾命中 ${r.insight.contradicted} 条（${r.insight.items.map((i) => i.topic).join(" / ") || "无"}），来源 ∈ sections ${r.insight.sourcesInSections}/${r.insight.sourcesTotal}`,
    );
  }

  out.push("\n## K8/K9 回检（D4/D5 前 → 后）\n");
  const b = beforeSummary.kpi;
  const a = afterSummary.kpi;
  out.push(`- K8 sections 残缺：${b.k8.sectionIssueCount} 条 → ${a.k8.sectionIssueCount} 条`);
  out.push(`- K8 stock_news 噪音：${b.k8.stockNoise}/${b.k8.stockTotal} → ${a.k8.stockNoise}/${a.k8.stockTotal}`);
  out.push(
    `- K9 IPO 分层：${b.k9.ipoLayeredDays}/${b.k9.ipoTotalDays} 天 → ${a.k9.ipoLayeredDays}/${a.k9.ipoTotalDays} 天；tech 空：${b.k9.techEmptyDays}/${b.k9.techTotalDays} → ${a.k9.techEmptyDays}/${a.k9.techTotalDays}`,
  );
  out.push("\n### D4/D5 后逐日 K8/K9\n");
  for (const d of afterSummary.perDay) {
    out.push(
      `- ${d.date}：K8 sections ${d.k8.sectionIssues.length} 条${d.k8.sectionIssues.length ? `（${d.k8.sectionIssues.map((x) => `${x.kind}:${x.title.slice(0, 16)}`).join("；")}）` : ""}，stock_news ${d.k8.stockNoise}/${d.k8.stockTotal}；K9 IPO 档位 ${d.k9.ipoImpLevels.join("/")}（${d.k9.ipoLayered ? "分层" : "未分层"}），tech=${d.k9.techCount}`,
    );
  }
  return out.join("\n");
}

function isMain(): boolean {
  try {
    return realpathSync(process.argv[1] ?? "") === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) {
  const data = replayD4D5();
  if (process.argv.includes("--json")) {
    console.log(
      JSON.stringify(
        {
          replays: data.replays,
          k8k9: { before: data.beforeSummary.kpi, after: data.afterSummary.kpi },
        },
        null,
        2,
      ),
    );
  } else {
    console.log(formatReplay(data));
  }
}
