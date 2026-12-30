/**
 * 风险兜底（2026-12-29 方案 C）：exec 未产出 risk 时，从当日终稿确定性回填 1 条风险。
 * 背景：12-29 页面「今日暂无重大风险预警」，但当日终稿有「22家银行收1800万罚单」。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import type { DailyReport, ReportItem } from "../lib/contracts/report";
import { fallbackRiskOf } from "../lib/services/assemble/risk-fallback";

function item(over: Partial<ReportItem> & Pick<ReportItem, "title_cn" | "url">): ReportItem {
  return {
    source: "测试源",
    source_type: "media",
    date: "12/28",
    summary: "22家银行机构收1800万罚单，涉虚增时点性存贷款等问题，提示年末时点考核与数据真实性自查。",
    importance: 3,
    rank: 1,
    tags: [],
    locale: "national",
    ...over,
  };
}

function report(over: Partial<DailyReport> = {}): DailyReport {
  return {
    date: "2026-12-29",
    hero_line: "定调",
    must_read: [{ title: "理财真净值大考", url: "https://x/wealth", why: "理由" }],
    insights: [],
    sections: {
      gz_local: [],
      biz_insight: [item({ title_cn: "工行河北分行原副行长李明海被查", url: "https://x/bank", importance: 2 })],
      policy_market: [item({ title_cn: "22家银行机构收1800万罚单，涉虚增时点性存贷款等问题", url: "https://x/fine" })],
      tech: [],
      ipo: [],
    },
    ...over,
  } as DailyReport;
}

test("fallbackRiskOf（2 项合并）", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["fallbackRiskOf：risk 为空 → 从终稿挑 importance≥3 且命中风险词的条目（source 固定 T2，不触发置顶）", async () => {
  const r = report();
  const risk = fallbackRiskOf(r);
  assert.ok(risk, "应兜底出 1 条风险");
  assert.match(risk!.topic, /罚单/);
  assert.equal(risk!.source, "T2");
  assert.equal(risk!.url, "https://x/fine");
  assert.ok(risk!.evidence.length > 0);
}],
    ["fallbackRiskOf：已有 risk → 不覆盖；与 must_read 同事件 → 跳过；无合适条目 → undefined", async () => {
  const withRisk = report({ risk: { topic: "既有风险", evidence: "e", impact: "i" } });
  assert.equal(fallbackRiskOf(withRisk), undefined, "已有 risk 不覆盖");

  const sameAsMustRead = report({
    must_read: [{ title: "22家银行机构收1800万罚单，涉虚增时点性存贷款等问题", url: "https://x/fine", why: "r" }],
  });
  assert.equal(fallbackRiskOf(sameAsMustRead), undefined, "与必读同事件不得再作风险");

  const lowImp = report({
    sections: {
      gz_local: [],
      biz_insight: [item({ title_cn: "工行河北分行原副行长李明海被查", url: "https://x/bank", importance: 2 })],
      policy_market: [],
      tech: [],
      ipo: [],
    },
  });
  assert.equal(fallbackRiskOf(lowImp), undefined, "低重要度条目不得硬兜底");

  // 与 priorities 同事件仍兜底（12-22/25/28 线上惯例：risk 与 priorities 常为同一件事）
  const sameAsPriority = report({
    brief: {
      core_judgment: "核心判断",
      priorities: [
        {
          title: "22家银行机构收1800万罚单，涉虚增时点性存贷款等问题",
          url: "https://x/fine",
          short: "22家银行被罚",
          what: "事实",
          impact: "影响",
        },
      ],
    },
  });
  assert.ok(fallbackRiskOf(sameAsPriority)?.topic.includes("罚单"), "与 priorities 同事件是常态，仍兜底");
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
