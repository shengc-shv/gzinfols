/**
 * 站点专用解析器（gzinfo per-source provider 移植，2026-09-13）。
 *
 * 核心价值：从 URL 路径 / 页面 `<span>` 提取**真实发布时间**——
 * 通用 cheerio 抓取只认 `<time datetime>`，取不到即被红线#1 丢弃，
 * 这正是 4 个 enabled scrape 源此前产出≈0 的根因。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  parseCctvFinance,
  parseGovCnPolicy,
  parsePbcNews,
  parseNfraPolicy,
  parseNdrcNotice,
  parseCsTop,
  parseYicai,
  parseSinaMoney,
  parse21jingji,
  SITE_PLANS,
} from "../lib/services/collect/site-parsers";
import type { SourceDef } from "../lib/contracts/source";

const src = (id: string): SourceDef =>
  ({ id, name: id, type: "scrape", url: `https://${id}`, category: "finance", tier: "T1" }) as SourceDef;

test("cctv-finance：URL 日期提取 + 视频专题/导航排除 等3项", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["cctv-finance：URL 日期提取 + 视频专题/导航排除", async () => {
  const html = [
    '<a href="https://finance.cctv.com/2026/09/12/ARTIabc.shtml">央行开展3000亿MLF操作</a>',
    '<a href="https://finance.cctv.com/2026/09/12/VIDE1234.shtml">视频专题</a>', // 视频排除
    '<a href="https://finance.cctv.com/2026/09/12/index.shtml">首页</a>', // 导航排除
    '<a href="https://finance.cctv.com/2026/09/12/ARTIabc.shtml">重复条目</a>', // 去重
  ].join("");
  const out = parseCctvFinance(html, src("cctv-finance"));
  assert.equal(out.length, 1);
  assert.equal(out[0].title, "央行开展3000亿MLF操作");
  assert.ok(out[0].publishedAt, "应从 URL 提取发布时间");
  assert.equal(new Date(out[0].publishedAt!).toISOString().slice(0, 10), "2026-09-12");
}],
    ["govcn-policy：li+a+span 三段匹配，日期来自页面标注", async () => {
  const html = [
    "<li> <a href=\"/zhengce/content/202608/content_7078320.htm\"> 关于金融支持实体经济的若干举措 </a> <span>2026-09-11</span>",
    "<li> <a href=\"/other/page.htm\"> 非政策文件页 </a> <span>2026-09-11</span>", // content_ 不匹配 → 排除
  ].join("");
  const out = parseGovCnPolicy(html, src("govcn-policy"));
  assert.equal(out.length, 1);
  assert.ok(out[0].url.startsWith("https://www.gov.cn/"), "相对链接应补全为绝对地址");
  assert.ok(out[0].excerpt!.includes("国务院政策"));
  assert.equal(new Date(out[0].publishedAt!).toISOString().slice(0, 10), "2026-09-11");
}],
    ["sina-money：财富关键词过滤 + URL 日期兜底", async () => {
  const html = [
    '<a href="/money/2026-09-12/doc-finance.shtml">银行理财收益率企稳回升</a>', // 命中「理财」
    '<a href="/money/2026-09-12/doc-x.shtml">某明星出席活动引关注热议</a>', // 无财富词 → 排除
    '<a href="javascript:void(0)">短标题</a>', // javascript 排除
  ].join("");
  const out = parseSinaMoney(html, src("sina-money"));
  assert.equal(out.length, 1);
  assert.ok(out[0].excerpt!.includes("财富管理"));
  assert.ok(out[0].url.startsWith("https://finance.sina.com.cn/"), "相对链接应补全");
  assert.equal(new Date(out[0].publishedAt!).toISOString().slice(0, 10), "2026-09-12");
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

test("21jingji：title 属性匹配 + 信贷关键词 + 双频道名 等3项", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["21jingji：title 属性匹配 + 信贷关键词 + 双频道名", async () => {
  const financeHtml =
    '<a href="https://www.21jingji.com/article/202609/20260912.html" title="LPR连续三月按兵不动 房贷利率维持低位">占位</a>';
  const ghmHtml =
    '<a href="/article/202609/20260911.html" title="大湾区消费贷贴息扩围 银行加码普惠金融">占位</a>';
  const a = parse21jingji(financeHtml, "金融", src("21jingji-finance"));
  const b = parse21jingji(ghmHtml, "粤港澳", src("21jingji-finance"));
  assert.equal(a.length, 1);
  assert.ok(a[0].excerpt!.includes("21财经·金融"));
  assert.equal(b.length, 1);
  assert.ok(b[0].excerpt!.includes("21财经·粤港澳"));
  assert.ok(b[0].url.startsWith("https://www.21jingji.com/"), "相对链接应补全");
}],
    ["21jingji：理财稿可过采集期过滤，湾区泛资讯稿不得混入", async () => {
  const wealthHtml =
    '<a href="/article/20261206/20261206a.html" title="新规下月施行 借助信托调节理财收益空间收窄">占位</a>';
  const ghmNoiseHtml =
    '<a href="/article/20261206/20261206b.html" title="70款渝农优品直通大湾区 渝粤携手擦亮金名片">占位</a>';
  const crossBorderHtml =
    '<a href="/article/20261206/20261206c.html" title="跨境理财通投资者突破十九万人">占位</a>';

  assert.equal(parse21jingji(wealthHtml, "金融", src("21jingji-finance")).length, 1);
  // 「湾区」不在过滤词表：大湾区泛资讯（展销/天气/赛事）不得进池
  assert.equal(parse21jingji(ghmNoiseHtml, "粤港澳", src("21jingji-finance")).length, 0);
  // 长词组虽不在词表，但「理财」已覆盖，跨境理财通稿同样能过
  assert.equal(parse21jingji(crossBorderHtml, "金融", src("21jingji-finance")).length, 1);
}],
    ["SITE_PLANS：全部 enabled scrape 源都有专用计划", async () => {
  for (const id of [
    "cctv-finance", "govcn-policy", "pbc-news", "yicai-news", "sina-money", "21jingji-finance",
    "nfra-policy", "ndrc-tzgg", "cs-top",
  ]) {
    assert.ok(SITE_PLANS[id], `${id} 缺少专用抓取计划`);
  }
  assert.equal(SITE_PLANS["21jingji-finance"].urls.length, 2, "21jingji 应含金融+粤港澳双频道");
  assert.equal(SITE_PLANS["pbc-news"].urls.length, 2, "pbc-news 应含新闻发布+条法司双栏目");
  // 计划必须带浏览器头（这些源有 UA 校验）
  assert.ok(SITE_PLANS["cctv-finance"].headers["User-Agent"].includes("Mozilla"));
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

// —— 2026-12-14 新增央行新闻源（pbc-news）——
test("pbc-news（2 项合并）", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["pbc-news：从 URL 内嵌日期取真实发布时间（R6），页面 span 只作旁证", async () => {
  const html = [
    '<a href="/goutongjiaoliu/113456/113469/2026121415432414320/index.html" onclick="void(0)" target="_blank" title="2026年11月金融统计数据报告" istitle="true">2026年11月金融统计数据报告</a></font><span class="hui12">2026-12-14</span>',
    '<a href="/goutongjiaoliu/113456/113469/2026112715482536082/index.html" onclick="void(0)" target="_blank" title="中国人民银行有关部门负责人就《大额存单管理办法》答记者问" istitle="true">中国人民银行有关部门负责人就《大额存单管理办法》答记者问</a></font><span class="hui12">2026-11-27</span>',
  ].join("");
  const out = parsePbcNews(html, src("pbc-news"));
  assert.equal(out.length, 2);
  assert.equal(out[0].publishedAt?.toISOString().slice(0, 10), "2026-12-14");
  assert.equal(out[1].publishedAt?.toISOString().slice(0, 10), "2026-11-27");
  assert.equal(out[0].url, "https://www.pbc.gov.cn/goutongjiaoliu/113456/113469/2026121415432414320/index.html");
  assert.ok(out[0].excerpt?.includes("央行发布"));
  assert.equal(out[0].subcategory, undefined, "src() 未带 subcategory 时不得臆造");
}],
    ["pbc-news：非新闻发布路径 / 短标题 / 无日期 → 不产出（红线#1 无真实时间即丢弃）", async () => {
  const html = [
    '<a href="/zhengce/20261214/index.html" title="央行重要政策文件发布" istitle="true">央行重要政策文件发布</a></font><span class="hui12">2026-12-14</span>', // 非新闻路径
    '<a href="/goutongjiaoliu/113456/113469/2026121415432414320/index.html" title="短标题" istitle="true">短标题</a></font><span class="hui12">2026-12-14</span>', // <8字
  ].join("");
  assert.equal(parsePbcNews(html, src("pbc-news")).length, 0);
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


// —— 2026-12-29 P0 新增一手政策源 ——
test("pbc-news：条法司规范性文件栏目同样按 URL 内嵌日期解析 等3项", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["pbc-news：条法司规范性文件栏目同样按 URL 内嵌日期解析", async () => {
  const html =
    '<a href="/tiaofasi/144941/3581332/2026122515150399328/index.html" title="中国人民银行公告〔2026〕第34号" istitle="true">中国人民银行公告〔2026〕第34号</a></font><span class="hui12">2026-12-25</span>';
  const out = parsePbcNews(html, src("pbc-news"));
  assert.equal(out.length, 1);
  assert.equal(out[0].publishedAt?.toISOString().slice(0, 10), "2026-12-25");
  assert.equal(out[0].title, "中国人民银行公告〔2026〕第34号");
}],
    ["nfra-policy：金管总局服务端 JSON，publishDate 精确到秒（R6）", async () => {
  const text = JSON.stringify({
    data: {
      rows: [
        { docId: "1284152", docSubtitle: "国家金融监督管理总局行政复议办法", publishDate: "2026-12-25 16:40:28" },
        { docId: "1283386", docTitle: "银行保险机构金融消费投诉处理管理办法", publishDate: "2026-12-18 17:05:00" },
        { docId: "1", docTitle: "缺时间稿", publishDate: "" },
      ],
    },
  });
  const out = parseNfraPolicy(text, src("nfra-policy"));
  assert.equal(out.length, 2);
  assert.equal(out[0].publishedAt?.toISOString(), "2026-12-25T08:40:28.000Z");
  assert.equal(out[0].url, "https://www.nfra.gov.cn/cn/view/pages/ItemDetail.html?docId=1284152&itemId=928");
  assert.equal(out[1].title, "银行保险机构金融消费投诉处理管理办法");
}],
    ["ndrc-tzgg：发改委通知从 tYYYYMMDD 取真实发布日", async () => {
  const html = '<li><a href="./202612/t20261223_1410782.html" target="_blank" title="关于深入贯彻民营经济促进法实施“法治护航民营经济”行动若干重点举措的通知(发改民营〔2026〕1730号)">标题</a></li>';
  const out = parseNdrcNotice(html, src("ndrc-tzgg"));
  assert.equal(out.length, 1);
  assert.equal(out[0].publishedAt?.toISOString().slice(0, 10), "2026-12-23");
  assert.ok(out[0].title.includes("发改民营〔2026〕1730号"));
  assert.equal(out[0].url, "https://www.ndrc.gov.cn/xxgk/zcfb/tz/202612/t20261223_1410782.html");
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

test("cs-top：中证报从 detail_YYYYMMDD 取真实发布日 + URL 去重", () => {
  const a = '<a href="https://www.cs.com.cn/qs/2026/12/29/detail_2026122910062737.html" target="_blank" title="中泰证券董事、总经理冯艺东：券商与私募是资本链条同行者">标题</a>';
  const html = `${a}${a}`;
  const out = parseCsTop(html, src("cs-top"));
  assert.equal(out.length, 1);
  assert.equal(out[0].publishedAt?.toISOString().slice(0, 10), "2026-12-29");
});

// —— 2026-12-17 补源：第一财经（内嵌 JSON，CreateDate 真实时间）——
test("yicai-news：从内嵌 JSON 的 CreateDate 取真实发布时间，无日期即丢弃", () => {
  const html = `var firstlist = [{"NewsTitle":"多家银行取消年末硬性揽储指标","CreateDate":"2026-12-16T09:30:00","url":"/news/103494183.html"},{"NewsTitle":"无日期的稿子","CreateDate":"","url":"/news/103494184.html"}];`;
  const out = parseYicai(html, src("yicai-news"));
  assert.equal(out.length, 1);
  assert.equal(out[0].title, "多家银行取消年末硬性揽储指标");
  assert.equal(out[0].publishedAt?.toISOString().slice(0, 10), "2026-12-16");
  assert.equal(out[0].url, "https://www.yicai.com/news/103494183.html");
  assert.ok(out[0].excerpt?.includes("第一财经"));
});
