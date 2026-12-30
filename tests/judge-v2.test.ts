/**
 * D3 · 判断层 v2（同源一次 LLM + lint L1~L8 + 重试 1 次 + 确定性兜底）守护。
 * 口径：docs/judge-criteria-change-log.md C7（拍板 C=③ 不设 core 字数上限）。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import type { DailyReport, ReportInsight } from "../lib/contracts/report";
import {
  applyJudgeDraft,
  applyJudgeFallbackDraft,
  auditJudgeReport,
  buildJudgeV2Prompt,
  collectInsightCandidates,
  collectJudgeV2Candidates,
  fallbackJudge,
  fitCoreJudgment,
  isOutOfRegionPeerItem,
  judgeLintContext,
  parseJudgeV2,
  runJudgeV2,
  salvageJudgeDraft,
  stripClusterLeak,
} from "../lib/services/assemble/judge-v2";
import {
  JUDGE_CORE_MAX_CHARS,
  JUDGE_CORE_MIN_CHARS,
  bigramDice,
  formatJudgeFeedback,
  validateJudge,
  type JudgeDraft,
} from "../lib/services/assemble/judge-lint";
import { auditFixtures, loadFixtures, type JudgeReportLike } from "../scripts/lib/judge-audit-lib";

const fixtures = loadFixtures();

function fixtureReport(date: string): DailyReport {
  const f = fixtures.find((x) => x.date === date);
  assert.ok(f, `缺少夹具 ${date}`);
  const c = f.champion;
  return {
    date,
    hero_line: c.hero_line ?? "",
    must_read: c.must_read ?? [],
    insights: c.insights ?? [],
    risk: c.risk ?? undefined,
    sections: f.sections,
  } as unknown as DailyReport;
}

/** 把 draft 转回 LLM JSON（ref 形式），用于重试/解析测试。 */
function draftToRaw(
  draft: JudgeDraft,
  cands: ReturnType<typeof collectJudgeV2Candidates>,
  insightCands: ReturnType<typeof collectInsightCandidates> = [],
): string {
  const refOfUrl = new Map([...cands, ...insightCands].map((c) => [c.url, c.ref]));
  return JSON.stringify({
    hero_line: draft.hero_line,
    core_judgment: draft.core_judgment,
    ...(draft.core_takeaway ? { core_takeaway: draft.core_takeaway } : {}),
    priorities: draft.priorities.map((p) => ({
      ref: refOfUrl.get(p.url) ?? "m1",
      short: p.short,
      what: p.what,
      impact: p.impact,
      watch: p.watch,
    })),
    must_read: draft.must_read.map((m) => ({ ref: refOfUrl.get(m.url) ?? "m5" })),
    insights: draft.insights.map((i) => ({
      topic: i.topic,
      basis: i.basis ?? "",
      impact: i.impact,
      tag: i.tags,
      segments: i.segments ?? [],
      group: i.group ?? "",
      refs: (i.sources ?? []).map((s) => refOfUrl.get(s.url) ?? "m1"),
    })),
  });
}

