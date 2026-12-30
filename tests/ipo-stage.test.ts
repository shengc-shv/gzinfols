/**
 * D5 IPO 状态分层单测（口径卡 C9）。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  applyIpoLayer,
  ipoImportanceOf,
  ipoStatusOf,
  normalizeIpoStatus,
} from "../lib/services/enrich/ipo-stage";
import { isAllowedTag } from "../lib/services/enrich/validator";
import { recalibrateImportance } from "../lib/services/assemble/importance";
import type { DailyReport, ReportItem } from "../lib/contracts/report";

function ipo(
  title_cn: string,
  summary: string,
  extra: Partial<ReportItem> = {},
): ReportItem {
  return {
    url: `https://eid.csrc.gov.cn/${encodeURIComponent(title_cn).slice(0, 16)}`,
    title_cn,
    source: "证监会辅导备案(官方csrcfd)",
    source_type: "official",
    date: "12/18",
    summary,
    importance: 2,
    rank: 1,
    tags: ["粤"],
    locale: "national",
    ...extra,
  };
}

test("normalizeIpoStatus：状态词表归一化 等2项", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["normalizeIpoStatus：状态词表归一化", async () => {
  assert.equal(normalizeIpoStatus("IPO注册生效"), "注册生效");
  assert.equal(normalizeIpoStatus("状态：上市委会议通过"), "过会");
  assert.equal(normalizeIpoStatus("IPO过会"), "过会");
  assert.equal(normalizeIpoStatus("提交注册"), "提交注册");
  assert.equal(normalizeIpoStatus("IPO问询中"), "问询中");
  assert.equal(normalizeIpoStatus("已问询"), "问询中");
  assert.equal(normalizeIpoStatus("IPO已受理"), "已受理");
  assert.equal(normalizeIpoStatus("辅导验收"), "辅导验收");
  assert.equal(normalizeIpoStatus("辅导工作完成"), "辅导工作完成");
  assert.equal(normalizeIpoStatus("辅导备案"), "辅导备案");
  assert.equal(normalizeIpoStatus("上市交易"), "上市");
  assert.equal(normalizeIpoStatus("拟创业板"), "其他");
}],
    ["ipoStatusOf：摘要「状态:」优先，标题括号/关键字次之", async () => {
  assert.equal(
    ipoStatusOf({
      title_cn: "龙行天下：IPO注册生效（拟主板）",
      summary: "注册地：广东东莞市｜状态：IPO注册生效｜更新：2026-12-15",
    }),
    "注册生效",
  );
  assert.equal(
    ipoStatusOf({ title_cn: "广东彩龙新材料股份有限公司 (辅导备案) [广东证监局]", summary: "IPO辅导备案 | 状态: 辅导备案" }),
    "辅导备案",
  );
  assert.equal(
    ipoStatusOf({ title_cn: "柳鑫股份：IPO过会（拟创业板）", summary: "状态：上市委会议通过｜更新：2026-12-18" }),
    "过会",
  );
  assert.equal(
    ipoStatusOf({ title_cn: "盛凌电子：IPO已受理（拟北交所）", summary: "状态：IPO已受理" }),
    "已受理",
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

test("ipoImportanceOf：3 档（注册生效/上市/过会）> 2 档（提交注册/问询/招股/申购）> 1 档（辅导/受理） 等2项", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["ipoImportanceOf：3 档（注册生效/上市/过会）> 2 档（提交注册/问询/招股/申购）> 1 档（辅导/受理）", async () => {
  assert.equal(ipoImportanceOf("注册生效"), 3);
  assert.equal(ipoImportanceOf("上市"), 3);
  assert.equal(ipoImportanceOf("过会"), 3);
  assert.equal(ipoImportanceOf("提交注册"), 2);
  assert.equal(ipoImportanceOf("问询中"), 2);
  assert.equal(ipoImportanceOf("招股"), 2);
  assert.equal(ipoImportanceOf("申购"), 2);
  assert.equal(ipoImportanceOf("辅导验收"), 1);
  assert.equal(ipoImportanceOf("辅导备案"), 1);
  assert.equal(ipoImportanceOf("已受理"), 1);
}],
    ["applyIpoLayer（12-18 形状）：imp=3 每日≤1、tags 状态:xx、按状态分层排序", async () => {
  const items: ReportItem[] = [
    ipo("广东彩龙新材料股份有限公司 (辅导备案) [广东证监局]", "IPO辅导备案 | 状态: 辅导备案"),
    ipo("云洲智能：IPO问询中（拟科创板）", "注册地：广东珠海市｜状态：IPO问询中"),
    ipo("华普微：IPO提交注册（拟创业板）", "注册地：广东｜状态：提交注册"),
    ipo("龙行天下：IPO注册生效（拟主板）", "注册地：广东东莞市｜状态：IPO注册生效"),
    ipo("盛凌电子：IPO已受理（拟北交所）", "注册地：广东省深圳市｜状态：IPO已受理"),
    ipo("柳鑫股份：IPO过会（拟创业板）", "注册地：广东｜状态：上市委会议通过"),
  ];
  const out = applyIpoLayer(items);
  // imp=3 每日 ≤1：注册生效优先于过会
  assert.equal(out.filter((i) => i.importance === 3).length, 1);
  assert.equal(out[0].title_cn.includes("龙行天下"), true, "imp=3 置顶且唯一");
  assert.equal(out[0].importance, 3);
  const levels = [...new Set(out.map((i) => i.importance))].sort((a, b) => b - a);
  assert.deepEqual(levels, [3, 2, 1], "至少 3 档（K9 分层）");
  // 状态标签
  assert.ok(out[0].tags.includes("状态:注册生效"));
  assert.ok(out.every((i) => (i.tags ?? []).some((t) => t.startsWith("状态:"))));
  assert.ok(out.every((i) => (i.tags ?? []).every(isAllowedTag)), "状态: 标签必须通过 R10 词表白名单");
  assert.ok(out[0].tags.includes("粤"), "既有「粤」标保留");
  // 排序按 importance 分层
  const impSeq = out.map((i) => i.importance);
  assert.deepEqual([...impSeq].sort((a, b) => b - a), impSeq, "importance 降序分层");
  // rank 连续 1..n
  assert.deepEqual(out.map((i) => i.rank), out.map((_, i) => i + 1));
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

test("applyIpoLayer：两条注册生效 → 仅一条 imp=3；幂等 等2项", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["applyIpoLayer：两条注册生效 → 仅一条 imp=3；幂等", async () => {
  const items: ReportItem[] = [
    ipo("科金明：IPO注册生效（拟北交所）", "状态：IPO注册生效", { date: "12/11" }),
    ipo("龙行天下：IPO注册生效（拟主板）", "状态：IPO注册生效", { date: "12/15" }),
  ];
  const once = applyIpoLayer(items);
  assert.equal(once.filter((i) => i.importance === 3).length, 1);
  assert.equal(once[0].title_cn.includes("龙行天下"), true, "同为注册生效取日期更新者");
  assert.equal(once[1].importance, 2);
  const twice = applyIpoLayer(once);
  assert.deepEqual(
    twice.map((i) => [i.title_cn, i.importance, i.tags, i.rank]),
    once.map((i) => [i.title_cn, i.importance, i.tags, i.rank]),
    "重复应用结果必须一致",
  );
}],
    ["recalibrateImportance 不重标已分层的 IPO 板块（保留状态分层）", async () => {
  const items = applyIpoLayer([
    ipo("龙行天下：IPO注册生效（拟主板）", "状态：IPO注册生效"),
    ipo("云洲智能：IPO问询中（拟科创板）", "状态：IPO问询中"),
    ipo("广东彩龙新材料股份有限公司 (辅导备案) [广东证监局]", "状态: 辅导备案"),
  ]);
  const r: DailyReport = {
    date: "2026-12-18",
    must_read: [],
    insights: [],
    sections: { gz_local: [], biz_insight: [], policy_market: [], tech: [], ipo: items },
  };
  const out = recalibrateImportance(r);
  assert.deepEqual(out.sections.ipo.map((i) => i.importance), items.map((i) => i.importance));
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

test("夹具 4 期 IPO：applyIpoLayer 后每天至少 2 档且仅 1 条 imp=3", () => {
  for (const d of ["2026-12-16", "2026-12-17", "2026-12-18", "2026-12-19"]) {
    const f = JSON.parse(
      fs.readFileSync(path.resolve("fixtures/judge-replay", `${d}.json`), "utf8"),
    ) as { sections: { ipo?: ReportItem[] } };
    const out = applyIpoLayer(f.sections.ipo ?? []);
    const levels = [...new Set(out.map((i) => i.importance))];
    assert.ok(levels.length >= 2, `${d} IPO 应至少 2 档，实际 ${levels.join(",")}`);
    assert.equal(out.filter((i) => i.importance === 3).length, 1, `${d} 每日 imp=3 上限 1 条`);
    assert.ok(out.every((i) => (i.tags ?? []).some((t) => t.startsWith("状态:"))));
  }
});
