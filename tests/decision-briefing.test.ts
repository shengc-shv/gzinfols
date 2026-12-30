/**
 * 新版「重点经营情报」语音稿守护（2026-12-20 修订）：
 *  - 顺序 = 页面顺序：核心 → 经营重点 → 管理层关注 → 风险 → 商机 → 值得一扫 → 股市 → IPO；
 *  - 经营重点两段式：发生了什么 + 经营应对建议（旧 watch 并入建议，short 不重复念）；
 *  - IPO 只属于 IPO 板块：2 天口播窗（7 天仅展示），不泄漏到经营重点/商机/关注/风险/值得一扫；
 *  - 管理层关注不念「S级 / 重点专题」等系统分级标签，命中专题只以「{专题名}方面」带出；
 *  - 只读 brief/priorities 等页面同源字段，不读旧版 hero_line（无 brief 时才兜底）；
 *  - 不念页面导航语；股市全 stale 整段消失，风险缺失不播；同一报告两次生成完全一致。
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { assembleDecisionBriefingScript } from "../lib/services/voice/decision-briefing";
import type { DailyReport, ReportAttention, ReportItem, StockRecap } from "../lib/contracts/report";
import { selectGlanceItems } from "../lib/services/assemble/glance";
import { recalibrateImportance } from "../lib/services/assemble/importance";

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

const freshStock: StockRecap = {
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

function makeItem(over: Partial<ReportItem> & Pick<ReportItem, "url" | "title_cn">): ReportItem {
  return {
    source: "测试源",
    source_type: "media",
    date: "11/30",
    summary: "客观事实摘要。",
    importance: 3,
    rank: 1,
    tags: [],
    locale: "national",
    ...over,
  };
}

function ipoItem(
  title: string,
  date: string,
  url: string,
  ipoStage: string,
  progress = "辅导备案",
): ReportItem {
  return makeItem({
    url,
    title_cn: title,
    source: "交易所",
    source_type: "official",
    date,
    summary: `注册地：广东。状态：${progress}。`,
    tags: ["粤", `状态:${progress}`],
    ipoStage,
  });
}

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

test("新版语音稿：来自 brief/priorities，不念导航语，不选旧版定调 等3项", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["新版语音稿：来自 brief/priorities，不念导航语，不选旧版定调", async () => {
  const out = assembleDecisionBriefingScript(report());
  assert.ok(out);
  const s = out.script;
  assert.ok(s.startsWith("早上好，这是11月30日的重点经营情报。"));
  assert.ok(s.includes("今天的主线在风险侧"));
  assert.ok(s.includes("个人存款计息与服务规则口径发生调整"));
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
    "对经营意味着什么",
    "接下来关注什么",
  ]) {
    assert.ok(!s.includes(bad), `不得出现：${bad}`);
  }
}],
    ["股市三地全 stale 整段不播；有 fresh 市场才播", async () => {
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
  assert.match(fresh.script, /股市方面，11月28日收盘，A股上次收盘数据。/);
}],
    ["风险缺失不播；无 brief 时用 hero_line 兜底；同输入同输出", async () => {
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

// —— 2026-12-20 sc：口播顺序 = 页面顺序（核心 → 重点 → 管理关注 → 风险 → 商机 → 值得一扫 → 股市 → IPO）——
test("口播顺序对齐页面：核心→重点→管理关注→风险→商机→值得一扫→股市→IPO 等2项", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["口播顺序对齐页面：核心→重点→管理关注→风险→商机→值得一扫→股市→IPO", async () => {
  const r = report();
  r.date = "2026-12-20";
  r.attention = [
    {
      id: "att-1",
      topic: "同业打法升级，需评估本地客群竞争影响",
      rationale: "命中依据",
      significance: "小微普惠为年度S级经营重点方向，建议进一步了解其落地节奏。",
      domains: ["customer_growth"],
      source_urls: ["https://e.com/a"],
      promoted_focus: ["小微普惠"],
    },
  ];
  r.stock_recap = {
    ...freshStock,
    marketStatus: { ...freshStock.marketStatus!, reportDate: "2026-12-20" },
  };
  r.sections = {
    gz_local: [makeItem({ url: "https://e.com/gl-a", title_cn: "某行下调存款利率加点上限", date: "12/20" })],
    biz_insight: [],
    policy_market: [],
    tech: [],
    ipo: [ipoItem("深圳技威时代科技股份有限公司 (辅导备案)", "12/19", "https://e.com/ipo-wei", "stage-tutoring")],
  };
  const s = assembleDecisionBriefingScript(r)!.script;
  const order = [
    "今天的主线在风险侧",
    "下面说今天的3件经营重点。",
    "第一件",
    "管理层关注方面",
    "风险方面",
    "商机线索方面",
    "简讯速览方面",
    "股市方面",
    "IPO线索方面",
  ];
  let prev = -1;
  for (const key of order) {
    const idx = s.indexOf(key);
    assert.ok(idx > prev, `顺序错误：${key} 应在上一板块之后（位置 ${idx} ≤ ${prev}）\n${s}`);
    prev = idx;
  }
  assert.ok(!/S\s*级|重点专题命中|重点专题[·：:]/.test(s), "口播不得念系统分级标签");
}],
    ["经营重点两段式：what 发生了什么 + impact 经营应对建议；旧 watch 并入建议不单列", async () => {
  const r = report();
  r.brief = {
    core_judgment: "今日主线在负债成本。",
    priorities: [
      {
        title: "央行就个人存款发布重要内容",
        short: "个人存款计息规则调整",
        what: "央行就个人存款发布重要内容，个人存款计息与服务规则口径发生调整。",
        impact: "落到财富管理：储蓄型客户转存收益预期出现落差。",
        watch: "后续计息口径落地时点。",
      },
    ],
  };
  const s = assembleDecisionBriefingScript(r)!.script;
  const seg = s.split("\n").find((l) => l.startsWith("第一件"))!;
  assert.ok(seg.startsWith("第一件，央行就个人存款发布重要内容"), "先念发生了什么");
  assert.ok(!seg.includes("个人存款计息规则调整"), "short 折叠一句话不重复念");
  assert.ok(seg.includes("储蓄型客户转存收益预期出现落差"), "影响去掉「落到…：」模板前缀");
  assert.ok(seg.includes("；接下来计息口径落地时点"), "旧 watch 并入建议并口语化为「接下来」");
  assert.ok(
    seg.indexOf("计息与服务规则口径发生调整") < seg.indexOf("储蓄型客户"),
    "事实在前、经营应对建议在后",
  );
  assert.ok(!s.includes("后续计息口径落地时点"), "旧 watch 不得再以「后续」原样单列");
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

// —— 2026-12-20 sc：IPO 只属于 IPO 板块；口播 2 天窗、展示 7 天 ——
test("IPO 只播 2 天窗：12/15 龙行天下不在 12/20 口播，近两日线索只在 IPO 段 等2项", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["IPO 只播 2 天窗：12/15 龙行天下不在 12/20 口播，近两日线索只在 IPO 段", async () => {
  const r = report();
  r.date = "2026-12-20";
  r.brief = { core_judgment: "今日主线在零售负债成本。", priorities: [] };
  r.insights = [];
  r.risk = undefined;
  r.attention = [];
  r.sections = {
    gz_local: [],
    biz_insight: [],
    policy_market: [],
    tech: [],
    ipo: [
      ipoItem("龙行天下：IPO注册生效（拟主板）", "12/15", "https://e.com/ipo-long", "stage-registered", "注册生效"),
      ipoItem(
        "深圳技威时代科技股份有限公司 (辅导备案)",
        "12/19",
        "https://e.com/ipo-wei",
        "stage-tutoring",
      ),
    ],
  };
  const out = assembleDecisionBriefingScript(r)!;
  assert.ok(!out.script.includes("龙行天下"), "12/15 超出 2 天口播窗，不得口播");
  assert.ok(out.script.includes("IPO线索方面，近两日有IPO动态的广东企业："), "有窗口内线索才出 IPO 段");
  assert.ok(out.parts.ipo?.includes("技威"), "12/19 在 2 天窗内");
  assert.ok(out.script.includes("昨天的深圳技威时代"), "口播带相对日，与页面同口径");
}],
    ["IPO 不泄漏到其他板块：经营重点/商机/管理层关注/风险/值得一扫均隔离 IPO 条目", async () => {
  const r = report();
  r.date = "2026-12-20";
  const ipoUrl = "https://e.com/ipo-wei";
  r.sections = {
    gz_local: [makeItem({ url: "https://e.com/gl-a", title_cn: "某行下调存款利率加点上限", date: "12/20" })],
    biz_insight: [],
    policy_market: [],
    tech: [],
    ipo: [
      ipoItem("深圳技威时代科技股份有限公司 (辅导备案)", "12/19", ipoUrl, "stage-tutoring"),
    ],
  };
  r.brief = {
    core_judgment: "今日主线在零售负债成本。",
    priorities: [
      {
        title: "技威时代IPO辅导备案",
        url: ipoUrl,
        short: "技威时代进入辅导备案",
        what: "技威时代进入辅导备案，拟登陆创业板。",
        impact: "股东财富需求进入可对接阶段。",
      },
      {
        title: "央行就个人存款发布重要内容",
        url: "https://e.com/p1",
        short: "个人存款计息规则调整",
        what: "央行就个人存款发布重要内容，个人存款计息与服务规则口径发生调整。",
        impact: "储蓄型客户转存收益预期出现落差。",
      },
    ],
  };
  r.insights = [
    {
      topic: "技威时代IPO带来的股东财富机会",
      tags: [],
      impact: "股东财富需求可对接。",
      sources: [{ title: "技威时代", url: ipoUrl }],
    },
    {
      topic: "存款客户计息规则衔接空档",
      tags: [],
      impact: "储蓄型客户转存收益预期出现落差。",
      sources: [],
    },
  ];
  r.attention = [
    {
      id: "att-ipo",
      topic: "技威时代IPO辅导备案",
      rationale: "来自 IPO 板块",
      significance: "仅与 IPO 板块相关。",
      domains: ["customer_growth"],
      source_urls: [ipoUrl],
    },
  ];
  r.risk = {
    topic: "技威时代IPO审核风险",
    evidence: "来自 IPO 板块。",
    impact: "仅与 IPO 板块相关。",
    url: ipoUrl,
    source: "T1",
  };

  const picked = selectGlanceItems(r).map((x) => x.url);
  assert.ok(!picked.includes(ipoUrl), "值得一扫不收 IPO 板块条目");

  const out = assembleDecisionBriefingScript(r)!;
  const beforeIpo = out.script.split("IPO线索方面")[0];
  assert.ok(!beforeIpo.includes("技威"), "IPO 线索只能在 IPO 段出现");
  assert.ok(out.script.includes("IPO线索方面") && out.parts.ipo?.includes("技威"), "IPO 段照常播");
  assert.ok(beforeIpo.includes("央行就个人存款发布重要内容"), "非 IPO 经营重点照常口播");
  assert.ok(beforeIpo.includes("存款客户计息规则衔接空档"), "非 IPO 商机照常口播");
  assert.ok(!out.script.includes("管理层关注方面"), "仅引 IPO 的管理层关注不播");
  assert.ok(!out.script.includes("风险方面"), "仅引 IPO 的风险不播");
  assert.ok(beforeIpo.includes("简讯速览方面") && beforeIpo.includes("某行下调存款利率加点上限"));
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

// —— 2026-12-01 sc：商机口播补事实由头 ——
test("商机口播含事实由头：先讲发生了什么，再讲影响；无 basis 退回旧口径", () => {
  const withBasis: DailyReport = {
    ...report(),
    risk: undefined,
    stock_recap: staleStock,
    insights: [
      {
        topic: "理财提前终止增多",
        tags: [],
        basis: "多家银行公告提前终止产品数量同比上升。",
        impact: "客户资金到账时点需要衔接。",
      },
    ],
  };
  const s = assembleDecisionBriefingScript(withBasis)!.script;
  assert.match(s, /理财提前终止增多。多家银行公告提前终止产品数量同比上升/);
  const iBasis = s.indexOf("多家银行公告");
  const iImpact = s.indexOf("客户资金到账时点");
  assert.ok(iBasis > 0 && iImpact > iBasis, "由头在影响之前");

  const old = assembleDecisionBriefingScript({
    ...withBasis,
    insights: [{ topic: "理财提前终止增多", tags: [], impact: "客户资金到账时点需要衔接。" }],
  })!.script;
  assert.ok(!old.includes("多家银行公告"), "旧报告无 basis 时不造数");
});

// —— 2026-12-02 sc：板块衔接（2026-12-20 顺序修订：管理关注移到经营重点之后）——
test("板块衔接：引导语紧邻第一件，管理层关注在全部经营重点之后 等2项", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["板块衔接：引导语紧邻第一件，管理层关注在全部经营重点之后", async () => {
  const r = report();
  r.attention = [
    {
      id: "att-1",
      topic: "负债成本传导",
      rationale: "x",
      significance: "同业资金再配置与定价规则修订叠加形成压力。",
      domains: ["wealth_aum"],
      source_urls: ["https://e.com/a"],
    },
  ];
  const s = assembleDecisionBriefingScript(r)!.script;

  // ① 短标题不得提前串一遍（旧稿「今天最值得关注的是 A、B、C」+「第一件 A」= 念两遍）
  assert.ok(!s.includes("今天最值得关注的是"), "不得提前串短标题列表");
  // ② 引导语紧邻第一件，中间不插其他板块
  const iLead = Math.max(s.indexOf("下面说今天"), s.indexOf("具体来看"));
  const iP1 = s.indexOf("第一件");
  const iP3 = s.indexOf("第三件");
  const iAtt = s.indexOf("管理层关注方面");
  assert.ok(iLead > 0 && iP1 > iLead, "引导语必须在第一件之前");
  assert.ok(iP3 > iP1 && iAtt > iP3, "管理关注应在经营重点之后（顺序对齐页面）");
  assert.ok(s.includes("下面说今天的3件经营重点。"));
  // ③ 商机多条用「一是/二是」分条，不挤成一句
  if (s.includes("商机线索方面")) {
    const seg = s.slice(s.indexOf("商机线索方面"), s.indexOf("商机线索方面") + 400);
    assert.ok(seg.includes("一是"), "商机需分条（一是/二是）");
  }
}],
    ["核心判断为空串时回退 hero_line，不得整段静默消失", async () => {
  const r = report();
  r.brief = { core_judgment: "", priorities: r.brief?.priorities ?? [] };
  r.hero_line = "今天主要看三个方面：甲；乙；丙。";
  const s = assembleDecisionBriefingScript(r)!.script;
  // 第二句就应是核心/定调，不能直接跳到管理关注或第一件
  const lines = s.split("\n");
  assert.ok(lines[1].includes("今天主要看三个方面"), `第二句应为核心判断，实际：${lines[1]}`);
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

// —— 2026-12-03 sc：30 秒核心 + 商机 5 条 ——
test("30秒核心：core_takeaway 接在核心判断后，缺省自动降级，hero 无句号也能正确拼接 等3项", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["30秒核心：core_takeaway 接在核心判断后，缺省自动降级，hero 无句号也能正确拼接", async () => {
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
}],
    ["商机从 3 条放宽到 5 条（sc 2026-12-03）", async () => {
  const r = report();
  r.insights = Array.from({ length: 6 }, (_, i) => ({
    topic: `独立商机${i + 1}`,
    impact: `影响${i + 1}`,
    sources: [],
  })) as never;
  const s = assembleDecisionBriefingScript(r)!.script;
  const start = s.indexOf("商机线索方面");
  assert.ok(start > 0, "应有商机段");
  const seg = s.slice(start);
  assert.ok(seg.includes("五是"), "应播到第 5 条");
  assert.ok(!seg.includes("独立商机6"), "第 6 条不播（上限 5）");
}],
    ["口播与页面商机同源：selectOpportunities 是唯一真源（sc 12-03 原则）", async () => {
  const { selectOpportunities } = await import("../lib/services/assemble/opportunity-selection");
  const r = report();
  // 构造：1 条与 priority 同事件（应被剔除）+ 6 条独立（取前 5）
  const first = r.brief?.priorities?.[0];
  r.insights = [
    {
      topic: first?.title ?? "重复重点",
      impact: "重复",
      sources: first?.url ? [{ title: "x", url: first.url }] : [],
    },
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

test("方案 A′（2 项合并）", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["方案 A′：商机选择器剔除与重点同事件（同 URL / 标题互含）的洞察，不同事件放行", async () => {
  const { selectOpportunities } = await import("../lib/services/assemble/opportunity-selection");
  const r = report();
  const first = r.brief!.priorities![0]!;
  first.url = "https://x/p0";
  r.insights = [
    {
      topic: first.short!,
      impact: "复述重点",
      sources: [{ title: "x", url: first.url }],
    },
    {
      topic: "与重点同事件的另一说法",
      impact: "同 URL 也算同事件",
      sources: [{ title: "x", url: first.url }],
    },
    {
      topic: "独立场景的经营线索",
      impact: "新业务视角",
      sources: [{ title: "独立", url: "https://x/indep" }],
    },
  ] as never;
  const picked = selectOpportunities(r).map((x) => x.topic);
  assert.deepEqual(picked, ["独立场景的经营线索"], "同事件（同 URL）全部剔除，不同事件放行");
}],
    ["方案 A′：口播商机段只播不与重点同事件的洞察，且完整念事实由头", async () => {
  const r = report();
  const p0 = r.brief!.priorities![0]!;
  p0.url = "https://x/p0";
  r.insights = [
    {
      topic: "同事件的商机复述",
      basis: "重复由头",
      impact: "影响。",
      sources: [{ title: p0.title, url: p0.url }],
    },
    {
      topic: "独立场景的经营线索",
      basis: "独立事实由头一句",
      impact: "影响独立场景。",
      sources: [{ title: "独立", url: "https://x/indep" }],
    },
  ] as never;
  const s = assembleDecisionBriefingScript(r)!.script;
  const start = s.indexOf("商机线索方面");
  const end = s.indexOf("简讯速览方面");
  const seg = s.slice(start, end > start ? end : undefined);
  assert.ok(!seg.includes("同事件的商机复述"), "同事件洞察不进商机段");
  assert.ok(
    seg.includes("独立场景的经营线索") && seg.includes("独立事实由头一句"),
    "不同事件洞察完整念 topic + 由头",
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

// —— D6（2026-12-20）：管理层关注多条并列播报 + 去系统分级标签 ——
test("D6 管理层关注：命中专题只以「专题名方面」带出，不念 S级/重点专题标签；attentionMulti=false 回退只念第一条", () => {
  const att = (over: Partial<ReportAttention>): ReportAttention => ({
    id: "att-1",
    topic: "同业打法升级，需评估本地客群竞争影响",
    rationale: "命中依据",
    significance: "小微普惠为年度S级经营重点方向，建议进一步了解其落地节奏。",
    domains: ["customer_growth"],
    source_urls: ["https://e.com/a"],
    ...over,
  });
  const r = report();
  r.attention = [
    att({ promoted_focus: ["小微普惠"] }),
    att({
      id: "att-2",
      topic: "券业评价指标修订影响代销合作",
      significance: "季度重点专题命中后需关注合作条件变化。",
      source_urls: ["https://e.com/b"],
    }),
  ];
  const out = assembleDecisionBriefingScript(r)!;
  const line = out.script.split("\n").find((l) => l.startsWith("管理层关注方面"))!;
  assert.ok(line.includes("一是小微普惠方面，同业打法升级"), "命中专题以「专题名方面」引导");
  assert.ok(line.includes("二是券业评价指标修订影响代销合作"), "多条并列用一是/二是");
  assert.ok(!/S\s*级|重点专题命中|重点专题[·：:]/.test(out.script), "不口播系统分级标签");
  assert.ok(!out.script.includes("年度S级经营重点方向"), "含 S 级的定级句被剥离");
  assert.ok(!out.script.includes("重点专题命中后"), "含「重点专题命中」的句子被剥离");
  assert.ok(out.parts.management_attention?.includes("同业打法升级"));

  const single = assembleDecisionBriefingScript(r, { attentionMulti: false })!;
  const singleLine = single.script.split("\n").find((l) => l.startsWith("管理层关注方面"))!;
  assert.ok(singleLine.includes("小微普惠方面"), "回退仍带专题名");
  assert.ok(!singleLine.includes("一是") && !single.script.includes("跨境客群") && !single.script.includes("券业评价指标修订影响代销合作"), "回退只念第 1 条");
});

// —— 2026-12-20 sc：值得一扫标题进口播（位置在商机之后、股市之前）——
test("值得一扫标题进口播：与页面共用选择器，只念未进上方模块的当日要闻，且不含 IPO", () => {
  const mk = (title: string, url: string, importance: ReportItem["importance"], date = "11/30"): ReportItem =>
    makeItem({ url, title_cn: title, date, importance });

  const r = report();
  r.sections = {
    gz_local: [mk("某行下调存款利率加点上限", "https://e.com/gl-a", 3)],
    biz_insight: [mk("已进上方模块的旧闻", "https://e.com/dup", 3)],
    policy_market: [mk("一般关注不进速览", "https://e.com/low", 1)],
    tech: [],
    ipo: [ipoItem("深圳技威时代科技股份有限公司 (辅导备案)", "11/29", "https://e.com/ipo-wei", "stage-tutoring")],
  };
  r.insights = [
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
      sources: [{ title: "已进上方模块的旧闻", url: "https://e.com/dup" }],
    },
  ];
  const picked = selectGlanceItems(r);
  assert.deepEqual(
    picked.map((p) => p.title_cn),
    ["某行下调存款利率加点上限"],
    "只收未进上方模块且 importance≥2 的非 IPO 条目",
  );
  const out = assembleDecisionBriefingScript(r)!;
  assert.ok(
    out.script.includes("简讯速览方面，某行下调存款利率加点上限。"),
    "口播念值得一扫标题",
  );
  assert.equal(out.parts.glance, "某行下调存款利率加点上限");
  assert.ok(
    out.script.indexOf("简讯速览方面") > out.script.indexOf("贵金属持仓客户浮亏面扩大"),
    "排在商机主体之后",
  );
  assert.ok(out.script.indexOf("简讯速览方面") < out.script.indexOf("IPO线索方面"), "排在 IPO 线索之前（页面顺序）");
  assert.ok(!out.script.includes("已进上方模块的旧闻"), "已在上方模块出现的不重复念");
  assert.ok(!out.script.includes("一般关注不进速览"), "importance<2 不进值得一扫");
  const glanceLine = out.script.split("\n").find((l) => l.startsWith("简讯速览方面"))!;
  assert.ok(!glanceLine.includes("技威"), "IPO 板块条目不进值得一扫");
});

// —— 2026-12-20 实测问题：topic 自带「专题名方面：」时口播不许念成「小微普惠方面，方面：…」 ——
test("管理关注口播：topic 以「专题名方面：」开头时剥离整段前缀，不出现「方面，方面：」", () => {
  const r = report();
  r.attention = [
    {
      id: "att-1",
      topic: "小微普惠方面：同业普惠打法升级对本地客群的竞争影响",
      rationale: "引用中行广东分行创新模式事实。",
      significance: "同业创新模式可能改变本地小微客群的获客与定价格局。",
      domains: ["customer_growth"],
      source_urls: ["https://e.com/a"],
      promoted_focus: ["小微普惠"],
    },
  ];
  const out = assembleDecisionBriefingScript(r)!;
  const line = out.script.split("\n").find((l) => l.startsWith("管理层关注方面"))!;
  assert.ok(line.includes("小微普惠方面，同业普惠打法升级"), `实际：${line}`);
  assert.ok(!line.includes("方面，方面"), "不得出现重复的「方面」");
  assert.ok(!/小微普惠方面，小微普惠/.test(line), "不得重复专题名");
});

// —— 2026-12-20 实测问题：口播与页面值得一扫条数不一致（重标定前后 importance 口径不同）——
test("值得一扫口径一致：重标定后的报告，页面选择器与口播念的是同一批标题", () => {
  const p = path.resolve(process.cwd(), "history/2026-12-20/2026-12-20.json");
  if (!fs.existsSync(p)) return;
  const rep = recalibrateImportance(JSON.parse(fs.readFileSync(p, "utf8")) as DailyReport);
  const picked = selectGlanceItems(rep).map((it) => it.title_cn);
  const out = assembleDecisionBriefingScript(rep)!;
  const spoken = out.script.split("\n").find((l) => l.startsWith("简讯速览方面")) ?? "";
  assert.ok(picked.length > 0, "重标定后值得一扫应有内容");
  for (const t of picked) {
    // 口播会做 30 字截断/标点压缩，用前 10 字核同一批
    assert.ok(spoken.includes(t.slice(0, Math.min(10, t.length))), `口播缺少页面条目：${t}`);
  }
  assert.equal((out.parts.glance ?? "").split("；").filter(Boolean).length, picked.length);
  // 重标定幂等：渲染入口再调一次不改变结果
  assert.deepEqual(
    recalibrateImportance(rep).sections,
    rep.sections,
    "recalibrateImportance 应幂等",
  );
});

// —— 2026-12-20 实测：核心判断 119 字（契约上限 120）被口播旧 96 字上限腰斩，念成「…更趋稳健。同时。区域信用排查…」——
test("核心判断 ≤120 字时口播不截断：12-20 实测全文念完再接 takeaway 等2项", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["核心判断 ≤120 字时口播不截断：12-20 实测全文念完再接 takeaway", async () => {
  const p = path.resolve(process.cwd(), "history/2026-12-20/2026-12-20.json");
  if (!fs.existsSync(p)) return;
  const rep = JSON.parse(fs.readFileSync(p, "utf8")) as DailyReport;
  const core = rep.brief?.core_judgment ?? "";
  if (core.length <= 96) return; // 仅在真实数据触发旧 bug 时断言
  const out = assembleDecisionBriefingScript(rep)!;
  const line = (out.parts.core_judgment ?? "").trim();
  assert.ok(
    line.includes("使客户预期与合规沟通压力上升"),
    `核心判断结尾不得被截掉，实际：${line}`,
  );
  assert.ok(!line.includes("同时。区域信用排查"), "不得出现悬空「同时。」再接 takeaway 的残句");
  assert.ok(line.includes(rep.brief?.core_takeaway ?? ""), "takeaway 仍接在完整核心判断之后");
  assert.ok(line.startsWith(core.slice(0, 30)), "核心判断开头原样保留");
  // 完整核心 + takeaway + 两个句号
  assert.ok(line.length >= core.length + (rep.brief?.core_takeaway?.length ?? 0), "不得丢字");
}],
    ["核心判断超过 120 字历史长文：截断收口不得悬停在「同时/此外/但」等连词上", async () => {
  const r = report();
  r.brief = {
    core_judgment: `${"前".repeat(70)}，同时，${"后".repeat(60)}`,
    priorities: r.brief?.priorities ?? [],
  };
  delete (r.brief as { core_takeaway?: string }).core_takeaway;
  const line = assembleDecisionBriefingScript(r)!.parts.core_judgment ?? "";
  assert.ok(!line.includes("同时"), `不得留下悬空连词，实际：${line.slice(-20)}`);
  assert.ok(line.startsWith("前前前"), "保留正文");
  assert.ok(line.endsWith("。"), "以句号收口");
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

// —— 2026-12-29 语音准确性修复守护 ——
test("股市段口语化：带真实收盘日期、去括号正负号与重复「点」（12-29 实测 TTS 读错回归） 等2项", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["股市段口语化：带真实收盘日期、去括号正负号与重复「点」（12-29 实测 TTS 读错回归）", async () => {
  const r = report();
  r.stock_recap = {
    ...freshStock,
    marketStatus: {
      ...freshStock.marketStatus!,
      markets: {
        aShare: { fresh: true, dataDate: "2026-12-28" },
        hk: { fresh: true, dataDate: "2026-12-28" },
        us: { fresh: true, dataDate: "2026-12-28" },
      },
    },
    hk: {
      overview: "恒生指数收报22383.55点（-1.38%）；恒生科技收报3495.72点（-3.48%）。",
      sectors: [],
    },
  };
  const script = assembleDecisionBriefingScript(r)!.script;
  assert.match(script, /股市方面，12月28日收盘，A股沪指放量上行；/);
  assert.match(script, /港股主要指数收跌/, "指标罗列改口播总结，不再逐个念指数点位");
  assert.ok(!script.includes("收报22383"), "不得把指数点位念给听众");
  assert.ok(!script.includes("点（-"), "不得把括号负号原样送 TTS");
  assert.ok(!script.includes("负百分之"), "不得念出「负百分之」");
}],
    ["同簇材料不进口播；值得一扫只念主标题且与经营重点标题级去重", async () => {
  const r = report();
  r.brief!.priorities![0].what =
    "广州2027年额外增加12万个普通车摇号增量指标，购车需求有望释放；同簇材料还显示前11月广州外贸进出口超1.2万亿、东风路迈入地铁全覆盖。";
  r.sections = {
    ...(r.sections ?? {}),
    biz_insight: [
      makeItem({
        url: "https://example.test/main-title",
        title_cn: "2026银行理财更从容面对赎回潮｜2026中国经济年报",
        summary: "银行理财流动性管理能力提升。",
        importance: 3,
      }),
      makeItem({
        url: "https://example.test/dup-title",
        title_cn: "央行就个人存款发布重要内容",
        summary: "与经营重点同主题。",
        importance: 3,
      }),
    ],
  };
  const script = assembleDecisionBriefingScript(r)!.script;
  assert.ok(!script.includes("同簇材料"), "内部聚类术语不得念出");
  assert.ok(!script.includes("东风路迈入地铁全覆盖"), "同簇事实参考不另占口播槽");
  assert.ok(script.includes("简讯速览方面，2026银行理财更从容面对赎回潮。"), "只念｜前主标题");
  assert.ok(!script.includes("｜") && !script.includes("中国经济年报"), "竖线及副标题不念");
  const glanceLine = script.split("\n").find((l) => l.startsWith("简讯速览方面")) ?? "";
  assert.ok(
    !glanceLine.includes("央行就个人存款发布重要内容"),
    "与经营重点同标题的条目不得在值得一扫重复",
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

test("股市口播总结化（2026-12-30 sc）：A股/港股指标罗列改说方向+特殊板块，美股总结保持原样", async () => {
  const reportMod = await import("../lib/services/voice/decision-briefing");
  const r = report();
  r.stock_recap = {
    ...freshStock,
    marketStatus: {
      ...freshStock.marketStatus!,
      allStale: false,
      markets: {
        aShare: { fresh: true, dataDate: "2026-12-30" },
        hk: { fresh: true, dataDate: "2026-12-30" },
        us: { fresh: true, dataDate: "2026-12-30" },
      },
    },
    aShare: {
      overview: "上证指数收报3562.50点（+0.25%）；深证成指收报10317.81点（+0.42%）；创业板指收报2199.48点（+0.23%）。",
      sectors: ["网络安全概念掀涨停潮"],
      indices: [
        { name: "上证指数", value: "3562.50", changePct: "+0.25%" },
        { name: "深证成指", value: "10317.81", changePct: "+0.42%" },
        { name: "创业板指", value: "2199.48", changePct: "+0.23%" },
      ],
    },
    hk: {
      overview: "恒生指数收报22496.09点（+0.50%）；恒生科技收报3512.56点（+0.48%）。",
      sectors: ["光通信板块强势", "中际旭创涨超6%"],
      indices: [
        { name: "恒生指数", value: "22496.09", changePct: "+0.50%" },
        { name: "恒生科技", value: "3512.56", changePct: "+0.48%" },
      ],
    },
    us: {
      overview: "纳指跌0.61%领跌，三大指数小幅收低，科技股承压。",
      sectors: [],
    },
  };
  assert.equal(reportMod.isIndicatorOnlyOverview(r.stock_recap.aShare!.overview!), true);
  assert.equal(reportMod.isIndicatorOnlyOverview(r.stock_recap.hk!.overview!), true);
  assert.equal(reportMod.isIndicatorOnlyOverview(r.stock_recap.us!.overview!), false);
  const script = reportMod.assembleDecisionBriefingScript(r)!.script;
  assert.ok(script.includes("A股三大指数小幅收涨，网络安全概念掀涨停潮"), "A股改说方向+特殊板块");
  assert.ok(script.includes("港股主要指数小幅收涨，光通信板块强势，中际旭创涨超6%"), "港股改说方向+特殊板块");
  assert.ok(script.includes("美股纳指跌0.61%领跌，三大指数小幅收低，科技股承压"), "美股既有总结保持原样");
  assert.ok(!script.includes("收报3562") && !script.includes("收报22496"), "不得逐个念指数点位");
});
