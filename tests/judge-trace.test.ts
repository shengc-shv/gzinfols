/**
 * D1 · 判断层引用白名单（2026-12-19）。
 *
 * 锁定口径 C1/C2（见 docs/judge-criteria-change-log.md）：
 *  - 判断层 URL 必须 ∈ 当日终稿 sections，否则剥离（并记 dropped）；
 *  - 洞察：越界来源剥离；原有来源且全部越界 → 整条丢弃（23→16）；
 *  - 风险：保留正文，剥越界 url/sources；attention 全越界丢弃；
 *  - 方案 2：必读基础位只收 tier ∈ {must_read, insight}（baseGate）。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { filterJudgeRefs, assertJudgeTrace, sectionsUrlSet } from "../lib/services/assemble/judge-trace";
import { loadFixtures } from "../scripts/lib/judge-audit-lib";
import { pickUntilTarget } from "../lib/services/memory/exec-guard";
import { beginDay, emptyMemory } from "../lib/services/memory/event-memory";
import type { EventMemoryStore, MemoryCandidate } from "../lib/services/memory/event-memory";
import type { DailyReport, ReportInsight, ReportItem } from "../lib/contracts/report";

const fixtures = loadFixtures();

function championReport(date: string): DailyReport {
  const f = fixtures.find((x) => x.date === date);
  assert.ok(f, `缺少夹具 ${date}`);
  const c = f.champion;
  return {
    date,
    sections: f.sections as unknown as DailyReport["sections"],
    must_read: c.must_read,
    insights: c.insights,
    risk: c.risk as DailyReport["risk"],
    attention: c.attention as DailyReport["attention"],
    brief: c.brief as DailyReport["brief"],
  } as unknown as DailyReport;
}

test("四期冠军过白名单：越界引用 11 条全部剥离，洞察 23→16，其余条数不变 等2项", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["四期冠军过白名单：越界引用 11 条全部剥离，洞察 23→16，其余条数不变", async () => {
  const perDay = fixtures.map((f) => {
    const before = championReport(f.date);
    const { report, dropped } = filterJudgeRefs(before);
    return { date: f.date, before, report, dropped };
  });
  assert.equal(
    perDay.reduce((n, x) => n + x.dropped.length, 0),
    11,
    "全引用越界 11/57（D0 基线）",
  );
  assert.deepEqual(
    perDay.map((x) => x.dropped.filter((d) => d.kind === "insight").length),
    [2, 2, 2, 1],
    "洞察越界 7 条",
  );
  assert.equal(
    perDay.reduce((n, x) => n + x.report.insights.length, 0),
    16,
    "洞察 23→16",
  );
  // 12-17：旧稿 4509521 从 priority#1 与 must_read#2 同时剥离 → 3→2 条
  const d17 = perDay.find((x) => x.date === "2026-12-17")!;
  assert.equal(d17.before.must_read.length, 3);
  assert.equal(d17.report.must_read.length, 2);
  assert.equal(d17.before.brief!.priorities.length, 3);
  assert.equal(d17.report.brief!.priorities.length, 2);
  assert.ok(
    d17.report.must_read.every((m) => !m.url.includes("4509521")),
    "4509521 必须被剥离",
  );
  assert.ok(
    d17.report.brief!.priorities.every((p) => !(p.url ?? "").includes("4509521")),
    "4509521 不得留在 priorities",
  );
  // 不 mutate 入参
  assert.equal(d17.before.must_read.length, 3, "入参不得被修改");
}],
    ["12-17 越界明细：2 洞察 + priority + must_read + attention；attention 仅剥来源不整条误杀", async () => {
  const r = championReport("2026-12-17");
  const { report, dropped } = filterJudgeRefs(r);
  const kinds = dropped.map((d) => d.kind).sort();
  assert.deepEqual(kinds, ["attention", "insight", "insight", "must_read", "priority"]);
  assert.equal(report.attention!.length, 1, "attention 仍有合法来源 → 保留条目");
  assert.equal(report.attention![0].source_urls.includes("https://www.cnfin.com/yw-lb/detail/20261216/4509521_1.html"), false);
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

test("洞察：部分来源越界保留下来的来源；全越界整条丢；原本无来源不误杀 等2项", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["洞察：部分来源越界保留下来的来源；全越界整条丢；原本无来源不误杀", async () => {
  const allowed = new Set(["https://a/1", "https://a/2"]);
  const sections = {
    gz_local: [{ url: "https://a/1" }, { url: "https://a/2" }],
  } as unknown as DailyReport["sections"];
  const ins = (topic: string, urls?: string[]): ReportInsight =>
    ({
      topic,
      tags: [],
      impact: "x",
      ...(urls ? { sources: urls.map((u) => ({ title: topic, url: u })) } : {}),
    }) as ReportInsight;
  const report = {
    sections,
    must_read: [],
    insights: [
      ins("混合来源", ["https://a/1", "https://b/9"]),
      ins("全部越界", ["https://b/9"]),
      ins("本来无来源"),
    ],
    risk: { topic: "风险稿", evidence: "e", impact: "i", url: "https://b/9", sources: [{ title: "s", url: "https://b/9" }] },
    attention: [
      { id: "a1", topic: "关注1", source_urls: ["https://b/9"] },
      { id: "a2", topic: "关注2", source_urls: ["https://a/1", "https://b/9"] },
    ],
  } as unknown as DailyReport;
  const { report: out, dropped } = filterJudgeRefs(report, allowed);
  assert.deepEqual(
    out.insights.map((i) => i.topic),
    ["混合来源", "本来无来源"],
  );
  assert.deepEqual(out.insights[0].sources, [{ title: "混合来源", url: "https://a/1" }]);
  assert.equal(dropped.filter((d) => d.kind === "insight").length, 2);
  // risk：正文保留、越界 url 剥掉
  assert.equal(out.risk!.topic, "风险稿");
  assert.equal(out.risk!.url, undefined);
  assert.equal(out.risk!.sources, undefined);
  // attention：全越界丢弃、部分越界保留并过滤
  assert.deepEqual(out.attention!.map((a) => a.id), ["a2"]);
  assert.deepEqual(out.attention![0].source_urls, ["https://a/1"]);
  // assertJudgeTrace 只读、与 filter 的 dropped 数一致
  assert.equal(assertJudgeTrace(report, allowed).length, dropped.length);
}],
    ["sectionsUrlSet 只收非空 url", async () => {
  const sections = {
    gz_local: [{ url: "https://a/1" }, { url: "" } as unknown as ReportItem],
    ipo: [{ url: "https://a/2" }],
  } as unknown as DailyReport["sections"];
  assert.deepEqual([...sectionsUrlSet({ sections })].sort(), ["https://a/1", "https://a/2"]);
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

test("方案 2：baseGate 拦下 context/drop 档，顺延下一条（必读基础 3 条 tier 校验）", () => {
  const TODAY = "2026-12-19";
  interface Item {
    title: string;
    tier: "must_read" | "insight" | "context" | "drop";
  }
  const TEXT: Record<string, string> = {
    B1: "欧洲央行年内三度加息至2.75%，上调通胀预测强化后续紧缩押注，汇率波动加大。",
    B2: "岁末“超级央行周”“鹰”声来袭，海外利率预期反复扰动跨境资金与结售汇节奏。",
    B3: "金融监管总局新规：银行应健全消费投诉处理考核评价制度，压实主体责任。",
    B4: "广州本地银行网点优化适老服务，社区金融与零售客群经营场景延伸。",
    B5: "多家银行下调结构性存款利率，居民稳健理财配置需求向净值型产品迁移。",
  };
  const list: Item[] = [
    { title: "B1", tier: "context" },
    { title: "B2", tier: "drop" },
    { title: "B3", tier: "must_read" },
    { title: "B4", tier: "insight" },
    { title: "B5", tier: "must_read" },
  ];
  const toCandidate = (it: Item): MemoryCandidate => ({
    title: it.title,
    text: TEXT[it.title] ?? it.title,
    tier: it.tier,
  });
  const r = pickUntilTarget({
    items: list,
    toCandidate,
    section: "must_read",
    today: TODAY,
    broadcastAt: `${TODAY}T08:00:00+08:00`,
    baseTarget: 3,
    target: 5,
    baseGate: (it: Item) => it.tier === "must_read" || it.tier === "insight",
    extensionGate: (it: Item) => it.tier === "must_read",
    store: beginDay(emptyMemory(), TODAY) as EventMemoryStore,
  });
  assert.deepEqual(
    r.chosen.map((c) => c.item.title),
    ["B3", "B4", "B5"],
    "context/drop 进不了基础位，由 must_read/insight 顺延",
  );
  assert.equal(r.gateRejected, 2, "被基础门槛拦下 2 条（B1/B2）");
});
