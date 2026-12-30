/**
 * 2026-12-30 事故回归：judge-v2 定调回填把 `store.json` 整份覆盖，抹掉同日已写入的
 * `stock_recap` / `stock_news` → 微信通知丢股市行情段（页面读 report.stock_recap 正常）。
 * 本文件锁住：① `writeExecHeroLineStore` 只改 executive.hero_line，保留 store 其它顶层字段
 * 与 executive 其它键；② 文件缺失 / JSON 损坏 / executive 非法 → 拒写不造库。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { writeExecHeroLineStore } from "../lib/adapters/persistence";

const DATE = "2026-12-30";

function tmpStore(executive: unknown): { base: string; store: string } {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "gz-hero-store-"));
  const dir = path.join(base, "history", DATE);
  fs.mkdirSync(dir, { recursive: true });
  const store = path.join(dir, "store.json");
  fs.writeFileSync(
    store,
    JSON.stringify(
      {
        date: DATE,
        updatedAt: "2026-12-30T00:00:00.000Z",
        executive,
        stock_recap: { aShare: { overview: "沪指收涨" }, hk: { overview: "恒指收涨" } },
        stock_news: [{ title: "保留字段" }],
        deliveries: ["2026-12-29"],
      },
      null,
      2,
    ),
    "utf8",
  );
  return { base, store };
}

test("writeExecHeroLineStore（2 项合并）", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["writeExecHeroLineStore：只改 hero_line，保留 stock_recap / stock_news 与 exec 其余键", async () => {
  const { base, store } = tmpStore({
    hero_line: "旧定调",
    must_read: [{ topic: "必读" }],
    guangdong_ipo: { push_line: "某公司辅导备案" },
  });
  writeExecHeroLineStore(DATE, "新定调", { baseDir: base });
  const s = JSON.parse(fs.readFileSync(store, "utf8"));
  assert.equal(s.executive.hero_line, "新定调");
  assert.deepEqual(s.executive.must_read, [{ topic: "必读" }], "exec 其余字段保留");
  assert.equal(s.executive.guangdong_ipo.push_line, "某公司辅导备案", "IPO 推送行保留");
  assert.deepEqual(s.stock_recap, { aShare: { overview: "沪指收涨" }, hk: { overview: "恒指收涨" } }, "stock_recap 不得被清空");
  assert.deepEqual(s.stock_news, [{ title: "保留字段" }], "stock_news 不得被清空");
  assert.deepEqual(s.deliveries, ["2026-12-29"], "deliveries 不得被清空");
  assert.equal(s.date, DATE);
}],
    ["writeExecHeroLineStore：缺失 / 损坏 / executive 非法 → 拒写", async () => {
  const missing = fs.mkdtempSync(path.join(os.tmpdir(), "gz-hero-missing-"));
  writeExecHeroLineStore(DATE, "新定调", { baseDir: missing });
  assert.equal(fs.existsSync(path.join(missing, "history", DATE, "store.json")), false, "missing → 不造库");

  const corrupt = fs.mkdtempSync(path.join(os.tmpdir(), "gz-hero-corrupt-"));
  fs.mkdirSync(path.join(corrupt, "history", DATE), { recursive: true });
  const cp = path.join(corrupt, "history", DATE, "store.json");
  fs.writeFileSync(cp, "{broken json", "utf8");
  writeExecHeroLineStore(DATE, "新定调", { baseDir: corrupt });
  assert.equal(fs.readFileSync(cp, "utf8"), "{broken json", "corrupt → 拒写");

  const { base, store } = tmpStore("not-an-object");
  writeExecHeroLineStore(DATE, "新定调", { baseDir: base });
  assert.equal(JSON.parse(fs.readFileSync(store, "utf8")).executive, "not-an-object", "executive 非法 → 拒写");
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
