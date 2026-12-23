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

test("候选链：唯一后端 tencent（2026-12-23 百炼/Piper 下线）", () => {
  assert.deepEqual([...DEFAULT_BACKEND_CHAIN], ["tencent"]);
  withEnv({ TTS_BACKEND: undefined }, () => {
    assert.deepEqual(resolveBackendChain(), ["tencent"], "未设 TTS_BACKEND → 只走腾讯");
  });
  assert.deepEqual(resolveBackendChain("tencent"), ["tencent"]);
  assert.deepEqual(resolveBackendChain(" Tencent , tencent "), ["tencent"], "trim / 大小写 / 去重");
});

test("候选链：TTS_BACKEND 写 cosyvoice / piper / 错字 → 报错（不静默忽略旧配置）", () => {
  assert.throws(() => resolveBackendChain("cosyvoice"), /未知后端.*cosyvoice/);
  assert.throws(() => resolveBackendChain("piper"), /未知后端.*piper/);
  assert.throws(() => resolveBackendChain("cosyvoise"), /未知后端.*cosyvoise/);
  assert.throws(() => resolveBackendChain("tencent,foo"), /未知后端.*foo/);
});

test("isTtsBackendName：只认 tencent", () => {
  assert.equal(isTtsBackendName("tencent"), true);
  for (const n of ["cosyvoice", "piper", "tencent ", "TENCENT", ""]) {
    assert.equal(isTtsBackendName(n), false, n);
  }
});

test("发音策略：默认 ssml-say-as；TTS_PRONOUNCE 合法值生效、非法值退回默认", () => {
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
});

test("播放器徽章：tencent=腾讯合成；历史归档的 cosyvoice/piper 旧值仍兼容展示；无 backend 不产出徽章", () => {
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
});

// —— 2026-12-23 腾讯音色兜底链：502004（超自然1.0）→ 403001（超自然2.0）→ 501001（大模型·后付费）——
test("resolveTencentVoiceChain：主音色 → 403001 → 501001，去重且过滤非法值", () => {
  assert.deepEqual([...TENCENT_VOICE_FALLBACKS], [403001, 501001]);
  assert.deepEqual(resolveTencentVoiceChain(502004), [502004, 403001, 501001]);
  assert.deepEqual(resolveTencentVoiceChain(403001), [403001, 501001], "主音色已在兜底链内 → 从其位置开始");
  assert.deepEqual(resolveTencentVoiceChain(501001), [501001], "主音色就是最后一级 → 不再兜底");
  assert.deepEqual(resolveTencentVoiceChain(Number.NaN), [403001, 501001], "主音色非法 → 直接用兜底链");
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

test("synthTencent：502004 失败 → 自动换 403001 超自然2.0 合成成功（整篇不混音色）", async () => {
  const tmp = fsSync.mkdtempSync(path.join(os.tmpdir(), "tts-voice-"));
  const out = path.join(tmp, "a.mp3");
  const m = mockTencentSynth([502004]);
  try {
    await synthTencent("今日简报测试，一句话就够。", out, "2026-12-23");
    assert.equal(fsSync.statSync(out).size, 2000, "产出应为 403001 的音频");
    const voices = m.calls.map((c) => c.voice);
    assert.ok(voices.includes(502004) && voices.includes(403001), "先试 502004 再降级 403001");
    assert.ok(!voices.includes(501001), "403001 已成功，不应再调用 501001");
    assert.equal(voices.filter((v) => v === 403001).length, 1);
  } finally {
    m.restore();
    fsSync.rmSync(tmp, { recursive: true, force: true });
  }
});

test("synthTencent：502004 与 403001 均失败 → 落到 501001 后付费大模型音色", async () => {
  const tmp = fsSync.mkdtempSync(path.join(os.tmpdir(), "tts-voice-"));
  const out = path.join(tmp, "b.mp3");
  const m = mockTencentSynth([502004, 403001]);
  try {
    await synthTencent("今日简报测试，一句话就够。", out, "2026-12-23");
    assert.equal(fsSync.statSync(out).size, 2000, "产出应为 501001 的音频");
    const voices = new Set(m.calls.map((c) => c.voice));
    assert.deepEqual([...voices], [502004, 403001, 501001], "按 1.0 → 2.0 → 后付费 顺序尝试");
    assert.equal(m.calls[m.calls.length - 1].voice, 501001);
  } finally {
    m.restore();
    fsSync.rmSync(tmp, { recursive: true, force: true });
  }
});

test("synthTencent：三级音色全失败 → 抛错（管线 catch 降级为无音频、不播放）", async () => {
  const tmp = fsSync.mkdtempSync(path.join(os.tmpdir(), "tts-voice-"));
  const out = path.join(tmp, "c.mp3");
  const m = mockTencentSynth([502004, 403001, 501001]);
  try {
    await assert.rejects(() => synthTencent("今日简报测试，一句话就够。", out, "2026-12-23"), /腾讯云错误/);
    assert.deepEqual(
      [...new Set(m.calls.map((c) => c.voice))],
      [502004, 403001, 501001],
      "三级都试过才抛错",
    );
  } finally {
    m.restore();
    fsSync.rmSync(tmp, { recursive: true, force: true });
  }
});
