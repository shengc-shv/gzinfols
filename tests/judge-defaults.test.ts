/**
 * D1/D2 默认开关（2026-12-19 22:20 用户拍板：默认切 enforce）守护。
 * 口径：docs/judge-criteria-change-log.md C1~C6；回退路径 JUDGE_TRACE_GATE / JUDGE_CLUSTER。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createContext } from "../lib/orchestrator";
import type { SourceDef } from "../lib/contracts/source";

const sources: SourceDef[] = [];

function withEnv(env: Record<string, string | undefined>, fn: () => void): void {
  const keys = ["JUDGE_TRACE_GATE", "JUDGE_CLUSTER"];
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

test("默认配置：未设 env 时 D1 默认 enforce", () => {
  withEnv({ JUDGE_TRACE_GATE: undefined }, () => {
    assert.equal(cfg().judgeTraceGate, "enforce");
  });
});

test("D1 回退：JUDGE_TRACE_GATE=off/shadow 生效，非法值回落默认 enforce", () => {
  for (const v of ["off", "0", "false", "OFF"]) {
    withEnv({ JUDGE_TRACE_GATE: v }, () => assert.equal(cfg().judgeTraceGate, "off", v));
  }
  withEnv({ JUDGE_TRACE_GATE: "shadow" }, () => assert.equal(cfg().judgeTraceGate, "shadow"));
  for (const v of ["enforce", "1", "on", "true", "bogus"]) {
    withEnv({ JUDGE_TRACE_GATE: v }, () => assert.equal(cfg().judgeTraceGate, "enforce", v));
  }
});
