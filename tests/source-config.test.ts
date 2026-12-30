/**
 * 源配置纪律（2026-12-29）：
 *  1. 每个源都有独立的 timeoutMs（单源超时，不再全源共用 30s）；
 *  2. 过去 30 天 0 产出的源显式停用（enabled=false + disabledReason）；
 *  3. IPO 线下补数链路（`npm run ipo:local` → data/local-ipo.json）依赖的
 *     sourceId 必须保留且不得标停用 —— 线上 CI 不跑这些爬虫，30 天 0 产出
 *     在 sourceStats 里属正常，误停会破坏线下版本接入层白名单。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { LOCAL_ONLY_IPO_SOURCE_IDS } from "../lib/adapters/local-ipo";
import { fetchOne } from "../lib/services/collect/providers";
import type { HttpClient } from "../lib/contracts/pipeline";
import type { SourceDef } from "../lib/contracts/source";

type CfgSource = SourceDef & { disabledReason?: string };

const cfg = JSON.parse(readFileSync("sources.config.json", "utf8")) as CfgSource[];
const byId = new Map(cfg.map((s) => [s.id, s]));

/** IPO 线下版本 + 交易所/审核/披露占位源的完整保护集合。 */
const IPO_PROTECTED_IDS = new Set([
  ...LOCAL_ONLY_IPO_SOURCE_IDS,
  "hk-filing",
  "hk-filing-gd",
  "gd-listed-check",
  "em-declare",
  "gd-sse",
  "gd-szse",
  "gd-bse",
  "gd-hkex",
  "gd-em-ipo",
  "gz-sse",
  "gz-szse",
  "gz-bse",
  "gz-hkex",
  "gz-em-ipo",
  "hkex-stock",
]);

/** 2026-12-29 新接入、尚未跑过首轮的一手政策源（不得因 30 天 0 产出被停用）。 */
const NEW_P0_IDS = ["nfra-policy", "ndrc-tzgg", "cs-top"];

test("每个源都配置了独立 timeoutMs（5000~30000ms） 等2项", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["每个源都配置了独立 timeoutMs（5000~30000ms）", async () => {
  const problems: string[] = [];
  for (const s of cfg) {
    if (typeof s.timeoutMs !== "number" || s.timeoutMs < 5000 || s.timeoutMs > 30000) {
      problems.push(`${s.id}: timeoutMs=${String(s.timeoutMs)}`);
    }
  }
  assert.equal(problems.length, 0, `缺少或越界的单源超时：\n${problems.join("\n")}`);
}],
    ["停用标记与 enabled 状态一致：有 disabledReason 必为 enabled=false", async () => {
  const problems = cfg
    .filter((s) => s.disabledReason && s.enabled !== false)
    .map((s) => s.id);
  assert.equal(problems.length, 0, `标记停用却仍在启用：${problems.join(", ")}`);
  // 30 天 0 产出的显式停用标记确实落盘
  assert.ok(
    cfg.filter((s) => (s.disabledReason ?? "").includes("30天(11-30~12-29)")).length >= 30,
    "应显式标注过去 30 天 0 产出的停用源",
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

test("IPO 线下补数链路受保护：白名单源全部保留且无停用标记 等2项", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["IPO 线下补数链路受保护：白名单源全部保留且无停用标记", async () => {
  const problems: string[] = [];
  for (const id of IPO_PROTECTED_IDS) {
    const s = byId.get(id);
    if (!s) problems.push(`${id} 未注册（破坏本地/注册一致性）`);
    else if (s.disabledReason) problems.push(`${id} 被误标停用：${s.disabledReason}`);
  }
  assert.equal(problems.length, 0, `IPO 线下版本相关源被误停：\n${problems.join("\n")}`);
}],
    ["P0 新接入的一手政策源保持启用（30 天 0 产出是尚未首跑，不是失效）", async () => {
  for (const id of NEW_P0_IDS) {
    assert.equal(byId.get(id)?.enabled, true, `${id} 不应被停用`);
    assert.equal(byId.get(id)?.disabledReason, undefined, `${id} 不应有停用标记`);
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

test("采集层按源透传 timeoutMs 到 HttpClient（RSS / Scrape / API 三路径）", async () => {
  const seen: Array<{ url: string; timeoutMs?: number }> = [];
  const http: HttpClient = {
    async getText(url, opts) {
      seen.push({ url, timeoutMs: opts?.timeoutMs });
      return '<rss version="2.0"><channel><title>t</title></channel></rss>';
    },
  };
  const base = {
    name: "probe",
    type: "rss" as const,
    category: "finance" as const,
    enabled: true,
    timeoutMs: 13500,
  };
  const cases: SourceDef[] = [
    { ...base, id: "probe-rss", type: "rss", url: "https://x.test/rss" },
    { ...base, id: "probe-scrape", type: "scrape", url: "https://x.test/scrape" },
    { ...base, id: "probe-api", type: "api", url: "https://x.test/api" },
  ];
  for (const s of cases) await fetchOne(s, http, new Date());
  assert.equal(seen.length, 3);
  for (const call of seen) {
    assert.equal(call.timeoutMs, 13500, `${call.url} 未透传单源 timeoutMs`);
  }
});
