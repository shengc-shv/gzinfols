/**
 * D6 重点专题提级管理层关注（2026-12-20）守护。
 *
 * 口径（用户拍板）：
 *  - 仅「年度/季度重点 + S 级 + M3 标题关键词精准命中」提级（temporary / 非 S / M2 / M1 不提级）；
 *  - 提级置顶、原 LLM 管理关注顺延、总数上限 3；
 *  - LLM 优先覆盖（重点条目进候选池 + prompt 要求），未覆盖/异常由规则兜底补位；
 *  - `FOCUS_ATTENTION=off` 回退旧候选与旧行为。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { DailyReport, ReportAttention, ReportFocusHit, ReportItem } from "../lib/contracts/report";
import type { LlmPort } from "../lib/contracts/pipeline";
import {
  fallbackAttentionFor,
  focusPromotionTargets,
  isPromotableHit,
  mergeFocusAttention,
} from "../lib/services/assemble/focus-attention";
import {
  buildAttention,
  buildAttentionPrompt,
  collectAttentionCandidates,
  parseAttention,
} from "../lib/services/assemble/attention";
import { DOMAIN_IDS } from "../lib/services/vocab/business-domains";

const quiet = { info: () => {}, warn: () => {}, error: () => {} };

function loadReport(date: string): DailyReport {
  // 2026-12-29：改读固定夹具（原读 history/<date>；CI 清理历史目录后 ②④⑦⑧ 四例 ENOENT）
  const p = fileURLToPath(new URL(`./fixtures/focus-attention/${date}.json`, import.meta.url));
  return JSON.parse(readFileSync(p, "utf8")) as DailyReport;
}

function fakeLlm(reply: string): LlmPort {
  return {
    async complete() {
      return reply;
    },
  };
}

function hit(over: Partial<ReportFocusHit> = {}): ReportFocusHit {
  return {
    id: "a26_inclusive_sme",
    name: "小微普惠",
    layer: "annual",
    grade: "S",
    level: "M3",
    bonus: 15,
    reason: "标题命中核心词「小微企业、小微」，领域匹配（customer_growth）",
    ...over,
  };
}

function item(
  url: string,
  title: string,
  focus_hits: ReportFocusHit[],
  over: Partial<ReportItem> = {},
): ReportItem {
  return {
    url,
    title_cn: title,
    source: "测试源",
    source_type: "media",
    date: "12/20",
    summary: `${title}的事实摘要。`,
    importance: 2,
    rank: 1,
    tags: [],
    locale: "gz",
    primary_domain: "customer_growth",
    focus_hits,
    ...over,
  };
}

type SecKey = "gz_local" | "biz_insight" | "policy_market" | "tech" | "ipo";

function synthetic(entries: Array<[SecKey, ReportItem]>, over: Partial<DailyReport> = {}): DailyReport {
  const sections: Record<SecKey, ReportItem[]> = {
    gz_local: [],
    biz_insight: [],
    policy_market: [],
    tech: [],
    ipo: [],
  };
  for (const [sec, it] of entries) sections[sec].push(it);
  return {
    date: "2026-12-20",
    hero_line: "",
    must_read: [],
    insights: [],
    sections: sections as unknown as DailyReport["sections"],
    ...over,
  };
}

test("① 提级口径：仅年度/季度 + S 级 + M3（temporary / 非 S / M2 / M1 不提级） 等2项", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["① 提级口径：仅年度/季度 + S 级 + M3（temporary / 非 S / M2 / M1 不提级）", async () => {
  assert.equal(isPromotableHit(hit()), true);
  assert.equal(isPromotableHit(hit({ layer: "quarterly" })), true);
  for (const bad of [
    hit({ layer: "temporary" }),
    hit({ grade: "A" }),
    hit({ level: "M2" }),
    hit({ level: "M1" as never }),
    null,
    undefined,
  ]) {
    assert.equal(isPromotableHit(bad), false, JSON.stringify(bad));
  }
}],
    ["② 18/19 日真实产物：各命中 1 条年度 S 级 M3（小微普惠），规则条字段可回溯且无命令式", async () => {
  for (const [date, part] of [
    ["2026-12-18", "doc-inkekxkf7376970"],
    ["2026-12-19", "4387567"],
  ] as const) {
    const r = loadReport(date);
    const targets = focusPromotionTargets(r);
    assert.equal(targets.length, 1, date);
    const t = targets[0];
    assert.equal(t.hits[0].id, "a26_inclusive_sme", date);
    assert.equal(t.hits[0].layer, "annual");
    assert.equal(t.hits[0].grade, "S");
    assert.equal(t.hits[0].level, "M3");
    assert.ok(t.url.includes(part), `${date} url=${t.url}`);
    assert.ok(t.domains.length > 0 && t.domains.every((d) => DOMAIN_IDS.includes(d)));
    const fb = fallbackAttentionFor(t);
    assert.ok(fb.topic.includes("小微普惠") && fb.topic.includes("方面"), "命中专题以「{专题名}方面」带出");
    assert.ok(!/S\s*级|重点专题/.test(`${fb.topic}${fb.significance}`), "规则兜底条不带系统分级标签");
    assert.deepEqual(fb.source_urls, [t.url]);
    assert.deepEqual(fb.promoted_focus, ["小微普惠"]);
    assert.equal(fb.confidence, "high");
    assert.ok(!/必须立即|要求各部门|责成|立刻开展/.test(`${fb.topic}${fb.rationale}${fb.significance}`));
  }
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

test("③ 提级排序：年度优先于季度 → importance 降序 → 原序稳定；不可提级条目被忽略 等2项", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["③ 提级排序：年度优先于季度 → importance 降序 → 原序稳定；不可提级条目被忽略", async () => {
  const r = synthetic([
    ["policy_market", item("https://e.com/q-low", "季度一般命中", [hit({ layer: "quarterly", name: "普惠小微扩面增量" })])],
    ["biz_insight", item("https://e.com/a-low", "年度低优命中", [hit()], { importance: 2 })],
    ["gz_local", item("https://e.com/a-high", "年度高优命中", [hit()], { importance: 3 })],
    ["policy_market", item("https://e.com/drop-a", "非S命中", [hit({ grade: "A" })])],
    ["policy_market", item("https://e.com/drop-b", "M2命中", [hit({ level: "M2" })])],
    ["policy_market", item("https://e.com/drop-c", "临时专项命中", [hit({ layer: "temporary" })])],
    ["policy_market", item("https://e.com/no-url", "无链接命中", [hit()], { url: "" })],
  ]);
  const ts = focusPromotionTargets(r);
  assert.deepEqual(
    ts.map((t) => t.url),
    ["https://e.com/a-high", "https://e.com/a-low", "https://e.com/q-low"],
  );
}],
    ["④ LLM 优先 + 规则兜底：重点命中进候选池与 prompt 约束；LLM 返回空时规则条置顶补位", async () => {
  const r = loadReport("2026-12-18");
  const cands = collectAttentionCandidates(r);
  assert.equal(cands[0].kind, "focus", "重点专题命中候选排最前");
  assert.ok((cands[0].focus ?? []).length > 0);
  const { system, prompt } = buildAttentionPrompt(cands);
  assert.ok(prompt.includes("(重点专题命中)"));
  assert.ok(prompt.includes("小微普惠"));
  assert.ok(/必须为每一个这类候选输出一条管理关注/.test(system));

  const items = await buildAttention(r, { llm: fakeLlm("[]"), log: quiet });
  assert.equal(items.length, 1);
  assert.equal(items[0].id, "att-focus-1");
  assert.deepEqual(items[0].promoted_focus, ["小微普惠"]);
  assert.ok(items[0].topic.includes("小微普惠"));
  assert.equal(items[0].source_urls[0], focusPromotionTargets(r)[0].url);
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

test("⑤ LLM 覆盖优先：引用重点候选的 LLM 条目置顶并标 promoted_focus，不重复补位；复述检查豁免 等2项", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["⑤ LLM 覆盖优先：引用重点候选的 LLM 条目置顶并标 promoted_focus，不重复补位；复述检查豁免", async () => {
  const body = item("https://e.com/focus-1", "央行普惠金融年终总结披露小微数据", [hit()]);
  const r = synthetic([["gz_local", body]], {
    must_read: [{ title: body.title_cn, why: "必读理由：普惠方向", url: body.url }],
  });
  const cands = collectAttentionCandidates(r);
  const c1 = cands[0];
  assert.equal(c1.kind, "focus");
  const reply = JSON.stringify([
    {
      topic: c1.title, // 与标题一致：普通候选会被判复述，重点候选豁免
      rationale: "普惠金融数据披露",
      significance: "值得关注重点方向后续变化",
      domains: ["customer_growth"],
      source_candidate_ids: [c1.id],
      source_urls: c1.urls,
    },
  ]);
  // 提级关闭 → 普通候选（必读）判复述剔除
  const plain = parseAttention(reply, collectAttentionCandidates(r, { focusAttention: false }));
  assert.equal(plain.length, 0, "普通候选同标题复述仍剔除");
  // 重点候选 → 豁免复述，保留
  assert.equal(parseAttention(reply, cands).length, 1);

  const items = await buildAttention(r, { llm: fakeLlm(reply), log: quiet });
  assert.equal(items.length, 1, "LLM 已覆盖 → 不重复规则补位");
  assert.equal(items[0].id, "att-1", "LLM 提级条置顶");
  assert.deepEqual(items[0].promoted_focus, ["小微普惠"]);
}],
    ["⑥ 多条并列：提级置顶、LLM 覆盖顺延、上限 3；未覆盖目标规则补位", async () => {
  const r = synthetic([
    ["gz_local", item("https://e.com/t1", "年度重点条目一", [hit()], { importance: 3 })],
    ["biz_insight", item("https://e.com/t2", "季度重点条目二", [hit({ layer: "quarterly", name: "普惠小微扩面增量" })])],
  ]);
  const llm: ReportAttention[] = [
    {
      id: "att-1",
      topic: "原关注B",
      rationale: "r",
      significance: "s",
      domains: ["customer_growth"],
      source_urls: ["https://e.com/other"],
    },
    {
      id: "att-2",
      topic: "覆盖季度命中",
      rationale: "r",
      significance: "s",
      domains: ["customer_growth"],
      source_urls: ["https://e.com/t2"],
    },
    {
      id: "att-3",
      topic: "原关注C",
      rationale: "r",
      significance: "s",
      domains: ["customer_growth"],
      source_urls: ["https://e.com/other2"],
    },
  ];
  const merged = mergeFocusAttention(r, llm);
  assert.deepEqual(
    merged.map((a) => a.id),
    ["att-focus-1", "att-2", "att-1"],
    "年度命中规则补位 → 季度命中由 LLM 覆盖 → 原关注顺延；上限 3",
  );
  assert.deepEqual(merged[0].promoted_focus, ["小微普惠"]);
  assert.deepEqual(merged[1].promoted_focus, ["普惠小微扩面增量"]);
  assert.equal(merged[2].promoted_focus, undefined);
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

test("⑦ LLM 异常 / 无 LLM 端口：命中重点仍由规则兜底（不因 LLM 故障丢失） 等2项", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["⑦ LLM 异常 / 无 LLM 端口：命中重点仍由规则兜底（不因 LLM 故障丢失）", async () => {
  const r = loadReport("2026-12-19");
  const errLlm: LlmPort = {
    async complete() {
      throw new Error("timeout");
    },
  };
  const err = await buildAttention(r, { llm: errLlm, log: quiet });
  assert.equal(err.length, 1);
  assert.deepEqual(err[0].promoted_focus, ["小微普惠"]);

  const noLlm = await buildAttention(r, {});
  assert.equal(noLlm.length, 1);
  assert.equal(noLlm[0].promoted_focus?.[0], "小微普惠");
}],
    ["⑧ 回退：focusAttention=false 不塞重点候选、不补位，LLM 返回空即无管理关注", async () => {
  const r = loadReport("2026-12-18");
  const cands = collectAttentionCandidates(r, { focusAttention: false });
  assert.equal(cands.some((c) => c.kind === "focus"), false);
  const items = await buildAttention(r, { llm: fakeLlm("[]"), focusAttention: false, log: quiet });
  assert.deepEqual(items, []);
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
