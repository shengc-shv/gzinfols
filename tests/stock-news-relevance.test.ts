/**
 * P1④ 股市动态 美股/港股 二次业务相关性过滤 单元测试。
 * 验证：只留能挂钩客群/财富/私行/信贷/市场涨跌的条目；A股不过滤；纯地缘/海外个股噪声被砍。
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { stockNewsRelevant } from "../lib/pipeline/side-outputs/side-stock-news";
import type { StockNewsItem } from "../lib/contracts/report";

function mk(market: StockNewsItem["market"], title_cn: string, summary = ""): StockNewsItem {
  return {
    url: "https://example.com",
    title_cn,
    source: "x",
    source_type: "media",
    date: "",
    summary,
    importance: 2,
    rank: 0,
    tags: [],
    locale: market === "us" ? "overseas" : "national",
    market,
  };
}

test("A股恒不过滤（内地零售主战场） 等2项", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["A股恒不过滤（内地零售主战场）", async () => {
  assert.equal(stockNewsRelevant(mk("a-share", "贵州茅台分红方案出炉")), true);
  assert.equal(stockNewsRelevant(mk("a-share", "沪指震荡整理")), true);
}],
    ["港股/美股：挂钩业务线或市场涨跌 → 保留", async () => {
  assert.equal(stockNewsRelevant(mk("hk", "腾讯控股回购X亿股")), true); // 回购
  assert.equal(stockNewsRelevant(mk("hk", "恒指涨0.5% 终结连跌")), true); // 涨
  assert.equal(stockNewsRelevant(mk("hk", "美团业绩超预期 营收高增")), true); // 业绩
  assert.equal(stockNewsRelevant(mk("us", "英伟达财报营收创新高")), true); // 财报
  assert.equal(stockNewsRelevant(mk("us", "黄金突破历史新高 避险升温")), true); // 黄金
  assert.equal(stockNewsRelevant(mk("hk", "南向资金净买入港股通标的")), true); // 南向/港股通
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

test("美股/港股：纯地缘/海外个股噪声 → 丢弃（P1④ 用户示例） 等2项", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["美股/港股：纯地缘/海外个股噪声 → 丢弃（P1④ 用户示例）", async () => {
  assert.equal(stockNewsRelevant(mk("us", "Buffett 96岁股价平淡无奇")), false); // 无业务/市场关键词
  assert.equal(stockNewsRelevant(mk("us", "伊朗去美元化进程加速")), false); // 地缘、无汇率动作
  assert.equal(stockNewsRelevant(mk("us", "Trump 委内瑞拉石油协议达成")), false); // 地缘石油
}],
    ["D4 素材门禁：英文转译源 / 非中文稿 / A股「附股」→ 剔除（A股亦不豁免）", async () => {
  const src = (market: StockNewsItem["market"], source: string, title: string, summary = ""): StockNewsItem => ({
    ...mk(market, title, summary),
    source,
  });
  // Investing.com / CNBC 英文源黑名单
  assert.equal(
    stockNewsRelevant(src("us", "Investing.com News", "MillerKnoll Q2 FY27 slides: guidance cut sends stock tumbling 18%")),
    false,
  );
  assert.equal(
    stockNewsRelevant(src("us", "CNBC Investing", "Anthropic is set to join the Nasdaq-100. The shares should be in demand")),
    false,
  );
  // 非中文稿（标题拉丁词≥4 且几乎无中文）
  assert.equal(
    stockNewsRelevant(src("hk", "某源", "BoE rate pause, ECB hike open door to possible policy divergence from Fed")),
    false,
  );
  // A股「附股」题材清单稿
  assert.equal(
    stockNewsRelevant(src("a-share", "东方财富", "豆包世界模型“接棒”Astra！物理AI站上风口(附股)")),
    false,
  );
  // 正常中文 A股稿件仍不过滤
  assert.equal(stockNewsRelevant(src("a-share", "东方财富", "沪指震荡整理，银行板块走强")), true);
  // MATERIAL_GATE 关闭 → 退回旧行为（仅非黑名单，A股恒 true）
  assert.equal(
    stockNewsRelevant(src("a-share", "东方财富", "豆包世界模型“接棒”Astra！物理AI站上风口(附股)"), { materialGate: false }),
    true,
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
