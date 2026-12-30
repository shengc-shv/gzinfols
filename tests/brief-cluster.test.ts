/**
 * D2 · 重点簇分槽（brief 候选/提示词/解析/开关）守护。
 * 口径：docs/judge-criteria-change-log.md C4/C5/C6。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  BRIEF_CLUSTER_TARGET_PRIORITIES,
  BRIEF_CLUSTER_TOP_N,
  buildBrief,
  buildBriefPrompt,
  collectBriefCandidates,
  collectClusterBriefCandidates,
  divergePriorityFromMustRead,
  parseBrief,
  type BriefCandidate,
} from "../lib/services/assemble/brief";
import type { DailyReport, ReportItem } from "../lib/contracts/report";

function fixtureReport(day: string): DailyReport {
  const p = path.join(process.cwd(), "fixtures", "judge-replay", `${day}.json`);
  const f = JSON.parse(fs.readFileSync(p, "utf8"));
  return {
    date: day,
    hero_line: "",
    must_read: f.champion.must_read,
    insights: f.champion.insights,
    sections: f.sections,
  } as unknown as DailyReport;
}

function cand(ref: string, clusterId: string, url: string, title = `标题${ref}`): BriefCandidate {
  return { ref, title, url, why: "", fact: "", impact: "", clusterId, clusterCount: 1, clusterMaxImp: 2, clusterTabs: ["policy_market"] };
}

function validPriority(ref: string) {
  return {
    ref,
    short: "一条合格的重点短句",
    what: "这里写清楚发生了什么以及关键数字与主体。",
    impact: "这里写清楚对分行零售经营意味着什么。",
    watch: "接下来值得观察的关键变量。",
  };
}

test("簇候选（12-16）：默认 top8，m1=理财簇（c1 n=5）含同簇材料，URL 均在终稿 sections 等2项", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["簇候选（12-16）：默认 top8，m1=理财簇（c1 n=5）含同簇材料，URL 均在终稿 sections", async () => {
  const report = fixtureReport("2026-12-16");
  const cc = collectClusterBriefCandidates(report);
  assert.equal(cc.length, BRIEF_CLUSTER_TOP_N);
  assert.equal(cc[0].ref, "m1");
  assert.equal(cc[0].clusterId, "c1");
  assert.equal(cc[0].clusterCount, 5);
  assert.match(cc[0].title, /11月理财规模回撤/);
  assert.ok((cc[0].clusterMembers ?? []).length >= 3);
  const sectionUrls = new Set(
    Object.values(report.sections as unknown as Record<string, ReportItem[]>)
      .flat()
      .map((x) => x.url),
  );
  for (const c of cc) assert.ok(sectionUrls.has(c.url as string), `${c.ref} URL 不在 sections`);
  // 候选来自全部板块，不再等价于 must_read（K5 解耦前提）
  const mrUrls = new Set((report.must_read ?? []).map((m) => m.url));
  assert.ok(cc.some((c) => c.url && !mrUrls.has(c.url)), "簇候选应覆盖 must_read 之外条目");
}],
    ["簇提示词：含一簇一条/固定 4 条/每簇最多 1 槽 + 簇元信息；旧模式不含", async () => {
  const cc = collectClusterBriefCandidates(fixtureReport("2026-12-16"));
  const clusterPrompt = buildBriefPrompt(cc, undefined, { clusterMode: true });
  assert.match(clusterPrompt.system, /每簇最多 1 槽/);
  assert.match(clusterPrompt.system, /固定 4 条/);
  assert.match(clusterPrompt.prompt, /按簇分降序/);
  assert.match(clusterPrompt.prompt, /\[m1\] 标题：.*簇:c1（5条材料·最高重要度3·biz_insight）/);
  assert.match(clusterPrompt.prompt, /同簇材料：/);
  const oldPrompt = buildBriefPrompt(collectBriefCandidates(fixtureReport("2026-12-16")));
  assert.doesNotMatch(oldPrompt.prompt, /簇:c1/);
  assert.doesNotMatch(oldPrompt.system, /每簇最多 1 槽/);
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

test("簇解析：同簇第二条丢弃、最多 4 槽、不足 4 槽视为不合格、回填 clusterId 等2项", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["簇解析：同簇第二条丢弃、最多 4 槽、不足 4 槽视为不合格、回填 clusterId", async () => {
  const cands = [
    cand("m1", "c1", "https://e.com/u1", "理财一"),
    cand("m2", "c1", "https://e.com/u2", "理财二（同簇）"),
    cand("m3", "c2", "https://e.com/u3", "跨境"),
    cand("m4", "c3", "https://e.com/u4", "楼市"),
    cand("m5", "c4", "https://e.com/u5", "养老"),
  ];
  // m2 与 m1 同簇 → 丢弃；剩 m1,m3,m4,m5 四簇达标
  const ok = parseBrief(
    JSON.stringify({
      core_judgment: "四簇并进，理财为首。",
      priorities: [validPriority("m1"), validPriority("m2"), validPriority("m3"), validPriority("m4"), validPriority("m5")],
    }),
    cands,
    undefined,
    { clusterMode: true },
  );
  assert.ok(ok);
  assert.equal(ok.priorities.length, 4);
  assert.deepEqual(
    ok.priorities.map((p) => p.clusterId),
    ["c1", "c2", "c3", "c4"],
  );
  assert.equal(ok.priorities[0].title, "理财一");
  assert.equal(ok.priorities[0].url, "https://e.com/u1");

  // 只给 3 个不同簇（m1,m3,m4）→ 不足 4 槽（簇数=4）→ 只保留核心判断
  const thin = parseBrief(
    JSON.stringify({ core_judgment: "只有三簇。", priorities: [validPriority("m1"), validPriority("m3"), validPriority("m4")] }),
    cands,
    undefined,
    { clusterMode: true },
  );
  assert.ok(thin);
  assert.equal(thin.core_judgment, "只有三簇。");
  assert.deepEqual(thin.priorities, []);
  // 旧口径同一输入（3 条）仍达标（回归）
  const legacy = parseBrief(
    JSON.stringify({ core_judgment: "旧口径三簇。", priorities: [validPriority("m1"), validPriority("m2"), validPriority("m3")] }),
    cands,
  );
  assert.ok(legacy);
  assert.equal(legacy.priorities.length, 3);
}],
    ["buildBrief：enforce 走簇候选与簇提示词，产出的 priorities 带 clusterId", async () => {
  const report = fixtureReport("2026-12-16");
  let seenPrompt = "";
  const raw = JSON.stringify({
    core_judgment: "今日重点看理财回撤、跨境、楼市、流动性四线。",
    priorities: [validPriority("m1"), validPriority("m2"), validPriority("m3"), validPriority("m4")],
  });
  const b = await buildBrief(report, {
    clusterGate: "enforce",
    llm: {
      complete: async (req: any) => {
        seenPrompt = `${req.system}\n${req.prompt}`;
        return raw;
      },
    },
    log: { info() {}, warn() {}, error() {} } as any,
  });
  assert.ok(b);
  assert.match(seenPrompt, /簇:c1（5条材料/);
  assert.equal(b.priorities.length, BRIEF_CLUSTER_TARGET_PRIORITIES);
  assert.equal(b.priorities[0].clusterId, "c1");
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

test("buildBrief：shadow 只记日志、沿用旧 must_read 候选与旧提示词（产物零变化） 等2项", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["buildBrief：shadow 只记日志、沿用旧 must_read 候选与旧提示词（产物零变化）", async () => {
  const report = fixtureReport("2026-12-16");
  const logs: string[] = [];
  let seenPrompt = "";
  const oldCands = collectBriefCandidates(report);
  const raw = JSON.stringify({
    core_judgment: "今日重点看理财回撤、跨境、楼市三线。",
    priorities: [validPriority("m1"), validPriority("m2"), validPriority("m3")],
  });
  const b = await buildBrief(report, {
    clusterGate: "shadow",
    llm: {
      complete: async (req: any) => {
        seenPrompt = `${req.system}\n${req.prompt}`;
        return raw;
      },
    },
    log: { info(_s: string, m: string) { logs.push(m); }, warn() {}, error() {} } as any,
  });
  assert.ok(b);
  const oldPrompt = buildBriefPrompt(oldCands);
  assert.equal(seenPrompt, `${oldPrompt.system}\n${oldPrompt.prompt}`, "shadow 提示词应等同旧版");
  assert.equal(b.priorities.length, 3);
  assert.ok(b.priorities.every((p) => !p.clusterId));
  assert.ok(logs.some((m) => /簇候选（shadow，不改产物）/.test(m)));
}],
    ["K5 守卫：重点与必读完全同集合 → 第 4 槽替换为非必读候选簇；无可用候选则保持并告警", async () => {
  const mustRead = [1, 2, 3, 4].map((i) => ({ title: `必读${i}`, url: `https://e.com/u${i}` }));
  const cands = [1, 2, 3, 4, 5].map((i) => cand(`m${i}`, `c${i}`, `https://e.com/u${i}`, `候选${i}事件`));
  const brief = {
    core_judgment: "四簇并进，理财为首，跨境与楼市同步。",
    priorities: [1, 2, 3, 4].map((i) => ({
      title: `候选${i}事件`,
      url: `https://e.com/u${i}`,
      short: "一条合格的重点短句",
      what: "这里写清楚发生了什么以及关键数字与主体。",
      impact: "这里写清楚对分行零售经营意味着什么。",
      watch: "接下来值得观察的关键变量。",
      clusterId: `c${i}`,
    })),
  };
  const logs: string[] = [];
  const fixed = divergePriorityFromMustRead(brief as any, cands, mustRead, {
    info() {},
    warn(_s: string, m: string) {
      logs.push(m);
    },
    error() {},
  } as any);
  assert.equal(fixed.priorities.length, 4);
  assert.equal(fixed.priorities[3].url, "https://e.com/u5");
  assert.equal(fixed.priorities[3].clusterId, "c5");
  assert.ok(logs.some((m) => /完全同集合/.test(m)));
  // 无可用候选：保持原样
  const fixed2 = divergePriorityFromMustRead(brief as any, cands.slice(0, 4), mustRead);
  assert.deepEqual(
    fixed2.priorities.map((p) => p.url),
    brief.priorities.map((p) => p.url),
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

test("簇提示词：附【今日必读】清单 + 7b 不得同集合规则", () => {
  const report = fixtureReport("2026-12-16");
  const cc = collectClusterBriefCandidates(report);
  const { system, prompt } = buildBriefPrompt(cc, undefined, {
    clusterMode: true,
    mustRead: report.must_read ?? [],
  });
  assert.match(system, /不得与必读完全同集合/);
  assert.match(prompt, /【今日必读（已定稿/);
});
