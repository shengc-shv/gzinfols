/**
 * 核心判断 × 风险联动守护（2026-11-30 最小补丁）。
 *
 * 守的是四类静默错：
 *  1. 核心判断以风险为主线却没给事实摘要（结论与证据脱节）；
 *  2. 只提一句「风险」就误关联（泛词不算点名）；
 *  3. 纯续报被误升级 / 误置顶（不碰既有风险口径）；
 *  4. 已进经营重点的风险仍重复讲一遍事实。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { linkCoreRisk } from "../lib/services/assemble/core-risk";
import { renderHtml } from "../lib/services/render";
import type { DailyReport } from "../lib/contracts/report";

function base(over: Partial<DailyReport> = {}): DailyReport {
  return {
    date: "2026-11-30",
    hero_line: "",
    must_read: [],
    insights: [],
    sections: { gz_local: [], biz_insight: [], policy_market: [], tech: [], ipo: [] },
    ...over,
  };
}

const RISK = {
  topic: "代理理赔陷阱引发销售适当性风险",
  evidence: "监管点名医院揽客式代理理赔五类陷阱，涉及保险代销环节客户告知与适当性管理。",
  impact: "财富条线面临投诉与处罚压力。",
  source: "T1" as const,
  sources: [{ title: "监管提醒：当心五类代理理赔陷阱", url: "https://e.com/risk" }],
  delta: { state: "followup" as const, issueNo: 10, confidence: "low" as const },
};

test("① 核心判断以风险为主线 → 关联成立，依据为实义 bigram 等2项", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["① 核心判断以风险为主线 → 关联成立，依据为实义 bigram", async () => {
  const r = base({
    brief: {
      core_judgment:
        "今日主判断在风险侧：监管点名医院揽客式代理理赔五类陷阱，保险代销告知与适当性留痕成为财富条线当期最紧的合规变量。",
      priorities: [],
    },
    risk: RISK,
  });
  const link = linkCoreRisk(r);
  assert.ok(link, "应判定关联");
  assert.ok(link.anchors.length >= 2, "至少两个实义锚点");
  assert.ok(link.anchors.includes("代理") && link.anchors.includes("理赔"), "锚点可追溯");
  assert.equal(link.priorityIndex, undefined, "未进经营重点");
}],
    ["② 只顺带提一句风险 → 不关联；无风险 / 无核心判断 → 不关联", async () => {
  const noHit = base({
    brief: { core_judgment: "今日主线是存款计息口径调整与互换便利投放，客群沟通口径需同步更新。", priorities: [] },
    risk: RISK,
  });
  assert.equal(linkCoreRisk(noHit), undefined, "泛泛提风险不算点名");

  const generic = base({
    brief: { core_judgment: "今日风险值得关注，存款计息规则调整带来客户沟通变化，需关注后续落地节奏。", priorities: [] },
    risk: RISK,
  });
  assert.equal(linkCoreRisk(generic), undefined, "仅「风险/关注」等泛词不命中");

  assert.equal(linkCoreRisk(base({ brief: { core_judgment: "", priorities: [] }, risk: RISK })), undefined);
  assert.equal(linkCoreRisk(base({ brief: { core_judgment: "代理理赔五类陷阱", priorities: [] } })), undefined);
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

test("③ 纯续报风险关联后不升级：无极高风险徽标、无 promotedRisk 置顶 等2项", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["③ 纯续报风险关联后不升级：无极高风险徽标、无 promotedRisk 置顶", async () => {
  const r = base({
    brief: {
      core_judgment: "今日主判断在风险侧：监管点名代理理赔五类陷阱，销售适当性留痕成为最紧的合规变量。",
      priorities: [],
    },
    risk: RISK,
  });
  const html = renderHtml(r);
  const d = html.slice(html.indexOf('id="view-decision"'), html.indexOf('id="view-classic"'));
  // 2026-12-20 去重：核心判断下只留一行引用（不再重复事实摘要与来源，风险事实全页只在风险预警出现一次）。
  const coreStart = d.indexOf('id="dv-core"');
  const core = d.slice(coreStart, d.indexOf("<section", coreStart) >= 0 ? d.indexOf("<section", coreStart) : d.length);
  assert.ok(core.includes('class="dv-core-risk-line"'), "第一层只留一行关联风险引用");
  assert.ok(core.includes('href="#dv-risk"'), "引到风险预警模块");
  assert.ok(core.includes("关联风险：") && core.includes("代理理赔"), "引用行点出风险主题");
  assert.ok(!core.includes(RISK.sources[0].url), "来源与事实不再在核心判断下重复");
  assert.ok(!core.includes("监管点名医院揽客式"), "不重复讲一遍事实");
  assert.ok(!core.includes("极高风险"), "纯续报不升级为极高风险");
  assert.equal(r.promotedRisk, undefined, "不改报告原有兜底字段");
}],
    ["④ 风险已进经营重点 → 摘要条只给引用，不重复事实", async () => {
  const r = base({
    brief: {
      core_judgment: "今日主判断在风险侧：监管点名代理理赔五类陷阱，销售适当性留痕成为最紧的合规变量。",
      priorities: [
        {
          title: RISK.topic,
          url: RISK.sources[0].url,
          short: "代理理赔陷阱",
          what: "监管点名五类陷阱。",
          impact: "财富条线合规压力上升。",
          watch: "后续告知留痕核查。",
          riskLevel: "critical",
        },
      ],
    },
    risk: RISK,
  });
  const link = linkCoreRisk(r);
  assert.equal(link?.priorityIndex, 1, "识别已进入经营重点 #1");
  const html = renderHtml(r);
  const d = html.slice(html.indexOf('id="view-decision"'), html.indexOf('id="view-classic"'));
  const coreStart = d.indexOf('id="dv-core"');
  const core = d.slice(coreStart, d.indexOf("<section", coreStart) >= 0 ? d.indexOf("<section", coreStart) : d.length);
  assert.ok(core.includes('href="#dv-priority-1"'), "改为引用入口（跳到经营重点 #1 并展开）");
  assert.ok(core.includes("关联风险已纳入经营重点 #1"), "引用文案明确指向经营重点");
  assert.ok(!core.includes("监管点名医院揽客式"), "不重复讲一遍事实");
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