test("fallbackJudge：4 期夹具均通过 L1~L8 且 KPI 达标（K1=0/K2 4/4/K3 0/4/K5 0/K6≥2/3/K7=0） 等3项", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["fallbackJudge：4 期夹具均通过 L1~L8 且 KPI 达标（K1=0/K2 4/4/K3 0/4/K5 0/K6≥2/3/K7=0）", async () => {
  const reports: Record<string, JudgeReportLike> = {};
  for (const f of fixtures) {
    const report = fixtureReport(f.date);
    const draft = fallbackJudge(report);
    const issues = validateJudge(draft, judgeLintContext(report));
    assert.deepEqual(issues, [], `${f.date} fallback 未通过 lint：${issues.map((x) => x.rule + ":" + x.reason).join(" / ")}`);
    assert.equal(draft.priorities.length, 4, `${f.date} 重点应 4 条`);
    assert.equal(draft.must_read.length, 4, `${f.date} 必读应 4 条`);
    assert.ok(draft.insights.length >= 4 && draft.insights.length <= 6, `${f.date} 洞察 4~6 条`);
    assert.ok(draft.core_judgment.length >= 60, `${f.date} core ≥60 字`);
    assert.ok(bigramDice(draft.hero_line, draft.core_judgment) < 0.6, `${f.date} core 不得复读 hero`);
    reports[f.date] = ({
      date: f.date,
      hero_line: draft.hero_line,
      brief: {
        core_judgment: draft.core_judgment,
        ...(draft.core_takeaway ? { core_takeaway: draft.core_takeaway } : {}),
        priorities: draft.priorities,
      },
      must_read: draft.must_read,
      insights: draft.insights,
      sections: f.sections,
    }) as unknown as JudgeReportLike;
  }
  const summary = auditFixtures(fixtures, { target: "candidate", reports });
  assert.equal(summary.kpi.k1.insightOut, 0, "洞察不可回溯应为 0");
  assert.equal(summary.kpi.k1.refOut, 0, "判断层引用越界应为 0");
  assert.equal(summary.kpi.k2.coveredDays, 4, "最大簇进重点 4/4");
  assert.equal(summary.kpi.k3.duplicateDays, 0, "同簇重复占槽 0/4");
  assert.equal(summary.kpi.k5.sameSetDays, 0, "必读与重点同集合 0 天");
  assert.equal(summary.kpi.k6.belowTwoThirdsDays, 0, "导语方面覆盖均应 ≥2/3");
  assert.equal(summary.kpi.k7.coreIssueDays, 0, "核心判断健康问题 0 天");
  assert.equal(summary.kpi.k7.takeawayEmptyDays, 0, "core_takeaway 不空");
}],
    ["parseJudgeV2：ref 解析回填真实 title/url/why，越界与未知 ref 不落地", async () => {
  const report = fixtureReport("2026-12-16");
  const cands = collectJudgeV2Candidates(report);
  const raw = JSON.stringify({
    hero_line: "今天主要看四个方面：财富理财；楼市住房；跨境外汇；社会消费。",
    core_judgment:
      "今日需要同时观察理财回撤、楼市成交、外汇新政与消费社零四条线索的相互影响，判断零售业务节奏与客户风险偏好的真实变化。",
    priorities: [
      { ref: "m1", short: "理财规模回撤", what: "11月理财规模回撤约1万亿元，固收+失血较重。", impact: "财富条线客户安抚与产品结构面临调整。", watch: "年末赎回与净值波动变化。" },
      { ref: "m2", short: "楼市成交企稳", what: "一线二手房成交量环比回升，价格止跌。", impact: "按揭受理与住房金融需求随之变化。", watch: "后续成交与按揭投放节奏。" },
      { ref: "m3", short: "外汇新政落地", what: "外汇新政下月生效，出海企业结算更便利。", impact: "跨境客群结算与汇率避险需求提升。", watch: "试点企业名单与落地节奏。" },
      { ref: "m999", short: "未知引用", what: "未知引用不得被解析成任何真实条目。", impact: "未知引用不得被解析成任何真实条目。", watch: "未知引用不得被解析。" },
      { ref: "https://evil.example/x", short: "外部链接", what: "不得接受 LLM 直接输出的外部 URL。", impact: "不得接受 LLM 直接输出的外部 URL。", watch: "不得接受外部 URL。" },
    ],
    must_read: [{ ref: "m5" }, { ref: "m6" }, { ref: "https://evil.example/y" }],
    insights: [
      {
        topic: "理财规模回撤",
        basis: "11月理财规模回撤约1万亿元，固收+产品失血明显。",
        impact: "财富客群的净值体验与赎回节奏将影响年末AUM稳定。",
        tag: ["财富"],
        segments: ["零售AUM"],
        group: "财富管理",
        refs: ["m1", "https://evil.example/z"],
      },
      {
        topic: "个人养老金缴存期结束后的承接产品",
        basis: "个人养老金年度缴存进入倒计时。",
        impact: "养老客群的缴存资金面临配置与承接选择。",
        tag: ["养老"],
        segments: ["零售AUM"],
        group: "养老金融",
        refs: ["m5"],
      },
    ],
  });
  const draft = parseJudgeV2(raw, cands);
  assert.ok(draft);
  assert.equal(draft.priorities.length, 3, "未知 ref 应被丢弃（m999 / 外部链接）");
  assert.ok(draft.priorities.every((p) => p.url && !p.url.includes("evil.example")));
  assert.equal(draft.must_read.length, 2, "未知 ref 应被丢弃");
  assert.equal(draft.insights.length, 1, "复述经营重点同一事实的洞察被丢弃");
  assert.deepEqual(draft.insights[0].sources?.map((s) => s.url), [cands[4].url]);
  assert.ok(draft.must_read[0].why.length > 0, "why 由系统回填");
}],
    ["validateJudge：L1~L8 逐条命中（同一份合法 draft 上做单点破坏）", async () => {
  const report = fixtureReport("2026-12-16");
  const base = fallbackJudge(report);
  const ctx = judgeLintContext(report);
  assert.deepEqual(validateJudge(base, ctx), []);
  const clone = (): JudgeDraft => JSON.parse(JSON.stringify(base));
  const rulesOf = (d: JudgeDraft) => validateJudge(d, ctx).map((x) => x.rule);

  // L1：URL 越界
  const l1 = clone();
  l1.priorities[0].url = "https://evil.example/out";
  assert.ok(rulesOf(l1).includes("L1"));

  // L2：同簇重复占槽
  const l2 = clone();
  l2.priorities[1].clusterId = l2.priorities[0].clusterId;
  assert.ok(rulesOf(l2).includes("L2"));

  // L3：必读与重点完全同集合
  const l3 = clone();
  l3.must_read = l3.priorities.map((p) => ({ title: p.title, url: p.url as string, why: "理由" }));
  assert.ok(rulesOf(l3).includes("L3"));

  // L4：core 空 / 不足 60 / 复读 hero / hero 方面不覆盖重点
  const l4a = clone();
  l4a.core_judgment = "";
  assert.ok(rulesOf(l4a).includes("L4"));
  const l4b = clone();
  l4b.core_judgment = "核心判断太短。";
  assert.ok(rulesOf(l4b).includes("L4"));
  const l4c = clone();
  l4c.core_judgment = l4c.hero_line;
  assert.ok(rulesOf(l4c).includes("L4"));
  const l4d = clone();
  l4d.hero_line = "今天主要看四个方面：天气晴朗；交通顺畅；餐饮活跃；旅游复苏。";
  assert.ok(rulesOf(l4d).includes("L4"));

  // L5：洞察无来源
  const l5 = clone();
  delete l5.insights[0].sources;
  assert.ok(rulesOf(l5).includes("L5"));

  // L6：市场观点洞察
  const l6 = clone();
  l6.insights[0].topic = "机构建议均衡配置红利资产";
  l6.insights[0].impact = "券商最新研判认为估值已具备吸引力，建议均衡配置。";
  assert.ok(rulesOf(l6).includes("L6"));

  // L7：禁建议词
  const l7 = clone();
  l7.priorities[0].what = "建议尽快梳理客户名单并重点推进产品对接安排。";
  assert.ok(rulesOf(l7).includes("L7"));

  // L8：残缺标题 / 截断
  const l8 = clone();
  l8.priorities[0].title = "每";
  assert.ok(rulesOf(l8).includes("L8"));
  const l8b = clone();
  l8b.insights[0].impact = "披露: 2026-12-";
  assert.ok(rulesOf(l8b).includes("L8"));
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

test("runJudgeV2：首轮 lint 失败 → 定向修补（带原草稿+问题清单，不重跑完整候选）→ 通过（source=llm-repaired） 等3项", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["runJudgeV2：首轮 lint 失败 → 定向修补（带原草稿+问题清单，不重跑完整候选）→ 通过（source=llm-repaired）", async () => {
  const report = fixtureReport("2026-12-16");
  const cands = collectJudgeV2Candidates(report);
  const goodRaw = draftToRaw(fallbackJudge(report), cands, collectInsightCandidates(report, cands));
  const bad = JSON.parse(goodRaw);
  bad.core_judgment = "";
  const prompts: string[] = [];
  let calls = 0;
  const traces: Array<{ attempt: number; phase: string; raw: string }> = [];
  const res = await runJudgeV2(report, {
    llm: {
      async complete(req) {
        calls++;
        prompts.push(req.prompt);
        return calls === 1 ? JSON.stringify(bad) : goodRaw;
      },
    },
    onAttempt(a) {
      traces.push({ attempt: a.attempt, phase: a.phase, raw: a.raw });
    },
    log: { info() {}, warn() {}, error() {} } as never,
  });
  assert.equal(res.source, "llm-repaired");
  assert.equal(res.attempts, 2);
  assert.equal(calls, 2);
  assert.match(prompts[0], /今日候选/);
  assert.ok(prompts[0].includes("m1"));
  assert.match(prompts[1], /上一版未通过校验/);
  assert.match(prompts[1], /\[L4\] core_judgment/);
  assert.match(prompts[1], /待修正草稿/);
  assert.ok(!prompts[1].includes("今日候选"), "定向修补不再重灌整份候选清单");
  assert.deepEqual(
    traces.map((t) => `${t.attempt}:${t.phase}`),
    ["1:initial", "2:repair"],
    "每次 LLM 返回都先留档（写前）",
  );
  assert.deepEqual(validateJudge(res.draft, judgeLintContext(report)), []);
}],
    ["runJudgeV2 免费清理：LLM 草稿仅带可机械修的毛病（超长/建议词）→ 不再调 LLM", async () => {
  const report = fixtureReport("2026-12-16");
  const cands = collectJudgeV2Candidates(report);
  const goodRaw = draftToRaw(fallbackJudge(report), cands, collectInsightCandidates(report, cands));
  const raw = JSON.parse(goodRaw);
  raw.hero_line = `${raw.hero_line}${"并持续观察市场变化".repeat(8)}`; // 超长，可确定性收口
  let calls = 0;
  const res = await runJudgeV2(report, {
    llm: {
      async complete() {
        calls++;
        return JSON.stringify(raw);
      },
    },
    log: { info() {}, warn() {}, error() {} } as never,
  });
  assert.equal(calls, 1, "机械可修时不重复付费调 LLM");
  assert.equal(res.source, "llm-salvaged");
  assert.deepEqual(res.salvagedFields, ["sanitize"]);
  assert.deepEqual(validateJudge(res.draft, judgeLintContext(report)), []);
}],
    ["fitCoreJudgment / parseJudgeV2：核心判断超长按句界收口到 ≤120，不回退整份判断层", async () => {
  const report = fixtureReport("2026-12-16");
  const cands = collectJudgeV2Candidates(report);
  const base = fallbackJudge(report).core_judgment;
  assert.ok([...base].length <= 120);
  const tail = "另需观察跨年资金再配置与开门红节奏对客群的扰动，并留意货架承接与渠道排布变化。";
  const long = `${base}${tail}${tail}`;
  assert.ok([...long].length > 120);
  const fitted = fitCoreJudgment(long);
  assert.ok([...fitted].length >= 60 && [...fitted].length <= 120);
  assert.ok(fitted.endsWith("。"), "优先在句末标点收口");

  const raw = JSON.parse(draftToRaw(fallbackJudge(report), cands, collectInsightCandidates(report, cands))) as Record<string, unknown>;
  raw.core_judgment = long;
  const parsed = parseJudgeV2(JSON.stringify(raw), cands, { insightCands: collectInsightCandidates(report, cands) })!;
  assert.ok([...parsed.core_judgment].length <= 120, "解析阶段即收口");
  assert.deepEqual(validateJudge(parsed, judgeLintContext(report)), [], "收口后仍通过 lint（不再触发兜底）");

  // 无句界超长：硬裁到上限内
  const noBoundary = "长".repeat(130);
  const hard = fitCoreJudgment(noBoundary);
  assert.equal([...hard].length, 120);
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

test("applyJudgeFallbackDraft：兜底不覆盖已成功的 exec 摘要（定调/必读/商机），只写 brief 等3项", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["applyJudgeFallbackDraft：兜底不覆盖已成功的 exec 摘要（定调/必读/商机），只写 brief", async () => {
  const report = fixtureReport("2026-12-17");
  assert.ok((report.hero_line ?? "").length > 0);
  assert.ok(report.must_read.length > 0);
  assert.ok(report.insights.length > 0);
  const fb = fallbackJudge(report);
  // 制造与既有 exec 不同的兜底产物，便于验证哪些字段被保留
  const fakeDraft: JudgeDraft = {
    ...fb,
    hero_line: "今天主要看两个方面：兜底甲；兜底乙。",
    core_judgment: fb.core_judgment,
    must_read: [fb.must_read[0]!],
    insights: [fb.insights[0]!],
  };
  const out = applyJudgeFallbackDraft(report, fakeDraft);
  assert.equal(out.hero_line, report.hero_line, "保留既有定调");
  assert.deepEqual(out.must_read, report.must_read, "保留既有必读");
  assert.deepEqual(out.insights, report.insights, "保留既有商机");
  assert.equal(out.brief?.core_judgment, fakeDraft.core_judgment);
  assert.deepEqual(out.brief?.priorities, fakeDraft.priorities);
  assert.deepEqual(out.risk, report.risk, "风险不受影响");

  // 既有为空时才使用兜底完整产物
  const empty = { ...report, hero_line: "", must_read: [], insights: [] } as DailyReport;
  const filled = applyJudgeFallbackDraft(empty, fakeDraft);
  assert.equal(filled.hero_line, fakeDraft.hero_line);
  assert.deepEqual(filled.must_read, fakeDraft.must_read);
  assert.deepEqual(filled.insights, fakeDraft.insights);
}],
    ["fallbackJudge 核心判断不再使用模板句：取自重点事实并覆盖至少 2 个重点簇", async () => {
  for (const f of fixtures) {
    const report = fixtureReport(f.date);
    const draft = fallbackJudge(report);
    assert.ok(!/牵动客群需求与产品供给，其余事项以官方口径与数据更新为准/.test(draft.core_judgment));
    assert.match(draft.core_judgment, /^今日主线：/);
    assert.ok([...draft.core_judgment].length <= 120);
  }
}],
    ["runJudgeV2：两轮均失败 / LLM 抛错 → fallbackJudge 兜底（source=fallback，产物仍过 lint）", async () => {
  const report = fixtureReport("2026-12-17");
  let calls = 0;
  const res = await runJudgeV2(report, {
    llm: {
      async complete() {
        calls++;
        if (calls === 1) return "not json";
        throw new Error("boom");
      },
    },
    log: { info() {}, warn() {}, error() {} } as never,
  });
  assert.equal(res.source, "fallback");
  assert.equal(calls, 2);
  assert.ok(res.issues.length > 0);
  assert.deepEqual(validateJudge(res.draft, judgeLintContext(report)), []);
  assert.ok(res.draft.core_judgment.length >= 60);
  assert.equal(res.draft.priorities.length, 4);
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

test("shadow 体检（auditJudgeReport）：冠军 12-17 core 空/重点缺失命中 L4；兜底产物通过 等3项", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["shadow 体检（auditJudgeReport）：冠军 12-17 core 空/重点缺失命中 L4；兜底产物通过", async () => {
  const bad = fixtureReport("2026-12-17");
  const badIssues = auditJudgeReport(bad);
  assert.ok(badIssues.some((x) => x.rule === "L4" && x.where === "core_judgment"));
  const good = applyJudgeDraft(bad, fallbackJudge(bad));
  assert.deepEqual(auditJudgeReport(good), []);
}],
    ["prompt：含候选项/固定 4 槽/每簇 ≤1 槽/必读不得同集合/hero-core 约束；反馈段可拼接", async () => {
  const report = fixtureReport("2026-12-19");
  const cands = collectJudgeV2Candidates(report);
  const { system, prompt } = buildJudgeV2Prompt(cands, { date: "2026-12-19" });
  assert.match(system, /固定 4 条/);
  assert.match(system, /每簇最多 1 槽/);
  assert.match(system, /不得与 priorities 完全同集合/);
  assert.match(system, /60~120 字/);
  assert.doesNotMatch(prompt, /不设上限/, "输出格式示例不得残留与 60~120 字矛盾的『不设上限』");
  assert.match(system, /不得把 priorities 的 what \/ impact 原句搬进来复述/);
  assert.match(system, /不重事/);
  assert.match(system, /不得与 priorities 讲同一事件/);
  assert.match(system, /4 条重点时必须覆盖至少 3 个重点簇/);
  assert.match(system, /不得把「同簇材料还显示\/还提到…」写进/);
  assert.match(system, /主题必须是 core_judgment 里已经出现的/);
  assert.match(system, /相似度须 <0\.6/);
  assert.match(prompt, /\[m1\] 标题：/);
  assert.match(prompt, /"hero_line"/);
  const fb = formatJudgeFeedback([{ rule: "L2", where: "priorities", reason: "应为 4 条" }]);
  const withFb = buildJudgeV2Prompt(cands, { date: "2026-12-19", feedback: fb });
  assert.match(withFb.prompt, /上一版未通过校验/);
  assert.match(withFb.prompt, /\[L2\] priorities/);
}],
    ["外省区域性同业个案（如青海银行合并重组）不进判断层候选，广州本地同业条目保留", async () => {
  const p = path.resolve(process.cwd(), "history/2026-12-20/2026-12-20.json");
  if (!fs.existsSync(p)) return;
  const report = JSON.parse(fs.readFileSync(p, "utf8")) as DailyReport;
  const all = Object.values(report.sections ?? {}).flat();
  const qinghai = all.find((it) => (it.title_cn ?? "").includes("青海"));
  assert.ok(qinghai, "夹具应含青海条目");
  assert.equal(isOutOfRegionPeerItem(qinghai!), true, "青海区域同业个案应判为外省同业");
  const cands = collectJudgeV2Candidates(report);
  assert.ok(!cands.some((c) => c.url === qinghai!.url), "青海条目不得进入判断层候选（重点/必读/商机）");
  // 条目本身仍留在普通板块（只是信息，不是重大）
  assert.ok(all.some((it) => it.url === qinghai!.url), "普通板块仍保留该信息");
  // 广东本地同业条目不受影响
  const gd = {
    title_cn: "中行广东分行创新破题小微融资",
    summary: "中行广东分行以创新模式破题小微融资。",
    primary_domain: "regional_peer",
    locale: "national" as const,
  };
  assert.equal(isOutOfRegionPeerItem(gd), false, "点名广东的同业条目保留");
  // 判定规则：外省 + 区域同业 + 无广东锚
  assert.equal(
    isOutOfRegionPeerItem({
      title_cn: "某银行浙江分行落地新业务",
      summary: "浙江区域同业动态。",
      primary_domain: "regional_peer",
      locale: "national",
    }),
    true,
  );
  assert.equal(
    isOutOfRegionPeerItem({
      title_cn: "某银行浙江分行落地新业务",
      summary: "浙江区域同业动态。",
      primary_domain: "customer_growth",
      locale: "national",
    }),
    false,
    "其他领域不按外省同业拦截",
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

// —— 2026-12-23 事故回查补测：prompt/lint 漂移 + 超长字段 clip 反触发 L8 + 兜底文案去毒 ——
test("buildJudgeV2Prompt：核心判断区间与 lint 常量一致，不再出现「不设上限」；禁用词清单覆盖 L7 等3项", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["buildJudgeV2Prompt：核心判断区间与 lint 常量一致，不再出现「不设上限」；禁用词清单覆盖 L7", async () => {
  const report = fixtureReport("2026-12-16");
  const cands = collectJudgeV2Candidates(report);
  const { system, prompt } = buildJudgeV2Prompt(cands, { date: "2026-12-16" });
  const all = `${system}\n${prompt}`;
  assert.ok(!all.includes("不设上限"), "prompt 不得再写「不设上限」（L4 上限 120 会反判不过）");
  assert.ok(
    all.includes(`${JUDGE_CORE_MIN_CHARS}~${JUDGE_CORE_MAX_CHARS}`),
    "核心判断字数区间的示例必须与 lint 常量同源",
  );
  // 示例 JSON 里的 core_judgment 不得再是旧的无上限口径
  assert.ok(!/core_judgment[^\n]*不设上限/.test(all));
  // L7 禁用词：prompt 明示禁止「建议」（priorities[].impact 除外），避免模型写「建议」直接触发兜底
  assert.match(system, /禁止「建议」/);
}],
    ["parseJudgeV2：what/impact 超长按句界收口（无省略号）→ 不再被 L8 误判截断而整份兜底", async () => {
  const report = fixtureReport("2026-12-16");
  const cands = collectJudgeV2Candidates(report);
  const raw = JSON.parse(draftToRaw(fallbackJudge(report), cands, collectInsightCandidates(report, cands))) as Record<string, unknown>;
  const ps = raw.priorities as Array<Record<string, unknown>>;
  ps[0].what = "某银行发布经营数据并披露区域信贷投放结构变化的最新情况说明".repeat(5);
  ps[0].impact = "建议结合客户结构变化梳理年末信贷储备并提前沟通客户预期与产品衔接安排".repeat(4);
  const parsed = parseJudgeV2(JSON.stringify(raw), cands, { insightCands: collectInsightCandidates(report, cands) })!;
  const p0 = parsed.priorities[0];
  assert.ok([...p0.what].length <= 110 && !/…$/.test(p0.what), "what 收口 ≤110 且不带省略号");
  assert.ok([...p0.impact].length <= 130 && !/…$/.test(p0.impact), "impact 收口 ≤130 且不带省略号");
  assert.ok(!parsed.priorities.some((p) => /…/.test(p.what + p.impact)));
  const issues = validateJudge(parsed, judgeLintContext(report));
  assert.deepEqual(issues, [], "超长收口后仍过 L1~L8，不触发整份兜底");
}],
    ["fallbackJudge 文案去毒：不泄漏内部枚举、不产出省略号截断、必读理由用事实而非模板句", async () => {
  const report = fixtureReport("2026-12-16");
  const cands = collectJudgeV2Candidates(report).map((c) => ({
    ...c,
    why: "",
    impact: "",
    fact: "某条可读的事实由头，说明事件与区域零售经营相关。",
    clusterTabs: ["policy_market"],
  }));
  const draft = fallbackJudge(report, cands);
  const s = JSON.stringify(draft);
  assert.ok(!/policy_market|biz_insight|gz_local/.test(s), "兜底文案不得出现内部枚举 id");
  assert.ok(!/…/.test(s), "兜底文案不得出现省略号截断");
  assert.ok(draft.priorities.every((p) => !/…/.test(p.short + p.what + p.impact)));
  assert.ok(draft.must_read.every((m) => !/簇内 \d+ 条材料指向/.test(m.why)), "必读理由不得再用「簇内 N 条材料指向」模板句");
  assert.ok(draft.must_read.some((m) => m.why.includes("事实由头")), "缺省 why 应回退到候选事实");
  assert.ok(draft.priorities.some((p) => p.impact.includes("政策与市场")), "簇板块用中文标签");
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

test("parseJudgeV2：候选无 why 时必读理由回退到事实，不再产出「簇内 N 条材料指向…」模板句", () => {
  const report = fixtureReport("2026-12-16");
  const cands = collectJudgeV2Candidates(report).map((c) => ({
    ...c,
    why: "",
    fact: "某条可读的事实由头，说明事件与区域零售经营相关。",
  }));
  const raw = draftToRaw(fallbackJudge(report, cands), cands, collectInsightCandidates(report, cands));
  const parsed = parseJudgeV2(raw, cands, { insightCands: collectInsightCandidates(report, cands) })!;
  assert.ok(parsed.must_read.length > 0);
  for (const m of parsed.must_read) {
    assert.ok(!/簇内 \d+ 条材料指向/.test(m.why), "不得回退旧模板句");
    assert.match(m.why, /事实由头|政策|信贷|理财|市场|经/);
  }
});

// —— 2026-12-29 方案 A′「不重事」：洞察不得与重点同事件；同簇不同成员最多 1 条；至少 2 条当日新增 ——
test("方案 A′：洞察与重点同事件被 L5 拦截；同簇最多 1 条；当日新增不足拦截", () => {
  const report = fixtureReport("2026-12-16");
  const cands = collectJudgeV2Candidates(report);
  const base = fallbackJudge(report);
  const ctx = judgeLintContext(report);
  const [p0] = base.priorities;
  assert.ok(p0?.url);

  // ① 同事件（同 URL）→ L5 拦截
  const sameEventDraft = {
    ...base,
    insights: [
      { topic: "换个说法的同一件事", tags: [], impact: "影响客群判断。", sources: [{ title: p0.title, url: p0.url }] },
      ...base.insights.slice(0, 3),
    ],
  };
  assert.ok(
    validateJudge(sameEventDraft, ctx).some((x) => x.rule === "L5" && x.reason.includes("同事件")),
    "同 URL 的洞察必须被拦",
  );

  // ② 同簇不同成员：同一重点簇的 2 条洞察 → 触发「每个重点簇最多 1 条」
  const ic = collectInsightCandidates(report, cands);
  const pClusterIds = new Set(base.priorities.map((p) => p.clusterId).filter((x): x is string => !!x));
  const members = ic.filter((c) => c.clusterId && pClusterIds.has(c.clusterId));
  const sameClusterMembers = members.filter((c) => c.clusterId === members[0]?.clusterId);
  assert.ok(sameClusterMembers.length >= 2, "夹具应有同一重点簇的至少 2 条成员条目");
  const mkInsight = (c: (typeof members)[number]) => ({
    topic: `视角：${c.title.slice(0, 10)}`,
    tags: [],
    impact: "影响客群与产品承接。",
    sources: [{ title: c.title, url: c.url as string }],
  });
  const twoSameCluster = { ...base, insights: [mkInsight(sameClusterMembers[0]!), mkInsight(sameClusterMembers[1]!)] };
  assert.ok(
    validateJudge(twoSameCluster, ctx).some((x) => x.rule === "L5" && x.reason.includes("每个重点簇最多 1 条")),
    "同一重点簇 2 条必须被拦",
  );
  assert.deepEqual(validateJudge(base, ctx), [], "默认兜底稿（各重点簇 ≤1 条、非重点补充）通过 L1~L8");

  // ③ 有新鲜度基线且洞察全不在当日新增 → 拦
  const freshCtx = judgeLintContext(report, undefined, undefined, new Set(["https://fresh.example/1", "https://fresh.example/2"]));
  assert.ok(
    validateJudge(base, freshCtx).some((x) => x.rule === "L5" && x.reason.includes("当日新增")),
    "全为旧料时应被拦",
  );

  // ④ parseJudgeV2：同事件洞察解析阶段直接丢弃
  const raw = JSON.parse(draftToRaw(sameEventDraft, cands, ic)) as Record<string, unknown>;
  const parsed = parseJudgeV2(JSON.stringify(raw), cands, { insightCands: ic })!;
  assert.ok(!parsed.insights.some((i) => i.topic === "换个说法的同一件事"), "同事件洞察解析阶段即丢弃");
});

// —— 2026-12-30 修复：L5 结构性失败的解析阶段收口 + 新鲜度可行性门槛 ——
test("parseJudgeV2 结构化收口：同重点簇只留 1 条洞察、超上限按新鲜优先裁到 6 条 等2项", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["parseJudgeV2 结构化收口：同重点簇只留 1 条洞察、超上限按新鲜优先裁到 6 条", async () => {
  const report = fixtureReport("2026-12-16");
  const cands = collectJudgeV2Candidates(report);
  const ic = collectInsightCandidates(report, cands);
  const base = fallbackJudge(report);
  const pCluster = base.priorities[0]?.clusterId ?? "";
  const sameCluster = ic.filter((c) => c.url && c.clusterId === pCluster);
  assert.ok(sameCluster.length >= 2, "夹具应有同一重点簇的至少 2 个商机候选");
  const mk = (ref: string, topic: string) => ({
    topic,
    basis: "当日披露的事实由头。",
    impact: "对客群经营产生影响。",
    tag: [],
    segments: [],
    group: "",
    refs: [ref],
  });
  const raw = JSON.parse(draftToRaw(base, cands, ic)) as Record<string, unknown>;

  // ① 同一重点簇 2 条 → 解析阶段只保留先出现者（与 L5 同口径，不再两轮必败）
  raw.insights = [mk(sameCluster[0].ref, "同簇视角一：需求变化"), mk(sameCluster[1].ref, "同簇视角二：渠道变化")];
  const d1 = parseJudgeV2(JSON.stringify(raw), cands, { insightCands: ic })!;
  assert.equal(d1.insights.length, 1, "同一重点簇最多 1 条洞察");
  assert.ok(d1.insights[0].sources?.[0]?.url === sameCluster[0].url, "保留先出现者");

  // ② 7 条 → 裁到上限 6 条（优先保留引用当日新鲜候选的洞察）
  const priClusters = new Set(base.priorities.map((p) => p.clusterId).filter((x): x is string => !!x));
  const perPri = [...priClusters].map((cid) => ic.find((c) => c.url && c.clusterId === cid)).filter(Boolean) as typeof ic;
  const nonPri = ic.filter((c) => c.url && !priClusters.has(c.clusterId ?? ""));
  assert.ok(perPri.length >= 2 && nonPri.length >= 1, "夹具应同时有重点簇与非重点簇候选");
  const freshOne = nonPri[0];
  freshOne.freshness = "fresh";
  const refsFor7 = [...perPri.slice(0, 4), freshOne, nonPri[Math.min(1, nonPri.length - 1)], nonPri[0]];
  raw.insights = refsFor7.map((c, i) => mk(c.ref, `第七类洞察${i}：客群结构变化`));
  const d2 = parseJudgeV2(JSON.stringify(raw), cands, { insightCands: ic })!;
  assert.equal(d2.insights.length, 6, "超过上限 6 条应收口");
  assert.ok(
    d2.insights.some((i) => i.sources?.some((s) => s.url === freshOne.url)),
    "裁剪后保留引用当日新鲜候选的洞察",
  );
}],
    ["L5 fresh 可行性门槛：与重点同事件的 fresh 候选不计入可用数", async () => {
  const report = fixtureReport("2026-12-16");
  const base = fallbackJudge(report);
  const p0 = base.priorities[0];
  assert.ok(p0?.url && p0.title);
  const freshItems = [
    { url: "https://fresh.example/ok", title: "独立的新线索" },
    { url: "https://fresh.example/dup", title: p0.title },
  ];
  const ctx = judgeLintContext(
    report,
    undefined,
    undefined,
    new Set(freshItems.map((f) => f.url)),
    freshItems,
  );
  const msg = validateJudge(base, ctx).find((x) => x.rule === "L5" && x.reason.includes("当日新增"));
  assert.ok(msg, "无新鲜来源的洞察应被 L5 拦");
  assert.ok(
    msg!.reason.includes("≥1") && msg!.reason.includes("可用新鲜候选仅 1 条"),
    `同事件 fresh 候选（不可用）不得抬高门槛：${msg!.reason}`,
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

// —— 2026-12-30 口径：有新鲜就必用、没有就不阻断；要求条数 = min(2, 可用新鲜数)，prompt 与 lint 同口径 ——
test("L5 fresh 门槛（2 项合并）", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["L5 fresh 门槛：仅有 1 条可用新鲜候选时也要求 ≥1（不再因 freshUrls.size<2 整条规则被跳过）", async () => {
  const report = fixtureReport("2026-12-16");
  const base = fallbackJudge(report);
  const freshItem = { url: "https://fresh.example/only-one", title: "独立的新线索" };
  const ctx = judgeLintContext(
    report,
    undefined,
    undefined,
    new Set([freshItem.url]),
    [freshItem],
  );
  const msg = validateJudge(base, ctx).find((x) => x.reason.includes("当日新增"));
  assert.ok(msg, "有 1 条可用新鲜候选但洞察未用 → 应提示");
  assert.ok(msg!.reason.includes("≥1") && !msg!.reason.includes("≥2"), `要求应为 1 条：${msg!.reason}`);

  const used = {
    ...base,
    insights: [
      { topic: "新线索的客群变化", tags: [], impact: "影响客群经营。", sources: [{ title: freshItem.title, url: freshItem.url }] },
      ...base.insights.slice(0, 3),
    ],
  };
  assert.ok(
    !validateJudge(used, ctx).some((x) => x.reason.includes("当日新增")),
    "用了这 1 条即满足，不再追加要求",
  );
}],
    ["L5 fresh 门槛：无可用新鲜候选（0 条）绝不阻断；prompt 不硬凑新", async () => {
  const report = fixtureReport("2026-12-16");
  const cands = collectJudgeV2Candidates(report);
  const base = fallbackJudge(report);
  for (const c of cands) delete c.freshness;
  const candsNoFresh = cands.map((c) => ({ ...c, freshness: "seen" as const }));
  const ctx = judgeLintContext(
    report,
    undefined,
    undefined,
    new Set(["https://pri.only"]),
    [{ url: "https://pri.only", title: base.priorities[0]?.title ?? "" }],
  );
  assert.ok(
    !validateJudge(base, ctx).some((x) => x.reason.includes("当日新增")),
    "可用新鲜候选 0 条 → 不产生 L5 当日新增问题",
  );

  const p0 = buildJudgeV2Prompt(candsNoFresh, { date: "2026-12-16" }).system;
  assert.ok(!p0.includes("至少 2 条来自标「新」"), "无新鲜候选时不得再要求至少 2 条新鲜");
  assert.ok(p0.includes("不必凑新"), "应明确告知无需凑新");

  const oneFresh = candsNoFresh.map((c, i) => (i === 0 ? { ...c, freshness: "fresh" as const } : c));
  const p1 = buildJudgeV2Prompt(oneFresh, { date: "2026-12-16" }).system;
  assert.ok(p1.includes("至少 1 条来自它"), "仅 1 条新鲜候选时提示至少 1 条");
  assert.ok(!p1.includes("至少 2 条来自标「新」"), "不得要求 2 条");

  const twoFresh = candsNoFresh.map((c, i) => (i < 2 ? { ...c, freshness: "fresh" as const } : c));
  const p2 = buildJudgeV2Prompt(twoFresh, { date: "2026-12-16" }).system;
  assert.ok(p2.includes("至少 2 条洞察来自标「新」"), "≥2 条新鲜候选时要求至少 2 条");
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

// —— 2026-12-29 方案 B：核心判断覆盖 ≥3 簇（4 槽）+ 落点出处校验 ——
test("方案 B（2 项合并）", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["方案 B：核心判断 4 槽时只覆盖 2 簇 → L4 拦截；覆盖 3 簇通过", async () => {
  const report = fixtureReport("2026-12-16");
  const base = fallbackJudge(report);
  const ctx = judgeLintContext(report);
  const mkP = (title: string, short: string) => ({
    title,
    short,
    what: `${short}已经公布，相关情况在当日披露。`,
    impact: `${short}对客群经营带来新的变化。`,
  });
  const priorities = [
    mkP("甲事件发布会", "甲事件发布"),
    mkP("乙项目开工仪式", "乙项目开工"),
    mkP("丙政策正式落地", "丙政策落地"),
    mkP("丁数据对外公布", "丁数据公布"),
  ];
  const tail = "整体节奏与客户结构随之变化，相关变化牵动客群需求与产品供给，后续以官方口径与数据更新为准。";
  const ok = {
    ...base,
    priorities,
    core_judgment: `今日判断聚焦甲事件发布、乙项目开工与丙政策落地三条线，${tail}`,
  };
  assert.deepEqual(
    validateJudge(ok, ctx).filter((x) => x.where === "core_judgment"),
    [],
    "覆盖 3 个重点簇应通过 L4",
  );
  const bad = { ...base, priorities, core_judgment: `今日判断聚焦甲事件发布与乙项目开工两条线，${tail}` };
  assert.ok(
    validateJudge(bad, ctx).some((x) => x.rule === "L4" && x.where === "core_judgment" && x.reason.includes("≥3")),
    "只覆盖 2 个重点簇必须被拦",
  );
}],
    ["方案 B：落点无出处（新主题 / 新数字）→ L4 拦截且解析阶段丢弃", async () => {
  const report = fixtureReport("2026-12-16");
  const cands = collectJudgeV2Candidates(report);
  const base = fallbackJudge(report);
  const ctx = judgeLintContext(report);
  const badTheme = { ...base, core_takeaway: "跨境电商与养老金融是年末两条主线。" };
  assert.ok(
    validateJudge(badTheme, ctx).some((x) => x.rule === "L4" && x.where === "core_takeaway" && x.reason.includes("主题")),
    "引入判断/重点都没有的主题必须被拦",
  );
  const badNum = { ...base, core_takeaway: "年末资金承接与896%增速是主线。" };
  assert.ok(
    validateJudge(badNum, ctx).some((x) => x.rule === "L4" && x.where === "core_takeaway" && x.reason.includes("数字")),
    "引入无出处数字必须被拦",
  );
  // 解析阶段直接丢弃（落点可选，不让整份判断层回退）
  const raw = JSON.parse(draftToRaw({ ...base, core_takeaway: "跨境电商与养老金融是年末两条主线。" }, cands, collectInsightCandidates(report, cands))) as Record<string, unknown>;
  const parsed = parseJudgeV2(JSON.stringify(raw), cands, { insightCands: collectInsightCandidates(report, cands) })!;
  assert.equal(parsed.core_takeaway, undefined, "无出处落点在解析阶段被丢弃");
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

// —— 2026-12-29 可行性门槛：可用新鲜候选不足 2 时按 min(2, 可用数) 要求（12-27 素材少场景）——
test("L5 fresh 门槛：可用新鲜候选 0 条不强制、1 条要求 ≥1、≥2 条仍要求 ≥2", () => {
  const report = fixtureReport("2026-12-16");
  const cands = collectJudgeV2Candidates(report);
  const base = fallbackJudge(report);
  const ic = collectInsightCandidates(report, cands);
  const priUrls = base.priorities.map((p) => p.url).filter((u): u is string => !!u);
  const priClusters = new Set(base.priorities.map((p) => p.clusterId).filter((x): x is string => !!x));
  const nonPri = ic.filter((c) => c.url && !priUrls.includes(c.url) && !(c.clusterId && priClusters.has(c.clusterId)));

  // ① 可用新鲜候选 0 条 → 不强制
  const ctx0 = judgeLintContext(report, undefined, undefined, new Set(priUrls));
  assert.ok(
    !validateJudge(base, ctx0).some((x) => x.reason.includes("当日新增")),
    "可用新鲜候选 0 条时不得因「当日新增」拦（素材不足不误杀）",
  );

  // ② 可用新鲜候选 1 条 → 要求 ≥1
  if (nonPri[0]?.url) {
    const ctx1 = judgeLintContext(report, undefined, undefined, new Set([...priUrls, nonPri[0].url]));
    const noFresh = {
      ...base,
      insights: base.insights.filter((i) => !(i.sources ?? []).some((s) => s.url === nonPri[0].url)),
    };
    const msg = validateJudge(noFresh, ctx1).find((x) => x.reason.includes("当日新增"));
    assert.ok(msg && msg.reason.includes("≥1"), "可用 1 条时要求 ≥1");
    const withFresh = {
      ...base,
      insights: [
        { topic: "新线索的客群变化", tags: [], impact: "影响客群经营。", sources: [{ title: nonPri[0].title, url: nonPri[0].url }] },
        ...noFresh.insights.slice(0, 3),
      ],
    };
    assert.ok(
      !validateJudge(withFresh, ctx1).some((x) => x.reason.includes("当日新增")),
      "1 条 fresh 洞察即可满足（needFresh=1）",
    );
  }

  // ③ 可用新鲜候选 ≥2 → 仍要求 ≥2
  if (nonPri[0]?.url && nonPri[1]?.url) {
    const freshSet = new Set([...priUrls, nonPri[0].url, nonPri[1].url]);
    const ctx2 = judgeLintContext(report, undefined, undefined, freshSet);
    const noFresh2 = {
      ...base,
      insights: base.insights
        .map((i) => ({ ...i, sources: (i.sources ?? []).filter((s) => !freshSet.has(s.url ?? "")) }))
        .filter((i) => (i.sources ?? []).length > 0),
    };
    assert.ok(noFresh2.insights.length > 0, "构造无 fresh 的洞察集合");
    const msg = validateJudge(noFresh2, ctx2).find((x) => x.reason.includes("当日新增"));
    assert.ok(msg && msg.reason.includes("≥2"), "可用 ≥2 条时仍要求 ≥2（规则不放水）");
  }
});

// —— 2026-12-29 方案 C：同簇材料不得进读者可见文案 ——
test("方案 C：what 里的「同簇材料…」句在解析阶段剥离；lint L7 兜底拦截 等2项", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["方案 C：what 里的「同簇材料…」句在解析阶段剥离；lint L7 兜底拦截", async () => {
  const report = fixtureReport("2026-12-16");
  const cands = collectJudgeV2Candidates(report);
  const ic = collectInsightCandidates(report, cands);
  const base = fallbackJudge(report);
  const ctx = judgeLintContext(report);
  assert.equal(
    stripClusterLeak(
      "广州2027年增12万个车指标，购车需求有望释放；同簇材料还显示前11月广州外贸进出口超1.2万亿、东风路迈入地铁全覆盖。",
    ),
    "广州2027年增12万个车指标，购车需求有望释放。",
  );
  const raw = JSON.parse(draftToRaw(base, cands, ic)) as Record<string, unknown>;
  const ps = raw.priorities as Array<Record<string, unknown>>;
  ps[0].what = "广州2027年增12万个车指标，购车需求有望释放；同簇材料还显示前11月广州外贸进出口超1.2万亿、东风路迈入地铁全覆盖。";
  const parsed = parseJudgeV2(JSON.stringify(raw), cands, { insightCands: ic })!;
  assert.ok(!/同簇材料/.test(parsed.priorities[0].what), "解析阶段剥离同簇材料");
  assert.ok(parsed.priorities[0].what.includes("购车需求有望释放"), "保留事实主干");
  const bad = {
    ...parsed,
    priorities: parsed.priorities.map((p, i) => (i === 0 ? { ...p, what: `${p.what}同簇材料还提到旁支。` } : p)),
  };
  assert.ok(
    validateJudge(bad, ctx).some((x) => x.rule === "L7" && x.reason.includes("同簇材料")),
    "lint L7 兜底拦截同簇材料泄漏",
  );
}],
    ["salvageJudgeDraft：只替换不合格字段组，LLM 其余合格字段原样保留", async () => {
  const report = fixtureReport("2026-12-16");
  const fb = fallbackJudge(report);
  // 制造「仅 must_read 不合格」的草稿：其余字段带自定义非兜底内容，用于验证不被覆盖
  const draft: JudgeDraft = {
    ...fb,
    priorities: fb.priorities.map((p, i) => (i === 0 ? { ...p, short: "自定义保留短句" } : p)),
    must_read: [],
  };
  const sal = salvageJudgeDraft(draft, fb, judgeLintContext(report));
  assert.deepEqual(sal.replaced, ["must_read"], "只替换出问题的 must_read");
  assert.deepEqual(sal.residual, []);
  assert.equal(sal.draft.priorities[0]?.short, "自定义保留短句", "LLM 合格字段不得被整份覆盖");
  assert.deepEqual(sal.draft.must_read, fb.must_read);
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
