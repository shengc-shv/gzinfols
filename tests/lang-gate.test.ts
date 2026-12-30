/**
 * D4 素材门禁单测（口径卡 C8）。
 * 覆盖：CJK 占比 / 中英混排 / 繁体 / 数字开头标题 / 标题「每」/ 截断日期 / stock_news 噪音 /
 * validator R13~R15 与 materialGate 回退 / pipeline degrade 兜底（拍板 D=②）。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  cjkRatio,
  isNonChinese,
  isValidTitle,
  isTruncatedSummary,
  isStockNewsNoise,
  stockNoiseReason,
} from "../lib/services/enrich/lang-gate";
import { validateReport, type ValidationPool } from "../lib/services/enrich/validator";
import { degrade } from "../lib/services/enrich/pipeline";
import type { DailyReport, ReportItem } from "../lib/contracts/report";

const pool: ValidationPool = { get: () => ({ raw_text: "原文材料。" }) };

function mkItem(over: Partial<ReportItem> = {}): ReportItem {
  return {
    url: "https://example.com/a",
    title_cn: "广州房贷利率下调",
    source: "源",
    source_type: "media",
    date: "12/19",
    summary: "广州首套房贷利率下调，刚需客户月供压力减轻，可跟进按揭咨询。",
    importance: 2,
    rank: 1,
    tags: [],
    locale: "national",
    ...over,
  };
}

function reportWith(items: ReportItem[]): DailyReport {
  return {
    date: "2026-12-19",
    hero_line: "今日广州房贷利率下调，刚需客户月供压力减轻。",
    must_read: [],
    insights: [],
    sections: { gz_local: [], biz_insight: items, policy_market: [], tech: [], ipo: [] },
  };
}

test("cjkRatio：纯中文=1、纯英文=0、中英混排以中文为主 等2项", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["cjkRatio：纯中文=1、纯英文=0、中英混排以中文为主", async () => {
  assert.equal(cjkRatio("广州房贷利率下调"), 1);
  assert.equal(cjkRatio("SpaceX IPO update"), 0);
  const mixed = cjkRatio("SpaceX IPO 追踪：估值创新高，投资者关注");
  assert.ok(mixed > 0.5 && mixed < 0.8, `混排占比 ${mixed}`);
}],
    ["isNonChinese：英文稿判非中文；中英混排 / 繁体不误判", async () => {
  assert.equal(
    isNonChinese(
      "Where Are They Now? SpaceX And Anthropic Up As 2026 Winds Down, But Other IPO Newcomers Posted Mixed Results",
    ),
    true,
  );
  assert.equal(isNonChinese("MillerKnoll Q2 FY27 slides: guidance cut sends stock tumbling 18%"), true);
  // 中英混排（中文为主）不误判
  assert.equal(isNonChinese("SpaceX IPO 追踪：估值创新高，投资者关注后续发行窗口"), false);
  // 繁体仍属 CJK，不误判
  assert.equal(isNonChinese("廣東企業IPO輔導備案名單更新，多家深圳企業入列"), false);
  // 拉丁词不足 4 个不判非中文
  assert.equal(isNonChinese("Anthropic IPO"), false);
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

test("isValidTitle：单字「每」/纯符号/纯数字非法；正常中英文标题合法 等2项", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["isValidTitle：单字「每」/纯符号/纯数字非法；正常中英文标题合法", async () => {
  assert.equal(isValidTitle("每"), false);
  assert.equal(isValidTitle("——"), false);
  assert.equal(isValidTitle("12345"), false);
  assert.equal(isValidTitle("  "), false);
  assert.equal(isValidTitle("广州房贷利率下调"), true);
  // 数字开头合法
  assert.equal(isValidTitle("2026年广州楼市政策落地"), true);
  assert.equal(isValidTitle("AI 大模型驱动银行智能风控升级"), true);
}],
    ["isTruncatedSummary：空/过短/省略号/日期残尾判截断，完整摘要放行", async () => {
  assert.equal(isTruncatedSummary(""), true);
  assert.equal(isTruncatedSummary("太短"), true);
  assert.equal(
    isTruncatedSummary(
      "IPO辅导备案 | 辅导机构: 国联民生证券承销保荐有限公司 | 备案时间: 2024-01-08 | 状态: 辅导验收 | 报告: 辅导工作完成报告 | 披露: 2026-12-",
    ),
    true,
  );
  assert.equal(isTruncatedSummary("央行开展5000亿元买断式逆回购，护航年末流动性…"), true);
  assert.equal(isTruncatedSummary("央行开展5000亿元买断式逆回购，资金面平稳对理财与存款定价的含义值得关注。"), false);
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

test("stock_news 噪音：英文源黑名单 / 附股 / 非中文稿 等2项", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["stock_news 噪音：英文源黑名单 / 附股 / 非中文稿", async () => {
  assert.equal(stockNoiseReason({ source: "Investing.com News", title_cn: "MillerKnoll slides" }), "英文源黑名单");
  assert.equal(stockNoiseReason({ source: "CNBC Investing", title_cn: "Anthropic joins Nasdaq-100" }), "英文源黑名单");
  assert.equal(stockNoiseReason({ source: "东方财富", title_cn: "豆包世界模型“接棒”Astra！物理AI站上风口(附股)" }), "A股题材附股");
  assert.equal(
    stockNoiseReason({ source: "某源", title_cn: "Where Are They Now? SpaceX And Anthropic Up As 2026 Winds Down" }),
    "非中文稿",
  );
  assert.equal(isStockNewsNoise({ source: "东方财富", title_cn: "沪指震荡整理，银行板块走强" }), false);
  // 中英混排中文标题不算噪音
  assert.equal(isStockNewsNoise({ source: "某源", title_cn: "SpaceX IPO 追踪：估值创新高" }), false);
}],
    ["validator R13：无中文且拉丁词≥4 → D4 默认 block；MATERIAL_GATE 关退回 warn", async () => {
  const r = reportWith([mkItem({ title_cn: "The Quick Brown Fox Jump" })]);
  const gateOn = validateReport(r, pool);
  assert.ok(gateOn.some((i) => i.level === "block" && i.msg.includes("R13")));
  const gateOff = validateReport(r, pool, { materialGate: false });
  assert.ok(gateOff.some((i) => i.level === "warn" && i.msg.includes("R13")));
  assert.ok(!gateOff.some((i) => i.level === "block" && i.msg.includes("R13")));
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

test("validator R14/R15：标题「每」与截断摘要 → block；关素材门禁不产出 等2项", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["validator R14/R15：标题「每」与截断摘要 → block；关素材门禁不产出", async () => {
  const r = reportWith([
    mkItem({ url: "https://example.com/1", title_cn: "每", summary: "" }),
    mkItem({
      url: "https://example.com/2",
      title_cn: "深圳市道元工业股份有限公司 (辅导验收) [深圳证监局]",
      summary:
        "IPO辅导备案 | 辅导机构: 国联民生证券承销保荐有限公司 | 备案时间: 2024-01-08 | 状态: 辅导验收 | 披露: 2026-12-",
    }),
  ]);
  const on = validateReport(r, pool);
  assert.ok(on.some((i) => i.level === "block" && i.msg.includes("R14")));
  assert.ok(on.some((i) => i.level === "block" && i.msg.includes("R15")));
  const off = validateReport(r, pool, { materialGate: false });
  assert.ok(!off.some((i) => i.msg.includes("R14") || i.msg.includes("R15")));
}],
    ["degrade 兜底（拍板 D=②）：标题残缺丢条；截断摘要保留标题清空摘要", async () => {
  const r = reportWith([
    mkItem({
      url: "https://example.com/bad-title",
      title_cn: "每",
      summary: "",
    }),
    mkItem({
      url: "https://example.com/trunc",
      title_cn: "深圳市道元工业股份有限公司 (辅导验收) [深圳证监局]",
      summary: "IPO辅导备案 | 状态: 辅导验收 | 披露: 2026-12-",
    }),
  ]);
  const blockers = validateReport(r, pool).filter((i) => i.level === "block");
  const out = degrade(r, blockers, { materialGate: true });
  const items = out.sections.biz_insight;
  assert.equal(items.length, 1, "标题「每」的条目应被丢弃");
  assert.equal(items[0].url, "https://example.com/trunc", "截断摘要条目保留标题");
  assert.equal(items[0].title_cn.includes("道元工业"), true);
  assert.equal(items[0].summary, "", "截断摘要按拍板 D=② 清空");
  assert.equal(items[0].summaryCleared, true, "清空摘要留痕（供渲染/回检 K8 区分已处置）");
  assert.ok(
    !validateReport(out, pool).some((i) => i.msg.includes("R15")),
    "留痕后再次校验不重复记 R15（幂等）",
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
