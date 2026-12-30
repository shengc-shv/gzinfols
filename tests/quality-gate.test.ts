/**
 * 发布前质量门（`lib/services/publish/quality-gate.ts`）契约锁（2026-12-23 事故后）。
 *
 * 12-23 第一版事故：judge-v2 兜底模板稿静默发布——模板句、截断省略号、内部枚举
 * （policy_market / biz_insight）漏到页面与口播。门禁必须能拦住这三类。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import type { DailyReport } from "../lib/contracts/report";
import { qualityGateIssues } from "../lib/services/publish/quality-gate";

function report(over: Partial<DailyReport> = {}): DailyReport {
  return {
    date: "2026-12-23",
    hero_line: "今天主要看2个方面：公募年度业绩冲刺；居民存款向理财基金迁徙。",
    must_read: [
      {
        title: "某条必读",
        url: "https://example.com/a",
        why: "事实由头：说明事件与区域零售经营相关。",
      },
    ],
    insights: [
      {
        topic: "险资调研聚焦AI板块",
        tags: ["财富"],
        impact: "高净值客户对科技主题产品配置偏好上升。",
        sources: [{ title: "来源", url: "https://example.com/a" }],
      },
    ],
    brief: {
      core_judgment:
        "广东投资端走弱与工业增长并存，区域信贷需求结构分化；公募业绩冲刺与居民资金迁徙叠加，年末客户赎回与再配置决策集中。",
      core_takeaway: "年末资金承接与科技主题配置是零售经营两条主线。",
      priorities: [
        {
          title: "公募基金年度业绩排位赛进入冲刺阶段",
          url: "https://example.com/a",
          short: "公募年度业绩冲刺最高93.54%",
          what: "公募基金年度业绩排位赛进入冲刺阶段，目前最高净值增长率93.54%。",
          impact: "绩优产品持有人年末赎回与再配置决策集中，建议提前梳理持有人名单。",
        },
      ],
    },
    sections: { gz_local: [], biz_insight: [], policy_market: [], tech: [], ipo: [] },
    generated_at: "2026-12-23T07:00:00+08:00",
    ...over,
  } as unknown as DailyReport;
}

test("qualityGateIssues（2 项合并）", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["qualityGateIssues：正常报告（LLM 路径）→ 0 问题", async () => {
  assert.deepEqual(qualityGateIssues(report()), []);
}],
    ["qualityGateIssues：qualityWarnings 非空（judge-fallback）→ 拦截", async () => {
  const issues = qualityGateIssues(report({ qualityWarnings: ["judge-fallback"] }));
  assert.equal(issues.length, 1);
  assert.equal(issues[0].code, "DEGRADED");
  assert.match(issues[0].detail, /judge-fallback/);
}],
  ];
  const failures: string[] = [];
  for (const [name, fn] of cases) {
    try {
      await fn();
    } catch (e) {
      failures.push(`${name} → ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  if (failures.length) throw new Error(`${failures.length} 项用例失败：\n` + failures.join("\n"));
});

test("qualityGateIssues（2 项合并）", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["qualityGateIssues：用户可见字段出现内部枚举 / 省略号截断 → 拦截（即使无降级标记）", async () => {
  const r = report();
  r.brief!.priorities[0].impact = "该事项涉及policy_market板块，可能影响对应客群。";
  r.must_read[0].why = "簇内 1 条材料指向「某标题截断…」；关注其后续落地与影响面。";
  r.brief!.priorities[0].short = "公募年度业绩冲刺…";
  const issues = qualityGateIssues(r);
  const codes = issues.map((x) => `${x.code}@${x.where}`);
  assert.ok(codes.includes("ENUM_LEAK@brief.priorities[0].impact"));
  assert.ok(codes.includes("ELLIPSIS@must_read[0].why"));
  assert.ok(codes.includes("ELLIPSIS@brief.priorities[0].short"));
}],
    ["qualityGateIssues：两套定调并存（store.executive.hero_line ≠ report.hero_line）→ HERO_SPLIT 拦截", async () => {
  const r = report();
  assert.equal(
    qualityGateIssues(r, { storeHeroLine: r.hero_line }).length,
    0,
    "两处一致时不报",
  );
  assert.equal(qualityGateIssues(r).length, 0, "未传 store 定调时不检查（离线回放兼容）");
  const issues = qualityGateIssues(r, { storeHeroLine: "今天主要看三个方面：另一个版本的定调。" });
  assert.ok(issues.some((x) => x.code === "HERO_SPLIT" && x.where === "hero_line"));
}],
  ];
  const failures: string[] = [];
  for (const [name, fn] of cases) {
    try {
      await fn();
    } catch (e) {
      failures.push(`${name} → ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  if (failures.length) throw new Error(`${failures.length} 项用例失败：\n` + failures.join("\n"));
});
