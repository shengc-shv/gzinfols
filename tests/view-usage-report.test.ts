/** 视角埋点聚合单测（2026-12-01）：issue → 按天统计 → usage.html。 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { aggregateUsage, renderUsageHtml, type UsageIssue } from "../scripts/view-usage-report";

function issue(title: string, sid: string, events: unknown[]): UsageIssue {
  return { title, body: JSON.stringify({ date: title.match(/\d{4}-\d{2}-\d{2}/)?.[0], sid, events }) };
}

const EV = {
  firstD: { t: "view", v: "decision", k: "first" },
  firstC: { t: "view", v: "classic", k: "first" },
  swD: { t: "view", v: "decision", k: "switch" },
  swC: { t: "view", v: "classic", k: "switch" },
  sec: (s: string) => ({ t: "section", s, v: "decision" }),
};

test("① 首屏视角按会话计数，同一 sid 重复冲刷只算一次", () => {
  const days = aggregateUsage([
    issue("[view-usage] 2026-12-01 u1", "u1", [EV.firstD, EV.sec("dv-opportunity")]),
    // 同一会话的第二次冲刷（离页 + 8s 定时各发一次）→ 去重
    issue("[view-usage] 2026-12-01 u1", "u1", [EV.firstD, EV.sec("dv-opportunity")]),
    issue("[view-usage] 2026-12-01 u2", "u2", [EV.firstC]),
  ]);
  assert.equal(days.length, 1);
  assert.equal(days[0].sessions, 2, "两个会话，重复冲刷不重复计");
  assert.equal(days[0].firstDecision, 1);
  assert.equal(days[0].firstClassic, 1);
  assert.equal(days[0].sections["dv-opportunity"], 1, "板块浏览同样去重");
});

test("② 切换方向分开统计，板块浏览按「会话×板块」去重累计", () => {
  const days = aggregateUsage([
    issue("[view-usage] 2026-12-02 u3", "u3", [
      EV.firstC, EV.swD, EV.swC, EV.sec("dv-stock"), EV.sec("dv-key"), EV.sec("dv-stock"),
    ]),
  ]);
  assert.equal(days[0].firstClassic, 1);
  assert.equal(days[0].switchToDecision, 1);
  assert.equal(days[0].switchToClassic, 1);
  assert.equal(days[0].sections["dv-stock"], 1, "同一会话同板块只算一次浏览");
  assert.equal(days[0].sections["dv-key"], 1);
});

test("③ 非埋点 issue / 坏 JSON / 无日期 → 全部跳过", () => {
  const days = aggregateUsage([
    { title: "普通 issue", body: "{}" },
    { title: "[view-usage] 2026-12-03", body: "{坏JSON" },
    { title: "[view-usage] 无日期", body: JSON.stringify({ sid: "x", events: [EV.firstD] }) },
  ]);
  assert.equal(days.length, 0);
});

test("④ 按天升序，HTML 含总览卡片与日期行", () => {
  const days = aggregateUsage([
    issue("[view-usage] 2026-12-03 u5", "u5", [EV.firstD]),
    issue("[view-usage] 2026-12-01 u4", "u4", [EV.firstC]),
  ]);
  assert.deepEqual(days.map((d) => d.date), ["2026-12-01", "2026-12-03"]);
  const html = renderUsageHtml(days);
  assert.match(html, /视角使用统计/);
  assert.match(html, /首屏选新版/);
  assert.match(html, /2026-12-03/);
  assert.ok(html.indexOf("2026-12-03") < html.indexOf("2026-12-01"), "新日期排前面");
});

test("⑤ HTML 转义：板块 id 中的尖括号不得注入", () => {
  const days = aggregateUsage([issue("[view-usage] 2026-12-01 u6", "u6", [EV.firstD, EV.sec("<script>")])]);
  const html = renderUsageHtml(days);
  assert.ok(!html.includes("<script>"), "不得出现原始 script 标签");
  assert.ok(html.includes("&lt;script&gt;"), "尖括号被转义");
});
