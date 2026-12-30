/**
 * 发布来源显式化（publish-state.json）测试（移植自 gzinfo tests/publish-state.test.ts）。
 *
 * 背景：published-check 判据从「gh-pages 当天目录是否存在」改为「当天是否有
 * source=schedule/manual-final 的正式生效」——manual（dispatch publish=true）覆盖
 * gh-pages 不构成正式首发，不阻断同日 schedule 再发正式版（凌晨测试不再吞掉正式发布）。
 *
 * 覆盖两层：
 *  1. 纯函数（empty/record/isSchedulePublishedOn/prune）：构造数据，不依赖 data/ 真实文件；
 *  2. record-publish 脚本落盘：经适配器 baseDir 注入临时目录，验证读改写往返（真 IO）。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  emptyPublishState,
  isSchedulePublishedOn,
  prunePublishState,
  recordPublish,
  type PublishState,
} from "../lib/services/publish/publish-state";
import { loadPublishState } from "../lib/adapters/persistence";
import { parseSource, runRecordPublish } from "../scripts/record-publish";

function sampleState(): PublishState {
  return {
    version: 1,
    updatedAt: "2026-09-03",
    reports: {
      "2026-09-01": { source: "schedule", runId: "100", publishedAt: "2026-09-01T07:05:00+08:00" },
      "2026-09-02": { source: "manual", runId: "200", publishedAt: "2026-09-02T14:30:00+08:00" },
    },
  };
}

test("emptyPublishState：空库初始化 等3项", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["emptyPublishState：空库初始化", async () => {
  const s = emptyPublishState();
  assert.equal(s.version, 1);
  assert.deepEqual(s.reports, {});
  assert.equal(s.updatedAt, "");
}],
    ["recordPublish：跨日新增、同日覆盖（最后一次发布为准）", async () => {
  let s = emptyPublishState();
  s = recordPublish(s, "2026-09-03", { source: "manual", runId: "r1", publishedAt: "2026-09-03T00:30:00+08:00" });
  s = recordPublish(s, "2026-09-03", { source: "schedule", runId: "r2", publishedAt: "2026-09-03T07:07:00+08:00" }); // 同日覆盖
  s = recordPublish(s, "2026-09-04", { source: "schedule", runId: "r3", publishedAt: "2026-09-04T07:10:00+08:00" });
  assert.equal(Object.keys(s.reports).length, 2, "同日覆盖不新增，跨日才新增");
  assert.equal(s.reports["2026-09-03"].source, "schedule", "同日重复发布以最后一次为准");
  assert.equal(s.reports["2026-09-03"].runId, "r2");
  assert.equal(s.reports["2026-09-04"].runId, "r3");
}],
    ["isSchedulePublishedOn：只认 source=schedule 的正式首发", async () => {
  const s = sampleState(); // 09-01=schedule、09-02=manual
  assert.equal(isSchedulePublishedOn(s, "2026-09-01"), true, "schedule 记录 → 已正式首发");
  assert.equal(isSchedulePublishedOn(s, "2026-09-02"), false, "manual 覆盖不构成正式首发");
  assert.equal(isSchedulePublishedOn(s, "2026-09-03"), false, "无记录 → 未首发");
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

test("isSchedulePublishedOn（3 项合并）", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["isSchedulePublishedOn：manual-final 终版阻断 cron 重复发布（2026-09-08 P0 修复）", async () => {
  let s = emptyPublishState();
  s = recordPublish(s, "2026-09-08", { source: "manual-final", runId: "r1", publishedAt: "2026-09-08T07:10:00+08:00" });
  assert.equal(isSchedulePublishedOn(s, "2026-09-08"), true, "手动终版 → cron 应跳过，不覆盖用户手动版");
}],
    ["isSchedulePublishedOn：manual-test 验证不阻断 cron 首发（保留 09-03 凌晨测试不吞正式首发）", async () => {
  let s = emptyPublishState();
  s = recordPublish(s, "2026-09-08", { source: "manual-test", runId: "r1", publishedAt: "2026-09-08T23:10:00+08:00" });
  assert.equal(isSchedulePublishedOn(s, "2026-09-08"), false, "手动验证 → cron 仍应发布正式版");
}],
    ["isSchedulePublishedOn：容错——null / 结构缺失一律视为未发布", async () => {
  assert.equal(isSchedulePublishedOn(undefined, "2026-09-03"), false);
  assert.equal(isSchedulePublishedOn(null, "2026-09-03"), false);
  // 损坏结构：reports 缺失
  assert.equal(isSchedulePublishedOn({ version: 1, updatedAt: "", reports: {} }, "2026-09-03"), false);
  // 记录存在但缺 source 字段（脏数据，模拟 JSON.parse 未经校验的原始值）
  const dirty = {
    version: 1,
    updatedAt: "",
    reports: { "2026-09-03": { runId: "x" } },
  } as unknown as PublishState;
  assert.equal(isSchedulePublishedOn(dirty, "2026-09-03"), false, "脏记录不算正式首发");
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

test("prunePublishState（2 项合并）", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["prunePublishState：仅保留最近 keepDays 个日期条目", async () => {
  let s = emptyPublishState();
  for (let i = 1; i <= 10; i++) {
    const day = `2026-08-${String(i).padStart(2, "0")}`;
    s = recordPublish(s, day, { source: "schedule", runId: `r${i}`, publishedAt: `${day}T07:00:00+08:00` });
  }
  const pruned = prunePublishState(s, 7, "2026-09-01");
  const dates = Object.keys(pruned.reports).sort();
  assert.equal(dates.length, 7, "只保留最近 7 个日期");
  assert.equal(dates[0], "2026-08-04", "保留最旧边界");
  assert.equal(dates[dates.length - 1], "2026-08-10", "保留最新");
  assert.equal(pruned.updatedAt, "2026-09-01");
  assert.ok(!pruned.reports["2026-08-01"], "更早记录被裁剪");
}],
    ["prunePublishState：keepDays 至少保留 1 条（防御 0/负数）", async () => {
  const s = sampleState();
  const pruned = prunePublishState(s, 0, "2026-09-03");
  assert.equal(Object.keys(pruned.reports).length, 1, "0 → 至少保留最新 1 条");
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

// ---------- record-publish 脚本落盘（经适配器 baseDir 隔离，真读写往返） ----------

test("parseSource：合法来源通过，非法/缺失返回 undefined 等3项", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["parseSource：合法来源通过，非法/缺失返回 undefined", async () => {
  assert.equal(parseSource("schedule"), "schedule");
  assert.equal(parseSource("manual-final"), "manual-final");
  assert.equal(parseSource("manual-test"), "manual-test");
  assert.equal(parseSource("manual"), "manual");
  assert.equal(parseSource("bogus"), undefined);
  assert.equal(parseSource(undefined), undefined);
}],
    ["runRecordPublish：落盘 data/publish-state.json（读改写往返）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pubstate-"));
  try {
    const next = runRecordPublish({
      source: "schedule",
      dateStr: "2026-09-11",
      publishedAt: "2026-09-11T07:07:00+08:00",
      runId: "run-42",
      baseDir: dir,
      log: () => {},
    });
    assert.ok(next, "返回写入后的 state");
    const onDisk = loadPublishState({ baseDir: dir });
    assert.equal(onDisk.version, 1);
    assert.equal(onDisk.updatedAt, "2026-09-11");
    assert.equal(onDisk.reports["2026-09-11"].source, "schedule");
    assert.equal(onDisk.reports["2026-09-11"].runId, "run-42");
    assert.equal(onDisk.reports["2026-09-11"].publishedAt, "2026-09-11T07:07:00+08:00");
    // 落盘即「正式生效」→ cron 应跳过
    assert.equal(isSchedulePublishedOn(onDisk, "2026-09-11"), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}],
    ["runRecordPublish：多次调用累积 + prune 至最近 7 天（落盘往返）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pubstate-"));
  try {
    for (let i = 1; i <= 10; i++) {
      const day = `2026-08-${String(i).padStart(2, "0")}`;
      runRecordPublish({
        source: "schedule",
        dateStr: day,
        publishedAt: `${day}T07:00:00+08:00`,
        runId: `r${i}`,
        baseDir: dir,
        log: () => {},
      });
    }
    const onDisk = loadPublishState({ baseDir: dir });
    const dates = Object.keys(onDisk.reports).sort();
    assert.equal(dates.length, 7, "脚本落盘也受 prunePublishState(7) 约束");
    assert.equal(dates[0], "2026-08-04");
    assert.equal(dates[dates.length - 1], "2026-08-10");
  } finally {
    rmSync(dir, { recursive: true, force: true });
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

test("runRecordPublish：非法 SOURCE 不写盘、返回 undefined 并告警", () => {
  const dir = mkdtempSync(join(tmpdir(), "pubstate-"));
  try {
    const lines: string[] = [];
    const r = runRecordPublish({
      source: "nonsense",
      dateStr: "2026-09-11",
      publishedAt: "2026-09-11T07:07:00+08:00",
      runId: "",
      baseDir: dir,
      log: (m) => lines.push(m),
    });
    assert.equal(r, undefined);
    const onDisk = loadPublishState({ baseDir: dir });
    assert.deepEqual(onDisk.reports, {}, "非法来源不写盘");
    assert.ok(lines.some((m) => m.includes("SOURCE")), "打印 SOURCE 错误");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
