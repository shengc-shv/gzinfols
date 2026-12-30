/**
 * 新版首页 brief（核心判断 + 三段式今日经营重点）守护。
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  buildBrief,
  buildBriefPrompt,
  collectBriefCandidates,
  isCriticalRisk,
  isFreshRisk,
  parseBrief,
  promoteCriticalRisk,
} from "../lib/services/assemble/brief";
import type { DailyReport, ReportItem } from "../lib/contracts/report";

function item(title: string, url: string, summary = ""): ReportItem {
  return {
    url,
    title_cn: title,
    source: "测试源",
    source_type: "media",
    date: "11/28",
    summary,
    importance: 2,
    rank: 1,
    tags: [],
    locale: "gz",
  };
}

function report(): DailyReport {
  return {
    date: "2026-11-28",
    hero_line: "今日定调",
    must_read: [
      { title: "房贷利率下调", why: "影响住房金融条线", url: "https://e.com/a" },
      { title: "跨境结算便利化", why: "影响跨境客群", url: "https://e.com/b" },
      { title: "黄金配置区间", why: "影响财富货架", url: "https://e.com/c" },
    ],
    insights: [
      {
        topic: "房贷客群变化",
        tags: ["信贷"],
        impact: "按揭咨询与提前还款节奏会变。",
        sources: [{ title: "房贷", url: "https://e.com/a" }],
      },
    ],
    sections: {
      gz_local: [item("房贷利率下调", "https://e.com/a", "首套房贷利率下调 20bp。")],
      biz_insight: [item("跨境结算便利化", "https://e.com/b", "跨境结算试点扩容。")],
      policy_market: [item("黄金配置区间", "https://e.com/c", "黄金配置区间 5%~28%。")],
      tech: [],
      ipo: [],
    },
  };
}

test("brief 候选：只取 must_read，回填正文与同 URL 商机影响 等2项", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["brief 候选：只取 must_read，回填正文与同 URL 商机影响", async () => {
  const c = collectBriefCandidates(report());
  assert.equal(c.length, 3);
  assert.equal(c[0].ref, "m1");
  assert.equal(c[0].url, "https://e.com/a");
  assert.match(c[0].fact, /首套房贷利率/);
  assert.match(c[0].impact, /按揭咨询/);
  assert.equal(c[1].impact, "", "无同 URL 商机影响时留空，不编");
}],
    ["brief prompt：带候选编号与三段式字段，禁止 URL/领域/状态", async () => {
  const { system, prompt } = buildBriefPrompt(collectBriefCandidates(report()));
  assert.match(system, /只能使用给定候选/);
  assert.match(system, /不写操作建议/);
  assert.match(prompt, /\[m1\]/);
  assert.match(prompt, /core_judgment/);
  assert.match(prompt, /priorities/);
  assert.match(prompt, /what.*impact.*watch/s);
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

test("brief 解析：只认合法 ref 与字数，保留 URL 回填 等2项", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["brief 解析：只认合法 ref 与字数，保留 URL 回填", async () => {
  const cands = collectBriefCandidates(report());
  const raw = JSON.stringify({
    core_judgment: "今日主要看住房金融与跨境结算两条线，房贷利率下调带动按揭咨询升温，跨境试点扩容改变客群结算路径。",
    priorities: [
      {
        ref: "m1",
        short: "房贷利率下调 20bp",
        what: "广州首套房贷利率下调 20bp，按揭成本同步下降。",
        impact: "住房金融条线的咨询量与提前还款节奏会发生变化。",
        watch: "后续各银行跟进幅度与区域成交修复情况。",
      },
      {
        ref: "m2",
        short: "跨境结算试点扩容",
        what: "跨境结算便利化试点扩容，覆盖更多贸易场景。",
        impact: "跨境客群的收付与汇率避险需求更集中。",
        watch: "试点落地节奏与参会企业名单。",
      },
      {
        ref: "m3",
        short: "黄金配置区间量化",
        what: "世界黄金协会给出 5%~28% 的黄金配置区间。",
        impact: "财富货架的配置沟通有了量化参照。",
        watch: "金价波动与客户申赎变化。",
      },
      {
        ref: "bad",
        short: "不存在的引用",
        what: "这条应该被丢弃，因为 ref 不在候选里。",
        impact: "不应进入页面。",
        watch: "不应进入页面。",
      },
    ],
  });
  const b = parseBrief(raw, cands);
  assert.ok(b);
  assert.equal(b.priorities.length, 3);
  assert.equal(b.priorities[0].title, "房贷利率下调");
  assert.equal(b.priorities[0].url, "https://e.com/a");
  // 2026-12-17 sc：只约束上限，短核心也通过（不再要求 ≥15 字）
  const short = parseBrief(JSON.stringify({ core_judgment: "信贷与财富双线承压。", priorities: [] }), cands);
  assert.equal(short?.core_judgment, "信贷与财富双线承压。");
}],
    ["buildBrief：一次 LLM 调用，回填候选标题/URL", async () => {
  let calls = 0;
  const raw = JSON.stringify({
    core_judgment: "今日主要看住房金融与跨境结算两条线，房贷利率下调带动按揭咨询升温，跨境试点扩容改变客群结算路径。",
    priorities: [
      {
        ref: "m1",
        short: "房贷利率下调",
        what: "广州首套房贷利率下调 20bp，按揭成本同步下降。",
        impact: "住房金融条线的咨询量与提前还款节奏会变化。",
        watch: "后续银行跟进幅度与区域成交修复情况。",
      },
      {
        ref: "m2",
        short: "跨境结算试点扩容",
        what: "跨境结算便利化试点扩容，覆盖更多贸易场景。",
        impact: "跨境客群收付与汇率避险需求更集中。",
        watch: "试点落地节奏与企业名单。",
      },
      {
        ref: "m3",
        short: "黄金配置区间量化",
        what: "世界黄金协会给出 5%~28% 的黄金配置区间。",
        impact: "财富货架配置沟通有了量化参照。",
        watch: "金价波动与客户申赎变化。",
      },
    ],
  });
  const b = await buildBrief(report(), {
    llm: { complete: async () => { calls++; return raw; } },
  });
  assert.equal(calls, 1);
  assert.ok(b);
  assert.equal(b.priorities[0].title, "房贷利率下调");
  assert.equal(b.priorities[0].url, "https://e.com/a");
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

test("重大风险硬兜底：T1 新增风险未被 brief 选中 → promotedRisk，已选中则打 riskLevel 等2项", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["重大风险硬兜底：T1 新增风险未被 brief 选中 → promotedRisk，已选中则打 riskLevel", async () => {
  const base = report();
  const risk = {
    topic: "监管处罚风险",
    evidence: "监管部门对某机构作出行政处罚。",
    impact: "财富条线代销与投顾传播面临合规审视。",
    source: "T1" as const,
    delta: { state: "new" as const },
  };
  const r = { ...base, risk };
  assert.equal(isCriticalRisk(risk), true);
  const promoted = promoteCriticalRisk(r);
  assert.ok(promoted.promotedRisk);
  assert.equal(promoted.promotedRisk?.riskLevel, "critical");
  assert.equal(r.promotedRisk, undefined, "不得 mutate 入参");

  const followup = promoteCriticalRisk({ ...r, risk: { ...risk, delta: { state: "followup" as const } } });
  assert.equal(followup.promotedRisk, undefined, "纯续报不触发硬兜底");

  const briefWithRisk = {
    core_judgment: "今日核心判断。",
    priorities: [
      { title: risk.topic, short: "监管处罚风险", what: risk.evidence, impact: risk.impact, watch: "关注后续监管口径。" },
      { title: "另一件事", short: "另一件事", what: "事实发生。", impact: "经营影响。", watch: "关注后续。" },
      { title: "第三件事", short: "第三件事", what: "事实发生。", impact: "经营影响。", watch: "关注后续。" },
    ],
  };
  const marked = promoteCriticalRisk({ ...r, brief: briefWithRisk });
  assert.equal(marked.promotedRisk, undefined, "已在第二层则不重复插入");
  assert.equal(marked.brief?.priorities[0].riskLevel, "critical", "已纳入也要显式打红标");
}],
    ["brief 解析：核心判断超长且重点不足 3 条 → 整体回退；全空返回 undefined", async () => {
  const cands = collectBriefCandidates(report());
  const longCore = "核".repeat(120);
  const raw = JSON.stringify({
    core_judgment: longCore,
    priorities: [
      {
        ref: "m1",
        short: "房贷利率下调",
        what: "首套房贷利率下调 20bp，按揭成本下降。",
        impact: "住房金融条线的按揭咨询量与提前还款节奏会变化。",
        watch: "后续银行跟进与成交修复。",
      },
    ],
  });
  const b = parseBrief(raw, cands);
  assert.equal(b, undefined, "只有 1 条重点 + core 非法 → 不用半成品");
  assert.equal(parseBrief("{}", cands), undefined);
  assert.equal(parseBrief("not json", cands), undefined);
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

// —— 2026-12-15 事故：12-14 已播的旧稿（续报）不能主导今日核心判断 ——
test("续报风险不进核心判断材料：T2 followup 不出现在 prompt 里，新增风险仍出现 等2项", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["续报风险不进核心判断材料：T2 followup 不出现在 prompt 里，新增风险仍出现", async () => {
  const followup = {
    topic: "银行业双罚制进一步落实",
    evidence: "上月银行业罚单数量环比翻倍，双罚制落实到人。",
    impact: "合规操作与案防自查压力上升。",
    source: "T2" as const,
    delta: { state: "followup" as const, issueNo: 6, confidence: "medium" as const },
  };
  assert.equal(isFreshRisk(followup), false, "续报判定：单一真源");

  let seenPrompt = "";
  const llm = {
    complete: async (args: { prompt?: string }) => {
      seenPrompt = args.prompt ?? "";
      return '{"core_judgment":"今日信贷总量增长。","priorities":[{"ref":"m1","short":"信贷增长","what":"前11月贷款增加。","impact":"影响投放节奏。","watch":"关注12月数据。"}]}';
    },
  };
  await buildBrief({ ...report(), risk: followup }, { llm: llm as any });
  assert.ok(!seenPrompt.includes("风险候选"), "续报风险不得喂给生成核心判断的 prompt");
  assert.ok(!seenPrompt.includes("双罚制"), "旧稿标题不得出现在 prompt 里");

  // 新增风险（非续报）仍照常进入 —— 不能因修事故把正常风险也挡掉
  seenPrompt = "";
  await buildBrief(
    { ...report(), risk: { ...followup, delta: { state: "new" as const } } },
    { llm: llm as any },
  );
  assert.ok(seenPrompt.includes("风险候选"), "新增风险仍应进 prompt");
  assert.ok(seenPrompt.includes("双罚制"));

  // isCriticalRisk 行为零回归：T1 新增仍 critical，T1 续报仍不 critical
  assert.equal(isCriticalRisk({ ...followup, source: "T1" as const, delta: { state: "new" as const } }), true);
  assert.equal(isCriticalRisk({ ...followup, source: "T1" as const }), false);
}],
    ["核心判断拒收：warn 带原始值与长度 + 整块 brief 回退（2026-12-17 sc 拍板）", async () => {
  const cands = collectBriefCandidates(report());
  const warns: string[] = [];
  const log = { info: () => {}, warn: (_s: string, m: string) => warns.push(m), error: () => {} } as any;

  // 超长核心被拒收 → 必须打 warn 且带长度与实际值片段
  const longCore = "信贷端".repeat(40);
  assert.equal(parseBrief(JSON.stringify({ core_judgment: longCore, priorities: [] }), cands, log), undefined, "超长核心 → 整块 brief 不用");
  assert.ok(warns.some((w) => w.includes(`长度 ${longCore.length}`)), "warn 必须带长度");
  assert.ok(warns.some((w) => w.includes("整块 brief 回退")), "warn 必须说明回退行为");
  assert.ok(warns.some((w) => w.includes(longCore.slice(0, 20))), "warn 必须带原始值片段");

  // 缺字段 → 也要有 warn（空串提示）
  warns.length = 0;
  assert.equal(parseBrief(JSON.stringify({ priorities: [] }), cands, log), undefined, "空核心 → 整块 brief 不用");
  assert.ok(warns.some((w) => w.includes("空串/字段缺失")), "缺字段也要留下诊断");

  // 合规核心 → 不打 warn
  warns.length = 0;
  const good = JSON.stringify({
    core_judgment: "信贷与财富两端随政策定调校准，年末节奏是主线。",
    priorities: [
      { ref: "m1", short: "信贷增长", what: "贷款总量保持增长态势。", impact: "影响年末投放节奏与额度安排。", watch: "关注12月数据。" },
      { ref: "m2", short: "跨境便利", what: "跨境结算试点继续扩容。", impact: "影响跨境客群经营节奏。", watch: "关注细则。" },
      { ref: "m3", short: "黄金配置", what: "金价区间震荡。", impact: "影响财富货架配置。", watch: "关注波动。" },
    ],
  });
  parseBrief(good, cands, log);
  assert.equal(warns.length, 0, "合规输入不该报警");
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
