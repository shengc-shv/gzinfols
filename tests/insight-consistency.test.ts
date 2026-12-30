/**
 * D5 洞察-来源一致性单测（口径卡 C9）。
 * 实测样例：12-18 冠军洞察「银行板块集体回调」vs 来源摘要「…影响有限」。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  attachInsightAudit,
  auditInsights,
  checkInsightContradiction,
} from "../lib/services/assemble/insight-consistency";
import type { DailyReport, ReportInsight } from "../lib/contracts/report";

test("checkInsightContradiction（2 项合并）", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["checkInsightContradiction：命中 12-18「来源称影响有限、洞察称需求上升/压力增加」", async () => {
  const r = checkInsightContradiction(
    {
      topic: "银行板块集体回调",
      impact: "银行股持仓客户的资产配置沟通需求上升，权益类产品的波动解释压力增加。",
    },
    [
      {
        title: "银行板块集体回调 34家银行股下跌",
        summary: "银行板块集体回调、34家银行股下跌，属市场状态变化，对零售客户资产配置沟通影响有限。",
      },
    ],
  );
  assert.equal(r.contradicted, true);
  assert.ok(r.reasons.some((x) => x.includes("影响有限")));
}],
    ["checkInsightContradiction：洞察称影响有限、来源量级强 → 量级冲突", async () => {
  const r = checkInsightContradiction(
    { topic: "某银行理财大面积破净", impact: "该事项对零售客户资产配置沟通影响有限。" },
    [{ title: "集体下跌 34家银行股回调", summary: "板块全面回调，多只产品大幅波动。" }],
  );
  assert.equal(r.contradicted, true);
  assert.ok(r.reasons.some((x) => x.includes("量级")));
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

test("checkInsightContradiction：正常洞察不误报；无来源不判定 等2项", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["checkInsightContradiction：正常洞察不误报；无来源不判定", async () => {
  assert.equal(
    checkInsightContradiction(
      { topic: "服务消费需求持续释放", impact: "服务类客群的经营贷与消费贷场景扩容，消费信贷需求的边际变化值得关注。" },
      [{ title: "11月经济运行总体平稳：服务消费需求持续释放", summary: "服务消费需求持续释放，服务类客群场景扩容。" }],
    ).contradicted,
    false,
  );
  assert.equal(checkInsightContradiction({ topic: "X", impact: "影响有限" }, []).contradicted, false);
}],
    ["四期夹具冠军洞察：仅 12-18「银行板块集体回调」命中矛盾（误报 0）", async () => {
  let total = 0;
  const hits: string[] = [];
  for (const d of ["2026-12-16", "2026-12-17", "2026-12-18", "2026-12-19"]) {
    const f = JSON.parse(
      fs.readFileSync(path.resolve("fixtures/judge-replay", `${d}.json`), "utf8"),
    ) as {
      sections: Record<string, Array<{ url: string; title_cn?: string; summary?: string }>>;
      champion: { insights: ReportInsight[] };
    };
    const report = {
      date: d,
      must_read: [],
      insights: f.champion.insights,
      sections: f.sections,
    } as unknown as DailyReport;
    const audit = auditInsights(report);
    total += audit.total;
    for (const it of audit.items) hits.push(`${d}:${it.topic}`);
  }
  assert.equal(total, 23);
  assert.deepEqual(hits, ["2026-12-18:银行板块集体回调"]);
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

test("auditInsights：来源 ∈ sections 与越界计数（与 K1 同口径），watch 合并 等2项", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["auditInsights：来源 ∈ sections 与越界计数（与 K1 同口径），watch 合并", async () => {
  const r = {
    date: "2026-12-18",
    must_read: [],
    insights: [
      {
        topic: "A",
        tags: [],
        impact: "需求上升",
        sources: [{ title: "在正文", url: "https://e.com/in" }],
      },
      {
        topic: "B",
        tags: [],
        impact: "影响",
        sources: [
          { title: "在正文", url: "https://e.com/in" },
          { title: "越界", url: "https://e.com/out" },
        ],
      },
      {
        topic: "C",
        tags: [],
        impact: "需求上升",
        sources: [{ title: "来源", url: "https://e.com/in" }],
        watch: ["来源称影响有限，洞察却表述为「上升」"],
      },
    ],
    sections: {
      gz_local: [],
      biz_insight: [
        {
          url: "https://e.com/in",
          title_cn: "在正文标题",
          summary: "来源称影响有限，属市场状态变化。",
        },
      ],
      policy_market: [],
      tech: [],
      ipo: [],
    },
  } as unknown as DailyReport;
  const audit = auditInsights(r);
  assert.equal(audit.total, 3);
  assert.equal(audit.sourcesTotal, 4);
  assert.equal(audit.sourcesInSections, 3);
  assert.equal(audit.outOfSections, 1, "B 含越界来源 → 计 1 条");
  assert.equal(audit.grounded, 2);
  assert.equal(audit.contradicted, 2, "A/C 的来源称影响有限而洞察含上升/承压；B 含越界来源且来源同 A");
  const merged = attachInsightAudit(r, audit);
  assert.equal(merged.insightFunnel?.audit?.total, 3);
}],
    ["INSIGHT_CONSIST=off：auditInsights 不跑矛盾检查（contradicted=0，来源计数仍保留）", async () => {
  const r = {
    date: "2026-12-18",
    must_read: [],
    insights: [
      {
        topic: "银行板块集体回调",
        tags: [],
        impact: "客户配置沟通需求上升，波动解释压力增加。",
        sources: [{ title: "银行板块集体回调 34家银行股下跌", url: "https://e.com/bank" }],
      },
    ],
    sections: {
      gz_local: [],
      biz_insight: [],
      policy_market: [
        {
          url: "https://e.com/bank",
          title_cn: "银行板块集体回调 34家银行股下跌",
          summary: "银行板块集体回调、34家银行股下跌，对零售客户资产配置沟通影响有限。",
        },
      ],
      tech: [],
      ipo: [],
    },
  } as unknown as DailyReport;
  assert.equal(auditInsights(r, { consistency: true }).contradicted, 1);
  const off = auditInsights(r, { consistency: false });
  assert.equal(off.contradicted, 0);
  assert.equal(off.sourcesInSections, 1);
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
