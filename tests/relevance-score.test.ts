/**
 * 分行相关性评分层 功能测试（客户中心护栏）
 *
 * 验证：评分器把「直击分行核心业务(住房金融/信贷/客群/财富/私行)的国家政策」顶到必读，
 * 把「与银行零售无关」的软资讯(获奖/出口) 沉到 drop；
 * 广州本地监管/合规事件 → 风险必读。
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  scoreBranchRelevance,
  rankByRelevance,
  timelinessFactor,
  isNationalPolicyText,
  isPolicyFirstRelease,
} from "../lib/services/select/filters/relevance-score";

// 真实同题报道（2026-08-28 央行、金监总局联合发文）
const MORTGAGE_40Y = {
  title: "央行、金监总局：个人住房贷款期限由最长30年延长至40年",
  category: "gz",
  subcategory: "cn-finance",
  sourceId: "21jingji-finance",
  summary: "个人住房贷款最长期限由30年延长至40年，存量房贷可协商重组。",
};

test("房贷40年：国家核心监管+分行核心业务 → 必读置顶（硬规则A） 等3项", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["房贷40年：国家核心监管+分行核心业务 → 必读置顶（硬规则A）", async () => {
  const r = scoreBranchRelevance(MORTGAGE_40Y);
  assert.equal(r.tier, "must_read");
  assert.equal(r.vertical, "must_read");
  assert.ok(r.override, "硬规则A应触发");
  // 住房金融已并入信贷（2026-08-29 用户拍板：信贷 = 房贷/消费贷/小微贷）
  assert.ok(r.businessLines.includes("信贷"));
}],
    ["美联储黄金跌：权威但非政策动作 → 仅为 insight，不占必读位", async () => {
  const r = scoreBranchRelevance({
    title: "深夜，美联储主席发声！黄金大跌、芯片巨头重挫",
    category: "finance",
    subcategory: "cn-finance",
    sourceId: "sina-finance",
  });
  // 财富线命中但可行动性不足（市场数据，非政策动作）→ 封顶 insight
  assert.equal(r.tier, "insight");
  assert.ok(!r.businessLines.includes("信贷"));
}],
    ["房贷40年 评分应高于 美联储黄金跌（客户中心排序不被市场噪声压过）", async () => {
  const a = scoreBranchRelevance(MORTGAGE_40Y).score;
  const b = scoreBranchRelevance({
    title: "深夜，美联储主席发声！黄金大跌、芯片巨头重挫",
    category: "finance",
    subcategory: "cn-finance",
    sourceId: "sina-finance",
  }).score;
  assert.ok(a > b, `房贷(${a}) 应高于 美联储黄金(${b})`);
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

test("信托地产新规（金监总局发文+房地产/信托）→ 必读 等3项", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["信托地产新规（金监总局发文+房地产/信托）→ 必读", async () => {
  const r = scoreBranchRelevance({
    title: "国家金融监督管理总局印发《信托公司开展房地产领域信托业务管理办法（试行）》",
    category: "finance",
    subcategory: "cn-finance",
    sourceId: "stcn",
  });
  assert.equal(r.tier, "must_read");
  assert.ok(r.businessLines.includes("信贷"));
}],
    ["消费贷贴息（信贷+贴息动作）→ 必读", async () => {
  const r = scoreBranchRelevance({
    title: '实探消费贷贴息“扩围提额” 银行：系统已自动适配',
    category: "finance",
    subcategory: "cn-finance",
    sourceId: "sina-finance",
  });
  assert.equal(r.tier, "must_read");
  assert.ok(r.businessLines.includes("信贷"));
}],
    ["反例(用户红线)：科学探索奖获奖 → drop（与客群/财富/信贷无关）", async () => {
  const r = scoreBranchRelevance({
    title: "科学探索奖50位青年获奖",
    category: "tech",
    subcategory: "tech",
    sourceId: "stcn",
  });
  assert.equal(r.tier, "drop");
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

test("反例(用户红线)：机器人出口动态 → 不进必读/商机 等3项", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["反例(用户红线)：机器人出口动态 → 不进必读/商机", async () => {
  const r = scoreBranchRelevance({
    title: "欧洲市场欢迎中国机器人",
    category: "tech",
    subcategory: "tech",
    sourceId: "sina-finance",
  });
  assert.ok(r.tier === "drop" || r.tier === "context");
}],
    ["交行广东分行罚单：广州本地监管事件 → 风险必读（硬规则B）", async () => {
  const r = scoreBranchRelevance({
    title: "交通银行广东分行及三支行共被罚130万，涉个人贷款业务违规等",
    category: "finance",
    subcategory: "cn-finance",
    sourceId: "cnfin",
  });
  assert.equal(r.tier, "must_read");
  assert.equal(r.vertical, "risk");
  assert.ok(r.override, "硬规则B应触发");
  assert.ok(r.locality >= 0.9);
}],
    ["广州社零回暖：客群线+广州本地 → insight", async () => {
  const r = scoreBranchRelevance({
    title: "广州7月社零同比增长5.2% 消费回暖",
    category: "gz",
    subcategory: "cn-finance",
    sourceId: "21jingji-finance",
  });
  assert.equal(r.tier, "insight");
  assert.ok(r.businessLines.includes("客群"));
  assert.ok(r.locality >= 1.0);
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

test("rankByRelevance：房贷40年在同批里排第一 等2项", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["rankByRelevance：房贷40年在同批里排第一", async () => {
  const ranked = rankByRelevance([
    { title: "深夜，美联储主席发声！黄金大跌、芯片巨头重挫", category: "finance", sourceId: "sina-finance" },
    MORTGAGE_40Y,
    { title: "科学探索奖50位青年获奖", category: "tech", sourceId: "stcn" },
    { title: "交通银行广东分行及三支行共被罚130万，涉个人贷款业务违规等", category: "finance", sourceId: "cnfin" },
  ]);
  assert.equal(ranked[0].article.title, MORTGAGE_40Y.title);
  assert.equal(ranked[0].relevance.tier, "must_read");
}],
    ["重大IPO发行/申购（燧原科技型）→ 财富商机，不再误判无关联（2026-08-31 用户核查）", async () => {
  // 燧原科技(688801.SH)是上海企业、非广东，不进「广东地区IPO」板块；
  // 但「科创板IPO发行价142.18元、9/2申购」对本行财富管理（打新配置/新股申购客户触达）
  // 是明确商机，按业务相关性红线应保留。修复前财富线词表缺 新股/IPO/打新/申购/发行价，
  // 燧原被算成 businessLines=[]、score 21~25、tier drop/context 而消失。
  const r = scoreBranchRelevance({
    title: "燧原科技：IPO发行价格142.18元／股 申购日为2026年9月2日",
    category: "finance",
    sourceId: "cnfin",
  });
  assert.ok(r.businessLines.includes("财富"), "重大IPO/新股申购应命中财富线");
  assert.ok(r.tier !== "drop", `补词表前 tier=context/drop，修复后应保留（实际 ${r.tier}）`);
  assert.ok(
    r.tier === "insight" || r.tier === "must_read",
    `应至少 insight（实际 ${r.tier}, score=${r.score}）`,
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

// ---------------------------------------------------------------------------
// 2026-10-04 sc：RSS 栏目标识不参与业务线匹配（选「局部剥离」方案）
// ---------------------------------------------------------------------------

test("RSS 栏目标识（含「·」）不参与业务线匹配 —— 频道名不是内容属性 等2项", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["RSS 栏目标识（含「·」）不参与业务线匹配 —— 频道名不是内容属性", async () => {
  // 实证（10-04）：一条**市政项目**「广州琶洲南 CBD 高空立体公共客厅项目获批」，
  // 摘要开头是「【21财经·粤港澳】」→ 其中「粤港澳」命中**跨境线**（权重 1.0）→
  // 得 76~80 insight，在 exec 池里排第 2。而它与零售业务毫无关系。
  // 注意：**只传 title 测不出来**（栏目标识在 excerpt 里），所以必须带 summary。
  const r = scoreBranchRelevance({
    title: "将24小时面向全社会普惠开放，广州琶洲南CBD高空立体公共客厅项目获批",
    summary: "【21财经·粤港澳】将24小时面向全社会普惠开放，广州琶洲南CBD高空立体公共客厅项目获批",
  });
  assert.ok(
    !r.businessLines.includes("跨境"),
    `「粤港澳」是频道名，不该命中跨境线（实际 ${r.businessLines.join("/") || "-"}）`,
  );
  assert.ok(r.score < 45, `市政项目不该进 insight（实际 ${r.score} / ${r.tier}）`);
}],
    ["通讯社署名（不含「·」）不被剥离 —— 权威度判定依赖它", async () => {
  // 【新华社】是**署名**不是栏目；`issuerScore` 靠它判权威度。
  // 剥离正则刻意只匹配「含『·』」的形式，故纯文字署名必须原样保留。
  const withTag = scoreBranchRelevance({
    title: "央行宣布降准0.5个百分点",
    summary: "【新华社】央行宣布降准0.5个百分点，释放长期资金",
  });
  const plain = scoreBranchRelevance({
    title: "央行宣布降准0.5个百分点",
    summary: "央行宣布降准0.5个百分点，释放长期资金",
  });
  assert.equal(
    withTag.score,
    plain.score,
    "【新华社】不参与业务线匹配 → 加与不加署名分数应一致",
  );
  assert.ok(withTag.businessLines.includes("信贷"), "降准仍应命中信贷线（业务线判定未被削弱）");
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
// S2（2026-10-06 sc 授权）：「重组」移出 POLICY_ACTION_RE
// ---------------------------------------------------------------------------
/**
 * 「重组」是**企业动作**不是政策动作，留在表里会让任何含它的企业稿戴上政策光环
 * （可行动性 0.9，与央行发文同级）。实测 10-05：全池 465 条含「重组」的仅 1 条 ——
 * 百威亚太内部重组 74 **must_read** → 66 **insight**（与同类港股快讯同档）。
 */
