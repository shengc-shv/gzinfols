/**
 * TTS 后端守护测试（2026-09-21 建，2026-12-23 收敛：百炼 CosyVoice / Piper 已下线，只保留腾讯云）。
 *
 * 守的静默错：
 *  1. 候选链漂移 → 只剩 tencent（旧配置 TTS_BACKEND=cosyvoice/piper 必须报错而非静默忽略）；
 *  2. 发音策略回落（TTS_PRONOUNCE 非法值退回默认 ssml-say-as）；
 *  3. 播放器徽章：新产物 tencent；历史归档的 cosyvoice/piper 旧值仍兼容展示；
 *  4. 腾讯音色兜底链：主音色 → 403001 超自然2.0 → 501001 后付费大模型音色，全失败才抛错。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fsSync from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  DEFAULT_BACKEND_CHAIN,
  TENCENT_VOICE_FALLBACKS,
  isTtsBackendName,
  resolveBackendChain,
  resolvePronounceMode,
  resolveTencentVoiceChain,
  synthTencent,
} from "../lib/adapters/tts";
import { renderHtml } from "../lib/services/render";
import { integerToChinese, numberToChinese, spokenNumbers, toSpeechText } from "../lib/adapters/pronounce";
import type { DailyReport } from "../lib/contracts/report";

/** 临时改 env 并在回调后恢复。 */
function withEnv<T>(pairs: Record<string, string | undefined>, fn: () => T): T {
  const prev: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(pairs)) {
    prev[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return fn();
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

test("候选链：唯一后端 tencent（2026-12-23 百炼/Piper 下线） 等3项", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["候选链：唯一后端 tencent（2026-12-23 百炼/Piper 下线）", async () => {
  assert.deepEqual([...DEFAULT_BACKEND_CHAIN], ["tencent"]);
  withEnv({ TTS_BACKEND: undefined }, () => {
    assert.deepEqual(resolveBackendChain(), ["tencent"], "未设 TTS_BACKEND → 只走腾讯");
  });
  assert.deepEqual(resolveBackendChain("tencent"), ["tencent"]);
  assert.deepEqual(resolveBackendChain(" Tencent , tencent "), ["tencent"], "trim / 大小写 / 去重");
}],
    ["候选链：TTS_BACKEND 写 cosyvoice / piper / 错字 → 报错（不静默忽略旧配置）", async () => {
  assert.throws(() => resolveBackendChain("cosyvoice"), /未知后端.*cosyvoice/);
  assert.throws(() => resolveBackendChain("piper"), /未知后端.*piper/);
  assert.throws(() => resolveBackendChain("cosyvoise"), /未知后端.*cosyvoise/);
  assert.throws(() => resolveBackendChain("tencent,foo"), /未知后端.*foo/);
}],
    ["isTtsBackendName：只认 tencent", async () => {
  assert.equal(isTtsBackendName("tencent"), true);
  for (const n of ["cosyvoice", "piper", "tencent ", "TENCENT", ""]) {
    assert.equal(isTtsBackendName(n), false, n);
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

test("发音策略：默认 ssml-say-as；TTS_PRONOUNCE 合法值生效、非法值退回默认 等2项", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["发音策略：默认 ssml-say-as；TTS_PRONOUNCE 合法值生效、非法值退回默认", async () => {
  withEnv({ TTS_PRONOUNCE: undefined }, () => {
    assert.equal(resolvePronounceMode(), "ssml-say-as");
    assert.equal(resolvePronounceMode("tencent"), "ssml-say-as");
  });
  withEnv({ TTS_PRONOUNCE: "translit" }, () => {
    assert.equal(resolvePronounceMode("tencent"), "translit");
  });
  withEnv({ TTS_PRONOUNCE: "bogus" }, () => {
    assert.equal(resolvePronounceMode("tencent"), "ssml-say-as", "非法值 → 默认");
  });
}],
    ["播放器徽章：tencent=腾讯合成；历史归档的 cosyvoice/piper 旧值仍兼容展示；无 backend 不产出徽章", async () => {
  const base = {
    date: "2026-09-21",
    hero_line: "定调",
    must_read: [],
    insights: [],
    sections: { gz_local: [], biz_insight: [], policy_market: [], tech: [], ipo: [] },
  } as unknown as DailyReport;

  const cases: [string, string, string][] = [
    ["tencent", "腾讯合成", "player-badge-tencent"],
    ["cosyvoice", "百炼合成", "player-badge-cosyvoice"],
    ["piper", "开源合成", "player-badge-piper"],
  ];
  for (const [backend, label, cls] of cases) {
    const html = renderHtml(base, {
      audio: { src: "audio/briefing-2026-09-21.mp3", duration: "约 2 分 0 秒", backend: backend as never },
    });
    const badge = /<span class="player-badge[^"]*"[^>]*>([^<]*)<\/span>/.exec(html);
    assert.ok(badge, `${backend} 应产出徽章`);
    assert.equal(badge[1], label, `${backend} 的徽章文案`);
    assert.ok(badge[0].includes(cls), `${backend} 的徽章 class 应为 ${cls}`);
  }

  const noBadge = renderHtml(base, {
    audio: { src: "audio/briefing-2026-09-21.mp3", duration: "约 2 分 0 秒" },
  });
  assert.ok(!noBadge.includes('<span class="player-badge'), "无 backend → 不产出徽章元素");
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

// —— 2026-12-27 腾讯音色链：403001（超自然2.0，主音色）→ 501001（大模型·后付费）；502004 已移出 ——
test("resolveTencentVoiceChain：主音色 403001 → 501001，去重且过滤非法值", () => {
  assert.deepEqual([...TENCENT_VOICE_FALLBACKS], [501001]);
  assert.deepEqual(resolveTencentVoiceChain(403001), [403001, 501001]);
  assert.deepEqual(resolveTencentVoiceChain(501001), [501001], "主音色就是最后一级 → 不再兜底");
  assert.deepEqual(resolveTencentVoiceChain(Number.NaN), [501001], "主音色非法 → 直接用兜底链");
  assert.ok(!resolveTencentVoiceChain(403001).includes(502004), "502004 不应再出现在链路中");
});

/** mock 腾讯 TextToVoice：按 VoiceType 返回失败/成功，并记录调用顺序。 */
function mockTencentSynth(failVoices: number[], okBytes = 2000) {
  const calls: Array<{ voice: number; text: string }> = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: unknown, init?: { body?: unknown }) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as { VoiceType: number; Text: string };
    calls.push({ voice: body.VoiceType, text: body.Text });
    if (failVoices.includes(body.VoiceType)) {
      return {
        ok: true,
        json: async () => ({
          Response: { Error: { Code: "UnsupportedOperation.NoFreeAccount", Message: "免费资源包已用尽" } },
        }),
      } as unknown as Response;
    }
    return {
      ok: true,
      json: async () => ({ Response: { Audio: Buffer.alloc(okBytes, 7).toString("base64") } }),
    } as unknown as Response;
  }) as typeof fetch;
  return { calls, restore: () => (globalThis.fetch = origFetch) };
}

test("synthTencent（3 项合并）", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["synthTencent：主音色 403001 一次成功，不触碰 501001", async () => {
  const tmp = fsSync.mkdtempSync(path.join(os.tmpdir(), "tts-voice-"));
  const out = path.join(tmp, "a.mp3");
  const m = mockTencentSynth([]);
  try {
    await synthTencent("今日简报测试，一句话就够。", out, "2026-12-27");
    assert.equal(fsSync.statSync(out).size, 2000);
    const voices = new Set(m.calls.map((c) => c.voice));
    assert.deepEqual([...voices], [403001], "默认即 403001，不再先试 502004");
  } finally {
    m.restore();
    fsSync.rmSync(tmp, { recursive: true, force: true });
  }
}],
    ["synthTencent：403001 失败 → 自动落到 501001 后付费大模型音色", async () => {
  const tmp = fsSync.mkdtempSync(path.join(os.tmpdir(), "tts-voice-"));
  const out = path.join(tmp, "b.mp3");
  const m = mockTencentSynth([403001]);
  try {
    await synthTencent("今日简报测试，一句话就够。", out, "2026-12-27");
    assert.equal(fsSync.statSync(out).size, 2000, "产出应为 501001 的音频");
    const voices = [...new Set(m.calls.map((c) => c.voice))];
    assert.deepEqual(voices, [403001, 501001], "按 2.0 → 后付费 顺序尝试");
    assert.equal(m.calls[m.calls.length - 1].voice, 501001);
  } finally {
    m.restore();
    fsSync.rmSync(tmp, { recursive: true, force: true });
  }
}],
    ["synthTencent：音色链全失败 → 抛错（管线 catch 降级为无音频、不播放）", async () => {
  const tmp = fsSync.mkdtempSync(path.join(os.tmpdir(), "tts-voice-"));
  const out = path.join(tmp, "c.mp3");
  const m = mockTencentSynth([403001, 501001]);
  try {
    await assert.rejects(() => synthTencent("今日简报测试，一句话就够。", out, "2026-12-27"), /腾讯云错误/);
    assert.deepEqual(
      [...new Set(m.calls.map((c) => c.voice))],
      [403001, 501001],
      "链路各级都试过才抛错",
    );
  } finally {
    m.restore();
    fsSync.rmSync(tmp, { recursive: true, force: true });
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

// —— 2026-12-29：403001 音色把长行情点位读错，送 TTS 前转确定性中文读法 ——
test("长数字口语化：≥4 位带小数转中文逐位读，年份/百分比/万亿等量级不动", () => {
  assert.equal(integerToChinese(22383), "二万二千三百八十三");
  assert.equal(integerToChinese(10274), "一万零二百七十四");
  assert.equal(integerToChinese(10001), "一万零一");
  assert.equal(integerToChinese(50481), "五万零四百八十一");
  assert.equal(numberToChinese("22383.55"), "二万二千三百八十三点五五");
  assert.equal(numberToChinese("3495.72"), "三千四百九十五点七二");
  assert.equal(numberToChinese("2194.40"), "二千一百九十四点四零");

  const spoken = spokenNumbers("恒生指数收报22383.55，跌1.38%；恒生科技收报3495.72，跌3.48%");
  assert.equal(
    spoken,
    "恒生指数收报二万二千三百八十三点五五，跌1.38%；恒生科技收报三千四百九十五点七二，跌3.48%",
  );
  assert.equal(
    spokenNumbers("2027年新增12万个指标，外贸超1.2万亿，跌0.11%"),
    "2027年新增12万个指标，外贸超1.2万亿，跌0.11%",
    "年份/量级/百分比不变",
  );
  const ssml = toSpeechText("收报22383.55，跌1.38%", "ssml-say-as");
  assert.ok(ssml.includes("二万二千三百八十三点五五"));
  assert.ok(!ssml.includes("22383.55"));
  assert.equal(
    toSpeechText("收报22383.55", "asis"),
    "收报22383.55",
    "asis 对照模式保持原样",
  );
});
