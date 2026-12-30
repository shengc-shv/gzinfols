/**
 * D0 · 判断层回检基准（金标夹具 + judge-audit 纯函数）。
 *
 * 锁定 `docs/plan-2026-12-19-judge-layer-remediation.md` §3.2 的冠军基线：
 *   K1 洞察不可回溯 7/23（30.4%）、全引用越界 11/57；
 *   K2 最大簇进重点 0/4；K3 同簇重复占槽 3/4；K4 policy 13/13；
 *   K5 必读≡重点 4/4 同集合；K6 导语∩重点 4/4 不一致（12-18 0/3）；
 *   K7 core 空 1 天；K8 stock_news 噪音 7/30、sections 残缺 6 条/4 天；
 *   K9 IPO 分层 0/4、tech 空 tab 4/4。
 * 同时锁定挑战者金标自身可复现的效果（K1=0、K2=4/4、K3=0/4、K6 全方面覆盖 4/4）。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  auditFixtures,
  challengerAsReport,
  formatAuditMarkdown,
  loadFixtures,
} from "../scripts/lib/judge-audit-lib";

const fixtures = loadFixtures();
const champion = auditFixtures(fixtures, { target: "champion" });
const challenger = auditFixtures(fixtures, { target: "challenger" });

const day = (audit: typeof champion, date: string) => {
  const d = audit.perDay.find((x) => x.date === date);
  assert.ok(d, `缺少 ${date}`);
  return d;
};

test("夹具齐备：4 期、135 条 sections 等3项", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["夹具齐备：4 期、135 条 sections", async () => {
  assert.deepEqual(
    fixtures.map((f) => f.date),
    ["2026-12-16", "2026-12-17", "2026-12-18", "2026-12-19"],
  );
  assert.equal(champion.perDay.reduce((s, d) => s + d.counts.total, 0), 135);
  assert.deepEqual(
    champion.perDay.map((d) => d.counts.byTab),
    [
      { gz_local: 0, biz_insight: 8, policy_market: 12, tech: 0, ipo: 9 },
      { gz_local: 1, biz_insight: 8, policy_market: 11, tech: 0, ipo: 13 },
      { gz_local: 3, biz_insight: 8, policy_market: 12, tech: 0, ipo: 11 },
      { gz_local: 3, biz_insight: 8, policy_market: 12, tech: 0, ipo: 16 },
    ],
  );
}],
    ["K1 冠军：洞察不可回溯 7/23 = 30.4%，全引用越界 11/57", async () => {
  assert.equal(champion.kpi.k1.insightOut, 7);
  assert.equal(champion.kpi.k1.insightTotal, 23);
  assert.equal(champion.kpi.k1.insightRatePct, 30.4);
  assert.equal(champion.kpi.k1.refOut, 11);
  assert.equal(champion.kpi.k1.refTotal, 57);
  assert.deepEqual(
    champion.perDay.map((d) => d.k1.insightOut),
    [2, 2, 2, 1],
  );
  // 12-17 旧稿 4509521 同时进 priority #1、must_read #2、attention#1
  const d17 = day(champion, "2026-12-17");
  const stale = d17.k1.details.filter((x) => x.url.includes("4509521"));
  assert.deepEqual(
    stale.map((x) => x.kind).sort(),
    ["attention", "must_read", "priority"],
  );
}],
    ["K2 冠军：最大簇 0/4 进重点（簇分 = 条数 × 最高 imp）", async () => {
  assert.equal(champion.kpi.k2.coveredDays, 0);
  assert.equal(champion.kpi.k2.totalDays, 4);
  assert.deepEqual(
    champion.perDay.map((d) => d.k2.topCluster?.score),
    [12, 10, 9, 8],
  );
  assert.deepEqual(
    champion.perDay.map((d) => d.k2.topCluster?.count),
    [4, 5, 3, 4],
  );
  assert.ok(champion.perDay.every((d) => d.k2.covered === false && d.k2.hitSlots.length === 0));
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

test("K3 冠军：同簇重复占槽 3/4（12-16 跨境、12-17 楼市、12-19 消保） 等3项", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["K3 冠军：同簇重复占槽 3/4（12-16 跨境、12-17 楼市、12-19 消保）", async () => {
  assert.equal(champion.kpi.k3.duplicateDays, 3);
  assert.equal(champion.kpi.k3.totalDays, 4);
  assert.deepEqual(
    champion.perDay.filter((d) => d.k3.duplicate).map((d) => d.date),
    ["2026-12-16", "2026-12-17", "2026-12-19"],
  );
  assert.deepEqual(
    champion.perDay.filter((d) => !d.k3.duplicate).map((d) => d.date),
    ["2026-12-18"],
  );
  assert.match(day(champion, "2026-12-16").k3.duplicateClusters[0].label, /跨境/);
  assert.match(day(champion, "2026-12-17").k3.duplicateClusters[0].label, /楼市/);
  assert.match(day(champion, "2026-12-19").k3.duplicateClusters[0].label, /消保/);
}],
    ["K4 冠军：重点 13/13 来自 policy_market；12-17 旧稿按跨日解析", async () => {
  assert.equal(champion.kpi.k4.policySlots, 13);
  assert.equal(champion.kpi.k4.totalSlots, 13);
  assert.equal(champion.kpi.k4.policyRatePct, 100);
  assert.deepEqual(champion.kpi.k4.byTab, { policy_market: 13 });
  const d17 = day(champion, "2026-12-17");
  assert.equal(d17.k4.slotTabs[0].url.includes("4509521"), true);
  assert.equal(d17.k4.slotTabs[0].tab, "policy_market");
}],
    ["K5 冠军：must_read 与 priorities 4/4 天同集合", async () => {
  assert.equal(champion.kpi.k5.sameSetDays, 4);
  assert.deepEqual(champion.kpi.k5.overlaps, [3, 3, 3, 4]);
  assert.ok(champion.perDay.every((d) => d.k5.sameSet));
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

test("K6 冠军：导语∩重点 4/4 天不一致，12-18 为 0/3 等3项", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["K6 冠军：导语∩重点 4/4 天不一致，12-18 为 0/3", async () => {
  assert.deepEqual(champion.kpi.k6.ratios, ["1/3", "2/3", "0/3", "2/3"]);
  assert.equal(champion.kpi.k6.inconsistentDays, 4);
  assert.equal(champion.kpi.k6.fullCoverDays, 0);
  assert.equal(champion.kpi.k6.belowTwoThirdsDays, 2);
  const d18 = day(champion, "2026-12-18");
  assert.equal(d18.k6.covered, 0);
  assert.equal(d18.k6.total, 3);
  assert.ok(d18.k6.aspects.every((a) => a.hits.length === 0));
  // 12-17 财富方面 0 命中（存款多增 9900 亿 / QDII 限购不在重点）
  const d17 = day(champion, "2026-12-17");
  assert.equal(d17.k6.aspects[2].hits.length, 0);
}],
    ["K7 冠军：12-17 core_judgment 为空（1 天），takeaway 不空", async () => {
  assert.equal(champion.kpi.k7.coreEmptyDays, 1);
  assert.equal(champion.kpi.k7.takeawayEmptyDays, 0);
  assert.equal(champion.kpi.k7.daysWithIssues, 1);
  assert.deepEqual(day(champion, "2026-12-17").k7.issues, ["core_judgment 为空"]);
  assert.equal(day(champion, "2026-12-16").k7.issues.length, 0);
}],
    ["K8 冠军：sections 残缺 6 条、stock_news 噪音 7/30，4/4 天有噪音或残缺", async () => {
  assert.equal(champion.kpi.k8.sectionIssueCount, 6);
  assert.equal(champion.kpi.k8.daysWithSectionIssue, 4);
  assert.equal(champion.kpi.k8.stockNoise, 7);
  assert.equal(champion.kpi.k8.stockTotal, 30);
  assert.equal(champion.kpi.k8.daysWithNoise, 4);
  assert.deepEqual(
    champion.perDay.map((d) => d.k8.stockNoise),
    [0, 1, 4, 2],
  );
  assert.ok(day(champion, "2026-12-16").k8.sectionIssues.some((x) => x.kind === "non-zh-title"));
  assert.ok(day(champion, "2026-12-17").k8.sectionIssues.some((x) => x.kind === "truncated-summary"));
  const d19 = day(champion, "2026-12-19");
  assert.ok(d19.k8.sectionIssues.some((x) => x.kind === "title-too-short" && x.title === "每"));
  assert.ok(d19.k8.sectionIssues.some((x) => x.kind === "empty-summary"));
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

test("K9 冠军：IPO 0/4 天分层（全 imp=2）、tech 4/4 天空 tab 等3项", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["K9 冠军：IPO 0/4 天分层（全 imp=2）、tech 4/4 天空 tab", async () => {
  assert.equal(champion.kpi.k9.ipoLayeredDays, 0);
  assert.equal(champion.kpi.k9.ipoTotalDays, 4);
  assert.equal(champion.kpi.k9.techEmptyDays, 4);
  assert.ok(champion.perDay.every((d) => !d.k9.ipoLayered && d.k9.techEmpty));
}],
    ["挑战者金标自检：可追溯 0 越界、按簇分槽全覆盖、K6 全方面一致", async () => {
  assert.equal(challenger.kpi.k1.insightOut, 0);
  assert.equal(challenger.kpi.k1.insightTotal, 22);
  assert.equal(challenger.kpi.k1.refOut, 0);
  assert.equal(challenger.kpi.k2.coveredDays, 4);
  assert.equal(challenger.kpi.k3.duplicateDays, 0);
  assert.equal(challenger.kpi.k6.fullCoverDays, 4);
  assert.deepEqual(challenger.kpi.k6.ratios, ["3/3", "3/3", "3/3", "3/3"]);
  assert.equal(challenger.kpi.k4.byTab.policy_market, 10);
  assert.equal(challenger.kpi.k4.byTab.gz_local, 1);
  assert.equal(challenger.kpi.k4.byTab.biz_insight, 5);
}],
    ["D0 发现：金标自身未满足拟定的 K5（同集合 2/4、重合 3~4）；K7 按拍板 C=③（不设上限）复核通过", async () => {
  // 这是计划阈值与挑战者金标之间的真实张力，锁定为 D2/D3 设计输入：
  // - 挑战者必读 4 条几乎就是 4 条重点的主 URL（12-16、12-18 同集合；另两日重合 3）
  // - 挑战者核心判断 133~189 字：2026-12-19 拍板 C=③（≥60 字、不设上限、与 hero 相似度<0.6）后
  //   K7 不再把「>90 字」判为问题 → 挑战者 4/4 天通过；冠军 12-17 core 为空仍计 1 天。
  assert.equal(challenger.kpi.k5.sameSetDays, 2);
  assert.deepEqual(challenger.kpi.k5.overlaps, [4, 3, 4, 3]);
  assert.equal(challenger.kpi.k7.coreIssueDays, 0);
  assert.ok(challenger.perDay.every((d) => d.k7.coreLen >= 60));
  assert.ok(challenger.perDay.every((d) => d.k7.heroCoreSim < 0.6));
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

test("challengerAsReport：重点/必读/洞察均映射为同一套报告形状 等2项", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["challengerAsReport：重点/必读/洞察均映射为同一套报告形状", async () => {
  const rep = challengerAsReport(fixtures[0]);
  assert.equal(rep.brief?.priorities?.length, 4);
  assert.equal(rep.brief?.priorities?.[0].url.length > 0, true);
  assert.equal(rep.must_read?.length, 4);
  assert.equal(rep.insights?.length, 6);
  assert.equal(rep.hero_line?.includes("今天主要看三个方面"), true);
}],
    ["Markdown 输出：固定 KPI 表与逐日明细均存在", async () => {
  const md = formatAuditMarkdown(champion);
  assert.match(md, /# 判断层回检 · 冠军/);
  assert.match(md, /K1 洞察不可回溯 \| 7\/23 = 30\.4%/);
  assert.match(md, /K2 最大簇进重点 \| 0\/4/);
  assert.match(md, /K3 同簇重复占槽 \| 3\/4/);
  assert.match(md, /K4 重点来自 policy \| 13\/13/);
  assert.match(md, /K5 必读≡重点 \| 同集合 4\/4/);
  assert.match(md, /2026-12-18 \| 3\/8\/12\/0\/11（34）/);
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