test("S2：「重组」不再算政策动作 —— 企业稿不戴政策光环 等2项", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["S2：「重组」不再算政策动作 —— 企业稿不戴政策光环", async () => {
  const r = scoreBranchRelevance({
    title: "港股异动 | 百威亚太(01876)跌超2% 内部重组及计提拨备将影响三季度利润",
  });
  assert.equal(r.actionability, 0.5, "可行动性应回落到 default，不再是 policy_action 的 0.9");
  assert.ok(
    !r.signals.some((s) => s.includes("政策/新规动作")),
    "不再触发 policy_action 信号",
  );
  assert.equal(r.tier, "insight", "改前为 must_read(74)，改后应与同类港股快讯同档");
  assert.equal(r.score, 66);
}],
    ["S2 反向守护：真·政策语境的「重组」仍由「发布/办法/通知」接管", async () => {
  const r = scoreBranchRelevance({
    title: "金融监管总局发布金融机构重组办法",
  });
  assert.equal(r.actionability, 0.9, "「发布」「办法」仍在 POLICY_ACTION_RE 内");
  assert.ok(r.signals.some((s) => s.includes("政策/新规动作")));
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
// S3（2026-10-06 sc 授权）：时效衰减
// ---------------------------------------------------------------------------
const NOW = new Date("2026-10-05T12:00:00+08:00");
const ago = (days: number) => new Date(NOW.getTime() - days * 86_400_000).toISOString();
const TITLE = "广州出台房贷贴息操作细则";

test("S3（3 项合并）", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["S3：衰减系数单调 —— ≤1天 1.0 / ≤2天 0.9 / 3天以上 0.8", async () => {
  const f = (d: number) => timelinessFactor({ title: "x", publishedAt: ago(d) }, NOW).factor;
  assert.equal(f(0.2), 1.0);
  assert.equal(f(0.99), 1.0);
  assert.equal(f(1.01), 0.9);
  assert.equal(f(1.99), 0.9);
  assert.equal(f(2.01), 0.8);
  assert.equal(f(30), 0.8);
}],
    ["S3：缺发布时间 / 未来时间戳 / 未注入 now → 一律不衰减", async () => {
  assert.equal(timelinessFactor({ title: "x" }, NOW).factor, 1, "缺发布时间");
  assert.equal(
    timelinessFactor({ title: "x", publishedAt: ago(-3) }, NOW).factor,
    1,
    "未来时间戳（源站时区错乱）不衰减也不抬升",
  );
  assert.equal(
    timelinessFactor({ title: "x", publishedAt: ago(9) }, undefined).factor,
    1,
    "未注入 now：保持纯函数与既有调用点行为逐字不变",
  );
}],
    ["S3：IPO 状态稿豁免时效衰减（状态 ≠ 新闻）", async () => {
  const byCat = timelinessFactor({ title: "x", publishedAt: ago(9), category: "gd-ipo" }, NOW);
  assert.equal(byCat.factor, 1);
  assert.equal(byCat.exempt, true);
  assert.equal(
    timelinessFactor({ title: "x", publishedAt: ago(9), subcategory: "ipo-tutoring" }, NOW).factor,
    1,
    "subcategory 以 ipo- 开头同样豁免",
  );
  // 反向：普通新闻不豁免
  assert.equal(
    timelinessFactor({ title: "x", publishedAt: ago(9), subcategory: "cn-finance" }, NOW).factor,
    0.8,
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

test("S3 端到端：同一条内容越旧分越低；不传 now 与改前逐字一致 等2项", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["S3 端到端：同一条内容越旧分越低；不传 now 与改前逐字一致", async () => {
  const fresh = scoreBranchRelevance({ title: TITLE, publishedAt: ago(0.5) }, { now: NOW });
  const day2 = scoreBranchRelevance({ title: TITLE, publishedAt: ago(1.5) }, { now: NOW });
  const old = scoreBranchRelevance({ title: TITLE, publishedAt: ago(9) }, { now: NOW });
  assert.ok(fresh.score > day2.score && day2.score > old.score, "分数应随年龄单调下降");
  assert.ok(old.signals.some((s) => s.startsWith("时效衰减")), "衰减要写进 signals（可解释性）");

  const legacy = scoreBranchRelevance({ title: TITLE, publishedAt: ago(9) });
  assert.equal(
    legacy.score,
    fresh.score,
    "不传 now：9 天前的稿与新鲜稿同分（既有调用点行为不变）",
  );
}],
    ["S3 已知取舍：硬规则置顶优先于新鲜度（锁定现状，非 bug）", async () => {
  const stale = scoreBranchRelevance({ ...MORTGAGE_40Y, publishedAt: ago(9) }, { now: NOW });
  assert.equal(stale.tier, "must_read", "override 用 Math.max(score, 84)，不受时效衰减影响");
  assert.equal(stale.score, 84);
  // 如需让旧政策稿也让位，需另行授权修改 finalScore 的兜底逻辑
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

// —— 2026-10-19 P0 补词（sc 授权）：7 期实测漏判 92 条里，业务线为空占 100% ——

test("竞对动态补银行全称：农业银行/交通银行 这类标题不再落 drop 等3项", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["竞对动态补银行全称：农业银行/交通银行 这类标题不再落 drop", async () => {
  const cases = [
    "农业银行：完成发行400亿元总损失吸收能力非资本债券",
    "交通银行全方位护航第140届广交会",
    "中国银行赋能全球贸易双向畅通合作大会在广州举行",
  ];
  for (const title of cases) {
    const r = scoreBranchRelevance({ title, category: "finance" });
    assert.ok(r.businessLines.includes("竞对动态"), `「${title}」应命中竞对动态`);
    assert.ok(r.score >= 45, `「${title}」应脱离 drop/context 低位，实际 ${r.score}`);
  }
}],
    ["政策信号线（权重 0.5 保守档）：命中后脱离 drop，权威/地域强的可到 insight", async () => {
  // 0.5 权重 = +22.5 分：原来的 21 分档升到 ~43（context），原文 42 分的能跨到 insight。
  // sc 选 0.5 是保守起步；要覆盖更多需提到 0.6（+27），见 7 期回放数据。
  const guo = scoreBranchRelevance({ title: "国常会部署深化拓展人工智能+", category: "finance" });
  assert.ok(guo.businessLines.includes("政策信号"), "国常会应命中政策信号");
  assert.notEqual(guo.tier, "drop", `应脱离 drop，实际 ${guo.score}`);
  assert.ok(guo.score >= 40, `应较补词前（21 分）明显提升，实际 ${guo.score}`);

  const pbc = scoreBranchRelevance({ title: "央行发布前三季度金融统计数据", category: "finance" });
  assert.ok(pbc.businessLines.includes("政策信号"));
  assert.ok(pbc.score >= 45, `权威发文方应能到 insight，实际 ${pbc.score}`);
}],
    ["政策信号不与信贷抢分：降准类仍按信贷（权重更高）计", async () => {
  const r = scoreBranchRelevance({ title: "央行降准0.5个百分点，释放长期资金约1万亿", category: "finance" });
  assert.equal(r.businessLines[0], "信贷", "最高权重线仍是信贷，政策信号不应顶替");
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

test("地域锚补本地场景名：广交会不再 loc=0 等2项", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["地域锚补本地场景名：广交会不再 loc=0", async () => {
  const r = scoreBranchRelevance({ title: "第140届广交会吸引境外采购商约34万名", category: "gz" });
  assert.equal(r.locality, 1.0, "广交会应按广州本地计");
}],
    ["回归保护：港澳类仍按跨境线强词计（sc 2026-10-03 口径不得被削弱）", async () => {
  const hk = scoreBranchRelevance({ title: "港股收评：恒指涨0.25% 内银股走强", category: "finance" });
  assert.equal(hk.businessLines[0], "跨境");
  assert.ok(hk.score >= 60, `港股类应保持高位，实际 ${hk.score}`);
  const fed = scoreBranchRelevance({ title: "美联储官员集体警示通胀依旧过高", category: "finance" });
  assert.equal(fed.businessLines[0], "跨境", "国际宏观仍走跨境线（未降级）");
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

/* ------------------------------------------------------------------ *
 * P0 / P1（2026-10-29 sc 授权）
 * ------------------------------------------------------------------ */

test("P0：外国央行（非美联储）压到媒体档以下，不得与中国央行同分 等3项", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["P0：外国央行（非美联储）压到媒体档以下，不得与中国央行同分", async () => {
  // 实测背景：改动前「加拿大央行加息25基点」= 87 分 must_read，与「中国人民银行加息」
  // 完全同分，10-29 池内并列第 1 → LLM 必然选进必读。
  const ca = scoreBranchRelevance({
    title: "加拿大央行加息25基点至2.5%",
    summary: "加拿大央行上调基准利率25个基点至2.5%",
  });
  const cn = scoreBranchRelevance({
    title: "中国人民银行加息25基点",
    summary: "中国人民银行上调基准利率25个基点",
  });
  assert.ok(ca.score < cn.score - 15, `加拿大央行必须明显低于中国央行（${ca.score} vs ${cn.score}）`);
  assert.notEqual(ca.tier, "must_read", `外国央行不得进必读档，实际 ${ca.tier}/${ca.score}`);
  assert.ok(ca.authority <= 0.42, `外国央行不作为发文方 → 权威只能是媒体档，实际 ${ca.authority}`);
  assert.ok(ca.actionability <= 0.5, `可行动性应封顶 0.5，实际 ${ca.actionability}`);

  const kr = scoreBranchRelevance({
    title: "韩央行警告AI投入放缓或减出口千亿",
    summary: "韩国央行警告：美巨头放缓AI投入，韩芯片出口或减千亿美元",
  });
  assert.ok(kr.authority <= 0.42, `韩国央行同样受压制，实际 ${kr.authority}`);
}],
    ["P0 反向守护：美联储维持媒体级、中国央行仍 0.95（sc 2026-10-03 口径不动）", async () => {
  const fed = scoreBranchRelevance({ title: "美联储宣布维持利率不变" });
  assert.equal(fed.authority, 0.42, "美联储仍是媒体档（10-03 口径）");
  // sc 2026-10-29：美联储影响大于加拿大/日本这类国家央行 → 排序上必须更高
  const ca = scoreBranchRelevance({ title: "加拿大央行加息25基点至2.5%" });
  assert.ok(fed.score >= ca.score, `美联储(${fed.score}) 不得低于加拿大央行(${ca.score})`);
  assert.ok(fed.tier !== "drop" && ca.tier !== "must_read", "两者都不得落到 drop / 不得进必读档");

  const pbc = scoreBranchRelevance({ title: "央行发布三季度金融机构贷款投向统计报告" });
  assert.equal(pbc.authority, 0.95, "中国央行权威档不得被外国央行规则带动");
  assert.equal(pbc.tier, "must_read");
}],
    ["P1：国家级政策词（特异词免守卫）脱离 drop", async () => {
  const tool = scoreBranchRelevance({
    title: "8000亿新型政策性金融工具投放完成，基建有望加速跑",
  });
  assert.ok(tool.businessLines.includes("政策信号"), "应命中政策信号线");
  assert.ok(tool.score >= 40, `应脱离 21 分 drop 档，实际 ${tool.score}`);

  const vouchers = scoreBranchRelevance({
    title: "商务部：消费品以旧换新带动销售额超2万亿元",
  });
  assert.ok(vouchers.businessLines.includes("政策信号"));
  assert.ok(vouchers.score >= 40, `实际 ${vouchers.score}`);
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

test("P1 守卫：地方促销稿的「以旧换新」不得沾国家级政策的光 等3项", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["P1 守卫：地方促销稿的「以旧换新」不得沾国家级政策的光", async () => {
  const local = scoreBranchRelevance({ title: "某商场以旧换新活动正式启动" });
  assert.ok(!local.businessLines.includes("政策信号"), "无发文主体 → 不算国家级政策");
  assert.ok(local.score < 25, `应留在 drop 档，实际 ${local.score}`);
}],
    ["P1 刻意不收「中期分红」：分红季样本缺失，先不加（sc 2026-10-29）", async () => {
  const div = scoreBranchRelevance({ title: "中期分红陆续兑现 银行股红利属性持续强化" });
  assert.ok(!div.businessLines.includes("政策信号"), "本版不收该词");
  const smallBank = scoreBranchRelevance({ title: "某农商行公布中期分红方案" });
  assert.ok(!smallBank.businessLines.includes("政策信号"), "单家小银行分红不得蹭政策线");
}],
    ["软资讯补「评选」：评奖通稿下沉，但「…揭晓」类正经新闻不得被误降", async () => {
  // 11-02 实测：纪念币评奖通稿 61 分 insight 进了商机（落不到任何客群/产品）
  const award = scoreBranchRelevance({
    title: "“最受群众喜爱的2025年贵金属纪念币”评选四大奖项揭晓",
  });
  assert.equal(award.actionability, 0.2, "评选类应落到软资讯档");
  assert.ok(award.score <= 55, `应下沉到候选线以下，实际 ${award.score}`);
  assert.notEqual(award.tier, "insight");

  // 反向守护：只加「评选」，⛔ 不能加裸「揭晓」（实测会误伤这三类正经新闻）
  for (const t of [
    "环球下周看点：AI巨头财报密集揭晓 美联储议息或为利率定调",
    "今夜无眠！美联储决议凌晨揭晓：暂停加息渐成共识",
  ]) {
    const r = scoreBranchRelevance({ title: t });
    assert.notEqual(r.actionability, 0.2, `不得被当软资讯：${t}`);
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

test("P0（2026-12-29）政策首发强加权：部委联合发文/草案三审/司法解释不得被挤出 LLM 视野", () => {
  const cases = [
    "八部门印发《关于金融支持服务业扩能提质的指导意见》",
    "银行业监督管理法修订草案三审稿提请审议",
    "最高法：人身险保单价值可成为执行标的",
    "理财公司现金管理类理财产品自律准则落地",
    "国家发展改革委、国家数据局关于开展数据赋能服务业扩能提质行动的通知",
  ];
  for (const title of cases) {
    const r = scoreBranchRelevance({ title, subcategory: "cn-policy" });
    assert.equal(isPolicyFirstRelease(title), true, `应识别为政策首发：${title}`);
    assert.equal(isNationalPolicyText(title), true, `应进 exec 池硬优先：${title}`);
    assert.ok(r.authority >= 0.9, `权威度应≥0.9：${title}`);
    assert.ok(r.actionability >= 0.85, `可行动性应≥0.85：${title}`);
    assert.ok(r.score >= 68, `应进入必读候选线：${title}，实际 ${r.score}`);
  }
  // 反向守卫：地方活动/单家机构不得蹭政策首发
  for (const title of ["某商场发布消费节活动实施方案", "某农商行印发内部管理办法"]) {
    assert.equal(isPolicyFirstRelease(title), false, `不得误抬：${title}`);
    assert.equal(isNationalPolicyText(title), false, `不得进 exec 政策硬优先：${title}`);
  }
});
