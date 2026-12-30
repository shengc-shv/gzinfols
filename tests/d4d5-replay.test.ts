/**
 * D4/D5 夹具回放集成测试（锁定 `scripts/d4d5-replay.ts` 的确定性结果）：
 *  - D4：sections 6 条残缺 → 0（英文稿丢 1、标题「每」丢 1、截断摘要 3 条保留标题清空摘要并留痕）；
 *  - D4：stock_news 7/30 → 0/23；跨日重复非 IPO 仅 12-17 3 条续报标（IPO 每日只标不删）；
 *  - D5：IPO 4/4 天 3 档（每日 imp3=1、tags 状态 100%）；tech 空态 md 4/4 显式展示；
 *  - D5：洞察矛盾仅 12-18「银行板块集体回调」1/23，不丢条。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { replayD4D5 } from "../scripts/d4d5-replay";

const data = replayD4D5();
const day = (date: string) => {
  const d = data.replays.find((x) => x.date === date);
  assert.ok(d, `缺少 ${date}`);
  return d;
};

test("D4 素材门禁：sections 6→0、stock_news 7/30→0/23、误杀清单可逐条核对 等2项", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["D4 素材门禁：sections 6→0、stock_news 7/30→0/23、误杀清单可逐条核对", async () => {
  const b = data.beforeSummary.kpi;
  const a = data.afterSummary.kpi;
  assert.equal(b.k8.sectionIssueCount, 6, "D0 冠军基线 sections 残缺 6 条不变");
  assert.equal(b.k8.stockNoise, 7);
  assert.equal(b.k8.stockTotal, 30);
  assert.equal(a.k8.sectionIssueCount, 0, "D4 后 sections 残缺 0");
  assert.equal(a.k8.stockNoise, 0, "stock_news 噪音 0");
  assert.equal(a.k8.stockTotal, 23, "30 条滤除 7 条噪音");
  assert.deepEqual(
    data.replays.map((r) => r.stockBlocked.length),
    [0, 1, 4, 2],
  );
  const actions = data.replays.flatMap((r) => r.materialActions);
  assert.equal(actions.length, 5, "丢 2 条 + 清摘要 3 条");
  assert.equal(actions.filter((x) => x.action === "drop-r13").length, 1);
  assert.equal(actions.filter((x) => x.action === "drop-r14").length, 1);
  assert.equal(actions.filter((x) => x.action === "clear-summary-r15").length, 3);
  assert.match(actions.find((x) => x.action === "drop-r14")!.title, /^每$/);
  assert.match(day("2026-12-16").materialActions[0].title, /Where Are They Now\?/);
  assert.deepEqual(
    data.replays.map((r) => r.countsAfterD4.ipo),
    [9, 13, 11, 16],
  );
  // 逐日 K8 明细清零
  assert.ok(data.afterSummary.perDay.every((d) => d.k8.sectionIssues.length === 0 && d.k8.stockNoise === 0));
}],
    ["D4 跨日重复门禁（mark）：非 IPO 仅 12-17 3 条续报标；IPO 保留只标", async () => {
  const nonIpoByDay = data.replays.map((r) =>
    r.crossMatches.filter((m) => m.section !== "ipo").map((m) => m.title),
  );
  assert.deepEqual(nonIpoByDay.map((x) => x.length), [0, 3, 0, 0]);
  assert.match(nonIpoByDay[1][0], /贵州农信/);
  assert.match(nonIpoByDay[1][1], /房企化债/);
  assert.match(nonIpoByDay[1][2], /习近平/);
  assert.ok(
    data.replays.every((r) =>
      r.crossMatches.filter((m) => m.section === "ipo").every((m) => m.action === "mark" && m.by === "url"),
    ),
    "IPO 跨日命中恒 mark 不 drop",
  );
  assert.deepEqual(
    data.replays.map((r) => r.crossMatches.filter((m) => m.section === "ipo").length),
    [0, 8, 11, 12],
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

test("D5 IPO 状态分层：4/4 天三档、每日 imp3=1、tags 状态全覆盖 等2项", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["D5 IPO 状态分层：4/4 天三档、每日 imp3=1、tags 状态全覆盖", async () => {
  const b = data.beforeSummary.kpi;
  const a = data.afterSummary.kpi;
  assert.equal(b.k9.ipoLayeredDays, 0);
  assert.equal(a.k9.ipoLayeredDays, 4);
  for (const r of data.replays) {
    assert.deepEqual(r.ipoBeforeLevels, [2], "D0 全 imp=2");
    assert.deepEqual(r.ipoAfterLevels, [1, 2, 3], "D5 三档分层");
    assert.equal(r.ipoImp3Count, 1, "每日 imp=3 ≤1");
    assert.equal(r.ipoTagged, r.countsAfterD4.ipo, "每条带 状态:xx 标签");
  }
  const d19 = day("2026-12-19");
  assert.equal(d19.ipoStatusDist["过会"], 1);
  assert.equal(d19.ipoStatusDist["已受理"], 1);
  assert.equal(day("2026-12-18").ipoStatusDist["注册生效"], 1);
}],
    ["D5 tech 空态与洞察一致性：md 4/4 显式空态；矛盾仅 12-18 1 条不丢条", async () => {
  assert.ok(data.replays.every((r) => r.techMdEmptyState), "4 日 md 均显式输出科技前沿空态");
  assert.ok(data.replays.every((r) => !r.techMdWithoutEmptyState), "TECH_EMPTY=0 回退时不输出空态");
  assert.equal(data.afterSummary.kpi.k9.techEmptyDays, 4);
  assert.deepEqual(
    data.replays.map((r) => r.insight.contradicted),
    [0, 0, 1, 0],
  );
  assert.equal(
    data.replays.reduce((s, r) => s + r.insight.total, 0),
    23,
    "23 条洞察不因矛盾检查丢条",
  );
  const hit = data.replays.flatMap((r) => r.insight.items.map((it) => `${r.date}:${it.topic}`));
  assert.deepEqual(hit, ["2026-12-18:银行板块集体回调"]);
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
