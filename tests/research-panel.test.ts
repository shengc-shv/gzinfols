/**
 * 高客前瞻·研报参考区：纯函数单测（2026-10-19）。
 *
 * 只测确定性逻辑（去重/排序/截断），不碰网络 —— 爬虫的 R6/R7 过滤在采集层，
 * 由 typecheck + 实跑冒烟覆盖（`npx tsx -e` 直调爬虫）。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildResearchPanel, RESEARCH_PANEL_MAX } from "../lib/pipeline/side-outputs/side-research";
import type { ResearchPanelItem } from "../lib/contracts/research";
import { researchItemId, researchKeyOf } from "../lib/services/research/item-id";

const NOW = new Date("2026-10-19T07:00:00+08:00");

const item = (title: string, day: string, org = "中金公司"): ResearchPanelItem => ({
  title,
  url: `https://example.com/${encodeURIComponent(title)}`,
  org,
  publishedAt: day,
});

test("同标题（空白/标点差异）只保留一条 等2项", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["同标题（空白/标点差异）只保留一条", async () => {
  const panel = buildResearchPanel(
    [item("银行零售转型观察", "2026-10-19"), item("银行零售转型 观察！", "2026-10-18")],
    { scanned: 2, windowDays: 3, now: NOW },
  );
  assert.equal(panel.items.length, 1);
  assert.equal(panel.scanned, 2);
}],
    ["按发布日期降序排列", async () => {
  const panel = buildResearchPanel(
    [item("A篇", "2026-10-17"), item("B篇", "2026-10-19"), item("C篇", "2026-10-18")],
    { scanned: 3, windowDays: 3, now: NOW },
  );
  assert.deepEqual(panel.items.map((i) => i.publishedAt), ["2026-10-19", "2026-10-18", "2026-10-17"]);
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

test(`超过 ${RESEARCH_PANEL_MAX} 条时截断`, () => {
  const many = Array.from({ length: RESEARCH_PANEL_MAX + 3 }, (_, i) =>
    item(`研报第${i}篇`, "2026-10-19"),
  );
  const panel = buildResearchPanel(many, { scanned: many.length, windowDays: 3, now: NOW });
  assert.equal(panel.items.length, RESEARCH_PANEL_MAX);
  assert.equal(panel.scanned, many.length);
});

test("空输入产出空面板（渲染层据此整块不渲染） 等2项", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["空输入产出空面板（渲染层据此整块不渲染）", async () => {
  const panel = buildResearchPanel([], { scanned: 0, windowDays: 3, now: NOW });
  assert.equal(panel.items.length, 0);
  assert.equal(panel.windowDays, 3);
  assert.equal(panel.capturedAt, NOW.toISOString());
}],
    ["researchItemId：源站主键派生，跨构建稳定且唯一", async () => {
  // 东财 infoCode
  assert.equal(
    researchItemId("https://data.eastmoney.com/report/zw_industry.jshtml?infocode=AP202610191830674433"),
    "rs-AP202610191830674433",
  );
  // 新浪两种形态（query rptid / path rptid）
  assert.equal(
    researchItemId("https://stock.finance.sina.com.cn/stock/go.php/vReport_Show/kind/macro/rptid/845745816742/index.phtml"),
    "rs-845745816742",
  );
  // 无主键 → 回退散列，仍确定性（同 url 永远同 id）
  const noKey = researchItemId("https://example.com/report/abc");
  assert.ok(/^rs-[0-9a-z]+$/.test(noKey), `回退形态应为 rs-<base36>：${noKey}`);
  assert.equal(researchItemId("https://example.com/report/abc"), noKey, "同 url 必须同 id");
  assert.equal(researchKeyOf("https://example.com/report/abc"), "", "无主键返回空");
  // 东财 vs 新浪不会相撞（主键前缀不同源）
  assert.notEqual(
    researchItemId("https://data.eastmoney.com/report/zw_industry.jshtml?infocode=AP202610191830674433"),
    researchItemId("https://stock.finance.sina.com.cn/stock/go.php/vReport_Show/kind/macro/rptid/845745816742/index.phtml"),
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
