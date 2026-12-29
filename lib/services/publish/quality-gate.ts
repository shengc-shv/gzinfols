/**
 * 报告发布前质量门（2026-12-23 事故后新增）。
 *
 * 背景：12-23 第一版报告因 judge-v2 核心判断超长 → 整份判断层走确定性兜底（fallbackJudge），
 * 模板句、截断省略号、内部枚举（policy_market / biz_insight）漏进页面与口播；当时仅 log.warn、
 * 照常发布到 gh-pages，用户 07:14~07:41 打开页面看到的就是这份烂稿。
 *
 * 门禁两条腿：
 *  1) 显式降级标记 `report.qualityWarnings`（pipeline 写入 judge-fallback / judge-v2-error）；
 *  2) 用户可见字段的反模式兜底扫描（内部枚举泄漏 / 省略号收尾）—— 即使标记缺漏也能拦住。
 * 纯函数、零 IO：`scripts/quality-gate.ts` 负责读产物与退出码。
 */
import type { DailyReport } from "../../contracts/report";

export interface QualityGateIssue {
  code: "DEGRADED" | "ENUM_LEAK" | "ELLIPSIS" | "HERO_SPLIT";
  where: string;
  detail: string;
}

const ENUM_RE = /(?:policy_market|biz_insight|gz_local)/;
const ELLIPSIS_RE = /…/;

function text(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}

/** 列出读者/听众直接看到的字段（判断层文案 + 必读理由 + 洞察）。 */
function visibleFields(report: DailyReport): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  const brief = report.brief;
  out.push(["hero_line", text(report.hero_line)]);
  if (brief) {
    out.push(["brief.core_judgment", text(brief.core_judgment)]);
    out.push(["brief.core_takeaway", text(brief.core_takeaway)]);
    for (const [i, p] of (brief.priorities ?? []).entries()) {
      out.push([`brief.priorities[${i}].title`, text(p.title)]);
      out.push([`brief.priorities[${i}].short`, text(p.short)]);
      out.push([`brief.priorities[${i}].what`, text(p.what)]);
      out.push([`brief.priorities[${i}].impact`, text(p.impact)]);
    }
  }
  for (const [i, m] of (report.must_read ?? []).entries()) {
    out.push([`must_read[${i}].why`, text(m.why)]);
  }
  for (const [i, ins] of (report.insights ?? []).entries()) {
    out.push([`insights[${i}].topic`, text(ins.topic)]);
    out.push([`insights[${i}].impact`, text(ins.impact)]);
  }
  return out;
}

/** 返回质量问题清单（空 = 可发布）。 */
export function qualityGateIssues(
  report: DailyReport,
  opts: {
    /** `history/<date>/store.json` 的 `executive.hero_line`（2026-12-29 方案 B：两套定调不得并存） */
    storeHeroLine?: string;
  } = {},
): QualityGateIssue[] {
  const issues: QualityGateIssue[] = [];
  for (const w of report.qualityWarnings ?? []) {
    issues.push({ code: "DEGRADED", where: "qualityWarnings", detail: `报告带质量降级标记：${w}` });
  }
  {
    const storeHero = text(opts.storeHeroLine);
    const reportHero = text(report.hero_line);
    if (storeHero && reportHero && storeHero !== reportHero) {
      issues.push({
        code: "HERO_SPLIT",
        where: "hero_line",
        detail: `report.hero_line 与 store.executive.hero_line 不一致（两套定调并存）：report=「${reportHero.slice(0, 30)}」 store=「${storeHero.slice(0, 30)}」`,
      });
    }
  }
  for (const [where, t] of visibleFields(report)) {
    if (!t) continue;
    const m = ENUM_RE.exec(t);
    if (m) {
      issues.push({
        code: "ENUM_LEAK",
        where,
        detail: `出现内部枚举「${m[0]}」：${t.slice(0, 40)}`,
      });
    }
    if (ELLIPSIS_RE.test(t)) {
      issues.push({
        code: "ELLIPSIS",
        where,
        detail: `字段含省略号截断：${t.slice(0, 40)}`,
      });
    }
  }
  return issues;
}
