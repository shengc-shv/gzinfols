/**
 * 自指机构/条线称谓清理（2026-12-20 sc 反馈）。
 *
 * 「建议里面不要带『广州分行』『广州分行零售条线』这些，浪费 LLM 流量、浪费口播流量」——
 * 报告读者就是本行零售条线，自指称谓是零信息量：既占生成 token，又占口播时长
 * （「建议广州分行零售条线梳理…」要念 12 个字才进入动作，直接「建议梳理…」即可）。
 *
 * 做法（双保险）：
 *   1. 生成侧：judge-v2 / attention / 旧版 brief / takeaway 的 prompt 明确禁止自指称谓；
 *   2. 确定性兜底：装配后统一清理本报告生成的建议/影响/依据字段（不碰 sections 新闻正文，
 *      也不碰外部同业机构名如「中行广东分行」「招行广州分行」→ 保留「招行」）。
 */
import type { DailyReport } from "../../contracts/report";

/**
 * 「[我行/本行]广州分行[零售/财富/个金/…][业务][条线/团队/部门]」或「分行零售条线」等整块删除。
 * 先长后短：带条线后缀的优先整体吃掉，避免残留「零售条线」。
 */
const SELF_ORG_WITH_UNIT_RE =
  /(?:(?:我行|本行)(?:的)?)?(?:广州)?分行(?:零售|财富|个金|公司|普惠|私行|信用卡|运营|零售业务|对公业务)?(?:业务)?(?:条线|团队|部门)/g;
/** 裸「[我行/本行]广州分行」及单独的自指「我行」「本行」。 */
const SELF_ORG_RE = /(?:(?:我行|本行)(?:的)?)?广州分行|(?:我行|本行)(?:的)?/g;

/** 清理建议文本中的自指称谓；不改变事实与外部机构名。 */
export function stripSelfOrgRefs(text: string): string {
  if (!text) return text;
  return text
    .replace(SELF_ORG_WITH_UNIT_RE, "")
    .replace(SELF_ORG_RE, "")
    // 删除后可能留下重复标点 / 句首标点 / 「建议，梳理…」这类被称谓隔断的逗号
    .replace(/([，、；：])\1+/g, "$1")
    .replace(/[，、；：]+([。！？])/g, "$1")
    .replace(/(建议|请|需|应|可|要|将|并|且)[，、；：]+/g, "$1")
    .replace(/^[，、；：。\s]+/, "")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

/** 对整份报告里由我们生成的建议/判断字段统一清理（其余字段原样）。 */
export function stripSelfOrgRefsInReport(report: DailyReport): DailyReport {
  let changed = false;
  const s = (v: string | undefined): string | undefined => {
    if (!v) return v;
    const n = stripSelfOrgRefs(v);
    if (n !== v) changed = true;
    return n;
  };
  const brief = report.brief
    ? {
        ...report.brief,
        core_judgment: s(report.brief.core_judgment) ?? report.brief.core_judgment,
        ...(report.brief.core_takeaway !== undefined
          ? { core_takeaway: s(report.brief.core_takeaway) }
          : {}),
        priorities: (report.brief.priorities ?? []).map((p) => {
          const what = s(p.what);
          const impact = s(p.impact);
          const short = s(p.short);
          return what !== p.what || impact !== p.impact || short !== p.short
            ? {
                ...p,
                ...(what !== undefined ? { what } : {}),
                ...(impact !== undefined ? { impact } : {}),
                ...(short !== undefined ? { short } : {}),
              }
            : p;
        }),
      }
    : report.brief;

  const attention = report.attention?.map((a) => {
    const topic = s(a.topic);
    const rationale = s(a.rationale);
    const significance = s(a.significance);
    return topic !== a.topic || rationale !== a.rationale || significance !== a.significance
      ? {
          ...a,
          ...(topic !== undefined ? { topic } : {}),
          ...(rationale !== undefined ? { rationale } : {}),
          ...(significance !== undefined ? { significance } : {}),
        }
      : a;
  });

  const insights = report.insights?.map((it) => {
    const topic = s(it.topic);
    const basis = s(it.basis);
    const impact = s(it.impact);
    return topic !== it.topic || basis !== it.basis || impact !== it.impact
      ? {
          ...it,
          ...(topic !== undefined ? { topic } : {}),
          ...(basis !== undefined ? { basis } : {}),
          ...(impact !== undefined ? { impact } : {}),
        }
      : it;
  });

  const risk = report.risk
    ? {
        ...report.risk,
        topic: s(report.risk.topic) ?? report.risk.topic,
        ...(report.risk.evidence !== undefined ? { evidence: s(report.risk.evidence) } : {}),
        ...(report.risk.impact !== undefined ? { impact: s(report.risk.impact) } : {}),
      }
    : report.risk;

  if (!changed) return report;
  return {
    ...report,
    ...(brief ? { brief } : {}),
    ...(attention ? { attention } : {}),
    ...(insights ? { insights } : {}),
    ...(risk ? { risk } : {}),
  };
}
