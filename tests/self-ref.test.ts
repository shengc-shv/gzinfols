/**
 * 自指称谓清理（2026-12-20 sc：「建议里面不要带『广州分行』『广州分行零售条线』这些，
 * 都是浪费 LLM 流量、浪费口播流量的无效信息」）。
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import type { DailyReport } from "../lib/contracts/report";
import { stripSelfOrgRefs, stripSelfOrgRefsInReport } from "../lib/services/assemble/self-ref";
import { assembleDecisionBriefingScript } from "../lib/services/voice/decision-briefing";
import { buildJudgeV2Prompt, collectJudgeV2Candidates } from "../lib/services/assemble/judge-v2";
import { buildAttentionPrompt, collectAttentionCandidates } from "../lib/services/assemble/attention";
import { buildTakeawayPrompt } from "../lib/services/assemble/takeaway";
import { buildBriefPrompt } from "../lib/services/assemble/brief";
import { recalibrateImportance } from "../lib/services/assemble/importance";
import { renderDecisionView } from "../lib/services/render/decision-view";

function loadReport(date: string): DailyReport | null {
  const p = path.resolve(process.cwd(), `history/${date}/${date}.json`);
  if (!fs.existsSync(p)) return null;
  return JSON.parse(fs.readFileSync(p, "utf8")) as DailyReport;
}

test("stripSelfOrgRefs：删自指机构/条线称谓，直接保留动作；外部同业机构名不动 等2项", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["stripSelfOrgRefs：删自指机构/条线称谓，直接保留动作；外部同业机构名不动", async () => {
  assert.equal(
    stripSelfOrgRefs("建议广州分行零售条线梳理与华发体系及关联客户的存量授信、代销与财富客户敞口"),
    "建议梳理与华发体系及关联客户的存量授信、代销与财富客户敞口",
  );
  assert.equal(
    stripSelfOrgRefs("建议广州分行在代发客群推广中同步说明可用场景与受理边界"),
    "建议在代发客群推广中同步说明可用场景与受理边界",
  );
  assert.equal(
    stripSelfOrgRefs("建议广州分行财富条线提前梳理代销信托产品的存量客户名单"),
    "建议提前梳理代销信托产品的存量客户名单",
  );
  assert.equal(
    stripSelfOrgRefs("建议分行零售条线加快节奏"),
    "建议加快节奏",
  );
  assert.equal(
    stripSelfOrgRefs("我行应结合近中远期统筹思路平衡存量维护与新客拓展"),
    "应结合近中远期统筹思路平衡存量维护与新客拓展",
  );
  // 外部机构名不动（「中行广东分行」含「分行」但不是自指；「招行广州分行」只去掉自指部分）
  assert.equal(stripSelfOrgRefs("中行广东分行创新模式破题小微融资"), "中行广东分行创新模式破题小微融资");
  assert.equal(stripSelfOrgRefs("招行广州分行推出新客权益"), "招行推出新客权益");
  assert.equal(stripSelfOrgRefs(""), "");
  // 不留下重复标点
  assert.equal(stripSelfOrgRefs("建议广州分行零售条线，梳理客户名单。"), "建议梳理客户名单。");
}],
    ["stripSelfOrgRefsInReport：只清生成字段、不碰 sections 新闻正文，且不改入参", async () => {
  const r = loadReport("2026-12-20");
  if (!r) return;
  const before = JSON.stringify(r);
  const out = stripSelfOrgRefsInReport(r);
  assert.equal(JSON.stringify(r), before, "不得 mutate 入参");
  for (const p of out.brief?.priorities ?? []) {
    assert.ok(!(p.impact ?? "").includes("广州分行"), `建议不得带自指称谓：${p.impact}`);
    assert.ok(!(p.impact ?? "").includes("零售条线"), `建议不得带条线称谓：${p.impact}`);
  }
  for (const a of out.attention ?? []) {
    assert.ok(!`${a.topic}${a.rationale}${a.significance}`.includes("广州分行"));
  }
  // sections 原样
  assert.deepEqual(out.sections, r.sections);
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

test("12-20 实测报告：口播经营重点建议不含「广州分行 / 广州分行零售条线」，并直接进入动作 等2项", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["12-20 实测报告：口播经营重点建议不含「广州分行 / 广州分行零售条线」，并直接进入动作", async () => {
  const r = loadReport("2026-12-20");
  if (!r) return;
  const out = assembleDecisionBriefingScript(r)!;
  const prio = out.parts.priorities ?? "";
  assert.ok(prio.length > 0);
  assert.ok(!prio.includes("广州分行"), `口播建议不得出现「广州分行」：${prio.slice(0, 120)}`);
  assert.ok(!prio.includes("零售条线"), `口播建议不得出现「零售条线」：${prio.slice(0, 120)}`);
  assert.ok(prio.includes("建议梳理与华发体系"), "清理后直接进入动作：建议梳理…");
}],
    ["页面渲染：管线清理后的报告，经营重点建议卡不含自指称谓", async () => {
  const r = loadReport("2026-12-20");
  if (!r) return;
  const clean = stripSelfOrgRefsInReport(r);
  const html = renderDecisionView(recalibrateImportance(clean), "2026-12-20", "");
  assert.ok(!html.includes("广州分行零售条线"), "页面建议不得出现「广州分行零售条线」");
  assert.ok(!html.includes("建议广州分行"), "页面建议不得出现「建议广州分行」");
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

test("生成侧 prompt 已写死「自指称谓」约束（judge-v2 / attention / takeaway / 旧版 brief）", () => {
  const r = loadReport("2026-12-20");
  if (!r) return;
  const cands = collectJudgeV2Candidates(r);
  if (cands.length) {
    const jp = buildJudgeV2Prompt(cands, { date: "2026-12-20" });
    assert.match(jp.system, /自指称谓零废话/);
    assert.match(jp.system, /建议梳理/);
  }
  const ac = collectAttentionCandidates(r);
  if (ac.length) {
    assert.match(buildAttentionPrompt(ac).system, /自指称谓零废话/);
  }
  assert.match(buildTakeawayPrompt(r), /自指称谓/);
  const bc = cands.map((c) => ({ ref: c.ref, title: c.title, url: c.url, facts: c.fact, impact: c.impact }));
  if (bc.length) {
    assert.match(buildBriefPrompt(bc as never).system, /自指称谓零废话/);
  }
});
