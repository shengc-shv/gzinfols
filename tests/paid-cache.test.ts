/**
 * P1 省钱缓存回归（2026-12-30）：LLM 调用级缓存 / TTS 口播稿级缓存 / 输入快照。
 * 锁住：同输入重跑不重复付费；输入或后端变化时正常重新调用；Date 字段快照往返不丢类型。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CachedLlm, llmCacheKey } from "../lib/adapters/llm-cache";
import { TtsAdapter, ttsCacheKey } from "../lib/adapters/tts";
import { serializeIngest, deserializeIngest } from "../lib/pipeline/snapshot";

test("CachedLlm：同 prompt 第二次命中缓存不再调 LLM；输入/后端变化则重新调用 等2项", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["CachedLlm：同 prompt 第二次命中缓存不再调 LLM；输入/后端变化则重新调用", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "gz-llm-cache-"));
  try {
    let calls = 0;
    const inner = {
      async complete() {
        calls++;
        return `OUT-${calls}`;
      },
    };
    const cached = new CachedLlm(inner, root, "deepseek");
    const req = { system: "sys", prompt: "p1", stage: "brief" as const, expectJson: true };
    assert.equal(await cached.complete(req), "OUT-1");
    assert.equal(await cached.complete(req), "OUT-1", "同输入复用已付费输出");
    assert.equal(calls, 1, "命中级不得重复调用 LLM");
    assert.deepEqual(cached.stats, { hits: 1, misses: 1 });
    assert.equal(await cached.complete({ ...req, prompt: "p2" }), "OUT-2");
    assert.equal(calls, 2, "prompt 变了必须重新调用");
    const cachedOtherBackend = new CachedLlm(inner, root, "other");
    await cachedOtherBackend.complete(req);
    assert.equal(calls, 3, "后端变了缓存 key 必须不同");
    assert.notEqual(llmCacheKey(req, "deepseek"), llmCacheKey(req, "other"));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}],
    ["TtsAdapter：同口播稿命中缓存直接复用 mp3，不再合成；不同稿 key 不同", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "gz-tts-cache-"));
  try {
    const script = "这是一段用于测试缓存命中的口播稿，长度超过二十个字，确保不会被过短校验拦住。";
    const key = ttsCacheKey(script);
    const cacheDir = path.join(root, "data", "tts-cache");
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.writeFileSync(path.join(cacheDir, `${key}.mp3`), Buffer.from("FAKE-MP3-BYTES"));
    fs.writeFileSync(
      path.join(cacheDir, `${key}.json`),
      JSON.stringify({ backend: "tencent", durationSec: 12 }),
      "utf8",
    );
    const tts = new TtsAdapter(root);
    const r = await tts.synthesize(script, "2026-12-30", { fileBase: "decision-briefing-2026-12-30" });
    assert.equal(r.backend, "tencent");
    assert.equal(r.durationSec, 12);
    assert.equal(r.bytes, Buffer.byteLength("FAKE-MP3-BYTES"));
    const archived = path.join(root, "daily_reports", "2026-12-30", "audio", "decision-briefing-2026-12-30.mp3");
    assert.ok(fs.existsSync(archived), "缓存命中也要归档到当日 audio 目录");
    assert.equal(fs.readFileSync(archived, "utf8"), "FAKE-MP3-BYTES");
    assert.notEqual(ttsCacheKey(script), ttsCacheKey(`${script}改`), "口播稿变了 key 必须不同");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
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

test("输入快照：serialize/deserialize 往返保留 publishedAt/fetchedAt 为 Date，空/损坏返回 null", () => {
  const at = new Date("2026-12-30T01:00:00.000Z");
  const ingest = {
    articles: [
      {
        sourceId: "pbc-news",
        title: "测试条目",
        url: "https://example.test/a",
        category: "finance",
        publishedAt: at,
        fetchedAt: at,
      },
    ],
    crawled: { ipo: [], gz: [], stocks: [] },
  };
  const raw = JSON.parse(JSON.stringify(serializeIngest(ingest as never)));
  const out = deserializeIngest(raw);
  assert.ok(out);
  assert.equal(out.articles.length, 1);
  assert.ok(out.articles[0].publishedAt instanceof Date, "publishedAt 必须还原为 Date（归一化层调用 getTime）");
  assert.equal(out.articles[0].publishedAt!.toISOString(), at.toISOString());
  assert.equal(deserializeIngest(null), null);
  assert.equal(deserializeIngest({ articles: [] }), null);
});
