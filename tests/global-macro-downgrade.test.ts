/**
 * 泛国际宏观降档 回归测试（2026-12-18 sc 授权；2026-12-19 漏字修复）
 *
 * 背景：12-18 跨境线与大湾区同权 1.0 → 欧央行加息稿被 LLM 挑进必读；
 * 12-18 提交 d841470 加降档后，12-19 仍上榜 —— 两处漏洞：
 *  ① GLOBAL_RE 只写「欧央行」，原文标题是「欧洲央行」→ 标题主判不中；
 *  ② 落到全文补判时，本系统 AI 生成的摘要含「跨境/结售汇/汇率」→ 被当大湾区豁免。
 * 本文件锁住这两点。
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { scoreBranchRelevance } from "../lib/services/select/filters/relevance-score";

const isGlobalDowngraded = (signals: string[]) => signals.some((s) => s.includes("泛国际宏观稿"));

test("欧央行/欧洲央行 简称与全称同样触发降档 等2项", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["欧央行/欧洲央行 简称与全称同样触发降档", async () => {
  for (const t of [
    "欧央行年内三度加息至2.75%",
    "欧洲央行年内三度加息至2.75%，上调通胀预测强化后续紧缩押注",
    "欧洲中央银行宣布加息25个基点",
  ]) {
    const r = scoreBranchRelevance({ title: t });
    assert.ok(isGlobalDowngraded(r.signals), `应触发降档：${t}｜${r.signals.join(" / ")}`);
  }
}],
    ["2026-12-19 事故原样：全称 + AI 摘要里的跨境/结售汇/汇率 不能豁免降档", async () => {
  const r = scoreBranchRelevance({
    title: "欧洲央行年内三度加息至2.75%，上调通胀预测强化后续紧缩押注",
    summary: "欧洲央行年内三度加息至2.75%并上调通胀预测，欧元相关跨境客户可关注汇率波动与结售汇安排。",
    sourceId: "观察者网·金融",
    subcategory: "cn-finance",
  });
  assert.ok(isGlobalDowngraded(r.signals), `AI 摘要不得救回大湾区档｜${r.signals.join(" / ")}`);
  assert.ok(r.score <= 50, `降档后应 ≤50，实际 ${r.score}`);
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

test("超级央行周 / 日本央行 等周边词同样降档 等2项", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["超级央行周 / 日本央行 等周边词同样降档", async () => {
  for (const t of ["岁末“超级央行周”“鹰”声来袭", "日本央行维持利率不变"]) {
    const r = scoreBranchRelevance({ title: t });
    assert.ok(isGlobalDowngraded(r.signals), `应触发降档：${t}｜${r.signals.join(" / ")}`);
  }
}],
    ["反向守护：美联储主体 / 港股大湾区 仍不降档", async () => {
  for (const t of ["美联储宣布降息25个基点", "港股收评：恒指涨1.2%，科技股领涨"]) {
    const r = scoreBranchRelevance({ title: t });
    assert.ok(!isGlobalDowngraded(r.signals), `不应降档：${t}｜${r.signals.join(" / ")}`);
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
