/**
 * D4/D5 跨日重复门禁单测（口径卡 C8/C9）。
 * 12-17 实测 3 条非 IPO 跨日重复：URL 命中（4382698 / 习近平会晤）+ 归一化标题命中（4382680）。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  applyCrossDayGate,
  normalizeCrossDayTitle,
  type CrossDayHistoryDay,
} from "../lib/services/enrich/cross-day-gate";
import type { DailyReport, ReportItem } from "../lib/contracts/report";

function mk(over: Partial<ReportItem> = {}): ReportItem {
  return {
    url: "https://example.com/a",
    title_cn: "广州房贷利率下调",
    source: "源",
    source_type: "media",
    date: "12/17",
    summary: "广州首套房贷利率下调，刚需客户月供压力减轻，可跟进按揭咨询。",
    importance: 2,
    rank: 1,
    tags: [],
    locale: "national",
    ...over,
  };
}

function report(items: ReportItem[], ipo: ReportItem[] = []): DailyReport {
  return {
    date: "2026-12-17",
    must_read: [],
    insights: [],
    sections: { gz_local: [], biz_insight: items, policy_market: [], tech: [], ipo },
  };
}

const history: CrossDayHistoryDay[] = [
  {
    date: "2026-12-16",
    sections: {
      biz_insight: [mk({ url: "https://www.stcn.com/article/detail/4382698.html", title_cn: "贵州农信“1+9”两级架构成型，全域市级统一法人改革再落地" })],
      policy_market: [
        mk({ url: "https://www.stcn.com/article/detail/4382680.html", title_cn: "发债重启释放政策暖意，多家房企化债取得新进展" }),
        mk({ url: "https://finance.eastmoney.com/a/202612163956213920.html", title_cn: "习近平将同美国总统特朗普举行会晤" }),
      ],
    },
  },
];

test("normalizeCrossDayTitle：忽略标点/空格差异 等2项", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["normalizeCrossDayTitle：忽略标点/空格差异", async () => {
  const a = normalizeCrossDayTitle("发债重启释放政策暖意，多家房企化债取得新进展");
  const b = normalizeCrossDayTitle("发债重启释放政策暖意 多家房企化债取得新进展");
  assert.equal(a, b);
}],
    ["非 IPO 跨日重复（mark 默认）：保留并强制打 delta 续报标", async () => {
  const r = report([
    mk({
      url: "https://www.stcn.com/article/detail/4382698.html",
      title_cn: "全域市级统一法人改革再落地 贵州农信系统“1+9”两级架构成型",
    }),
    mk({
      url: "https://www.stcn.com/article/detail/4382680.html",
      title_cn: "发债重启释放政策暖意 多家房企化债取得新进展",
    }),
    mk({ url: "https://example.com/new", title_cn: "全新事件：某银行发布新产品" }),
  ]);
  const { report: out, matches } = applyCrossDayGate(r, history, { action: "mark" });
  assert.equal(matches.length, 2);
  assert.ok(matches.every((m) => m.action === "mark"));
  assert.equal(out.sections.biz_insight.length, 3, "mark 不删条");
  const marked = out.sections.biz_insight.filter((i) => i.delta?.state === "followup");
  assert.equal(marked.length, 2);
  const fresh = out.sections.biz_insight.find((i) => i.url === "https://example.com/new");
  assert.equal(fresh?.delta, undefined, "新事件不得误标续报");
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

test("非 IPO 跨日重复（drop）：移除条目并清理悬空 must_read 引用 等2项", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["非 IPO 跨日重复（drop）：移除条目并清理悬空 must_read 引用", async () => {
  const r = report([
    mk({
      url: "https://www.stcn.com/article/detail/4382698.html",
      title_cn: "全域市级统一法人改革再落地 贵州农信系统“1+9”两级架构成型",
    }),
    mk({ url: "https://example.com/new", title_cn: "全新事件：某银行发布新产品" }),
  ]);
  r.must_read = [
    { title: "贵州农信", url: "https://www.stcn.com/article/detail/4382698.html", why: "理由" },
    { title: "新事件", url: "https://example.com/new", why: "理由" },
  ];
  const { report: out, matches } = applyCrossDayGate(r, history, { action: "drop" });
  assert.equal(matches.length, 1);
  assert.equal(matches[0].action, "drop");
  assert.equal(out.sections.biz_insight.length, 1);
  assert.equal(out.sections.biz_insight[0].url, "https://example.com/new");
  assert.equal(out.must_read.length, 1, "指向被删条目的 must_read 引用必须清理");
  assert.equal(out.must_read[0].url, "https://example.com/new");
}],
    ["off：不处理（不改任何条目）", async () => {
  const r = report([
    mk({
      url: "https://www.stcn.com/article/detail/4382698.html",
      title_cn: "全域市级统一法人改革再落地 贵州农信系统“1+9”两级架构成型",
    }),
  ]);
  const { report: out, matches } = applyCrossDayGate(r, history, { action: "off" });
  assert.equal(matches.length, 0);
  assert.equal(out.sections.biz_insight.length, 1);
  assert.equal(out.sections.biz_insight[0].delta, undefined);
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

test("IPO 跨日重复：保留并打续报标（不复用 drop）", () => {
  const r = report(
    [],
    [
      mk({
        url: "https://eid.csrc.gov.cn/ipo/x.pdf",
        title_cn: "广东彩龙新材料股份有限公司 (辅导备案) [广东证监局]",
        tags: ["状态:辅导备案"],
      }),
    ],
  );
  const hist: CrossDayHistoryDay[] = [
    {
      date: "2026-12-16",
      sections: {
        ipo: [mk({ url: "https://eid.csrc.gov.cn/ipo/x.pdf", title_cn: "广东彩龙新材料股份有限公司 (辅导备案) [广东证监局]" })],
      },
    },
  ];
  const { report: out, matches } = applyCrossDayGate(r, hist, { action: "drop", ipoMark: true });
  assert.equal(matches.length, 1);
  assert.equal(matches[0].section, "ipo");
  assert.equal(matches[0].action, "mark", "IPO 恒 mark，不 drop");
  assert.equal(out.sections.ipo.length, 1);
  assert.equal(out.sections.ipo[0].delta?.state, "followup");
});
