import { test } from "node:test";
import assert from "node:assert/strict";
import { isSameDigestTopic, strongTopicAnchors } from "../lib/services/select/filters/digest-dedup";

// —— 2026-12-22 sc：推送导读同题去重（全局 isSameTopic 漏判 LPR 这类措辞差异大的）——
test("导读同题判定：LPR 焦点 vs 值得一扫、罚单置顶 vs 焦点都判同；不同主题不误并", () => {
  // 12-22 真实案例
  const lprFocus = "LPR连续19个月保持不变";
  const lprGlance = "LPR年内未调整！专家：宽货币延续 结构性工具接力降成本";
  assert.ok(isSameDigestTopic(lprFocus, lprGlance), "LPR 两条不同措辞 → 判同，只留一处");
  assert.ok(strongTopicAnchors(lprFocus).has("LPR"));

  const penaltyTop = "银行业罚单3418张，绩效考评成新靶点";
  const penaltyFocus = "银行业罚单超20亿、绩效考评成靶点";
  assert.ok(isSameDigestTopic(penaltyTop, penaltyFocus), "罚单置顶与焦点 → 判同");

  // 不同主题不误并
  assert.equal(isSameDigestTopic("8家头部寿险拟下调银保保证利率", "广州2宗涉宅用地底价成交"), false);
  assert.equal(isSameDigestTopic("LPR连续19个月保持不变", "交通银行广东省分行为战略性产业赋能"), false);
  assert.equal(isSameDigestTopic("", lprFocus), false, "空标题不判同");
  assert.equal(isSameDigestTopic(lprFocus, lprFocus), true, "同标题判同");
});
