/**
 * 商机库存「新鲜优先，遗珠补位」（2026-12-20 sc 拍板，门槛 70 观察两周）守护：
 *  - 入账门槛（≥70 且有摘要）/ TTL 3 个报告日 / 在库上限 30；
 *  - 消费口径：只有 usedOn 某日已确认推送（deliveries 有记录）才算 consumed；
 *  - 遗珠候选：T-1/T-2 未消费、不在今日终稿、不与已推送日已用事件/今日新鲜同簇；
 *    排序分 = 基础分 − 5×龄期（只影响排序），候选池 ≤4、内部同簇只留最优；
 *  - 硬配额「补位不抢位」：新鲜达标 0~2→2、3~4→1、≥5→0（除非遗珠 rank 高出第 5 高分 ≥12 才换 1）；
 *  - enforceCarryInsights 落层校验：只留配额内前 N 条并挪到新鲜条目之后；
 *  - 真实数据回放：12-18 → 12-19 → 12-20（每日已推送），12-20 配额 2、遗珠含越秀地产（昨天）等。
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import type { DailyReport } from "../lib/contracts/report";
import {
  INSIGHT_STOCK_MAX_ENTRIES,
  buildCarryCandidates,
  carryRelativeDay,
  emptyInsightStock,
  enforceCarryInsights,
  insightStockDayGap,
  planInsightCarry,
  resolveCarryQuota,
  sanitizeInsightStock,
  updateInsightStock,
  type InsightStockEntry,
  type InsightStockStore,
} from "../lib/services/select/insight-stock";

function entry(over: Partial<InsightStockEntry> & Pick<InsightStockEntry, "url" | "title" | "date">): InsightStockEntry {
  return {
    summary: "客观事实摘要，足以支撑一条商机线索。",
    section: "biz_insight",
    baseScore: 80,
    ...over,
  };
}

function storeOf(entries: InsightStockEntry[], usedEvents?: InsightStockStore["usedEvents"]): InsightStockStore {
  return { version: 1, updatedAt: "", entries, ...(usedEvents ? { usedEvents } : {}) };
}

test("日期工具：龄期与相对日标签（昨天 / 前天 / 空） 等2项", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["日期工具：龄期与相对日标签（昨天 / 前天 / 空）", async () => {
  assert.equal(insightStockDayGap("2026-12-19", "2026-12-20"), 1);
  assert.equal(insightStockDayGap("2026-12-18", "2026-12-20"), 2);
  assert.equal(carryRelativeDay("2026-12-19", "2026-12-20"), "昨天");
  assert.equal(carryRelativeDay("2026-12-18", "2026-12-20"), "前天");
  assert.equal(carryRelativeDay("2026-12-17", "2026-12-20"), "");
  assert.equal(carryRelativeDay(undefined, "2026-12-20"), "");
}],
    ["配额硬规则：新鲜达标 0~2→2；3~4→1；≥5→0，仅高出第 5 高分 ≥12 才换 1 条", async () => {
  assert.equal(resolveCarryQuota({ freshOkCount: 0 }), 2);
  assert.equal(resolveCarryQuota({ freshOkCount: 2 }), 2);
  assert.equal(resolveCarryQuota({ freshOkCount: 3 }), 1);
  assert.equal(resolveCarryQuota({ freshOkCount: 4 }), 1);
  assert.equal(resolveCarryQuota({ freshOkCount: 5, fifthFreshScore: 72, topCarryRank: 80 }), 0);
  assert.equal(resolveCarryQuota({ freshOkCount: 5, fifthFreshScore: 72, topCarryRank: 83 }), 0);
  assert.equal(resolveCarryQuota({ freshOkCount: 5, fifthFreshScore: 72, topCarryRank: 84 }), 1);
  assert.equal(resolveCarryQuota({ freshOkCount: 6, fifthFreshScore: 72, topCarryRank: 85 }), 1);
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

test("遗珠候选（2 项合并）", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["遗珠候选：龄期/门槛/今日终稿/内部同簇/排序衰减 全部按口径排除", async () => {
  const s = storeOf([
    entry({ url: "u-today", title: "保险业务新规", date: "2026-12-20" }),
    entry({ url: "u-old", title: "基金业务新规", date: "2026-12-17", baseScore: 95 }),
    entry({ url: "u-low", title: "黄金业务新规", date: "2026-12-19", baseScore: 69 }),
    entry({ url: "u-in-today", title: "存款业务新规", date: "2026-12-19", baseScore: 85 }),
    entry({ url: "u-cons", title: "信用卡业务新规", date: "2026-12-19", baseScore: 86, usedOn: ["2026-12-19"] }),
    entry({ url: "u-unpushed", title: "理财业务新规", date: "2026-12-18", baseScore: 82, usedOn: ["2026-12-18"] }),
    entry({ url: "u-d1", title: "保险业务新规", date: "2026-12-19", baseScore: 78 }),
    entry({ url: "u-d2", title: "基金业务新规", date: "2026-12-18", baseScore: 84 }),
    entry({ url: "u-d3", title: "基金业务新规落地", date: "2026-12-18", baseScore: 76 }),
  ]);
  const got = buildCarryCandidates(s, {
    today: "2026-12-20",
    deliveries: [{ date: "2026-12-19" }],
    todayUrls: new Set(["u-in-today"]),
    todayTitles: [],
  });
  assert.deepEqual(
    got.map((c) => c.entry.url),
    ["u-d2", "u-d1", "u-unpushed"],
  );
  // 排序分 = 基础分 − 5×龄期（不改基础分）
  assert.deepEqual(
    got.map((c) => [c.entry.url, c.rank, c.when]),
    [
      ["u-d2", 84 - 10, "前天"],
      ["u-d1", 78 - 5, "昨天"],
      ["u-unpushed", 82 - 10, "前天"],
    ],
  );
  // 「前日同题重复线索」与 u-d2 同簇：若标题相似才去重；此处单独验证同族标题去重
  const dup = buildCarryCandidates(
    storeOf([
      entry({ url: "a", title: "央行普惠金融年终总结发布", date: "2026-12-19", baseScore: 77 }),
      entry({ url: "b", title: "央行普惠金融年终总结发布：增量扩面", date: "2026-12-19", baseScore: 76 }),
    ]),
    { today: "2026-12-20" },
  );
  assert.equal(dup.length, 1);
  assert.equal(dup[0].entry.url, "a");
}],
    ["遗珠候选：不与已推送日已用事件同簇；未推送日用过的不算消费/不算同簇", async () => {
  const s = storeOf(
    [
      entry({ url: "u-old", title: "理财业务新规", date: "2026-12-19", baseScore: 78 }),
      entry({ url: "u-new", title: "保险业务新规", date: "2026-12-19", baseScore: 75 }),
    ],
    [{ date: "2026-12-19", title: "理财业务新规", url: "other-url" }],
  );
  const unpushed = buildCarryCandidates(s, { today: "2026-12-20", deliveries: [] });
  assert.equal(unpushed.length, 2, "12-19 未推送 → 用过的事件不算已消费、不算同簇");
  const pushed = buildCarryCandidates(s, { today: "2026-12-20", deliveries: [{ date: "2026-12-19" }] });
  assert.deepEqual(
    pushed.map((c) => c.entry.url),
    ["u-new"],
    "12-19 已推送 → 同题遗珠让位",
  );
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

test("遗珠候选：与今日新鲜条目同簇时让位；候选池上限 4 等2项", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["遗珠候选：与今日新鲜条目同簇时让位；候选池上限 4", async () => {
  const titles = ["理财业务新规", "保险业务新规", "基金业务新规", "黄金业务新规", "存款业务新规", "信用卡业务新规"];
  const s = storeOf(
    titles.map((title, i) => entry({ url: `u${i}`, title, date: "2026-12-19", baseScore: 90 - i * 2 })),
  );
  const got = buildCarryCandidates(s, {
    today: "2026-12-20",
    todayTitles: ["理财业务新规有新进展"],
  });
  assert.equal(got.length, 4);
  assert.ok(!got.some((c) => c.entry.url === "u0"));
  assert.deepEqual(
    got.map((c) => c.entry.url),
    ["u1", "u2", "u3", "u4"],
  );
}],
    ["updateInsightStock：入账门槛 70、TTL 3 天、消费口径、使用标记与在库上限", async () => {
  const dir = path.resolve(process.cwd(), "history/2026-12-18");
  if (!fs.existsSync(path.join(dir, "2026-12-18.json"))) return;
  const report = JSON.parse(fs.readFileSync(path.join(dir, "2026-12-18.json"), "utf8")) as DailyReport;
  const arts = (
    JSON.parse(fs.readFileSync(path.join(dir, "2026-12-18-articles.json"), "utf8")) as {
      articles: Array<{ url?: string; excerpt?: string }>;
    }
  ).articles;
  const excerptByUrl = new Map<string, string>();
  for (const a of arts) if (a.url && a.excerpt && !excerptByUrl.has(a.url)) excerptByUrl.set(a.url, a.excerpt);

  const prev = storeOf([
    entry({ url: "old-ttl", title: "超出保留期的旧条目", date: "2026-12-14", baseScore: 95 }),
    entry({ url: "keep-ttl", title: "仍在保留期的旧条目", date: "2026-12-16", baseScore: 88 }),
  ]);
  const next = updateInsightStock(prev, { date: "2026-12-18", report, excerptByUrl, deliveries: [] });
  const urls = next.entries.map((e) => e.url);
  assert.ok(!urls.includes("old-ttl"), "T-4 应过期清理");
  assert.ok(urls.includes("keep-ttl"), "T-2 仍在保留期");
  // 12-18 真实终稿：4 条 ≥70（87/77/74/73）；门槛若为 75 只会有 2 条
  const fresh = next.entries.filter((e) => e.date === "2026-12-18");
  assert.equal(fresh.length, 4, `应入账 4 条 ≥70，实际 ${fresh.map((e) => `${e.baseScore}:${e.title.slice(0, 12)}`).join(" / ")}`);
  assert.ok(fresh.some((e) => e.baseScore >= 87 && (e.usedOn ?? []).includes("2026-12-18")), "已用条目应记 usedOn");
  // 消费口径：deliveries 含 12-18 后该条已消费 → 次日更新时移出
  const usedEntry = fresh.find((e) => (e.usedOn ?? []).includes("2026-12-18"));
  assert.ok(usedEntry);
  const afterPush = updateInsightStock(next, {
    date: "2026-12-19",
    report: { sections: { policy_market: [], gz_local: [], biz_insight: [] } } as unknown as DailyReport,
    deliveries: [{ date: "2026-12-18" }],
  });
  assert.ok(!afterPush.entries.some((e) => e.url === usedEntry.url), "已推送日用过 → 已消费移出");
  // 未推送则保留
  const noPush = updateInsightStock(next, {
    date: "2026-12-19",
    report: { sections: { policy_market: [], gz_local: [], biz_insight: [] } } as unknown as DailyReport,
    deliveries: [],
  });
  assert.ok(noPush.entries.some((e) => e.url === usedEntry.url), "未推送 → 不算消费");

  // 在库上限 30：按基础分保序
  const many: InsightStockEntry[] = Array.from({ length: 40 }, (_, i) =>
    entry({ url: `cap-${i}`, title: `容量条目${i}`, date: "2026-12-17", baseScore: 70 + i }),
  );
  const capped = updateInsightStock(storeOf(many), {
    date: "2026-12-18",
    report: { sections: { policy_market: [], gz_local: [], biz_insight: [] } } as unknown as DailyReport,
  });
  assert.equal(capped.entries.length, INSIGHT_STOCK_MAX_ENTRIES);
  assert.equal(capped.entries[0].url, "cap-39");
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

test("enforceCarryInsights：只留配额内前 N 条遗珠，并统一排在新鲜条目之后 等2项", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["enforceCarryInsights：只留配额内前 N 条遗珠，并统一排在新鲜条目之后", async () => {
  const fresh = (t: string) => ({ topic: t, sources: [{ url: `f-${t}` }] });
  const carry = (t: string, from: string) => ({
    topic: t,
    sources: [{ url: `k-${t}` }],
    carried_from: from,
  });
  const input = [carry("c1", "2026-12-18"), fresh("n1"), carry("c2", "2026-12-19"), fresh("n2"), carry("c3", "2026-12-19")];
  const got = enforceCarryInsights(input, { maxCarry: 2 });
  assert.deepEqual(
    got.insights.map((i) => i.topic),
    ["n1", "n2", "c1", "c2"],
  );
  assert.equal(got.kept, 2);
  assert.equal(got.dropped, 1);
  const zero = enforceCarryInsights(input, { maxCarry: 0 });
  assert.deepEqual(
    zero.insights.map((i) => i.topic),
    ["n1", "n2"],
  );
  // 来源 URL 命中遗珠集也算遗珠（即使 LLM 未透传 carried_from 也兜得住）
  const byUrl = enforceCarryInsights(
    [{ topic: "x", sources: [{ url: "k-old" }] }, fresh("n1")],
    { maxCarry: 0, carryUrls: new Set(["k-old"]) },
  );
  assert.deepEqual(byUrl.insights.map((i) => i.topic), ["n1"]);
}],
    ["sanitizeInsightStock：损坏/缺字段宽容退回空账本，合法条目保留", async () => {
  assert.deepEqual(sanitizeInsightStock(null), emptyInsightStock());
  assert.deepEqual(sanitizeInsightStock({ entries: "bad" }), emptyInsightStock());
  const s = sanitizeInsightStock({
    version: 1,
    updatedAt: "2026-12-19",
    entries: [
      { url: "u1", title: "合法条目", summary: "摘要", section: "biz_insight", date: "2026-12-19", baseScore: 80, usedOn: ["2026-12-19", "bad"] },
      { url: "", title: "缺 URL", date: "2026-12-19" },
      { url: "u2", title: "非法板块", section: "tech", date: "2026-12-19" },
      { url: "u3", title: "非法日期", section: "biz_insight", date: "12/19" },
    ],
    usedEvents: [{ date: "2026-12-18", title: "已用事件" }, { date: "x", title: "" }],
  });
  assert.equal(s.entries.length, 1);
  assert.deepEqual(s.entries[0].usedOn, ["2026-12-19"]);
  assert.equal(s.usedEvents?.length, 1);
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

test("真实数据回放 12-18→12-20（每日已推送）：12-20 配额 2，遗珠含越秀地产（昨天）与前日高分线索", () => {
  const load = (d: string) => {
    const base = path.resolve(process.cwd(), `history/${d}`);
    if (!fs.existsSync(path.join(base, `${d}.json`))) return null;
    const report = JSON.parse(fs.readFileSync(path.join(base, `${d}.json`), "utf8")) as DailyReport;
    const arts = (
      JSON.parse(fs.readFileSync(path.join(base, `${d}-articles.json`), "utf8")) as {
        articles: Array<{ url?: string; excerpt?: string }>;
      }
    ).articles;
    const excerptByUrl = new Map<string, string>();
    for (const a of arts) if (a.url && a.excerpt && !excerptByUrl.has(a.url)) excerptByUrl.set(a.url, a.excerpt);
    return { report, excerptByUrl };
  };
  const days = ["2026-12-18", "2026-12-19", "2026-12-20"].map(load);
  if (days.some((d) => !d)) return;

  let s = emptyInsightStock();
  const deliveries: Array<{ date?: string }> = [];
  let lastPlan: ReturnType<typeof planInsightCarry> | undefined;
  for (const d of days) {
    assert.ok(d);
    lastPlan = planInsightCarry(d.report, s, { today: d.report.date, deliveries, excerptByUrl: d.excerptByUrl });
    s = updateInsightStock(s, {
      date: d.report.date,
      report: d.report,
      deliveries,
      excerptByUrl: d.excerptByUrl,
    });
    if (d.report.date !== "2026-12-20") deliveries.push({ date: d.report.date });
  }
  assert.ok(lastPlan);
  assert.equal(lastPlan.quota, 2, "12-20 今日新鲜达标仅 1 条（70 门槛）→ 补位配额 2");
  assert.equal(lastPlan.stats.freshOkCount, 1);
  const titles = lastPlan.candidates.map((c) => c.entry.title);
  assert.ok(titles.some((t) => t.includes("越秀地产")), `应含 12-19 遗珠越秀地产：${titles.join(" / ")}`);
  assert.ok(lastPlan.candidates.some((c) => c.when === "前天"), "候选应含前天（12-18）高分线索");
  for (const c of lastPlan.candidates) {
    assert.ok(c.rank === c.entry.baseScore - 5 * c.age, "排序分 = 基础分 − 5×龄期");
    assert.ok(c.entry.baseScore >= 70);
  }
  // 排序按 rank 降序
  const ranks = lastPlan.candidates.map((c) => c.rank);
  assert.deepEqual(ranks, [...ranks].sort((a, b) => b - a));
});
