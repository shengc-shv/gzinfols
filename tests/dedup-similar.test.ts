/**
 * 标题相似度判重（lib/services/select/filters/dedup-similar.ts）单测。
 * 规则：同主题（相似度≥阈值）最多 maxPerTheme 条，同 tier 只留 1 条；
 * 保留优先级 T1 > T1.5 > T2 > 无等级；
 * 🔴 2026-10-05 改口径：**同 tier 内按内容价值分（scoreOf 注入）取舍，⛔ 不再按 publishedAt 最新**。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  dedupeByTitleSimilarity,
  titleSimilarity,
  sameEvent,
} from "../lib/services/select/filters/dedup-similar";
import type { ArticleInput } from "../lib/contracts/article";
import type { SourceTier } from "../lib/contracts/source";

const mk = (
  title: string,
  opts: { tier?: SourceTier; publishedAt?: string } = {},
): ArticleInput => ({
  sourceId: "test-src",
  publishedAt: new Date("2026-09-11T08:00:00Z"),
  source: "测试源",
  title,
  url: "https://x/" + encodeURIComponent(title),
  excerpt: "",
  category: "finance",
  isIpo: false,
  tier: opts.tier,
  ...(opts.publishedAt ? { publishedAt: new Date(opts.publishedAt) } : {}),
} as ArticleInput);

test("titleSimilarity：同主题变体标题相似度高，不同主题低 等3项", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["titleSimilarity：同主题变体标题相似度高，不同主题低", async () => {
  const hi = titleSimilarity("LPR下调，广州多家银行跟进", "广州多家银行跟进LPR下调");
  assert.ok(hi >= 0.7, `同主题变体应 ≥0.7，实际 ${hi.toFixed(2)}`);
  const lo = titleSimilarity("央行降准释放流动性", "美联储宣布加息25个基点");
  assert.ok(lo < 0.7, `不同主题应 <0.7，实际 ${lo.toFixed(2)}`);
}],
    ["sameEvent：只有**地域等泛用锚**凑满 2 锚 → 不得判同事件（sharedSubjectAnchors 守卫）", async () => {
  // 全部为 2026-10-05 真实池中的误并样例（原口径 sameEvent=true，把毫不相干的两条并成一簇）
  const cases: Array<[string, string]> = [
    ["国庆假期期间，广州南沙口岸汽车出口顺畅", "广州南沙发布“十四五”统计现代化改革成绩单"],
    ["来广东，乐选未来｜百万英才汇南粤", "南粤遍地丰收景 中国银行广东省分行赋能岭南产业兴旺"],
    ["249项标准，39张认证，广州书写粤港澳大湾区“软联通”新篇章", "粤港澳大湾区“一城一策”自然教育“各展所长”"],
    ["249项标准，39张认证，广州书写粤港澳大湾区“软联通”新篇章", "4月25日截止！2026年粤港澳大湾区律师执业考试即将开始报名"],
    ["249项标准，39张认证，广州书写粤港澳大湾区“软联通”新篇章", "粤港澳大湾区融合加速 带旺港澳旅客假期“经深飞”"],
    ["249项标准，39张认证，广州书写粤港澳大湾区“软联通”新篇章", "助力粤港澳大湾区清洁能源建设 国内最大换流站导管架发运"],
  ];
  for (const [a, b] of cases) {
    assert.equal(sameEvent(a, b), false, `只有泛用锚（地域）不应判同事件：${a.slice(0, 18)} ↔ ${b.slice(0, 18)}`);
  }
}],
    ["sameEvent：共享 ≥1 主体锚时仍判同事件（守卫不得伤召回）", async () => {
  assert.equal(
    sameEvent(
      "多家银行跟进！房贷贴息操作细则陆续披露",
      "某大行广东省分行：国庆假期前三天已受理符合贴息条件的房贷申请逾百户",
    ),
    true,
    "共享主体锚 {房贷, 贴息} → 仍应同事件（价值取舍依赖它把两条聚成同族）",
  );
  assert.equal(
    sameEvent("两部门：个人住房贷款期限最长可贷40年", "个人房贷最长可贷40年"),
    true,
    "同义词归一后共享 {房贷} + 数字锚 → 仍应同事件",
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

test("同 tier + 注入 scoreOf：**按内容分取舍，不看时间**（高分那条更旧也必须留） 等3项", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["同 tier + 注入 scoreOf：**按内容分取舍，不看时间**（高分那条更旧也必须留）", async () => {
  const SCORE: Record<string, number> = {
    "LPR下调，广州多家银行跟进": 83, // 分高，但更旧（08:00）
    "广州多家银行跟进LPR下调": 78, // 分低，却更新（09:00）
  };
  const { kept, removed } = dedupeByTitleSimilarity(
    [
      mk("LPR下调，广州多家银行跟进", { tier: "T1", publishedAt: "2026-08-19T08:00:00Z" }),
      mk("广州多家银行跟进LPR下调", { tier: "T1", publishedAt: "2026-08-19T09:00:00Z" }),
    ],
    { scoreOf: (a) => SCORE[a.title] ?? 0 },
  );
  assert.equal(kept.length, 1, "同 tier 只留 1 条");
  assert.equal(removed.length, 1);
  assert.equal(
    kept[0].title,
    "LPR下调，广州多家银行跟进",
    "留高分那条（更旧也留）—— publishedAt 不参与取舍",
  );
  assert.equal(removed[0].title, "广州多家银行跟进LPR下调");
}],
    ["同 tier 且未注入 scoreOf：退化为**输入顺序**（确定性，且仍然不使用时间）", async () => {
  const { kept } = dedupeByTitleSimilarity([
    mk("LPR下调，广州多家银行跟进", { tier: "T1", publishedAt: "2026-08-19T08:00:00Z" }),
    mk("广州多家银行跟进LPR下调", { tier: "T1", publishedAt: "2026-08-19T09:00:00Z" }),
  ]);
  assert.equal(kept.length, 1);
  assert.equal(
    kept[0].title,
    "LPR下调，广州多家银行跟进",
    "同分保持输入顺序（第一条），而**不是** publishedAt 最新的那条",
  );
}],
    ["同 tier + scoreOf：分值反序也不会选到更新的低分条目（反向对照）", async () => {
  const SCORE: Record<string, number> = {
    "LPR下调，广州多家银行跟进": 40,
    "广州多家银行跟进LPR下调": 90,
  };
  const { kept } = dedupeByTitleSimilarity(
    [
      mk("LPR下调，广州多家银行跟进", { tier: "T2", publishedAt: "2026-08-19T09:00:00Z" }),
      mk("广州多家银行跟进LPR下调", { tier: "T2", publishedAt: "2026-08-19T08:00:00Z" }),
    ],
    { scoreOf: (a) => SCORE[a.title] ?? 0 },
  );
  assert.equal(kept[0].title, "广州多家银行跟进LPR下调", "高分胜出（即便它更旧）");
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

test("跨 tier：政府（T1）+ 媒体（T2）→ 各留 1 条，共 2 等3项", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["跨 tier：政府（T1）+ 媒体（T2）→ 各留 1 条，共 2", async () => {
  const { kept, removed } = dedupeByTitleSimilarity([
    mk("LPR下调，广州多家银行跟进", { tier: "T1", publishedAt: "2026-08-19T08:00:00Z" }),
    mk("广州多家银行跟进LPR下调", { tier: "T2", publishedAt: "2026-08-19T09:00:00Z" }),
  ]);
  assert.equal(kept.length, 2, "不同 tier 可各留 1，共 2");
  assert.equal(removed.length, 0);
  assert.deepEqual(
    kept.map((k) => k.tier).sort(),
    ["T1", "T2"],
    "T1 + T2 各保留 1 条",
  );
}],
    ["三 tier：T1 + T1.5 + T2 → 按优先级留 T1 + T1.5（共 2），T2 移除", async () => {
  const { kept, removed } = dedupeByTitleSimilarity([
    mk("LPR下调，广州多家银行跟进", { tier: "T2" }),
    mk("广州多家银行跟进LPR下调", { tier: "T1" }),
    mk("LPR下调，广州多家银行已跟进", { tier: "T1.5" }),
  ]);
  assert.equal(kept.length, 2, "总上限 2 条");
  assert.deepEqual(
    kept.map((k) => k.tier),
    ["T1", "T1.5"],
    "保留优先级 T1 > T1.5，T2 被移除",
  );
  assert.equal(removed.length, 1);
  assert.equal(removed[0].tier, "T2");
}],
    ["相似度低于阈值 → 全部保留", async () => {
  const { kept, removed } = dedupeByTitleSimilarity([
    mk("央行降准释放流动性", { tier: "T1" }),
    mk("美联储宣布加息25个基点", { tier: "T2" }),
  ]);
  assert.equal(kept.length, 2);
  assert.equal(removed.length, 0);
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

test("maxPerTheme=1 → 每主题只留 1 条（同 tier 语义自然成立） 等3项", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["maxPerTheme=1 → 每主题只留 1 条（同 tier 语义自然成立）", async () => {
  const { kept, removed } = dedupeByTitleSimilarity(
    [
      mk("LPR下调，广州多家银行跟进", { tier: "T1" }),
      mk("广州多家银行跟进LPR下调", { tier: "T2" }),
    ],
    { threshold: 0.7, maxPerTheme: 1 },
  );
  assert.equal(kept.length, 1);
  assert.equal(removed.length, 1);
  assert.equal(kept[0].tier, "T1", "maxPerTheme=1 时保留最高 tier");
}],
    ["无 tier 条目：视为独立等级，簇未超上限时与 T2 各留 1 条", async () => {
  const { kept, removed } = dedupeByTitleSimilarity([
    mk("LPR下调，广州多家银行跟进", { tier: "T2" }),
    mk("广州多家银行跟进LPR下调", {}), // 无 tier
  ]);
  assert.equal(kept.length, 2, "T2 与无等级是不同等级，各留 1 条（共 2，未超上限）");
  assert.equal(removed.length, 0);
}],
    ["无 tier 条目：簇超上限时排在最后被移除（T1+T2+无等级 → 留 T1+T2）", async () => {
  const { kept, removed } = dedupeByTitleSimilarity([
    mk("LPR下调，广州多家银行跟进", { tier: "T2" }),
    mk("广州多家银行跟进LPR下调", {}),
    mk("LPR下调，广州多家银行已跟进", { tier: "T1" }),
  ]);
  assert.equal(kept.length, 2);
  assert.deepEqual(kept.map((k) => k.tier), ["T1", "T2"], "无等级条目垫底被移除");
  assert.equal(removed.length, 1);
  assert.equal(removed[0].tier, undefined);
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

// —— 跨天判重（先来后到：历史先占位，新抓取仅在 tier 空缺且总数 < 上限时补充）——
import {
  dedupeAgainstHistory,
  type HistorySimilarEntry,
} from "../lib/services/select/filters/dedup-similar";

const hist = (
  title: string,
  tier: SourceTier | undefined,
  url = "https://hist/" + encodeURIComponent(title),
): HistorySimilarEntry => ({ title, url, tier });

test("跨天判重（3 项合并）", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["跨天判重：历史已有同 tier 同主题 → 新条目丢弃（政府今天发，媒体明天再发同 tier 无效）", async () => {
  const { kept, removed } = dedupeAgainstHistory(
    [mk("LPR下调，广州多家银行跟进", { tier: "T1" })],
    [hist("广州多家银行跟进LPR下调", "T1")],
  );
  assert.equal(kept.length, 0, "同 tier 已被历史占位，新条目丢弃");
  assert.equal(removed.length, 1);
}],
    ["跨天判重：历史有 T1、新来 T2（该 tier 空缺）→ 保留（政府+媒体各 1）", async () => {
  const { kept, removed } = dedupeAgainstHistory(
    [mk("LPR下调，广州多家银行跟进", { tier: "T2" })],
    [hist("广州多家银行跟进LPR下调", "T1")],
  );
  assert.equal(kept.length, 1, "T2 空缺，补充为第 2 条");
  assert.equal(removed.length, 0);
}],
    ["跨天判重：历史已满 2 条（T1+T1.5）→ 新来 T2 丢弃", async () => {
  const { kept, removed } = dedupeAgainstHistory(
    [mk("LPR下调，广州多家银行跟进", { tier: "T2" })],
    [
      hist("广州多家银行跟进LPR下调", "T1"),
      hist("LPR下调，广州多家银行已跟进", "T1.5"),
    ],
  );
  assert.equal(kept.length, 0, "总数已满 2，新 tier 也不补充");
  assert.equal(removed.length, 1);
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

test("跨天判重（3 项合并）", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["跨天判重：历史无相似主题 → 保留", async () => {
  const { kept, removed } = dedupeAgainstHistory(
    [mk("美联储宣布加息25个基点", { tier: "T1" })],
    [hist("广州多家银行跟进LPR下调", "T1")],
  );
  assert.equal(kept.length, 1);
  assert.equal(removed.length, 0);
}],
    ["跨天判重：相似度低于阈值 → 保留（不同主题）", async () => {
  const { kept } = dedupeAgainstHistory(
    [mk("央行降准释放流动性", { tier: "T1" })],
    [hist("LPR下调，广州多家银行跟进", "T2")],
  );
  assert.equal(kept.length, 1);
}],
    ["跨天判重：历史无 tier 条目视为独立等级，可补 1 条", async () => {
  const { kept, removed } = dedupeAgainstHistory(
    [mk("LPR下调，广州多家银行跟进", { tier: "T2" })],
    [hist("广州多家银行跟进LPR下调", undefined)],
  );
  assert.equal(kept.length, 1, "历史为无等级、新来 T2，等级不同且未满 2 → 保留");
  assert.equal(removed.length, 0);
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

test("跨天判重：同 tier 两个新条目争同一空缺 → 按内容分取舍（不看时间）", () => {
  const A = "LPR下调，广州多家银行跟进";
  const B = "广州多家银行跟进LPR下调";
  const SCORE: Record<string, number> = { [A]: 83, [B]: 78 };
  const { kept, removed } = dedupeAgainstHistory(
    [
      mk(A, { tier: "T2", publishedAt: "2026-08-19T08:00:00Z" }), // 高分、更旧
      mk(B, { tier: "T2", publishedAt: "2026-08-19T09:00:00Z" }), // 低分、更新
    ],
    [hist("LPR下调，广州多家银行已跟进", "T1")], // 历史占 T1 → T2 只剩 1 个席位
    { scoreOf: (a) => SCORE[a.title] ?? 0 },
  );
  assert.equal(kept.length, 1, "T2 只有 1 个空缺");
  assert.equal(removed.length, 1);
  assert.equal(kept[0].title, A, "补位按内容分取舍：高分那条胜出（与 publishedAt 无关）");
});
