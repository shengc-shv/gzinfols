/**
 * B 方案：跨模块行情方向一致性（2026-12-09 sc 授权）。
 * 事故：同一份报告必读说「美股大跌」、行情复盘说「三大指数收涨」。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { enforceMarketConsistency } from "../lib/services/assemble/market-consistency";
import type { DailyReport } from "../lib/contracts/report";

const OLD_TITLE = "美股科技股大跌费半跌近4%";
const OLD_WHY = "美股收跌、费城半导体指数跌近4%，特斯拉跌逾10%，海外科技股波动可能传导至QDII产品净值。";

function base(): DailyReport {
  return {
    date: "2026-12-09",
    must_read: [
      { title: "政治局会议定调明年", why: "政策定调", url: "https://x/p" },
      { title: OLD_TITLE, why: OLD_WHY, url: "https://x/old" },
    ],
    insights: [],
    hero_line: "政策定调与海外波动并存",
    brief: {
      core_judgment: "政策与海外并存",
      core_takeaway: "海外科技股波动传导QDII净值。",
      priorities: [
        { title: "政治局会议定调明年", what: "政策定调" },
        { title: OLD_TITLE, what: OLD_WHY, impact: OLD_WHY },
      ],
    },
    stock_recap: {
      us: {
        overview: "三大指数集体收涨，纳指领涨0.84%，科技股走强带动大盘。",
        sectors: [],
        spoken: "美股三大指数集体收涨，纳指涨0.84%领涨，标普涨0.48%，道指涨0.63%。",
        indices: [],
      },
      aShare: { overview: "", sectors: [], indices: [] },
      hk: { overview: "", sectors: [], indices: [] },
    },
  } as unknown as DailyReport;
}

test("事故回放：必读与三件重点的美股旧稿被剔除，正文不动 等2项", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["事故回放：必读与三件重点的美股旧稿被剔除，正文不动", async () => {
  const r = enforceMarketConsistency(base());
  assert.equal(r.removed.length, 2, "必读 + 三件重点各剔除 1 条");
  assert.deepEqual(
    r.report.must_read?.map((m) => m.title),
    ["政治局会议定调明年"],
  );
  assert.deepEqual(
    r.report.brief?.priorities?.map((p) => p.title),
    ["政治局会议定调明年"],
  );
  assert.equal(r.report.brief?.core_takeaway, "", "清空 takeaway —— 下游 ⑦.16 的 needsCoreTakeaway 要求空值才会基于清理后的 priorities 重算");
}],
    ["方向一致时不剔除（都跌 或 都涨）", async () => {
  const down = base();
  down.stock_recap!.us.overview = "美股三大指数集体收跌，纳指跌0.84%，科技股走弱。";
  down.stock_recap!.us.spoken = "美股三大指数收跌，纳指跌0.84%，费城半导体跌近4%。";
  const r = enforceMarketConsistency(down);
  assert.equal(r.removed.length, 0, "文章与行情都说跌 → 不冲突");
  assert.equal(r.report.must_read?.length, 2);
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

test("非行情主题不受影响（政策/广州本地/IPO） 等2项", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["非行情主题不受影响（政策/广州本地/IPO）", async () => {
  const b = base();
  b.must_read = [
    { title: "广州住房公积金新政落地", why: "装修提取额度上调", url: "https://x/gz" },
  ];
  b.brief!.priorities = [];
  const r = enforceMarketConsistency(b);
  assert.equal(r.removed.length, 0);
  assert.equal(r.report.must_read?.length, 1);
}],
    ["跨主题不算冲突（A股涨 vs 美股跌）", async () => {
  const b = base();
  b.must_read = [{ title: "A股上证指数收跌1.24%", why: "沪指回调", url: "https://x/a" }];
  b.brief!.priorities = [];
  const r = enforceMarketConsistency(b);
  assert.equal(r.removed.length, 0, "美股涨不能拿来判断 A股条目冲突");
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

test("行情复盘无明确方向 → 跳过，不误删 等2项", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["行情复盘无明确方向 → 跳过，不误删", async () => {
  const b = base();
  b.stock_recap!.us.overview = "上证指数收报3639.59点（+1.08%）；深证成指收报10768.18点（+1.59%）。";
  b.stock_recap!.us.spoken = "";
  const r = enforceMarketConsistency(b);
  assert.equal(r.removed.length, 0, "无方向词基准 → 宁可放过，不可误删");
}],
    ["真实语料：spoken 混入个股下滑词时，以 overview 的整体收涨为准", async () => {
  // 12-09 实际 spoken 含「Lululemon 营收下滑、债券承压」，与 overview「三大指数集体收涨」
  // 形成 1:1 平局。若等权拼接会误判 none → 漏掉冲突。overview 必须优先。
  const b = base();
  b.stock_recap!.us.spoken =
    "美股三大指数集体收涨，纳指涨0.84%领涨，标普涨0.48%。英伟达债券承压，Lululemon营收下滑，消费股偏弱。";
  const r = enforceMarketConsistency(b);
  assert.equal(r.removed.length, 2, "整体收涨 + 个股下滑 → 仍以整体方向为准剔除旧稿");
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

test("纯函数：不改入参", () => {
  const b = base();
  const before = JSON.stringify(b);
  enforceMarketConsistency(b);
  assert.equal(JSON.stringify(b), before, "入参必须逐字不变");
});
