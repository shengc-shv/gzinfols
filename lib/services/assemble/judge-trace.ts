/**
 * 判断层引用白名单（整改 D1，2026-12-19）。
 *
 * 口径变更（C1/C2）：
 *  - 旧：判断层（priorities / must_read / insights / risk / attention）的 URL 只要落在
 *    「2 日 exec 池 / kept 兜底 / 历史补位」里就算可追溯；读者在当日 5 个 tab 里可能找不到。
 *  - 新：所有判断层 URL 必须 ∈ 当日**终稿 sections** 的 URL 集；越界即剥离并记 `dropped`。
 *    - 洞察：先剥离越界来源；**一条洞察若原有来源且全部越界 → 整条丢弃**（C2 拍板 ①）。
 *    - 风险：剥离越界 url / sources，保留风险正文（不静默丢风险）。
 *    - 管理关注：剥离越界 source_urls；全越界 → 丢弃该条。
 *    - 重点 / 必读 / 置顶风险：越界条目直接丢弃（上游另有「先过滤候选再选」的闸门，
 *      这里是最外层硬边界，保证读者点得到的才留在判断层）。
 *
 * 纯函数、零 LLM、零 IO：调用方传入 report，返回新对象不 mutate 入参。
 */
import type { DailyReport, ReportInsight, ReportMustRead } from "../../contracts/report";

export type JudgeRefKind = "priority" | "must_read" | "insight" | "risk" | "attention" | "promotedRisk";

export interface JudgeTraceDrop {
  kind: JudgeRefKind;
  url: string;
  title?: string;
}

export type JudgeTraceReport = Pick<DailyReport, "sections"> &
  Partial<Pick<DailyReport, "must_read" | "insights" | "risk" | "attention" | "brief" | "promotedRisk">>;

/** 当日终稿 sections 的 URL 全集（空 url 不计）。 */
export function sectionsUrlSet(report: Pick<DailyReport, "sections">): Set<string> {
  const out = new Set<string>();
  for (const arr of Object.values(report.sections ?? {})) {
    for (const it of arr ?? []) {
      const u = (it as { url?: string }).url;
      if (typeof u === "string" && u.trim()) out.add(u);
    }
  }
  return out;
}

/**
 * 按白名单剥离判断层越界引用（返回新 report + dropped 明细）。
 * `allowed` 缺省 = `sectionsUrlSet(report)`。
 */
export function filterJudgeRefs<R extends JudgeTraceReport>(
  report: R,
  allowed?: ReadonlySet<string>,
): { report: R; dropped: JudgeTraceDrop[] } {
  const allow = allowed ?? sectionsUrlSet(report);
  const ok = (u: unknown): boolean => typeof u === "string" && allow.has(u);
  const dropped: JudgeTraceDrop[] = [];

  // —— must_read ——
  let mustRead: ReportMustRead[] | undefined = report.must_read;
  if (Array.isArray(mustRead)) {
    const kept: ReportMustRead[] = [];
    for (const m of mustRead) {
      if (ok(m?.url)) kept.push(m);
      else dropped.push({ kind: "must_read", url: m?.url ?? "", ...(m?.title ? { title: m.title } : {}) });
    }
    mustRead = kept;
  }

  // —— insights（先剥来源；原有来源且全部越界 → 整条丢弃）——
  let insights: ReportInsight[] | undefined = report.insights;
  if (Array.isArray(insights)) {
    const kept: ReportInsight[] = [];
    for (const ins of insights) {
      const srcs = ins?.sources;
      if (!Array.isArray(srcs) || srcs.length === 0) {
        kept.push(ins);
        continue;
      }
      const good = srcs.filter((s) => ok(s?.url));
      if (good.length === 0) {
        for (const s of srcs) {
          dropped.push({ kind: "insight", url: s?.url ?? "", title: ins.topic || s?.title || "" });
        }
        continue;
      }
      for (const s of srcs) {
        if (!ok(s?.url)) dropped.push({ kind: "insight", url: s?.url ?? "", title: ins.topic || s?.title || "" });
      }
      kept.push(good.length === srcs.length ? ins : { ...ins, sources: good });
    }
    insights = kept;
  }

  // —— risk（保留正文，剥越界 url/sources）——
  let risk = report.risk;
  if (risk) {
    const nextRisk = { ...risk };
    if (risk.url && !ok(risk.url)) {
      dropped.push({ kind: "risk", url: risk.url, title: risk.topic });
      delete nextRisk.url;
    }
    if (Array.isArray(risk.sources)) {
      const good = risk.sources.filter((s) => ok(s?.url));
      for (const s of risk.sources) if (!ok(s?.url)) dropped.push({ kind: "risk", url: s?.url ?? "", title: risk.topic || s?.title || "" });
      if (good.length) nextRisk.sources = good;
      else delete nextRisk.sources;
    }
    risk = nextRisk;
  }

  // —— attention（剥越界 source_urls；剥空的条目整条丢弃）——
  let attention = report.attention;
  if (Array.isArray(attention)) {
    const kept: NonNullable<typeof attention> = [];
    for (const a of attention) {
      const urls = a?.source_urls;
      if (!Array.isArray(urls) || urls.length === 0) {
        kept.push(a);
        continue;
      }
      const good = urls.filter((u) => ok(u));
      if (good.length === 0) {
        for (const u of urls) dropped.push({ kind: "attention", url: u, title: a.topic });
        continue;
      }
      for (const u of urls) if (!ok(u)) dropped.push({ kind: "attention", url: u, title: a.topic });
      kept.push(good.length === urls.length ? a : { ...a, source_urls: good });
    }
    attention = kept;
  }

  // —— brief.priorities ——
  let brief = report.brief;
  if (brief && Array.isArray(brief.priorities)) {
    const kept = brief.priorities.filter((p) => {
      if (!p?.url || ok(p.url)) return true;
      dropped.push({ kind: "priority", url: p.url, title: p.title });
      return false;
    });
    if (kept.length !== brief.priorities.length) brief = { ...brief, priorities: kept };
  }

  // —— promotedRisk ——
  let promotedRisk = report.promotedRisk;
  if (promotedRisk?.url && !ok(promotedRisk.url)) {
    dropped.push({ kind: "promotedRisk", url: promotedRisk.url, title: promotedRisk.title });
    promotedRisk = undefined;
  }

  const promotedChanged = promotedRisk !== report.promotedRisk;
  const next = {
    ...report,
    ...(mustRead !== undefined ? { must_read: mustRead } : {}),
    ...(insights !== undefined ? { insights } : {}),
    ...(risk !== undefined ? { risk } : {}),
    ...(attention !== undefined ? { attention } : {}),
    ...(brief !== undefined ? { brief } : {}),
    ...(promotedChanged ? { promotedRisk } : {}),
  } as R;
  return { report: next, dropped };
}

/** 只读体检：返回全部越界引用（不改 report）。 */
export function assertJudgeTrace<R extends JudgeTraceReport>(
  report: R,
  allowed?: ReadonlySet<string>,
): JudgeTraceDrop[] {
  return filterJudgeRefs(report, allowed).dropped;
}
