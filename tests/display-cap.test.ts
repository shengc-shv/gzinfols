/**
 * ⑦ 展示限额（gzinfo lib/pipeline/display-cap.ts 移植，2026-09-13 补齐 B3 缺口）。
 *
 * 覆盖：每源 ≤4 按价值排序、板块总量上限、gz 保底（不足 3 条从 biz/policy 移入
 * locale=gz 条目且未选中者放回）、stock_news 每市场 ≤5、以及不 mutate 入参。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { applyDisplayCaps } from "../lib/services/assemble/display-cap";
import type { DailyReport, ReportItem } from "../lib/contracts/report";
import { SilentLog } from "./helpers";

function item(over: Partial<ReportItem> & { url: string }): ReportItem {
  return {
    title_cn: over.url,
    title_orig: "",
    source: "源A",
    source_type: "media" as const,
    date: "09/13",
    summary: "摘要。",
    importance: 2 as const,
    rank: 1,
    tags: [],
    locale: "national" as const,
    ...over,
  };
}

function mkReport(sections: Record<string, ReportItem[]>, stockNews?: ReportItem[] extends never ? never : any[]): DailyReport {
  return {
    date: "2026-09-13",
    hero_line: "",
    must_read: [],
    insights: [],
    sections: {
      gz_local: [],
      biz_insight: [],
      policy_market: [],
      tech: [],
      ipo: [],
      ...sections,
    },
    ...(stockNews ? { stock_news: stockNews } : {}),
  } as DailyReport;
}

const ctx = { log: new SilentLog(), config: { maxStockNewsPerMarket: 5 } } as any;

test("每源 ≤4：同源 6 条只留 4 条（按价值排序），板块总量 ≤ 上限 等3项", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["每源 ≤4：同源 6 条只留 4 条（按价值排序），板块总量 ≤ 上限", async () => {
  const six = [1, 2, 3, 4, 5, 6].map((i) =>
    item({ url: `u${i}`, source: "源A", importance: (i > 3 ? 3 : 1) as 1 | 2 | 3 }),
  );
  const r = mkReport({ gz_local: six });
  const out = applyDisplayCaps(r, ctx);
  assert.ok(out.sections.gz_local.length <= 10, "板块总量 ≤ 10");
  const fromA = out.sections.gz_local.filter((i) => i.source === "源A");
  assert.ok(fromA.length <= 4, `每源 ≤4，实际 ${fromA.length}`);
  // 价值排序：3 条 importance=3 的必须全部保留（第 4 席给次优）
  assert.equal(fromA.filter((i) => i.importance === 3).length, 3, "价值最高的 3 条应全部保留");
}],
    ["gz 保底：gz 不足 3 条时从 biz/policy 移入 locale=gz 条目，未选中者放回原板块", async () => {
  const gz = [item({ url: "g1", locale: "gz" as const })];
  const biz = [
    item({ url: "b-gz1", locale: "gz" as const, importance: 3 as const }),
    item({ url: "b-gz2", locale: "gz" as const, importance: 1 as const }),
    item({ url: "b-nat", locale: "national" as const }),
  ];
  const policy = [item({ url: "p-gz1", locale: "gz" as const, source: "源B" })];
  const r = mkReport({ gz_local: gz, biz_insight: biz, policy_market: policy });
  const out = applyDisplayCaps(r, ctx);
  assert.ok(out.sections.gz_local.length >= 3, `gz 应补足到 3，实际 ${out.sections.gz_local.length}`);
  // 价值最高的 b-gz1（importance=3）应被移入
  assert.ok(
    out.sections.gz_local.some((i) => i.url === "b-gz1"),
    "价值最高的 gz 候选应移入 gz 板块",
  );
  // 未选中的候选必须放回原板块（不得丢失）
  assert.ok(
    out.sections.biz_insight.some((i) => i.url === "b-nat"),
    "非 gz 条目应留在原板块",
  );
  assert.ok(
    out.sections.biz_insight.some((i) => i.url === "b-gz2") ||
      out.sections.policy_market.some((i) => i.url === "p-gz1") ||
      out.sections.gz_local.some((i) => i.url === "b-gz2"),
    "未选中的 gz 候选应放回原板块（宁缺毋滥，不丢失）",
  );
}],
    ["宁缺毋滥：无 locale=gz 候选时不补，也绝不引入不相关条目", async () => {
  const r = mkReport({
    gz_local: [item({ url: "g1", locale: "national" as const })],
    biz_insight: [item({ url: "b1", locale: "national" as const })],
  });
  const out = applyDisplayCaps(r, ctx);
  assert.ok(out.sections.gz_local.every((i) => i.locale === "national"), "gz 板块不得混入非 gz 候选以外的来源（不移动 national 条目）");
  assert.equal(out.sections.gz_local.length, 1, "无候选时不补足");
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

test("stock_news 每市场 ≤5 等3项", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["stock_news 每市场 ≤5", async () => {
  const news = [
    ...["a-share", "hk", "us"].flatMap((m) =>
      Array.from({ length: 8 }, (_, i) => ({ market: m, url: `${m}-${i}`, title_cn: `t${i}` })),
    ),
  ] as any[];
  const r = mkReport({}, news);
  const out = applyDisplayCaps(r, ctx);
  for (const m of ["a-share", "hk", "us"]) {
    const n = out.stock_news!.filter((x) => x.market === m).length;
    assert.ok(n <= 5, `${m} 应 ≤5，实际 ${n}`);
  }
  assert.equal(out.stock_news!.length, 15);
}],
    ["F3（2026-09-16）：股市面板每市场上限可配（ctx.config.maxStockNewsPerMarket）", async () => {
  const news = [
    ...["a-share", "hk", "us"].flatMap((m) =>
      Array.from({ length: 8 }, (_, i) => ({ market: m, url: `${m}-${i}`, title_cn: `t${i}` })),
    ),
  ] as any[];
  const r = mkReport({}, news);
  // 调小到 2 → 每市场 2 条（给主板块让版面）；≤ 源可用量时自然浮动
  const out = applyDisplayCaps(r, { log: new SilentLog(), config: { maxStockNewsPerMarket: 2 } } as any);
  for (const m of ["a-share", "hk", "us"]) {
    assert.equal(out.stock_news!.filter((x) => x.market === m).length, 2, `${m} 应恰为 2 条`);
  }
  // 缺失/非法配置 → 回落默认 5（向后兼容：老 ctx 不崩）
  const fallback = applyDisplayCaps(r, { log: new SilentLog() } as any);
  assert.equal(fallback.stock_news!.length, 9, "无 config 时回落默认 3（三市场合计 ≤9）");
}],
    ["不 mutate 入参", async () => {
  const r = mkReport({ gz_local: [item({ url: "g1" })] });
  const before = JSON.stringify(r.sections.gz_local.length);
  applyDisplayCaps(r, ctx);
  assert.equal(JSON.stringify(r.sections.gz_local.length), before, "入参不得被修改");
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

// —— 高分豁免（2026-10-19 sc：花了成本算出来的高价值资讯，最后一道不许再砍）——
import { EXEMPT_SCORE, SECTION_OVERFLOW_MAX } from "../lib/services/assemble/display-cap";
import { relevanceScoreOf } from "../lib/services/assemble/importance";

/** 经实测校准的高分标题（≥60）。改评分词表后若跌破线，本文件会第一时间报错。 */
const HI_TITLES = [
  "广州分行落地首笔跨境理财通业务，额度扩容至300万元",
  "央行降准0.5个百分点，释放长期资金约1万亿",
  "六大行下调存款利率，零售客户加速转向理财与保险",
];

