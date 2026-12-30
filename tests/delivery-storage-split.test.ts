/** 守护 deliveries 存储拆分（2026-12-04 sc：只拆存储，门禁语义零改动）。 */
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { loadEventMemory, saveEventMemory } from "../lib/adapters/persistence";
import { deliverySettlementGate } from "../lib/services/memory/event-settle";
import type { EventMemoryStore } from "../lib/services/memory/event-memory";

function tempBase(): string {
  const d = mkdtempSync(join(tmpdir(), "dl-split-"));
  mkdirSync(join(d, "data"));
  return d;
}

test("deliveries 物理独立：写盘后旧库无该字段，独立文件有 80 条记录结构 等2项", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["deliveries 物理独立：写盘后旧库无该字段，独立文件有 80 条记录结构", async () => {
  const base = tempBase();
  const store: EventMemoryStore = {
    version: 1,
    events: {},
    deliveries: [
      { date: "2026-12-03", pushedAt: "2026-12-03T07:50:00+08:00", reportRunId: "run-A" },
    ],
  };
  saveEventMemory(store, { baseDir: base, today: "2026-12-03" });

  const em = JSON.parse(readFileSync(join(base, "data/event-memory.json"), "utf8"));
  assert.ok(!("deliveries" in em), "event-memory.json 不应再含 deliveries");

  const dl = JSON.parse(readFileSync(join(base, "data/deliveries.json"), "utf8"));
  assert.equal(dl.length, 1);
  assert.equal(dl[0].date, "2026-12-03");

  const back = loadEventMemory({ baseDir: base });
  assert.equal(back.deliveries?.length, 1, "读回时合并进内存 store");
  assert.equal(back.deliveries?.[0].reportRunId, "run-A");
}],
    ["门禁语义零改动：拆分后 deliverySettlementGate 仍按旧规则判定", async () => {
  const base = tempBase();
  const store: EventMemoryStore = {
    version: 1,
    events: {},
    today: { date: "2026-12-03", entries: [], runId: "run-A" },
    deliveries: [
      { date: "2026-12-03", pushedAt: "2026-12-03T07:50:00+08:00", reportRunId: "run-A" },
    ],
  };
  saveEventMemory(store, { baseDir: base, today: "2026-12-03" });
  const loaded = loadEventMemory({ baseDir: base });

  // 指纹一致 → 放行
  assert.deepEqual(deliverySettlementGate(loaded, "2026-12-03"), { settle: true, reason: "delivered" });
  // 无记录 → 不放行
  assert.deepEqual(deliverySettlementGate(loaded, "2026-12-02"), { settle: false, reason: "no-delivery" });
  // 指纹不一致 → 拦截
  const mismatched = { ...loaded, today: { date: "2026-12-03", entries: [], runId: "run-B" } };
  assert.deepEqual(deliverySettlementGate(mismatched, "2026-12-03"), { settle: false, reason: "fingerprint-mismatch" });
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

test("迁移期兼容：独立文件缺失时回落读旧库 deliveries", () => {
  const base = tempBase();
  // 模拟未迁移的旧库（deliveries 仍在 event-memory.json）
  writeFileSync(
    join(base, "data/event-memory.json"),
    JSON.stringify({
      version: 1,
      events: {},
      deliveries: [{ date: "2026-12-01", pushedAt: "2026-12-01T07:50:00+08:00" }],
    }),
  );
  const loaded = loadEventMemory({ baseDir: base });
  assert.equal(loaded.deliveries?.length, 1, "无独立文件时回落到旧库");
  assert.equal(loaded.deliveries?.[0].date, "2026-12-01");
});
