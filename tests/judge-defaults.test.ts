/**
 * D1/D2/D3 默认开关（2026-12-19 用户拍板：默认切 enforce）守护。
 * 口径：docs/judge-criteria-change-log.md C1~C6、C14；回退路径 JUDGE_TRACE_GATE / JUDGE_CLUSTER / JUDGE_V2。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createContext } from "../lib/orchestrator";
import type { SourceDef } from "../lib/contracts/source";

const sources: SourceDef[] = [];

const ENV_KEYS = [
  "JUDGE_TRACE_GATE",
  "JUDGE_CLUSTER",
  "JUDGE_V2",
  "MATERIAL_GATE",
  "CROSS_DAY_ACTION",
  "IPO_LAYER",
  "TECH_EMPTY",
  "INSIGHT_CONSIST",
  "FOCUS_ATTENTION",
];

function withEnv(env: Record<string, string | undefined>, fn: () => void): void {
  const keys = ENV_KEYS;
  const saved: Record<string, string | undefined> = {};
  for (const k of keys) {
    saved[k] = process.env[k];
    if (env[k] === undefined) delete process.env[k];
    else process.env[k] = env[k];
  }
  try {
    fn();
  } finally {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

function cfg() {
  return createContext({ date: "2026-12-19", mode: { kind: "ai" }, sources }).config;
}

test("默认配置：未设 env 时 D1/D2/D3 均为 enforce，D4/D5 开关默认开启 等2项", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["默认配置：未设 env 时 D1/D2/D3 均为 enforce，D4/D5 开关默认开启", async () => {
  withEnv(
    {
      JUDGE_TRACE_GATE: undefined,
      JUDGE_CLUSTER: undefined,
      JUDGE_V2: undefined,
      MATERIAL_GATE: undefined,
      CROSS_DAY_ACTION: undefined,
      IPO_LAYER: undefined,
      TECH_EMPTY: undefined,
      INSIGHT_CONSIST: undefined,
      FOCUS_ATTENTION: undefined,
    },
    () => {
      const c = cfg();
      assert.equal(c.judgeTraceGate, "enforce");
      assert.equal(c.judgeCluster, "enforce");
      assert.equal(c.judgeV2, "enforce");
      // D4
      assert.equal(c.materialGate, true);
      assert.equal(c.crossDayAction, "mark");
      // D5
      assert.equal(c.ipoLayer, true);
      assert.equal(c.techEmpty, true);
      assert.equal(c.insightConsist, true);
      // D6
      assert.equal(c.focusAttention, true);
    },
  );
}],
    ["D6 回退：FOCUS_ATTENTION=off/0/false 关闭重点专题提级，非法值回落默认开", async () => {
  for (const v of ["off", "0", "false", "OFF"]) {
    withEnv({ FOCUS_ATTENTION: v }, () => assert.equal(cfg().focusAttention, false, v));
  }
  for (const v of ["on", "1", "true", "bogus"]) {
    withEnv({ FOCUS_ATTENTION: v }, () => assert.equal(cfg().focusAttention, true, v));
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

test("D4 回退：MATERIAL_GATE=off/0/false 关闭；CROSS_DAY_ACTION=off/drop 生效，非法值回落 mark 等2项", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["D4 回退：MATERIAL_GATE=off/0/false 关闭；CROSS_DAY_ACTION=off/drop 生效，非法值回落 mark", async () => {
  for (const v of ["off", "0", "false", "OFF"]) {
    withEnv({ MATERIAL_GATE: v }, () => assert.equal(cfg().materialGate, false, v));
  }
  for (const v of ["on", "1", "true", "bogus"]) {
    withEnv({ MATERIAL_GATE: v }, () => assert.equal(cfg().materialGate, true, v));
  }
  for (const v of ["off", "0", "false"]) {
    withEnv({ CROSS_DAY_ACTION: v }, () => assert.equal(cfg().crossDayAction, "off", v));
  }
  withEnv({ CROSS_DAY_ACTION: "drop" }, () => assert.equal(cfg().crossDayAction, "drop"));
  for (const v of ["mark", "enforce", "bogus"]) {
    withEnv({ CROSS_DAY_ACTION: v }, () => assert.equal(cfg().crossDayAction, "mark", v));
  }
}],
    ["D5 回退：IPO_LAYER / TECH_EMPTY / INSIGHT_CONSIST=off/0/false 各自独立关闭", async () => {
  for (const key of ["IPO_LAYER", "TECH_EMPTY", "INSIGHT_CONSIST"] as const) {
    const field =
      key === "IPO_LAYER" ? "ipoLayer" : key === "TECH_EMPTY" ? "techEmpty" : "insightConsist";
    for (const v of ["off", "0", "false"]) {
      withEnv({ [key]: v }, () => assert.equal(cfg()[field], false, `${key}=${v}`));
    }
    for (const v of ["on", "1", "true", "bogus"]) {
      withEnv({ [key]: v }, () => assert.equal(cfg()[field], true, `${key}=${v}`));
    }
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

test("D1 回退：JUDGE_TRACE_GATE=off/shadow 生效，非法值回落默认 enforce 等2项", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["D1 回退：JUDGE_TRACE_GATE=off/shadow 生效，非法值回落默认 enforce", async () => {
  for (const v of ["off", "0", "false", "OFF"]) {
    withEnv({ JUDGE_TRACE_GATE: v }, () => assert.equal(cfg().judgeTraceGate, "off", v));
  }
  withEnv({ JUDGE_TRACE_GATE: "shadow" }, () => assert.equal(cfg().judgeTraceGate, "shadow"));
  for (const v of ["enforce", "1", "on", "true", "bogus"]) {
    withEnv({ JUDGE_TRACE_GATE: v }, () => assert.equal(cfg().judgeTraceGate, "enforce", v));
  }
}],
    ["D2 回退：JUDGE_CLUSTER=off/shadow 生效，非法值回落默认 enforce", async () => {
  for (const v of ["off", "0", "false"]) {
    withEnv({ JUDGE_CLUSTER: v }, () => assert.equal(cfg().judgeCluster, "off", v));
  }
  withEnv({ JUDGE_CLUSTER: "shadow" }, () => assert.equal(cfg().judgeCluster, "shadow"));
  for (const v of ["enforce", "1", "on", "true", "bogus"]) {
    withEnv({ JUDGE_CLUSTER: v }, () => assert.equal(cfg().judgeCluster, "enforce", v));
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

test("D3 回退：JUDGE_V2=off/shadow 生效，非法值回落默认 enforce", () => {
  for (const v of ["off", "0", "false", "OFF"]) {
    withEnv({ JUDGE_V2: v }, () => assert.equal(cfg().judgeV2, "off", v));
  }
  withEnv({ JUDGE_V2: "shadow" }, () => assert.equal(cfg().judgeV2, "shadow"));
  for (const v of ["enforce", "1", "on", "true", "bogus"]) {
    withEnv({ JUDGE_V2: v }, () => assert.equal(cfg().judgeV2, "enforce", v));
  }
});