test("fixture 校准：HI_TITLES 确实达到豁免线（防评分器改动后测试失真） 等3项", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["fixture 校准：HI_TITLES 确实达到豁免线（防评分器改动后测试失真）", async () => {
  for (const t of HI_TITLES) {
    const s = relevanceScoreOf(item({ url: `https://x/${encodeURIComponent(t)}`, title_cn: t, source: "源A" }));
    assert.ok(s >= EXEMPT_SCORE, `「${t}」应 ≥${EXEMPT_SCORE}，实际 ${s}`);
  }
}],
    ["高分豁免：同源 6 条时，超出每源 4 条的高分条不被砍", async () => {
  const normal = [1, 2, 3, 4].map((i) => item({ url: `https://x/n${i}`, title_cn: `源A稿件${i}`, source: "源A", rank: i }));
  const high = HI_TITLES.slice(0, 2).map((t, i) =>
    item({ url: `https://x/h${i}`, title_cn: t, source: "源A", rank: 10 + i }),
  );
  const out = applyDisplayCaps(mkReport({ biz_insight: [...normal, ...high] }), ctx);
  assert.equal(out.sections.biz_insight.length, 6, "4 条常规 + 2 条高分豁免");
}],
    ["低分仍受每源 4 条限制（豁免只看分数，不看豁免本身）", async () => {
  const six = [1, 2, 3, 4, 5, 6].map((i) => item({ url: `https://x/n${i}`, title_cn: `源A稿件${i}`, source: "源A", rank: i }));
  const out = applyDisplayCaps(mkReport({ biz_insight: six }), ctx);
  assert.equal(out.sections.biz_insight.length, 4, "全低分时行为不变：只留 4 条");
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

test("板块溢出有界：高分再多也只放宽 SECTION_OVERFLOW_MAX 条", () => {
  const sections: Record<string, ReportItem[]> = { biz_insight: [] };
  let rank = 1;
  for (const src of ["源A", "源B", "源C"]) {
    for (let i = 0; i < 6; i++) {
      sections.biz_insight.push(
        item({ url: `https://x/${src}${i}`, title_cn: HI_TITLES[i % HI_TITLES.length], source: src, rank: rank++ }),
      );
    }
  }
  const out = applyDisplayCaps(mkReport(sections), ctx);
  // biz 板块上限 8 + 溢出额度 4 = 12 硬天花板（18 条高分候选也只能进 12 条）
  assert.equal(out.sections.biz_insight.length, 8 + SECTION_OVERFLOW_MAX);
});
