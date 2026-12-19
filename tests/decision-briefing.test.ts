/**
 * 新版「重点经营情报」语音稿守护：
 *  - 只读 brief/priorities，不读旧版 hero_line / spoken_*；
 *  - 不念页面导航语；
 *  - 股市全 stale 整段消失，风险缺失不播；
 *  - 同一报告两次生成完全一致。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { assembleDecisionBriefingScript } from "../lib/services/voice/decision-briefing";
import type { DailyReport, ReportAttention, ReportItem, StockRecap } from "../lib/contracts/report";
import { selectGlanceItems } from "../lib/services/assemble/glance";

const staleStock: StockRecap = {
  aShare: { overview: "上次收盘数据。", sectors: ["旧板块"] },
  hk: { overview: "上次收盘数据。", sectors: ["旧板块"] },
  us: { overview: "上次收盘数据。", sectors: ["旧板块"] },
  marketStatus: {
    reportDate: "2026-11-30",
    allStale: true,
    markets: {
      aShare: { fresh: false, dataDate: "2026-11-27" },
      hk: { fresh: false, dataDate: "2026-11-27" },
      us: { fresh: false, dataDate: "2026-11-27" },
    },
  },
};

function report(): DailyReport {
  return {
    date: "2026-11-30",
    hero_line: "旧版定调不能进入新版稿。",
    must_read: [],
    brief: {
      core_judgment:
        "今日主判断在风险侧：监管点名代理理赔陷阱，保险代销告知与适当性留痕成为财富条线当期最紧的合规变量。",
      priorities: [
        {
          title: "央行就个人存款发布重要内容",
          short: "个人存款计息与服务规则口径调整",
          what: "央行就个人存款发布重要内容，个人存款计息与服务规则口径发生调整。",
          impact: "落到财富管理与AUM：储蓄型客户转存收益预期出现落差，沟通压力集中在零售一线。",
          watch: "后续计息口径落地的执行时点，以及转存与产品衔接的集中到期节奏。",
        },
        {
          title: "国常会稳市部署获券商首席解读",
          short: "国常会稳市部署抬升资本市场定位",
          what: "国常会稳市部署获券商首席解读，资本市场战略定位被抬升。",
          impact: "落到客户经营与客群增长：持币观望客户重新比较权益与固收性价比。",
          watch: "后续客户比较结果与货架匹配诉求的集中方向。",
        },
        {
          title: "互换便利实际投放已超三分之一",
          short: "第三批互换便利31家机构投放1000亿元",
          what: "第三批互换便利31家机构参与、操作金额1000亿元，实际投放已超三分之一。",
          impact: "落到同业与托管联动：机构资金面工具使用提速，联动空间打开。",
          watch: "后续批次参与范围与投放进度。",
        },
      ],
    },
    insights: [
      {
        topic: "存款客户计息规则衔接空档",
        tags: [],
        impact: "储蓄型客户转存收益预期出现落差。",
        sources: [],
      },
      {
        topic: "贵金属持仓客户浮亏面扩大",
        tags: [],
        impact: "持仓客户的浮亏与回本预期分化，回访名单变长。",
        sources: [],
      },
    ],
    risk: {
      topic: "代理理赔陷阱引发销售适当性风险",
      evidence: "监管点名医院揽客式代理理赔五类陷阱。",
      impact: "财富条线保险代销话术与理赔协办流程面临投诉与处罚双重压力。",
      source: "T1",
    },
    stock_recap: staleStock,
    sections: { gz_local: [], biz_insight: [], policy_market: [], tech: [], ipo: [] },
  };
}

test("新版语音稿：来自 brief/priorities，不念导航语，不选旧版定调", () => {
  const out = assembleDecisionBriefingScript(report());
  assert.ok(out);
  const s = out.script;
  assert.ok(s.startsWith("早上好，这是11月30日的重点经营情报。"));
  assert.ok(s.includes("今天的主线在风险侧"));
  assert.ok(s.includes("个人存款计息与服务规则口径调整"));
  assert.ok(s.includes("储蓄型客户转存收益预期出现落差"));
  assert.ok(s.includes("风险方面，代理理赔陷阱引发销售适当性风险"));
  assert.ok(s.includes("贵金属持仓客户浮亏面扩大"));
  for (const bad of [
    "旧版定调不能进入新版稿",
    "先看30秒总览",
    "接下来用3分钟",
    "再看深度信息",
    "按页面顺序",
    "今天有 1 个需要警惕",
  ]) {
    assert.ok(!s.includes(bad), `不得出现：${bad}`);
  }
});

test("股市三地全 stale 整段不播；有 fresh 市场才播", () => {
  const stale = assembleDecisionBriefingScript(report());
  assert.ok(stale);
  assert.ok(!stale.script.includes("股市方面"));
  assert.ok(!stale.script.includes("上次收盘数据"));

  const r = report();
  r.stock_recap = {
    ...staleStock,
    marketStatus: {
      ...staleStock.marketStatus!,
      allStale: false,
      markets: { ...staleStock.marketStatus!.markets, aShare: { fresh: true, dataDate: "2026-11-28" } },
    },
  };
  const fresh = assembleDecisionBriefingScript(r);
  assert.ok(fresh);
  assert.match(fresh.script, /股市方面，A股上次收盘数据。/);
});

test("风险缺失不播；无 brief 时用 hero_line 兜底；同输入同输出", () => {
  const r = report();
  r.risk = undefined;
  assert.ok(!assembleDecisionBriefingScript(r)!.script.includes("风险方面"));

  const noBrief = report();
  noBrief.brief = undefined;
  const out = assembleDecisionBriefingScript(noBrief);
  assert.ok(out);
  assert.ok(out.script.includes("旧版定调不能进入新版稿"), "无 brief 才允许回退 hero_line");

  const a = assembleDecisionBriefingScript(report());
  const b = assembleDecisionBriefingScript(report());
  assert.deepEqual(a, b, "确定性改写必须可复现");
});

// —— 2026-12-01 sc：页面把商机/风险前移到股市之前，口播必须同序 ——
test("口播顺序对齐页面：商机 → 风险 → 股市（页面同序，不把股市提前）", () => {
  const fresh: StockRecap = {
    ...staleStock,
    marketStatus: {
      reportDate: "2026-11-30",
      allStale: false,
      markets: {
        aShare: { fresh: true, dataDate: "2026-11-30" },
        hk: { fresh: true, dataDate: "2026-11-30" },
        us: { fresh: true, dataDate: "2026-11-30" },
      },
    },
    aShare: { overview: "沪指放量上行。", sectors: [] },
  };
  const s = assembleDecisionBriefingScript({ ...report(), stock_recap: fresh })!.script;
  const iOpp = s.indexOf("商机线索方面");
  const iRisk = s.indexOf("风险方面");
  const iStock = s.indexOf("股市方面");
  assert.ok(iOpp > 0 && iRisk > iOpp && iStock > iRisk, `顺序错误：商机${iOpp} / 风险${iRisk} / 股市${iStock}`);
});

// —— 2026-12-01 sc：商机口播补事实由头 ——
test("商机口播含事实由头：先讲发生了什么，再讲影响；无 basis 退回旧口径", () => {
  const withBasis: DailyReport = {
    ...report(),
    risk: undefined,
    stock_recap: staleStock,
    insights: [
      { topic: "理财提前终止增多", tags: [], basis: "多家银行公告提前终止产品数量同比上升。", impact: "客户资金到账时点需要衔接。" },
    ],
  };
  const s = assembleDecisionBriefingScript(withBasis)!.script;
  assert.match(s, /理财提前终止增多。多家银行公告提前终止产品数量同比上升/);
  const iBasis = s.indexOf("多家银行公告");
  const iImpact = s.indexOf("客户资金到账时点");
  assert.ok(iBasis > 0 && iImpact > iBasis, "由头在影响之前");

  const old = assembleDecisionBriefingScript({ ...withBasis, insights: [{ topic: "理财提前终止增多", tags: [], impact: "客户资金到账时点需要衔接。" }] })!.script;
  assert.ok(!old.includes("多家银行公告"), "旧报告无 basis 时不造数");
});

// —— 2026-12-02 sc：口播稿「大板块对不上」修复 ——
test("板块衔接：序号体系唯一，管理关注与短标题都不打断「第一件」序列", () => {
  const r = report();
  r.attention = [
    { topic: "负债成本传导", significance: "同业资金再配置与定价规则修订叠加形成压力。" } as never,
  ];
  const s = assembleDecisionBriefingScript(r)!.script;

  // ① 短标题不得提前串一遍（旧稿「今天最值得关注的是 A、B、C」+「第一件 A」= 念两遍）
  assert.ok(!s.includes("今天最值得关注的是"), "不得提前串短标题列表");
  // ② 序号引导与「第一件」紧邻：中间不得插管理关注等其他板块
  const iLead = Math.max(s.indexOf("下面说今天"), s.indexOf("具体来看"));
  const iP1 = s.indexOf("第一件");
  const iAtt = s.indexOf("管理层关注方面");
  assert.ok(iLead > 0 && iP1 > iLead, "引导语必须在第一件之前");
  assert.ok(iAtt < iLead || iAtt < 0, "管理关注必须在序号序列之前，不能插在引导与第一件之间");
  // ③ 商机多条用「一是/二是」分条，不挤成一句
  if (s.includes("商机线索方面")) {
    const seg = s.slice(s.indexOf("商机线索方面"), s.indexOf("商机线索方面") + 400);
    assert.ok(seg.includes("一是"), "商机需分条（一是/二是）");
  }
});

test("核心判断为空串时回退 hero_line，不得整段静默消失", () => {
  const r = report();
  r.brief = { core_judgment: "", priorities: r.brief?.priorities ?? [] };
  r.hero_line = "今天主要看三个方面：甲；乙；丙。";
  const s = assembleDecisionBriefingScript(r)!.script;
  // 第二句就应是核心/定调，不能直接跳到管理关注或第一件
  const lines = s.split("\n");
  assert.ok(lines[1].includes("今天主要看三个方面"), `第二句应为核心判断，实际：${lines[1]}`);
});

// —— 2026-12-03 sc：30 秒核心 + 商机 5 条 ——
test("30秒核心：core_takeaway 接在核心判断后，缺省自动降级，hero 无句号也能正确拼接", () => {
  const r = report();
  r.brief = {
    core_judgment: "",
    core_takeaway: "三件事同指资金端，财富条线要接住迁移。",
    priorities: r.brief?.priorities ?? [],
  };
  r.hero_line = "今天主要看三个方面：甲；乙；丙"; // ⛔ 故意无句号
  const s = assembleDecisionBriefingScript(r)!.script;
  const line = s.split("\n")[1];
  assert.ok(line.includes("丙。三件事同指资金端"), `核心与 takeaway 之间必须有句号：${line}`);

  // takeaway 缺省 → 不输出任何空提示，回到纯核心判断
  delete (r.brief as { core_takeaway?: string }).core_takeaway;
  const noTake = assembleDecisionBriefingScript(r)!.script.split("\n")[1];
  assert.ok(!noTake.includes("undefined") && !noTake.includes("资金端"), "takeaway 缺省时不得出现空壳");
});

test("商机从 3 条放宽到 5 条（sc 2026-12-03）", () => {
  const r = report();
  r.insights = Array.from({ length: 6 }, (_, i) => ({
    topic: `独立商机${i + 1}`,
    impact: `影响${i + 1}`,
    sources: [],
  })) as never;
  const s = assembleDecisionBriefingScript(r)!.script;
  const seg = s.slice(s.indexOf("商机线索方面"), s.indexOf("风险方面") > 0 ? s.indexOf("风险方面") : s.indexOf("股市方面"));
  assert.ok(seg.includes("五"), "应播到第 5 条");
  assert.ok(!seg.includes("独立商机6"), "第 6 条不播（上限 5）");
});

test("口播与页面商机同源：selectOpportunities 是唯一真源（sc 12-03 原则）", async () => {
  const { selectOpportunities } = await import("../lib/services/assemble/opportunity-selection");
  const r = report();
  // 构造：1 条与 priority 同事件（应被剔除）+ 6 条独立（取前 5）
  const first = r.brief?.priorities?.[0];
  r.insights = [
    { topic: first?.title ?? "重复重点", impact: "重复", sources: first?.url ? [{ title: "x", url: first.url }] : [] },
    ...Array.from({ length: 6 }, (_, i) => ({
      topic: `独立商机${i + 1}`,
      impact: `影响${i + 1}`,
      sources: [],
    })),
  ] as never;
  const picked = selectOpportunities(r).map((x) => x.topic);
  assert.equal(picked.length, 5, "上限 5");
  assert.ok(!picked[0].includes("重复重点"), "与经营重点同事件者被剔除");
  assert.deepEqual(picked, ["独立商机1", "独立商机2", "独立商机3", "独立商机4", "独立商机5"]);

  // 口播用的正是这批
  const s = assembleDecisionBriefingScript(r)!.script;
  const seg = s.slice(s.indexOf("商机线索方面"));
  for (const t of picked) assert.ok(seg.includes(t), `口播应播 ${t}`);
  assert.ok(!seg.includes("独立商机6"), "第 6 条不播");
});

// —— D6（2026-12-20）：管理层关注多条并列播报 ——
test("D6 管理层关注多条并列播报：一是/二是…；attentionMulti=false 回退只念第 1 条", () => {
  const att = (over: Partial<ReportAttention>): ReportAttention => ({
    id: "att-1",
    topic: "小微普惠重点命中",
    rationale: "命中依据",
    significance: "该条属于年度经营重点小微普惠的精准命中，值得关注后续变化。",
    domains: ["customer_growth"],
    source_urls: ["https://e.com/a"],
    ...over,
  });
  const r = report();
  r.attention = [
    att({ promoted_focus: ["小微普惠"] }),
    att({
      id: "att-2",
      topic: "跨境客群服务竞争变化",
      significance: "值得关注跨境客群经营适配。",
      source_urls: ["https://e.com/b"],
    }),
  ];
  const out = assembleDecisionBriefingScript(r)!;
  assert.ok(out.script.includes("管理层关注方面，一是小微普惠重点命中。"), "第一条用一是");
  assert.ok(out.script.includes("；二是跨境客群服务竞争变化。"), "第二条用二是");
  assert.ok(out.parts.management_attention?.includes("小微普惠重点命中"));
  assert.ok(out.parts.management_attention?.includes("跨境客群服务竞争变化"));

  const single = assembleDecisionBriefingScript(r, { attentionMulti: false })!;
  assert.ok(single.script.includes("管理层关注方面，小微普惠重点命中。"), "回退单条不加一是");
  assert.ok(!single.script.includes("跨境客群服务竞争变化"), "回退只念第 1 条");
});


// —— 2026-12-20 sc：值得一扫标题进口播 ——
test("值得一扫标题进口播：与页面共用选择器，只念未进上方模块的当日要闻", () => {
  const mk = (title: string, url: string, importance: ReportItem["importance"]): ReportItem => ({
    url,
    title_cn: title,
    source: "测试源",
    source_type: "media",
    date: "11/30",
    summary: "客观事实摘要。",
    importance,
    rank: 1,
    tags: [],
    locale: "national",
  });
  const r = report();
  r.sections = {
    gz_local: [mk("某行下调存款利率加点上限", "https://e.com/gl-a", 3)],
    biz_insight: [mk("已进上方模块的旧闻", "https://e.com/dup", 3)],
    policy_market: [mk("一般关注不进速览", "https://e.com/low", 1)],
    tech: [],
    ipo: [],
  };
  r.insights = [
    { topic: "存款客户计息规则衔接空档", tags: [], impact: "储蓄型客户转存收益预期出现落差。", sources: [] },
    {
      topic: "贵金属持仓客户浮亏面扩大",
      tags: [],
      impact: "持仓客户的浮亏与回本预期分化，回访名单变长。",
      sources: [{ title: "已进上方模块的旧闻", url: "https://e.com/dup" }],
    },
  ];
  const picked = selectGlanceItems(r);
  assert.deepEqual(picked.map((p) => p.title_cn), ["某行下调存款利率加点上限"], "只收未进上方模块且 importance≥2 的条目");
  const out = assembleDecisionBriefingScript(r)!;
  assert.ok(
    out.script.includes("最后是几条值得一扫的今日要闻：某行下调存款利率加点上限。"),
    "口播结尾前念值得一扫标题",
  );
  assert.equal(out.parts.glance, "某行下调存款利率加点上限");
  assert.ok(out.script.indexOf("最后是几条值得一扫") > out.script.indexOf("贵金属持仓客户浮亏面扩大"), "排在商机等主体之后");
  assert.ok(!out.script.includes("已进上方模块的旧闻"), "已在上方模块出现的不重复念");
  assert.ok(!out.script.includes("一般关注不进速览"), "importance<2 不进值得一扫");
});
