/**
 * 商机库存遗珠补位 · 判断层 / 渲染 / 口播 / 管理关注接线守护（2026-12-20）。
 *
 *  - prompt：配额 >0 才喂 `[kN]` 遗珠候选（含真实相对日来源日），并附「不得写成今天」规则；配额 0 不喂；
 *  - parse：k ref 回填库存 URL + carried_from（原终稿日期）；超配额遗珠被裁掉并挪到新鲜条目之后；
 *  - lint：L1 允许遗珠来源 URL ∈ 供入的 carryUrls（不传则仍按越界报）；
 *  - runJudgeV2：遗珠计划进 LLM，返回 carry 漏斗（inStock/candidates/prompted/quota/selected）；
 *  - 渲染：卡片显示「补看 · MM/DD · 前天」徽章；
 *  - 口播：遗珠单独成句「另外补一条前天的存量高分线索：…」，排在全部新鲜线索之后；
 *  - 管理关注：carried_from 洞察不进候选池。
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import type { DailyReport, ReportInsight } from "../lib/contracts/report";
import {
  buildJudgeV2Prompt,
  collectJudgeV2Candidates,
  fallbackJudge,
  judgeLintContext,
  parseJudgeV2,
  runJudgeV2,
  type JudgeCarryRef,
} from "../lib/services/assemble/judge-v2";
import { validateJudge } from "../lib/services/assemble/judge-lint";
import { collectAttentionCandidates } from "../lib/services/assemble/attention";
import { auditInsights } from "../lib/services/assemble/insight-consistency";
import { planInsightCarry, type InsightStockStore } from "../lib/services/select/insight-stock";
import { renderDecisionView } from "../lib/services/render/decision-view";
import { assembleDecisionBriefingScript } from "../lib/services/voice/decision-briefing";

function loadHistory(date: string): DailyReport | null {
  const p = path.resolve(process.cwd(), `history/${date}/${date}.json`);
  if (!fs.existsSync(p)) return null;
  return JSON.parse(fs.readFileSync(p, "utf8")) as DailyReport;
}

function carryRef(
  over: Partial<{ ref: string; url: string; title: string; date: string; baseScore: number }> = {},
): JudgeCarryRef {
  const date = over.date ?? "2026-12-19";
  const baseScore = over.baseScore ?? 82;
  const age = date === "2026-12-18" ? 2 : 1;
  return {
    ref: over.ref ?? "k1",
    cand: {
      entry: {
        url: over.url ?? "https://old.example.com/a",
        title: over.title ?? "旧日高分线索",
        summary: "旧日终稿摘要，用于补位说明。",
        section: "biz_insight",
        date,
        baseScore,
      },
      age,
      rank: baseScore - 5 * age,
      when: age === 1 ? "昨天" : "前天",
    },
  };
}

test("buildJudgeV2Prompt：配额 >0 才喂遗珠候选，写明来源日与「禁写成今天」规则 等2项", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["buildJudgeV2Prompt：配额 >0 才喂遗珠候选，写明来源日与「禁写成今天」规则", async () => {
  const report = loadHistory("2026-12-20");
  if (!report) return;
  const cands = collectJudgeV2Candidates(report);
  assert.ok(cands.length > 0);

  const k1 = carryRef({ date: "2026-12-19" });
  const k2 = carryRef({ ref: "k2", url: "https://old.example.com/b", date: "2026-12-18" });
  const withCarry = buildJudgeV2Prompt(cands, {
    date: "2026-12-20",
    carry: [k1, k2],
    carryQuota: 2,
  });
  assert.match(withCarry.prompt, /【库存遗珠候选/);
  assert.match(withCarry.prompt, /\[k1\] 来源日：昨天（2026-12-19）/);
  assert.match(withCarry.prompt, /\[k2\] 来源日：前天（2026-12-18）/);
  assert.ok(withCarry.system.includes("库存遗珠补位（本期配额最多 2 条）"));
  assert.ok(withCarry.system.includes("严禁写成今天"));

  const noCarry = buildJudgeV2Prompt(cands, { date: "2026-12-20" });
  assert.ok(!noCarry.prompt.includes("[k1]"));
  assert.ok(!noCarry.system.includes("库存遗珠补位"));
}],
    ["parseJudgeV2：k ref → 来源回填 + carried_from；超出配额只留前 N 条并排在新鲜条目之后", async () => {
  const report = loadHistory("2026-12-20");
  if (!report) return;
  const cands = collectJudgeV2Candidates(report);
  const m1 = cands[0];
  const k1 = carryRef({ url: "https://old.example.com/a", date: "2026-12-19" });
  const k2 = carryRef({ ref: "k2", url: "https://old.example.com/b", title: "前日高分线索", date: "2026-12-18" });
  const raw = JSON.stringify({
    hero_line: "今天主要看两个方面：财富理财；楼市住房。",
    core_judgment:
      "核心判断用于测试解析与落层校验，覆盖今日重点候选与遗珠补位的字段回填，不参与真实播报。",
    priorities: [],
    must_read: [],
    insights: [
      { topic: "遗珠线索一", basis: "昨天旧稿披露的变化", impact: "对财富客群有影响。", refs: ["k1"] },
      { topic: "今日新鲜洞察", basis: "今天新稿披露的变化", impact: "对零售客群有影响。", refs: ["m1"] },
      { topic: "遗珠线索二", basis: "前天旧稿披露的变化", impact: "对存款客群有影响。", refs: ["k2"] },
    ],
  });
  const got = parseJudgeV2(raw, cands, { carry: [k1, k2], carryQuota: 1 });
  assert.ok(got);
  assert.deepEqual(
    got.insights.map((i) => i.topic),
    ["今日新鲜洞察", "遗珠线索一"],
    "超配额遗珠被裁掉，且遗珠排在新鲜条目之后",
  );
  const carried = got.insights[1];
  assert.equal(carried.carried_from, "2026-12-19");
  assert.equal(carried.sources?.[0].url, "https://old.example.com/a");
  assert.equal(got.insights[0].carried_from, undefined);
  assert.equal(got.insights[0].sources?.[0].url, m1.url);

  // 未喂遗珠候选时：k1 引用不认识，整条丢弃（新鲜条目仍在）
  const noCarry = parseJudgeV2(raw, cands);
  assert.ok(noCarry);
  assert.deepEqual(
    noCarry.insights.map((i) => i.topic),
    ["今日新鲜洞察"],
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

test("validateJudge L1：遗珠来源 URL 仅在供入 carryUrls 时放行，否则报越界 等2项", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["validateJudge L1：遗珠来源 URL 仅在供入 carryUrls 时放行，否则报越界", async () => {
  const report = loadHistory("2026-12-20");
  if (!report) return;
  const base = fallbackJudge(report);
  const oldUrl = "https://old.example.com/carry";
  const draft = {
    ...base,
    insights: [
      ...base.insights,
      {
        topic: "旧日遗珠线索",
        tags: [],
        impact: "对零售客群存款结构形成压力。",
        basis: "昨天旧稿披露的公开信息。",
        sources: [{ title: "旧稿", url: oldUrl }],
        carried_from: "2026-12-19",
      } satisfies ReportInsight,
    ],
  };
  const denied = validateJudge(draft, judgeLintContext(report)).filter((x) => x.rule === "L1");
  assert.ok(denied.some((x) => x.where.includes("旧日遗珠线索")), "未放行 carryUrls 时应报 L1 越界");
  const allowed = validateJudge(draft, judgeLintContext(report, undefined, new Set([oldUrl])));
  assert.deepEqual(allowed, [], `放行 carryUrls 后应通过 lint：${allowed.map((x) => `${x.rule}:${x.reason}`).join(" / ")}`);
}],
    ["runJudgeV2：遗珠候选进 prompt，返回 carry 漏斗（未发布时 selected=0 走兜底也计数）", async () => {
  const report = loadHistory("2026-12-20");
  if (!report) return;
  const stock: InsightStockStore = {
    version: 1,
    updatedAt: "2026-12-19",
    entries: [
      {
        url: "https://old.example.com/stock",
        title: "库存旧线索",
        summary: "库存摘要内容。",
        section: "biz_insight",
        date: "2026-12-19",
        baseScore: 82,
      },
    ],
  };
  const plan = planInsightCarry(report, stock, { today: "2026-12-20" });
  assert.ok(plan.quota > 0, "12-20 新鲜达标不足 → 应给补位配额");
  assert.equal(plan.candidates.length, 1);

  const prompts: string[] = [];
  const res = await runJudgeV2(report, {
    date: "2026-12-20",
    maxAttempts: 1,
    insightStock: { stock, deliveries: [] },
    llm: {
      async complete(req) {
        prompts.push(req.prompt);
        throw new Error("offline-test");
      },
    },
  });
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /\[k1\]/);
  assert.match(prompts[0], /库存旧线索/);
  assert.equal(res.source, "fallback");
  assert.ok(res.carry);
  assert.equal(res.carry.inStock, 1);
  assert.equal(res.carry.candidates, 1);
  assert.equal(res.carry.prompted, 1);
  assert.equal(res.carry.quota, plan.quota);
  assert.equal(res.carry.selected, 0);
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

function withCarryInsightReport(): DailyReport | null {
  const base = loadHistory("2026-12-20");
  if (!base) return null;
  const taken = new Set([
    ...(base.brief?.priorities ?? []).map((p) => p.url),
    ...(base.must_read ?? []).map((m) => m.url),
  ]);
  const freshItem = Object.values(base.sections ?? {})
    .flat()
    .find((it) => it?.url && !taken.has(it.url));
  assert.ok(freshItem?.url);
  return {
    ...base,
    insights: [
      {
        topic: "今日新鲜线索主题",
        tags: ["财富"],
        impact: "新鲜线索对财富客群形成增量机会。",
        basis: "今日公开信息显示业务扩容。",
        sources: [{ title: freshItem.title_cn ?? "今日来源", url: freshItem.url }],
      },
      {
        topic: "前天存量高分线索",
        tags: ["存款"],
        impact: "存量线索对存款客群结构仍有影响。",
        basis: "前天公开信息显示政策落地。",
        sources: [{ title: "前天来源", url: "https://old.example.com/carry" }],
        carried_from: "2026-12-18",
      },
    ],
  };
}

test("渲染：遗珠模块卡片带「补看 · MM/DD · 相对日」徽章，且排在新鲜卡片之后 等2项", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["渲染：遗珠模块卡片带「补看 · MM/DD · 相对日」徽章，且排在新鲜卡片之后", async () => {
  const report = withCarryInsightReport();
  if (!report) return;
  const html = renderDecisionView(report, "2026-12-20", "");
  assert.ok(html.includes("补看 · 12/18 · 前天"), "应显示补位徽章（含原终稿日期与相对日）");
  const iFresh = html.indexOf("今日新鲜线索主题");
  const iCarry = html.indexOf("前天存量高分线索");
  assert.ok(iFresh >= 0 && iCarry > iFresh, "遗珠卡片应排在新鲜卡片之后");
  assert.equal((html.match(/dv-chip-carry/g) ?? []).length, 1, "仅遗珠卡带补位徽章");
}],
    ["口播：遗珠单独成句「另外补一条前天的存量高分线索」，排在全部新鲜线索之后", async () => {
  const report = withCarryInsightReport();
  if (!report) return;
  const out = assembleDecisionBriefingScript(report);
  assert.ok(out);
  const s = out.script;
  assert.ok(s.includes("另外补一条前天的存量高分线索："));
  const iFresh = s.indexOf("今日新鲜线索主题");
  const iCarry = s.indexOf("另外补一条前天的存量高分线索");
  assert.ok(iFresh >= 0 && iCarry > iFresh, "口播中遗珠句应在新鲜线索之后");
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

test("管理关注：carried_from 遗珠洞察不进候选池（避免旧日低一档线索变成管理议题） 等2项", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["管理关注：carried_from 遗珠洞察不进候选池（避免旧日低一档线索变成管理议题）", async () => {
  const report = withCarryInsightReport();
  if (!report) return;
  const cands = collectAttentionCandidates(report);
  assert.ok(!cands.some((c) => c.kind === "insight" && c.title.includes("前天存量高分线索")));
}],
    ["洞察审计：遗珠来源传入 traceableUrls 时计为可回溯，不误报越界", async () => {
  const report = withCarryInsightReport();
  if (!report) return;
  const plain = auditInsights(report, { consistency: false });
  const withTrace = auditInsights(report, {
    consistency: false,
    traceableUrls: new Set(["https://old.example.com/carry"]),
  });
  assert.equal(plain.outOfSections, 1);
  assert.equal(withTrace.outOfSections, 0);
  assert.equal(withTrace.sourcesInSections, withTrace.sourcesTotal);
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

test("决策视图：遗珠来源不补进六大经营领域 / 值得一扫池（不进当日模块）", () => {
  const report = withCarryInsightReport();
  if (!report) return;
  const html = renderDecisionView(report, "2026-12-20", "");
  const glanceStart = html.indexOf('id="dv-glance"');
  const glanceEnd = html.indexOf("</section>", glanceStart);
  const glanceHtml = glanceStart >= 0 ? html.slice(glanceStart, glanceEnd) : "";
  assert.ok(!glanceHtml.includes("old.example.com/carry"), "遗珠旧稿不得出现在值得一扫");
});
