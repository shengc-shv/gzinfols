/**
 * D2 · 终稿 sections 簇聚类（同事件 ∪ 同主题）守护。
 *
 * 锚点 = 四期金标夹具（fixtures/judge-replay/2026-12-{16..19}.json），
 * 口径见 docs/judge-criteria-change-log.md C4。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { clusterSections, clusterIdOfUrl, themeOfItem } from "../lib/services/assemble/cluster";
import type { DailyReport, ReportItem } from "../lib/contracts/report";

function loadDay(day: string): { sections: DailyReport["sections"] } {
  const p = path.join(process.cwd(), "fixtures", "judge-replay", `${day}.json`);
  return JSON.parse(fs.readFileSync(p, "utf8"));
}

function allUrls(sections: DailyReport["sections"]): string[] {
  return Object.values(sections as unknown as Record<string, ReportItem[]>).flatMap((arr) => (arr ?? []).map((x) => x.url));
}

test("12-16：理财 4 条 + 银保并成 1 簇（n=5，簇分 15 最大）且代表为 imp=3 主稿 等2项", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["12-16：理财 4 条 + 银保并成 1 簇（n=5，簇分 15 最大）且代表为 imp=3 主稿", async () => {
  const { sections } = loadDay("2026-12-16");
  const cs = clusterSections({ sections });
  const top = cs[0];
  assert.equal(top.id, "c1");
  assert.equal(top.theme, "wealth");
  assert.equal(top.count, 5);
  assert.equal(top.maxImp, 3);
  assert.equal(top.score, 15);
  assert.match(top.rep.title_cn, /11月理财规模回撤/);
  assert.deepEqual(top.tabs, ["biz_insight"]);
}],
    ["12-17：财富簇 n≥5（10Y国债/QDII/黄金/存款/债市）；跨境只并外债额度+横琴，美联储不并", async () => {
  const { sections } = loadDay("2026-12-17");
  const cs = clusterSections({ sections });
  const wealth = cs.find((c) => c.theme === "wealth");
  assert.ok(wealth, "缺财富簇");
  assert.ok(wealth.count >= 5);
  for (const kw of ["10年期国债", "QDII", "黄金", "居民存款"]) {
    assert.ok(
      wealth.members.some((m) => (m.title_cn || "").includes(kw)),
      `财富簇缺 ${kw}`,
    );
  }
  const cross = cs.find((c) => c.theme === "crossborder");
  assert.ok(cross);
  assert.equal(cross.count, 2);
  assert.ok(cross.members.some((m) => /外债额度/.test(m.title_cn)));
  assert.ok(cross.members.some((m) => /横琴/.test(m.title_cn)));
  assert.ok(!cross.members.some((m) => /美联储/.test(m.title_cn)), "美联储稿不得并入跨境簇（海外利率主题）");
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

test("12-18：养老金簇 n=3 最大（imp=3 代表）；楼市簇 n=2（房企发债+新模式） 等2项", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["12-18：养老金簇 n=3 最大（imp=3 代表）；楼市簇 n=2（房企发债+新模式）", async () => {
  const { sections } = loadDay("2026-12-18");
  const cs = clusterSections({ sections });
  assert.equal(cs[0].theme, "pension");
  assert.equal(cs[0].count, 3);
  assert.equal(cs[0].maxImp, 3);
  assert.match(cs[0].rep.title_cn, /个人养老金年度缴存/);
  const property = cs.find((c) => c.theme === "property");
  assert.ok(property);
  assert.equal(property.count, 2);
  assert.ok(property.members.some((m) => /房企发债/.test(m.title_cn)));
  assert.ok(property.members.some((m) => /房地产新模式/.test(m.title_cn)));
}],
    ["12-19：合规簇 n=4（imp=3）与理财簇 n=5；本地簇覆盖省金融会议/小微培训/越秀拿地", async () => {
  const { sections } = loadDay("2026-12-19");
  const cs = clusterSections({ sections });
  assert.equal(cs[0].theme, "compliance");
  assert.equal(cs[0].count, 4);
  assert.equal(cs[0].maxImp, 3);
  const wealth = cs.find((c) => c.theme === "wealth");
  assert.ok(wealth);
  assert.equal(wealth.count, 5);
  const local = cs.find((c) => c.theme === "local");
  assert.ok(local);
  for (const kw of ["广东省金融系统工作会议", "小微企业融资协调", "越秀地产"]) {
    assert.ok(local.members.some((m) => (m.title_cn || "").includes(kw)), `本地簇缺 ${kw}`);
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

test("IPO 不走主题并簇（各公司独立），URL 全覆盖、簇按分降序、结果确定性 等2项", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["IPO 不走主题并簇（各公司独立），URL 全覆盖、簇按分降序、结果确定性", async () => {
  for (const day of ["2026-12-16", "2026-12-17", "2026-12-18", "2026-12-19"]) {
    const { sections } = loadDay(day);
    const cs = clusterSections({ sections });
    const ipoClusters = cs.filter((c) => c.tabs.length === 1 && c.tabs[0] === "ipo");
    // 四期 IPO 条目均为不同公司/不同事件 → 全部单条簇
    assert.ok(ipoClusters.every((c) => c.count === 1), `${day}: IPO 不应按主题并簇`);
    // 全覆盖、无重复归簇
    const all = new Set(cs.flatMap((c) => c.members.map((m) => `${m.tab}|${m.url}|${m.order}`)));
    assert.equal(all.size, allUrls(sections).length, `${day}: 簇成员未全覆盖`);
    // 降序 + 确定性
    for (let i = 1; i < cs.length; i++) assert.ok(cs[i - 1].score >= cs[i].score);
    const again = clusterSections({ sections });
    assert.deepEqual(again.map((c) => c.id), cs.map((c) => c.id));
    assert.deepEqual(again.flatMap((c) => c.urls), cs.flatMap((c) => c.urls));
  }
}],
    ["themeOfItem 边界：IPO 不归主题；无标题不归；标题命中首个规则", async () => {
  assert.equal(themeOfItem({ title_cn: "个人养老金年度缴存，倒计时！", tab: "biz_insight" }), "pension");
  assert.equal(themeOfItem({ title_cn: "个人养老金年度缴存，倒计时！", tab: "ipo" }), undefined);
  assert.equal(themeOfItem({ title_cn: "", title_orig: "Some IPO news", tab: "biz_insight" }), undefined);
  // 理财标题里也含「基金」等词，但 wealth 先于 consume 命中（首条规则）
  assert.equal(themeOfItem({ title_cn: "债基半个月收复失地，98%产品净值正增长", tab: "biz_insight" }), "wealth");
  // 空 sections
  assert.deepEqual(clusterSections({ sections: {} as DailyReport["sections"] }), []);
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

test("clusterIdOfUrl：按 URL 定位簇 id", () => {
  const { sections } = loadDay("2026-12-16");
  const cs = clusterSections({ sections });
  const u = cs[0].urls[0];
  assert.equal(clusterIdOfUrl(cs, u), "c1");
  assert.equal(clusterIdOfUrl(cs, "https://not-in-report.example/x"), undefined);
});
