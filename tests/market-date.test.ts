/**
 * A 方案：行情稿交易日归属识别 + 降权（2026-12-09 sc 授权）。
 *
 * 事故复盘：12-09 报告同时出现「美股收跌」(12-08 稿，讲 12-07 收盘) 与
 * 「三大指数收涨」(12-09 稿，讲 12-08 收盘)，方向相反。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  detectMarketDate,
  marketDatePenalty,
  publishDateFromUrl,
  stalenessPenalty,
} from "../lib/services/select/filters/market-date";

const REPORT = "2026-12-09";
const EXPECTED = "2026-12-08"; // 报告日早上该播的美东交易日

const OLD_TITLE = "全球市场：美股收跌费城半导体指数跌近4%特斯拉跌逾10%、英伟达跌超5%";
const NEW_TITLE = "全球市场：美股三大指数收涨网络安全板块集体走强SpaceX涨超5%";
const OLD_URL = "https://finance.eastmoney.com/a/202612083949339756.html";
const NEW_URL = "https://finance.eastmoney.com/a/202612093950472876.html";

test("行情稿识别：两条真实稿都判为行情稿，但标题无交易日 → basis=none", () => {
  for (const t of [OLD_TITLE, NEW_TITLE]) {
    const s = detectMarketDate(t, "", REPORT);
    assert.equal(s.isMarket, true, `${t.slice(0, 10)} 应识别为行情稿`);
    assert.equal(s.basis, "none", "标题无明确日期 → none");
    assert.equal(s.marketDate, undefined);
  }
});

test("非行情稿不参与降权（政策/广州本地/IPO）", () => {
  for (const t of [
    "政治局会议八处表述定调明年经济",
    "广州住房公积金新政落地",
    "某科技公司在审IPO获受理",
  ]) {
    const s = detectMarketDate(t, "", REPORT);
    assert.equal(s.isMarket, false, `${t} 不应判为行情稿`);
    assert.equal(marketDatePenalty(s, EXPECTED), 0);
  }
});

test("标题明确交易日：月日按报告日补年份，完整年月日直接识别", () => {
  const md = detectMarketDate("12月8日美股收跌，纳指跌2%", "", REPORT);
  assert.equal(md.marketDate, "2026-12-08");
  assert.equal(md.basis, "title-md");

  const ymd = detectMarketDate("2026年12月7日美股三大指数收涨", "", REPORT);
  assert.equal(ymd.marketDate, "2026-12-07");
  assert.equal(ymd.basis, "title-ymd");
});

test("日期必须紧邻行情词：无关日期（发布会等）不得误当交易日", () => {
  // 「12月8日广州发布理财新规，美股收跌」—— 12-08 是发布会日期，不是行情归属日
  const noise = detectMarketDate("12月8日广州发布理财新规，美股收跌", "", REPORT);
  assert.equal(noise.marketDate, undefined, "逗号后的市场词不得把前面的无关日期认证为交易日");

  // 空格允许（「12月8日 美股收跌」）
  const spaced = detectMarketDate("12月8日 美股收跌，纳指跌2%", "", REPORT);
  assert.equal(spaced.marketDate, "2026-12-08");

  // 完整年月日同样规则
  const ymdNoise = detectMarketDate("2026年12月8日新品发布会，纳指走强", "", REPORT);
  assert.equal(ymdNoise.marketDate, undefined);
});

test("相对日词：昨夜/隔夜 → 报告日前一日；今晨 → 报告日", () => {
  assert.equal(detectMarketDate("昨夜美股三大指数收涨", "", REPORT).marketDate, "2026-12-08");
  assert.equal(detectMarketDate("隔夜美股收跌", "", REPORT).marketDate, "2026-12-08");
  assert.equal(detectMarketDate("今晨美股收盘走强", "", REPORT).marketDate, REPORT);
});

test("URL 发布日期解析 + 时效降权：旧稿降、新稿不降", () => {
  assert.equal(publishDateFromUrl(OLD_URL), "2026-12-08");
  assert.equal(publishDateFromUrl(NEW_URL), "2026-12-09");
  assert.equal(stalenessPenalty("2026-12-08", REPORT), 8);
  assert.equal(stalenessPenalty(REPORT, REPORT), 0, "当日最新稿不降权（0 是合法值）");
});

test("识别失败且无 URL 日期 → 固定降权 12（保守口径）", () => {
  const s = detectMarketDate("美股三大指数集体收涨", "", REPORT);
  assert.equal(s.isMarket, true);
  assert.equal(s.marketDate, undefined);
  assert.equal(marketDatePenalty(s, EXPECTED), 12);
});

test("事故回放：旧稿降权 8，新稿 0 —— 新稿排序胜出", () => {
  const penaltyOf = (title: string, url: string): number => {
    const s = detectMarketDate(title, "", REPORT);
    const pub = publishDateFromUrl(url);
    return s.marketDate
      ? marketDatePenalty(s, EXPECTED)
      : s.isMarket
        ? (pub ? stalenessPenalty(pub, REPORT) : 12)
        : 0;
  };
  assert.equal(penaltyOf(OLD_TITLE, OLD_URL), 8);
  assert.equal(penaltyOf(NEW_TITLE, NEW_URL), 0);
  assert.ok(penaltyOf(OLD_TITLE, OLD_URL) > penaltyOf(NEW_TITLE, NEW_URL));
});
