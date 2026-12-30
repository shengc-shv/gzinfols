/**
 * 外发渠道单元测试（自 gzinfo tests/notify-wechat.test.ts 移植并扩展，2026-09-15；
 * 2026-09-17 移除公众号与企微自建应用用例 —— 两通道已永久下线，仅保留群机器人）。
 *
 * 覆盖：群机器人 webhook 发送与错误收集 / 文案组装（markdown 与 text）。
 *
 * 全部走注入的 fake fetch —— 零真实网络、零 mock 全局。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  redchipBriefOf,
  buildWecomMarkdown,
  buildWecomText,
  attentionLinesOf,
  ATTENTION_BRIEF_MAX,
  marketLinesOf,
  pushWecomWebhook,
  riskBriefOf,
  RISK_BRIEF_MAX,
} from "../lib/adapters/notify/wecom";

type FetchInput = Parameters<typeof fetch>[0];
type FetchInit = Parameters<typeof fetch>[1];

/** 按 URL 子串匹配返回预置 JSON 的 fake fetch */
function jsonFetch(routes: Record<string, unknown>): typeof fetch {
  return (async (input: FetchInput) => {
    const u = String(input);
    for (const [pat, body] of Object.entries(routes)) {
      if (u.includes(pat)) {
        return new Response(JSON.stringify(body), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
    }
    return new Response(JSON.stringify({}), { status: 404 });
  }) as typeof fetch;
}

test("pushWecomWebhook: text 默认（个人微信可读）+ 失败收集，@all 语序不变 等3项", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["pushWecomWebhook: text 默认（个人微信可读）+ 失败收集，@all 语序不变", async () => {
  let body: Record<string, unknown> | null = null;
  const ok = (async (input: FetchInput, init?: FetchInit) => {
    body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null;
    return new Response(JSON.stringify({ errcode: 0 }), { headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  const r = await pushWecomWebhook("https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=k", "内容", "https://x", ok);
  assert.equal(r.ok, true);
  assert.equal(r.sent, 1);
  const sent = body as unknown as Record<string, unknown>;
  assert.equal(sent.msgtype, "text");
  assert.deepEqual(sent.text, { content: "内容" });

  const bad = jsonFetch({ "/cgi-bin/webhook/send?": { errcode: 93000, errmsg: "invalid webhook key" } });
  const r2 = await pushWecomWebhook("https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=bad", "x", "https://x", bad);
  assert.equal(r2.ok, false);
  assert.match(r2.failed[0].reason, /errcode=93000/);
}],
    ["文案组装：markdown / text 都含今日核心、广东IPO 行与链接，且不含 markdown 语法污染 text", async () => {
  const md = buildWecomMarkdown("定调A", "2026-09-01", "https://x/2026-09-01/2026-09-01.html", "海柔创新递表");
  assert.ok(md.includes("📢 今日重点经营情报"));
  assert.ok(md.includes("【今日核心】定调A"));
  assert.ok(md.includes("🏦 广东IPO｜海柔创新递表"));
  assert.ok(md.includes("[点击查看完整经营情报 →](https://x/2026-09-01/2026-09-01.html)"));

  const txt = buildWecomText("定调A", "2026-09-01", "https://x/2026-09-01/2026-09-01.html", "海柔创新递表");
  assert.ok(txt.includes("【今日核心】定调A"));
  assert.ok(txt.includes("https://x/2026-09-01/2026-09-01.html"));
  // text 版不得含 markdown 标记（微信端会原样显示成噪音）
  assert.ok(!txt.includes("**") && !txt.includes("[") && !txt.includes("# "));

  // 核心与定调都缺 → 兜底提示
  assert.ok(buildWecomText("", "2026-09-01", "https://x").includes("今日暂无核心判断"));
  assert.ok(buildWecomMarkdown("", "2026-09-01", "https://x").includes("今日暂无核心判断"));
  // 超长 IPO 行截断 80 字
  const longIpo = buildWecomText("A", "2026-09-01", "https://x", "广".repeat(100));
  assert.ok(longIpo.includes("…"));
}],
    ["今日核心优先取 brief.core_judgment，缺省回退 hero_line（2026-12-01 sc）", async () => {
  const withCore = buildWecomText("旧定调A", "2026-12-01", "https://x", undefined, {
    coreLine: "今日核心判断一句。",
  });
  assert.ok(withCore.includes("【今日核心】今日核心判断一句。"), "有 core 用 core");
  assert.ok(!withCore.includes("旧定调A"), "core 存在时不带旧定调");

  const fallback = buildWecomText("旧定调A", "2026-12-01", "https://x");
  assert.ok(fallback.includes("【今日核心】旧定调A"), "无 core 回退 hero_line");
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

// ---------------------------------------------------------------------------
// 2026-10-07 sc 口径：新增「风险行」（30 字截断）与「股市通报行」（每市场一行），均可选
// ---------------------------------------------------------------------------

test("风险行（3 项合并）", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["风险行：一句话含「谁 + 什么事 + 影响什么」，影响面不得被截掉（2026-10-20 sc）", async () => {
  // 真实样本（10-20 store.json）。此前推送只取 topic「差异化考核或收紧零售指标」，
  // 读不出是谁说的、会影响什么 → sc 判为「太简洁」。
  const brief = riskBriefOf({
    topic: "差异化考核或收紧零售指标",
    evidence: "金融监管总局局长丁向群表示将研究完善差异化考核评价体系，考核导向存在调整可能。",
    impact:
      "若考核口径调整，个贷投放规模诉求、财富代销收入考核与风控不良容忍度的平衡方式都会变，分行指标分解与资源配置面临重估。",
  });
  assert.equal(
    brief,
    "金融监管总局局长丁向群表示将研究完善差异化考核评价体系，考核导向存在调整可能；分行指标分解与资源配置面临重估",
    "证据句（谁+什么事）+ 影响落点，用「；」连成一句",
  );
  // 2026-12-21 导读改版：风险置顶为「今日最该留意」，只取主干（分号前），影响面留给报告
  const line = buildWecomText("定调A", "2026-10-01", "https://x", undefined, { riskTopic: brief });
  assert.ok(line.includes("🚨 今日最该留意｜金融监管总局局长丁向群"), `应带主体：${line}`);
  assert.ok(!line.includes("分行指标分解与资源配置面临重估"), "导读版只取风险主干，影响面不进推送");
}],
    ["风险行：有主题才出现；无风险 → 整行不出现；老数据只有 topic 时回退", async () => {
  const withRisk = buildWecomText("定调A", "2026-10-01", "https://x", undefined, {
    riskTopic: "韩国多家银行客户数据泄露",
  });
  assert.ok(withRisk.includes("🚨 今日最该留意｜韩国多家银行客户数据泄露"));

  const noRisk = buildWecomText("定调A", "2026-10-01", "https://x", undefined, { riskTopic: "" });
  assert.ok(!noRisk.includes("今日最该留意"), "无风险 → 不出风险行");
  // 完全不传 extra（既有调用点）→ 同样不出
  assert.ok(!buildWecomText("A", "2026-10-01", "https://x").includes("今日最该留意"));

  // 老数据（缺 evidence/impact）→ 回退 topic；无 risk 对象 → 空
  assert.equal(riskBriefOf({ topic: "某风险主题" }), "某风险主题");
  assert.equal(riskBriefOf(null), "");
}],
    ["风险行：超长在分句边界截断，不硬切成半句", async () => {
  const long = buildWecomText("定调A", "2026-10-01", "https://x", undefined, {
    riskTopic: "风".repeat(120),
  });
  // 导读版：风险只取主干（分号前），「风」重复无分号 → 整段作为主干，不再做 90 字截断
  const body = long.split("🚨 今日最该留意｜")[1].split("\n")[0];
  assert.ok(body.length > 0, `超长风险仍应出现主干：${body.slice(0, 20)}`);

  // 断在标点：拼装后超长时，最后一个逗号之后的内容被丢弃（不留半句）
  const cut = riskBriefOf({
    topic: "T",
    evidence: "甲".repeat(50) + "，" + "乙".repeat(50),
    impact: "丙".repeat(30),
  });
  assert.ok(cut.endsWith("…"), "超长应有省略号");
  assert.ok(!cut.includes("乙"), "标点后过长内容应整体丢弃，而不是硬切出半句「乙」");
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

test("股市行（3 项合并）", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["股市行：未开市市场整行隐藏，仅输出开市市场（2026-12-28 sc）", async () => {
  const lines = marketLinesOf({
    aShare: { indices: [{ name: "上证指数", value: "3842.20", changePct: "+0.31%" }] },
    hk: { indices: [{ name: "恒生指数", value: "24280.56", changePct: "+1.00%" }] },
    us: { indices: [{ name: "纳斯达克", value: "27599.89", changePct: "+0.45%" }] },
    marketStatus: {
      markets: {
        aShare: { fresh: false, dataDate: "2026-09-30" },
        hk: { fresh: true, dataDate: "2026-10-06" },
        us: { fresh: true, dataDate: "2026-10-06" },
      },
    },
  });
  assert.deepEqual(lines, ["📈 港股｜恒指 🔴▲1.00%", "📈 美股｜纳指 🔴▲0.45%"]);
  // 三市全未开市 → 股市段整体消失
  assert.deepEqual(
    marketLinesOf({
      marketStatus: {
        markets: {
          aShare: { fresh: false, dataDate: "2026-12-18" },
          hk: { fresh: false, dataDate: "2026-12-18" },
          us: { fresh: false, dataDate: "2026-12-18" },
        },
      },
    }),
    [],
  );
}],
    ["股市行：text 版三角不着色，颜色用 🔴/🟢 圆点标在数字上（中国口径红涨绿跌）", async () => {
  const [line] = marketLinesOf({
    aShare: {
      indices: [
        { name: "上证指数", changePct: "+0.31%" },
        { name: "深证成指", changePct: "-0.11%" },
        { name: "创业板指", changePct: "-0.23%" },
      ],
    },
  });
  assert.equal(line, "📈 A股｜上证 🔴▲0.31% · 深成 🟢▼0.11% · 创业板 🟢▼0.23%");
}],
    ["股市行：无 indices 退到 overview（50 字截断）；完全没有数据写「暂无数据」而非「未开市」", async () => {
  const lines = marketLinesOf({ us: { overview: "三大指数集体收涨，标普领涨。" } });
  assert.equal(lines[2], "📈 美股｜三大指数集体收涨，标普领涨。");

  const noData = marketLinesOf({});
  assert.deepEqual(noData, ["📈 A股｜暂无数据", "📈 港股｜暂无数据", "📈 美股｜暂无数据"]);
  // 整个 stock_recap 缺失 → 整块不出现（可选）
  assert.deepEqual(marketLinesOf(null), []);
  assert.deepEqual(marketLinesOf(undefined), []);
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

test("组装顺序（无关注段时）：最该留意 → 今日核心兜底 → 股市 → 广东IPO → 红筹 → 链接；缺省时自动收缩", () => {
  const full = buildWecomText("定调A", "2026-10-07", "https://x", "广东IPO一行", {
    riskTopic: "某风险主题",
    stockRecap: { aShare: { indices: [{ name: "上证指数", changePct: "+0.31%" }] } },
    redchipLine: "🚩 红筹简讯｜近 7 日无新动向 · 在册 39 家",
  });
  const iHero = full.indexOf("【今日核心】");
  const iMarket = full.indexOf("📈 A股");
  const iTop = full.indexOf("🚨 今日最该留意");
  const iIpo = full.indexOf("🏦 广东IPO");
  const iRedchip = full.indexOf("🚩 红筹简讯");
  const iLink = full.indexOf("👉 完整报告：");
  assert.ok(
    iTop < iHero && iHero < iMarket && iMarket < iIpo && iIpo < iRedchip && iRedchip < iLink,
    `顺序应为 最该留意 → 核心兜底 → 股市 → IPO → 红筹 → 链接：\n${full}`,
  );

  // 无红筹 → 整行不出现（不输出空壳）
  const noRedchip = buildWecomText("定调A", "2026-12-01", "https://x");
  assert.ok(!noRedchip.includes("红筹简讯"), "红筹为空 → 不出该段");

  // markdown 版同样含股市/风险行（涨跌在 markdown 里带颜色标记）
  const md = buildWecomMarkdown("定调A", "2026-10-07", "https://x", undefined, {
    riskTopic: "某风险主题",
    stockRecap: { hk: { indices: [{ name: "恒生科技", changePct: "-0.94%" }] } },
  });
  assert.ok(md.includes('📈 港股｜恒生科技 ▼<font color="info">0.94%</font>'));
  assert.ok(md.includes("🚨 今日最该留意｜某风险主题"));
});

// ---------------------------------------------------------------------------
// 2026-12-20 sc：管理层关注放回通知（六段：核心 → 关注 → 股市 → 风险 → IPO → 红筹）
// ---------------------------------------------------------------------------

test("管理层关注行：单条单行、多条编号逐行、空/缺省整段不出现、超长按句界收口 等2项", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["管理层关注行：单条单行、多条编号逐行、空/缺省整段不出现、超长按句界收口", async () => {
  assert.deepEqual(attentionLinesOf([]), []);
  assert.deepEqual(attentionLinesOf(null), []);
  assert.deepEqual(attentionLinesOf(undefined), []);
  assert.deepEqual(attentionLinesOf([{ topic: "   " }]), []);

  const one = attentionLinesOf([{ topic: "小微普惠方面：中行广东分行创新模式破题小微融资，需评估本地客群竞争影响" }]);
  assert.deepEqual(one, ["🎯 管理层关注｜小微普惠方面：中行广东分行创新模式破题小微融资，需评估本地客群竞争影响"]);

  const many = attentionLinesOf([
    { topic: "第一条关注" },
    { topic: "第二条关注" },
    { topic: "第三条关注" },
    { topic: "第四条应被截掉" },
  ]);
  assert.equal(many.length, 4, "标题行 + 最多 3 条");
  assert.equal(many[0], "🎯 管理层关注");
  assert.ok(many[1].startsWith("① 第一条关注") && many[2].startsWith("② 第二条关注") && many[3].startsWith("③ 第三条关注"));
  assert.ok(!many.some((l) => l.includes("第四条")), "超过 3 条丢弃");

  const long = attentionLinesOf([{ topic: "这是一条很长的管理层关注主题，".repeat(12) }]);
  const text = long[0].replace(/^🎯 管理层关注｜/, "");
  assert.ok(text.length <= ATTENTION_BRIEF_MAX + 1, `单条应截到 ${ATTENTION_BRIEF_MAX} 字内：${text.length}`);
  assert.ok(text.endsWith("…"), "超长以省略号收口");
}],
    ["组装顺序（含管理层关注）：最该留意 → 核心兜底 → 关注 → 股市 → IPO → 红筹 → 链接", async () => {
  const extra = {
    coreLine: "今日核心一句。",
    attention: [{ topic: "小微普惠方面：中行广东分行创新模式破题小微融资" }],
    riskTopic: "某风险主题",
    stockRecap: { aShare: { indices: [{ name: "上证指数", changePct: "+0.31%" }] } },
    redchipLine: "🚩 红筹简讯｜今日动向 1 家（某公司）",
  };
  for (const build of [buildWecomText, buildWecomMarkdown]) {
    const full = build("定调A", "2026-12-20", "https://x/2026-12-20/2026-12-20.html", "广东IPO一行", extra);
    const iCore = full.indexOf("【今日核心】今日核心一句。");
    const iAttn = full.indexOf("🎯 管理层关注｜小微普惠方面");
    const iMarket = full.indexOf("📈 A股");
    const iTop = full.indexOf("🚨 今日最该留意");
    const iIpo = full.indexOf("🏦 广东IPO");
    const iRedchip = full.indexOf("🚩 红筹简讯");
    assert.ok(
      iTop >= 0 && iTop < iCore && iCore < iAttn && iAttn < iMarket && iMarket < iIpo && iIpo < iRedchip,
      `顺序应为 最该留意 → 核心 → 关注 → 股市 → IPO → 红筹：\n${full}`,
    );
    assert.ok(!full.includes("【管理层关注】"), "文本版不得出现 markdown 标记");
  }
  // 关注为空 → 整段不出现（老报告兼容）
  const noAttn = buildWecomText("定调A", "2026-12-20", "https://x", undefined, { attention: [] });
  assert.ok(!noAttn.includes("管理层关注"));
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

// ---------------------------------------------------------------------------
// 2026-10-08 sc 口径：涨用红色三角、跌用绿色三角
// ---------------------------------------------------------------------------

test("涨跌着色：markdown 版三角不着色、数字着色（涨 warning 红 / 跌 info 绿） 等3项", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["涨跌着色：markdown 版三角不着色、数字着色（涨 warning 红 / 跌 info 绿）", async () => {
  const md = buildWecomMarkdown("定调A", "2026-10-08", "https://x", undefined, {
    stockRecap: {
      hk: {
        indices: [
          { name: "恒生指数", changePct: "+1.00%" },
          { name: "恒生科技", changePct: "-0.94%" },
        ],
      },
    },
  });
  assert.ok(md.includes('▲<font color="warning">1.00%</font>'), "涨 → 三角无色、数字红");
  assert.ok(md.includes('▼<font color="info">0.94%</font>'), "跌 → 三角无色、数字绿");
  assert.ok(!/<font color="[a-z]+">[▲▼]<\/font>/.test(md), "三角本身不得被着色");
  // 企业微信 markdown 只认 info/comment/warning 三个颜色值，不得出现 hex 或其它值
  assert.ok(!/<font color="(?!info|comment|warning)/.test(md), "不得用企微不认的颜色值");
}],
    ["text 版不得出现 <font> 标签（微信端会原样显示成噪音），颜色只能用 emoji 圆点表达", async () => {
  const txt = buildWecomText("定调A", "2026-10-08", "https://x", undefined, {
    stockRecap: { us: { indices: [{ name: "纳斯达克", changePct: "+0.45%" }] } },
  });
  assert.ok(txt.includes("📈 美股｜纳指 🔴▲0.45%"));
  assert.ok(txt.includes("🟢▼") === false, "本用例只有上涨，不应出现绿点");
  assert.ok(!txt.includes("<font"), "text 消息不支持颜色，不得带 font 标签");
  assert.ok(!txt.includes("</font>"));
}],
    ["未开市行隐藏；退 overview 的行不带任何颜色标记", async () => {
  const md = buildWecomMarkdown("定调A", "2026-10-08", "https://x", undefined, {
    stockRecap: {
      us: { overview: "三大指数集体收涨。" },
      marketStatus: { markets: { aShare: { fresh: false, dataDate: "2026-09-30" } } },
    },
  });
  assert.ok(!md.includes("未开市"), "未开市行隐藏");
  assert.ok(md.includes("📈 美股｜三大指数集体收涨。"));
  assert.ok(!/\|\|.*<font/.test(md));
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

test("行情取数失败 → 推送显示「因网络异常未获取成功」，不误报未开市（2026-12-25）", () => {
  const failed = {
    aShare: { overview: "沪指收涨。" },
    marketStatus: {
      markets: {
        aShare: { fresh: true, dataDate: "2026-12-24" },
        hk: { fresh: false, reason: "因网络异常未获取成功" },
        us: { fresh: false, reason: "因网络异常未获取成功" },
      },
    },
  };
  const lines = marketLinesOf(failed);
  assert.ok(lines.includes("📈 港股｜因网络异常未获取成功"));
  assert.ok(lines.includes("📈 美股｜因网络异常未获取成功"));
  assert.ok(!lines.some((l) => l.includes("未开市")), "故障市场不得标成未开市");

  const allFailed = buildWecomText("定调A", "2026-12-25", "https://x", undefined, {
    stockRecap: {
      marketStatus: {
        markets: {
          aShare: { fresh: false, reason: "因网络异常未获取成功" },
          hk: { fresh: false, reason: "因网络异常未获取成功" },
          us: { fresh: false, reason: "因网络异常未获取成功" },
        },
      },
    },
  });
  assert.ok(allFailed.includes("📈 A股｜因网络异常未获取成功"));
  assert.ok(allFailed.includes("📈 港股｜因网络异常未获取成功"));
  assert.ok(allFailed.includes("📈 美股｜因网络异常未获取成功"));
  assert.ok(!allFailed.includes("三市未开市"));
});

// ---------------------------------------------------------------------------
// 2026-12-01 sc 五段口径：红筹简讯（与页面/口播同源 redchipPanel）
// ---------------------------------------------------------------------------

test("红筹简讯只发真更新：存量台账/陈旧快照一律不出（2026-12-02 sc）", () => {
  const T = "2026-12-02";
  // ① 今日真有新动向（isNew 或 changedAt=当天）→ 出，最多列 2 个名字 + 等
  const active = redchipBriefOf({
    today: T, capturedAt: `${T}T07:00:00+08:00`,
    entries: [
      { nameCn: "某科技股份", isNew: true },
      { nameCn: "另一家", changedAt: `${T}T06:00:00+08:00` },
      { nameCn: "第三家", isNew: true },
    ],
  });
  assert.ok(active.includes("今日动向 3 家"));
  assert.ok(active.includes("某科技股份、另一家等"), "最多 2 个名字 + 等");
  assert.ok(!active.includes("在册"), "台账口径永不进推送");

  // ② 12-02 真实事故：entries=0 / 快照昨天的 / 在册 39 / 广东相关是旧的 → 整段消失
  const stale = redchipBriefOf({
    today: T, capturedAt: "2026-12-01T07:07:24+08:00",
    entries: [], lastChangedAt: "2026-11-28T07:09:15+08:00", ledgerCount: 39,
    gdAdjacent: [{ nameCn: "旧递表", submitDate: "2026-11-27" }],
  } as never);
  assert.equal(stale, "", "存量冒充今日增量 → 整段消失");

  // ③ 当天递表的广东相关申请（非红筹）→ 出，明确「非红筹」
  const gd = redchipBriefOf({
    today: T, capturedAt: `${T}T07:00:00+08:00`,
    gdAdjacent: [{ nameCn: "新递表", submitDate: T }],
  });
  assert.ok(gd.includes("今日新增广东相关申请 1 家（非红筹）"));
  assert.ok(gd.includes("新递表"));

  // ④ 当天跑了快照但确实无新增 → 整段消失，⛔ 不出「今日核查无新增」空提示
  const checked = redchipBriefOf({ today: T, capturedAt: `${T}T07:00:00+08:00`, entries: [], ledgerCount: 39 } as never);
  assert.equal(checked, "", "无信息就整段拿掉，不用告诉用户今天没有");

  // ⑤ 全空 / 无锚点 → 空串
  assert.equal(redchipBriefOf({ entries: [], gdAdjacent: [] }), "");
  assert.equal(redchipBriefOf(null), "");
  assert.equal(redchipBriefOf(undefined), "");

  // ⑥ 长企业名截断
  const longName = redchipBriefOf({
    today: T, capturedAt: `${T}T07:00:00+08:00`,
    entries: [{ nameCn: "很".repeat(30), isNew: true }],
  });
  assert.ok(longName.includes("…"));
});

// —— 2026-12-28 sc：推送=一屏导读（落点换商机洞察、未开市隐藏）——
test("导读结构（2026-12-28 精简）：最该留意 → 今日焦点 → 商机洞察 → 简讯速览 → IPO → 其余 → 链接；未开市隐藏 等3项", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["导读结构（2026-12-28 精简）：最该留意 → 今日焦点 → 商机洞察 → 简讯速览 → IPO → 其余 → 链接；未开市隐藏", async () => {
  const stock = {
    marketStatus: { markets: { aShare: { fresh: false, dataDate: "2026-12-18" }, hk: { fresh: false, dataDate: "2026-12-18" }, us: { fresh: false, dataDate: "2026-12-18" } } },
  };
  for (const build of [buildWecomText, buildWecomMarkdown]) {
    const full = build("定调A", "2026-12-28", "https://x", "柳鑫股份注册发行", {
      riskHeadline: "私募停兑引发代销投诉风险",
      focusLines: ["年终奖代发争夺提前启动", "全球央行加息节奏分化"],
      insightLines: ["宠物卡面切入年轻客群", "盗刷责任划分提示卡片风控留痕"],
      glanceLines: ["事关地方债、房地产、就业增收", "国有大行发力，银行ETF逆市收涨…"],
      takeawayLine: "年末窗口拼的是资金留存与配置口径。",
      stockRecap: stock,
      remainingCount: 20,
    });
    const iTop = full.indexOf("🚨 今日最该留意｜私募停兑");
    const iFocus = full.indexOf("【今日焦点】");
    const iInsight = full.indexOf("💡 商机洞察");
    const iGlance = full.indexOf("【简讯速览】");
    const iIpo = full.indexOf("🏦 广东IPO");
    const iRest = full.indexOf("其余 20 条");
    const iLink = full.lastIndexOf("https://x");
    assert.ok(
      iTop >= 0 && iTop < iFocus && iFocus < iInsight && iInsight < iGlance && iGlance < iIpo && iIpo < iRest && iRest < iLink,
      `导读顺序：最该留意→焦点→商机洞察→简讯速览→IPO→其余→链接：\n${full}`,
    );
    assert.ok(full.includes("· 宠物卡面切入年轻客群"), "商机洞察条目进推送");
    assert.ok(full.includes("· 事关地方债、房地产、就业增收"), "简讯速览条目进推送");
    assert.ok(!full.includes("【落点】"), "落点已由商机洞察替代");
    assert.ok(!full.includes("【值得一扫】"), "值得一扫已改名为简讯速览");
    assert.ok(!full.includes("📈"), "三市未开市 → 股市段整段隐藏");
    assert.ok(!full.includes("今日核心"), "有焦点时不出【今日核心】兜底段");
    assert.ok(!full.includes("⚠️ 建议"), "方案3：不替读者判断看不看");
  }
}],
    ["商机洞察/简讯速览：全量输出不截断（2026-12-30 对齐页面）、空值剔除；焦点最多 4 条", async () => {
  const txt = buildWecomText("定调A", "2026-12-28", "https://x", undefined, {
    focusLines: ["1", "2", "3", "4", "5"],
    insightLines: ["商机一", "  ", "商机二", "商机三", "商机四", "商机五"],
    glanceLines: ["速览一", " ", "速览二", "速览三", "速览四"],
  });
  assert.ok(!txt.includes("· 5"), "焦点最多 4 条");
  for (const t of ["商机一", "商机二", "商机三", "商机四", "商机五"]) {
    assert.ok(txt.includes(`· ${t}`), `商机洞察不得截 3 条，缺少 ${t}`);
  }
  for (const t of ["速览一", "速览二", "速览三", "速览四"]) {
    assert.ok(txt.includes(`· ${t}`), `简讯速览不得截 3 条，缺少 ${t}`);
  }
  assert.ok(txt.indexOf("💡 商机洞察") < txt.indexOf("【简讯速览】"), "简讯速览在商机洞察之后");
}],
    ["微信 text 2048 字节兜底：超限才从简讯速览→商机洞察尾部收起，并计入其余条数", async () => {
  const insightLines = Array.from({ length: 5 }, (_, i) => `商机洞察条目第${i + 1}条：${"用于测试字节上限边界情况".repeat(10)}`);
  const glanceLines = Array.from({ length: 8 }, (_, i) => `简讯速览标题第${i + 1}条：${"用于测试字节上限边界情况".repeat(5)}`);
  const txt = buildWecomText("定调A", "2026-12-30", "https://shengc-shv.github.io/gzinfols/2026-12-30/2026-12-30.html", undefined, {
    focusLines: ["焦点一", "焦点二", "焦点三", "焦点四"],
    insightLines,
    glanceLines,
    remainingCount: 10,
  });
  assert.ok(Buffer.byteLength(txt, "utf8") <= 2048, `不得超过企业微信 2048 字节：${Buffer.byteLength(txt, "utf8")}`);
  assert.ok(txt.includes("💡 商机洞察"), "商机洞察段仍保留");
  assert.ok(/其余 \d+ 条见完整报告/.test(txt), "被收起的条目计入其余条数");
  const m = txt.match(/其余 (\d+) 条见完整报告/);
  assert.ok(Number(m?.[1] ?? 0) > 10, "其余条数应因收起而增加");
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

test("导读降级：无焦点时用核心判断兜底；无风险无落点无股市 → 整段消失不空转（2026-12-21） 等2项", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["导读降级：无焦点时用核心判断兜底；无风险无落点无股市 → 整段消失不空转（2026-12-21）", async () => {
  const full = buildWecomText("定调A", "2026-12-21", "https://x", undefined, {
    coreLine: "今日核心判断一句。",
    focusLines: [],
  });
  assert.ok(full.includes("【今日核心】今日核心判断一句。"), "焦点缺失 → 核心判断兜底");
  assert.ok(!full.includes("🚨") && !full.includes("【落点】") && !full.includes("📈"), "无素材的段不出");

  const bare = buildWecomText("定调A", "2026-12-21", "https://x");
  assert.ok(bare.includes("【今日核心】定调A"), "全缺省 → 至少保留定调");
  assert.ok(!bare.includes("其余"), "无 remainingCount 不出收口行");
}],
    ["最该留意：优先 riskHeadline 短主题；缺字段时回退 riskTopic 主干并 30 字收口（2026-12-21）", async () => {
  const withHead = buildWecomText("A", "2026-12-21", "https://x", undefined, {
    riskHeadline: "私募停兑引发代销投诉风险",
    riskTopic: "百亿私募友山私募停兑，投资者称7月以来多次要求兑付未果，上市公司亦踩雷；风控需排查",
  });
  assert.ok(withHead.includes("🚨 今日最该留意｜私募停兑引发代销投诉风险"), "短主题优先");
  assert.ok(!withHead.includes("投资者称7月"), "长句不进导读");

  const fallback = buildWecomText("A", "2026-12-21", "https://x", undefined, {
    riskTopic: "风".repeat(120),
  });
  const head = fallback.split("🚨 今日最该留意｜")[1].split("\n")[0];
  assert.ok(head.length <= 31, `回退主干 ≤30 字+省略号：${head.length}`);
  assert.ok(head.endsWith("…"), "超长以省略号收口");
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

// —— 2026-12-28 sc：导读排版精简（组间单空行、组内紧贴、链接单行）——
test("导读排版：组间单空行、组内紧贴、链接与引导语合一行 等2项", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["导读排版：组间单空行、组内紧贴、链接与引导语合一行", async () => {
  const full = buildWecomText("定调A", "2026-12-28", "https://x", "广东IPO一行", {
    riskHeadline: "某风险主题",
    focusLines: ["焦点一", "焦点二"],
    insightLines: ["商机一", "商机二"],
    glanceLines: ["速览一", "速览二"],
    stockRecap: { aShare: { indices: [{ name: "上证指数", changePct: "+0.12%" }] } },
    remainingCount: 20,
  });
  assert.ok(full.startsWith("📢 今日重点经营情报 · 2026-12-28（周一）\n\n"), "标题与日期合并一行");
  assert.ok(full.includes("· 焦点一\n· 焦点二"), "组内条目紧贴");
  assert.ok(full.includes("· 焦点二\n\n💡 商机洞察"), "焦点组与商机洞察组之间有空行");
  assert.ok(full.includes("· 商机二\n\n【简讯速览】"), "商机洞察与简讯速览组之间有空行");
  assert.ok(full.includes("· 速览二\n\n📈"), "简讯速览与收口信息块之间有空行");
  assert.ok(full.includes("其余 20 条见完整报告\n\n👉 完整报告：https://x"), "收口与链接间空行且链接单行");
  assert.ok(!full.includes("\n\n\n"), "无连续多余空行");
}],
    ["通知各段与页面同源同量（2026-12-30 事故回归）：商机洞察 5 条 / 简讯速览 2 条逐条进推送", async () => {
  const { buildReportDigest } = await import("../lib/adapters/notify/report-digest");
  const mkItem = (n: number) => ({
    title_cn: `速览标题${n}：用于验证与页面同量`,
    url: `https://example.test/g${n}`,
    source: "某媒体",
    source_type: "media",
    date: "12/29",
    summary: "",
    importance: 3,
    rank: n,
    tags: [],
    locale: "national",
  });
  const report = {
    date: "2026-12-30",
    hero_line: "",
    brief: {
      core_judgment: "核心判断",
      core_takeaway: "",
      priorities: [1, 2, 3, 4].map((n) => ({
        short: `焦点${n}`,
        title: `焦点标题${n}`,
        url: `https://example.test/p${n}`,
        why: "",
        action: "",
      })),
    },
    insights: [1, 2, 3, 4, 5].map((n) => ({
      topic: `商机主题${n}`,
      impact: `影响${n}`,
      sources: [{ title: `来源${n}`, url: `https://example.test/i${n}` }],
    })),
    must_read: [],
    attention: [],
    stock_recap: { aShare: { overview: "沪指收涨" } },
    sections: {
      gz_local: [],
      biz_insight: [mkItem(1), mkItem(2)],
      policy_market: [],
      tech: [],
      ipo: [],
    },
  } as unknown as Parameters<typeof buildReportDigest>[0];
  const d = buildReportDigest(report, "2026-12-30");
  assert.equal(d.insightLines.length, 5, "商机洞察应为页面同量 5 条（不得截 3 条）");
  assert.equal(d.glanceLines.length, 2, "简讯速览应为页面同量 2 条（不得跨段去重吃掉）");
  assert.deepEqual(d.stockRecap, { aShare: { overview: "沪指收涨" } }, "股市复盘取自报告 JSON，与页面同源");
  const txt = buildWecomText("", "2026-12-30", "https://x", undefined, d);
  for (let n = 1; n <= 5; n++) assert.ok(txt.includes(`· 商机主题${n}`), `缺少商机主题${n}`);
  for (let n = 1; n <= 2; n++) assert.ok(txt.includes(`· 速览标题${n}`), `缺少速览标题${n}`);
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
