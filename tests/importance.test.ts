/**
 * A1b 重要度分级重标定（**装配期确定性规则，不动 LLM 提示词**）。
 *
 * 背景：importance 原由 LLM 逐条自评 → 2/3 级占 91%（09-16 实测 2 级 22/31 = 71%），
 * 「今日必知」既不稀缺也不可解释。改为渲染前用确定性规则重分布。
 * 2026-12-20 sc 拍板：1 级不再按「末段 70%」相对切，改为绝对分数线 ——
 * 非 Top3 条目 score ≥50 → 2 级（默认展开），<50 → 1 级（折叠）。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  recalibrateImportance,
  relevanceScoreOf,
  IMPORTANCE_LEVEL2_MIN_SCORE,
  IMPORTANCE_TOP_N,
} from "../lib/services/assemble/importance";
import { selectGlanceItems } from "../lib/services/assemble/glance";
import type { DailyReport, ReportItem } from "../lib/contracts/report";

function item(i: number, title: string): ReportItem {
  return {
    url: `u${i}`,
    title_cn: title,
    source: "源",
    source_type: "media",
    date: "09/16",
    summary: "摘要",
    importance: 2,
    rank: i,
    tags: [],
    locale: "national",
  } as ReportItem;
}

function report(items: ReportItem[]): DailyReport {
  return {
    date: "2026-09-16",
    hero_line: "",
    must_read: [],
    insights: [],
    sections: {
      gz_local: items,
      biz_insight: [],
      policy_market: [],
      tech: [],
      ipo: [],
    },
  } as unknown as DailyReport;
}

const levels = (r: DailyReport) => (r.sections.gz_local ?? []).map((i) => i.importance);

test("A1b（2 项合并）", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["A1b：2 级按 50 分绝对线保底（非 Top3 中 ≥50 → 2 级，<50 → 1 级）", async () => {
  assert.equal(IMPORTANCE_LEVEL2_MIN_SCORE, 50, "2 级保底线应为 50");
  const items = [
    // 4 条高分（约 71 / 66）+ 2 条低分（约 21 / 15）
    item(0, "广州本地要闻0 财富管理"),
    item(1, "广州本地要闻1 财富管理"),
    item(2, "广州本地要闻2 财富管理"),
    item(3, "信贷投放动态3"),
    item(4, "某公司举办员工运动会"),
    item(5, "某地方论坛顺利召开"),
  ];
  const lv = levels(recalibrateImportance(report(items)));
  assert.equal(lv.filter((x) => x === 3).length, IMPORTANCE_TOP_N, "Top N 为 3 级");
  assert.equal(lv.filter((x) => x === 2).length, 1, "第 4 条高分（≥50）应保底 2 级");
  assert.equal(lv.filter((x) => x === 1).length, 2, "两条低分（<50）应为 1 级");
  const byTitle = new Map((recalibrateImportance(report(items)).sections.gz_local ?? []).map((i) => [i.title_cn, i.importance]));
  assert.equal(byTitle.get("信贷投放动态3"), 2);
  assert.equal(byTitle.get("某公司举办员工运动会"), 1);
}],
    ["A1b：高分条目多时不再按 30% 比例硬切（跨日可比的绝对阈值）", async () => {
  const items = Array.from({ length: 10 }, (_, i) => item(i, `广州银行财富管理要闻${i}`));
  const lv = levels(recalibrateImportance(report(items)));
  assert.equal(lv.filter((x) => x === 3).length, 3);
  assert.equal(lv.filter((x) => x === 2).length, 7, "剩余高分条目全部 2 级（不因比例被降为 1 级）");
  assert.equal(lv.filter((x) => x === 1).length, 0, "无 <50 条目则没有 1 级");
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

test("A1b（2 项合并）", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["A1b：真实报告回放：Top3=3 级，其余严格按 50 分线分 2/1 级，值得一扫只收 ≥2 级", async () => {
  const p = path.resolve(process.cwd(), "history/2026-12-20/2026-12-20.json");
  if (!fs.existsSync(p)) return;
  const raw = JSON.parse(fs.readFileSync(p, "utf8")) as DailyReport;
  const rep = recalibrateImportance(raw);
  let top3 = 0;
  const nonTop: Array<{ imp: number; score: number }> = [];
  for (const k of ["gz_local", "biz_insight", "policy_market", "tech"] as const) {
    for (const it of rep.sections[k] ?? []) {
      if (it.importance === 3) top3 += 1;
      else nonTop.push({ imp: it.importance ?? 0, score: relevanceScoreOf(it) });
    }
  }
  assert.equal(top3, 3, "3 级固定为 Top3");
  for (const x of nonTop) {
    if (x.score >= IMPORTANCE_LEVEL2_MIN_SCORE) assert.equal(x.imp, 2, `score ${x.score} 应保底 2 级`);
    else assert.equal(x.imp, 1, `score ${x.score} 应降为 1 级`);
  }
  const glance = selectGlanceItems(rep);
  assert.ok(glance.length > 0 && glance.length <= 8, "值得一扫应有内容且不超过上限 8");
  assert.ok(glance.every((i) => (i.importance ?? 0) >= 2), "值得一扫不得收 1 级条目");
}],
    ["A1b：幂等（同一报告重算结果一致）", async () => {
  const r = report(Array.from({ length: 12 }, (_, i) => item(i, `私行客户需求${i}`)));
  const a = recalibrateImportance(r);
  assert.deepEqual(recalibrateImportance(a).sections, a.sections, "重复调用结果必须一致");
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

test("A1b：空报告 / 单条安全，不抛错", () => {
  assert.equal(recalibrateImportance(report([])).sections.gz_local?.length, 0);
  const one = recalibrateImportance(report([item(1, "某条要闻")]));
  assert.equal(one.sections.gz_local?.length, 1);
  assert.equal(one.sections.gz_local?.[0].importance, 3, "唯一条目应为最高级");
});
