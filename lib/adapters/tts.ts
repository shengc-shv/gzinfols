/**
 * TTS：腾讯云 TextToVoice（唯一后端）。
 *
 * 2026-12-23 sc：百炼 CosyVoice 与 Piper 已从流程下线（密钥/依赖已删），语音只走腾讯；
 * 失败不再有跨服务商兜底 —— 腾讯内各级音色全失败即抛错，由管线 catch 降级为
 * 「本期不出播放器、不播放」（不阻断报告发布）。
 *
 * ## 链路
 *   synthesizeAudio() → 腾讯音色链 resolveTencentVoiceChain()：
 *     TTS_VOICE_TYPE（缺省 403001 云小和·超自然大模型 2.0）
 *       → 501001 智兰·大模型音色（后付费；需控制台已开通后付费）
 *   某一级任一必需分片失败 → 换下一级**整篇重合成**（不混音色）；两级全失败 → 抛错。
 *   （2026-12-27：主音色由 502004 智小满切换为 403001 云小和 2.0，502004 移出链路）
 *
 * ## 腾讯云要点（2026-08-24 实测 + 官方文档核实 https://cloud.tencent.com/document/api/1073/37995）
 *  - 手写 TC3-HMAC-SHA256 签名 + 原生 fetch 调 REST API（SDK 在运行时不导出请求模型类）。
 *  - Text 直接传原文（UTF-8），不要 base64。
 *  - 单次上限 150 个汉字 → 按 120 字分片，用 ffmpeg 重编码 concat 拼接（mergeMp3）。
 *  - 发音规范化：默认 SSML `<say-as interpret-as="characters">` 把 AUM 等逐字母读；
 *    SSML 分片失败自动退回 translit（汉字音译）重试并 `::warning::`。
 *
 * 环境变量：
 *   AUDIO_ENABLED（true 才启用；组合根装配）
 *   TENCENTCLOUD_SECRET_ID / TENCENTCLOUD_SECRET_KEY（无则跳过 tencent → 本轮无音频）
 *   TENCENTCLOUD_REGION（默认 ap-guangzhou）
 *   TTS_VOICE_TYPE（默认 403001 云小和·超自然大模型 2.0；失败自动降级 501001）
 *   TTS_SPEED（默认 1，官方档位整数 -2~6）
 *   TTS_PRONOUNCE（默认 ssml-say-as；可选 translit / none）
 *   TTS_BACKEND（已废弃，仅兼容：只接受 tencent）
 */

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
// 2026-09-10：口播发音规范化（AUM 逐字母读）。改写放在「送 TTS 之前」的边界上，
// 一次覆盖全稿（hero/must_read/insights/risk/IPO/股市），与上游文本模板解耦。
import { isPronounceMode, isSsmlMode, toSpeechText, type PronounceMode } from "./pronounce";
import type { TtsBackendName, TtsPort } from "../contracts/pipeline";

// ---------- 腾讯云 ----------
const TCE_SECRET_ID = process.env.TENCENTCLOUD_SECRET_ID || "";
const TCE_SECRET_KEY = process.env.TENCENTCLOUD_SECRET_KEY || "";
const TCE_REGION = process.env.TENCENTCLOUD_REGION || "ap-guangzhou";
const TCE_HOST = "tts.tencentcloudapi.com";
const TCE_SERVICE = "tts";
const TCE_ACTION = "TextToVoice";
const TCE_VERSION = "2019-08-23";
const VOICE_TYPE = parseInt(process.env.TTS_VOICE_TYPE || "403001", 10); // 云小和·超自然大模型 2.0（2026-12-27 换，原 502004 已移出）

/**
 * 腾讯云音色兜底链：主音色（`TTS_VOICE_TYPE`，缺省 403001 云小和·超自然大模型 2.0）
 * → 501001 智兰·大模型音色（后付费；需控制台已开通后付费）。
 * （2026-12-27：502004 智小满已移出链路，不再作为主音色或兜底级）
 *
 * 触发场景：当前音色语音包到期/余量用尽（腾讯返回 NoFreeAccount/PkgExhausted 等）——
 * 某个音色任一必需分片合成失败即换下一级，**整篇重合成**（不混音色）；全失败才抛错，
 * 由管线 catch 降级为「本期不出播放器、不播放」。
 */
export const TENCENT_VOICE_FALLBACKS: readonly number[] = [501001];

/** 解析腾讯云音色尝试链：主音色 + 其后的兜底级；主音色已是兜底链某一级时从其位置开始。 */
export function resolveTencentVoiceChain(primary: number = VOICE_TYPE): number[] {
  if (!Number.isFinite(primary) || primary <= 0) return [...TENCENT_VOICE_FALLBACKS];
  const idx = TENCENT_VOICE_FALLBACKS.indexOf(primary);
  if (idx >= 0) return [...TENCENT_VOICE_FALLBACKS.slice(idx)];
  return [primary, ...TENCENT_VOICE_FALLBACKS];
}
const SPEED = parseInt(process.env.TTS_SPEED || "1", 10); // 官方档位 1（约快 15%，基准仓 gzinfo 口径）
const CHUNK_LIMIT = 120; // 腾讯单次上限 150 个汉字，按 120 字分片留余量

/** 腾讯云默认发音策略（2026-09-10 试听定案）：SSML 逐字符读。 */
export const DEFAULT_PRONOUNCE_MODE: PronounceMode = "ssml-say-as";

/**
 * 解析生效的发音策略：`TTS_PRONOUNCE` 未设或非法 → 默认 ssml-say-as。
 * （百炼 / Piper 已下线，跨后端安全网一并移除；backend 参数保留兼容既有调用签名。）
 */
export function resolvePronounceMode(_backend: TtsBackendName = "tencent"): PronounceMode {
  const raw = (process.env.TTS_PRONOUNCE ?? "").trim();
  if (!raw) return DEFAULT_PRONOUNCE_MODE;
  if (isPronounceMode(raw)) return raw;
  console.warn(`⚠️ TTS_PRONOUNCE=${raw} 不是合法策略，按默认 ${DEFAULT_PRONOUNCE_MODE} 处理`);
  return DEFAULT_PRONOUNCE_MODE;
}

// ---------- 公共 ----------
const MAX_RETRY = 3;
const MIN_BYTES = 10_000; // 异常偏小校验（空音频防护）

export interface TtsResult {
  /**
   * mp3 **归档后的持久路径**（`daily_reports/<date>/audio/briefing-<date>.mp3`）。
   * ⚠️ 不是合成时用的临时路径：临时目录在 `synthesizeAudio` 返回前就会被 finally 清理，
   * 下游若对它 `stat` 会 ENOENT（2026-09-15 线上事故：播放器元数据整段丢失、页面无播放器）。
   */
  mp3Path: string;
  /** 估算时长（秒）；避免引入 mp3 解析依赖，使用字数估算 */
  durationSec: number;
  /**
   * **实际产出该音频**的后端（不是「期望」的后端）。
   * 类型单一真源见 `contracts/pipeline.ts#TtsBackendName`。
   * 2026-12-23 起只有 tencent（历史归档里的 cosyvoice/piper 仅作旧值兼容）。
   */
  backend: TtsBackendName;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---------- 腾讯云 TC3 签名 + 调用 ----------
function hmac(key: string | Buffer, data: string): Buffer {
  return crypto.createHmac("sha256", key).update(data, "utf-8").digest();
}
function sha256Hex(s: string): string {
  return crypto.createHash("sha256").update(s, "utf-8").digest("hex");
}

/** 按中文断句标点切分，贪心组包到不超过 limit 字符的分片。 */
function splitText(t: string, limit: number): string[] {
  const sentences = t.split(/(?<=[。！？；\n])/);
  const chunks: string[] = [];
  let buf = "";
  for (const raw of sentences) {
    const s = raw.trim();
    if (!s) continue;
    if (buf.length + s.length <= limit) {
      buf += s;
    } else {
      if (buf) chunks.push(buf);
      let rest = s;
      while (rest.length > limit) {
        chunks.push(rest.slice(0, limit));
        rest = rest.slice(limit);
      }
      buf = rest;
    }
  }
  if (buf) chunks.push(buf);
  return chunks;
}

/** ffmpeg 是否可用（模块级缓存，避免每次合并都 spawn 一次）。 */
let ffmpegAvailable: boolean | undefined;

export function hasFfmpeg(): boolean {
  if (ffmpegAvailable !== undefined) return ffmpegAvailable;
  const r = spawnSync("ffmpeg", ["-version"], { stdio: "ignore" });
  ffmpegAvailable = r.status === 0;
  return ffmpegAvailable;
}

/** ffmpeg concat 拼接多个 mp3 分片：重编码拼接，避免 -codec copy 的位储备/帧对齐边界噪声。 */
export function mergeMp3(parts: Buffer[], outPath: string): void {
  if (parts.length === 1) {
    fs.writeFileSync(outPath, parts[0]);
    return;
  }
  // 🔴 2026-10-26 sc：这里保留「缺 ffmpeg → 字节拼接」的兜底，但**不是** CI 的主路径。
  //
  // 现状：语音后端就是腾讯 TTS，多片拼接每次都需要 ffmpeg —— CI 已改为
  //   **静态二进制 + actions/cache 预加载 + 280s 超时硬失败**（见 daily.yml），
  //   所以 CI 里跑到这里时 ffmpeg 必然可用。
  // 保留兜底是为了**本地开发**：本机没装 ffmpeg 时仍能跑通全链路（只损音质），
  //   与 `scripts/tts-probe.ts` 的既有做法一致（mp3 是帧流，顺序拼通常可播）。
  if (!hasFfmpeg()) {
    console.warn(
      "::warning::[tts] 本机无 ffmpeg → 多片 mp3 降级为字节顺序拼接（段边界可能有轻微衔接音；CI 不会走这里）",
    );
    fs.writeFileSync(outPath, Buffer.concat(parts));
    return;
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tts-merge-"));
  const files: string[] = [];
  try {
    parts.forEach((p, i) => {
      const f = path.join(tmp, `p-${i}.mp3`);
      fs.writeFileSync(f, p);
      files.push(f);
    });
    const lst = path.join(tmp, "list.txt");
    fs.writeFileSync(
      lst,
      files.map((f) => `file '${f.replace(/'/g, "'\\''")}'`).join("\n"),
    );
    // 解码全部输入后统一重编码为 16k mp3：消除跨文件帧依赖错位
    const r = spawnSync(
      "ffmpeg",
      ["-y", "-f", "concat", "-safe", "0", "-i", lst, "-ar", "16000", "-ac", "1", "-codec:a", "libmp3lame", "-b:a", "48k", outPath],
    );
    if (r.status !== 0) {
      const err = (r.stderr || Buffer.alloc(0)).toString().slice(0, 300);
      throw new Error(`ffmpeg 拼接失败（exit ${r.status}）：${err}`);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/** 单次 TextToVoice 请求（已签名），返回 mp3 二进制。 */
async function tencentTextToVoice(payloadJson: string): Promise<Buffer> {
  const timestamp = Math.floor(Date.now() / 1000);
  const date = new Date(timestamp * 1000).toISOString().slice(0, 10); // UTC YYYY-MM-DD
  const hashedPayload = sha256Hex(payloadJson);
  const canonicalHeaders = `content-type:application/json; charset=utf-8\nhost:${TCE_HOST}\n`;
  const signedHeaders = "content-type;host";
  const canonicalRequest = `POST\n/\n\n${canonicalHeaders}\n${signedHeaders}\n${hashedPayload}`;
  const credentialScope = `${date}/${TCE_SERVICE}/tc3_request`;
  const stringToSign = `TC3-HMAC-SHA256\n${timestamp}\n${credentialScope}\n${sha256Hex(canonicalRequest)}`;
  const secretDate = hmac(`TC3${TCE_SECRET_KEY}`, date);
  const secretService = hmac(secretDate, TCE_SERVICE);
  const secretSigning = hmac(secretService, "tc3_request");
  const signature = hmac(secretSigning, stringToSign).toString("hex");
  const authorization =
    `TC3-HMAC-SHA256 Credential=${TCE_SECRET_ID}/${credentialScope}, ` +
    `SignedHeaders=${signedHeaders}, Signature=${signature}`;

  const resp = await fetch(`https://${TCE_HOST}/`, {
    method: "POST",
    headers: {
      Authorization: authorization,
      "Content-Type": "application/json; charset=utf-8",
      "X-TC-Action": TCE_ACTION,
      "X-TC-Version": TCE_VERSION,
      "X-TC-Timestamp": String(timestamp),
      "X-TC-Region": TCE_REGION,
    },
    body: payloadJson,
  });
  const data = (await resp.json()) as { Response?: { Audio?: string; Error?: { Code: string; Message: string } } };
  if (data.Response?.Error) {
    throw new Error(`腾讯云错误 ${data.Response.Error.Code}: ${data.Response.Error.Message}`);
  }
  if (!data.Response?.Audio) {
    throw new Error("腾讯云返回缺少 Audio 字段");
  }
  return Buffer.from(data.Response.Audio, "base64");
}

/** 单次腾讯云合成一片（已含发音改写）。抽出来便于「SSML 失败 → 退回纯文本」重试。 */
async function tencentSynthChunk(
  spoken: string,
  date: string,
  index: number,
  voiceType: number = VOICE_TYPE,
): Promise<Buffer> {
  const payload = JSON.stringify({
    // Text 直接传原文（UTF-8），不要 base64（2026-08-24 官方文档核实 + 实测）
    Text: spoken,
    SessionId: `${date}-${index}-${crypto.randomBytes(4).toString("hex")}`,
    VoiceType: voiceType,
    Codec: "mp3",
    SampleRate: 16000,
    Speed: SPEED,
  });
  const audio = await tencentTextToVoice(payload);
  if (audio.length < 1000) {
    throw new Error(`腾讯第 ${index} 片返回异常偏小：${audio.length} bytes`);
  }
  return audio;
}

/** 用单一音色合成整篇（分片 + 逐片发音改写 + 拼接）；任一分片失败即抛错，由上层换音色/换后端。 */
async function synthChunksWithVoice(
  chunks: string[],
  mode: ReturnType<typeof resolvePronounceMode>,
  voice: number,
  date: string,
): Promise<Buffer[]> {
  const parts: Buffer[] = [];
  let ssmlFallback = 0;
  for (let i = 0; i < chunks.length; i++) {
    // 关键：**先分片、再逐片改写**，保证 SSML 标签不会被分片截断
    const spoken = toSpeechText(chunks[i], mode);
    try {
      parts.push(await tencentSynthChunk(spoken, date, i, voice));
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (!isSsmlMode(mode)) throw e;
      // SSML 分片失败 → 退回汉字音译纯文本重试（宁可换种读法，也不能整篇降级为无音频）
      console.warn(`⚠️ 腾讯第 ${i} 片 SSML 合成失败，退回汉字音译重试：${msg}`);
      parts.push(await tencentSynthChunk(toSpeechText(chunks[i], "translit"), date, i, voice));
      ssmlFallback++;
    }
  }
  if (ssmlFallback > 0) {
    console.warn(
      `::warning::TTS 发音 SSML 有 ${ssmlFallback}/${chunks.length} 片退回汉字音译，请检查腾讯云 SSML 支持情况`,
    );
  }
  return parts;
}

/** 腾讯云合成整篇口播稿（分片 + 逐片发音改写 + 拼接）。导出供试听脚本 scripts/tts-probe.ts 复用。 */
export async function synthTencent(text: string, outPath: string, date: string): Promise<void> {
  const mode = resolvePronounceMode("tencent");
  // SSML 标签本身虽不计入 150 汉字上限，但保守压低分片粒度，避免超限报错
  const limit = isSsmlMode(mode) ? Math.min(CHUNK_LIMIT, 110) : CHUNK_LIMIT;
  const chunks = splitText(text, limit);
  const voices = resolveTencentVoiceChain();
  console.log(
    `ℹ️ 腾讯云 TTS：共 ${text.length} 字，分 ${chunks.length} 片合成（发音策略 ${mode}；音色链 ${voices.join(" → ")}）`,
  );
  let lastErr: unknown;
  for (let vi = 0; vi < voices.length; vi++) {
    const voice = voices[vi];
    let parts: Buffer[];
    try {
      parts = await synthChunksWithVoice(chunks, mode, voice, date);
    } catch (e) {
      lastErr = e;
      const msg = e instanceof Error ? e.message : String(e);
      if (vi < voices.length - 1) {
        console.warn(`::warning::腾讯云音色 ${voice} 合成失败，切换兜底音色 ${voices[vi + 1]}：${msg}`);
      } else {
        console.warn(`::warning::腾讯云音色 ${voice} 合成失败（音色链最后一级）：${msg}`);
      }
      continue;
    }
    if (vi > 0) {
      console.warn(`::warning::腾讯云主音色不可用，本次已降级为兜底音色 ${voice}（音色链第 ${vi + 1}/${voices.length} 级）`);
    }
    mergeMp3(parts, outPath);
    return;
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr ?? "腾讯云 TTS 全部音色合成失败"));
}

// ---------- 重试包装 ----------
/**
 * 外层重试包装：同一后端最多尝试 `attempts` 次（瞬时网络/接口抖动）；全部失败返回 false。
 * 腾讯音色的多级降级在 `synthTencent` 内部完成，外层重试只是兜瞬时故障。
 */
async function runBackend(
  name: TtsBackendName,
  fn: (t: string, o: string, d: string) => void | Promise<void>,
  text: string,
  out: string,
  date: string,
  attempts: number = MAX_RETRY,
): Promise<boolean> {
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      await fn(text, out, date);
      const size = fs.statSync(out).size;
      if (size < MIN_BYTES) throw new Error(`音频异常偏小：${size} bytes`);
      console.log(`✅ TTS 成功（${name}）：${out}（${size} bytes）`);
      return true;
    } catch (e) {
      console.warn(`⚠️ ${name} 第 ${attempt}/${attempts} 次失败：${e instanceof Error ? e.message : e}`);
      if (attempt < attempts) await sleep(3000 * attempt);
    }
  }
  return false;
}

// ---------- 后端注册表 + 候选链 ----------
/** 合法后端名（与 `contracts/pipeline.ts#TtsBackendName` 对应；2026-12-23 起只有 tencent）。 */
const TTS_BACKEND_NAMES: readonly TtsBackendName[] = ["tencent"];

export function isTtsBackendName(v: string): v is TtsBackendName {
  return (TTS_BACKEND_NAMES as readonly string[]).includes(v);
}

/** 缺省候选链：只有腾讯云（2026-12-23 百炼/Piper 下线后唯一后端）。 */
export const DEFAULT_BACKEND_CHAIN: readonly TtsBackendName[] = ["tencent"];

/**
 * 解析 `TTS_BACKEND`（已废弃，仅兼容）：只接受 `tencent`；
 * 若旧配置仍写着 cosyvoice / piper 等未知名 → 报错，避免静默忽略配置错误。
 */
export function resolveBackendChain(
  raw: string | undefined = process.env.TTS_BACKEND,
): TtsBackendName[] {
  const src = (raw ?? "").trim();
  if (!src) return [...DEFAULT_BACKEND_CHAIN];
  const names: TtsBackendName[] = [];
  const bad: string[] = [];
  for (const part of src.split(",")) {
    const n = part.trim().toLowerCase();
    if (!n) continue;
    if (isTtsBackendName(n)) {
      if (!names.includes(n)) names.push(n);
    } else {
      bad.push(n);
    }
  }
  if (bad.length) {
    throw new Error(
      `TTS_BACKEND 含未知后端：${bad.join(", ")}（可选：${TTS_BACKEND_NAMES.join(" | ")}；百炼/Piper 已于 2026-12-23 下线）`,
    );
  }
  if (!names.length) throw new Error(`TTS_BACKEND=${src} 未解析出任何有效后端`);
  return names;
}

/** 一个后端的装配契约（就绪性 + 合成入口）。 */
interface TtsBackendSpec {
  name: TtsBackendName;
  /** 凭据 / 外部依赖是否就绪；不就绪则跳过并打日志。 */
  ready(): { ok: boolean; reason?: string };
  synth(text: string, out: string, date: string): void | Promise<void>;
  /** 外层重试次数；缺省 `MAX_RETRY`。 */
  maxAttempts?: number;
}

/** 后端注册表（2026-12-23 起仅腾讯云；百炼/Piper 已移除）。 */
const BACKENDS: Record<TtsBackendName, TtsBackendSpec> = {
  tencent: {
    name: "tencent",
    ready: () =>
      TCE_SECRET_ID && TCE_SECRET_KEY
        ? { ok: true }
        : { ok: false, reason: "未配置 TENCENTCLOUD_SECRET_ID/KEY" },
    synth: (t, o, d) => synthTencent(t, o, d),
  },
};

/**
 * 双路径落盘：归档（daily_reports/<date>/audio）+ 站点（site/<date>/audio，2026-09-14 B-3 子目录布局）。
 *
 * @returns 归档后的**持久路径** —— 必须把此路径交回调用方（而非合成用的临时路径）：
 *   临时目录随后会被 `synthesizeAudio` 的 finally 清理，交回临时路径必致下游 `stat` ENOENT。
 * @param baseDir 仅测试注入用（默认进程工作目录）。
 */
export function writeMp3Both(
  src: string,
  date: string,
  baseDir: string = process.cwd(),
  destName?: string,
): string {
  const name = destName ?? path.basename(src);
  const archiveDir = path.resolve(baseDir, "daily_reports", date, "audio");
  fs.mkdirSync(archiveDir, { recursive: true });
  const archived = path.join(archiveDir, name);
  fs.copyFileSync(src, archived);
  // 报告页位于 site/<date>/<date>.html，其中播放器引用相对路径 `audio/briefing-<date>.mp3`
  // → 必须落在 site/<date>/audio/ 才解析得到（此前写 site/audio/ 是扁平布局的遗留）。
  const siteDir = path.resolve(baseDir, "site", date, "audio");
  fs.mkdirSync(siteDir, { recursive: true });
  fs.copyFileSync(src, path.join(siteDir, name));
  return archived;
}

/** TTS 内容寻址 key：口播稿 + 音色/语速/发音配置（同稿同配置才复用音频）。 */
export function ttsCacheKey(script: string): string {
  const payload = JSON.stringify({
    script,
    voice: process.env.TTS_VOICE_TYPE ?? "",
    speed: process.env.TTS_SPEED ?? "",
    pronounce: process.env.TTS_PRONOUNCE ?? "",
  });
  return crypto.createHash("sha256").update(payload).digest("hex");
}

/**
 * 合成口播音频：只走腾讯云（内部自带音色兜底链，见 `resolveTencentVoiceChain`）。
 *
 * 失败语义（2026-12-23 sc）：音色链全失败 → 抛错，由调用方 catch 降级为
 * 「本期不出播放器、不播放」（不阻断发布）；不再有百炼 / Piper 后端兜底。
 */
export async function synthesizeAudio(
  date: string,
  script: string,
  opts?: { fileBase?: string },
  baseDir: string = process.cwd(),
): Promise<TtsResult> {
  if (!script || script.trim().length < 20) {
    throw new Error(`口播稿过短（${script?.length ?? 0} 字），中止 TTS`);
  }
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "tts-"));
  const out = path.join(workDir, `${opts?.fileBase ?? `briefing-${date}`}.mp3`);
  try {
    const durationSec = Math.max(1, Math.round(script.length / 5.2)); // 与 CHARS_PER_SEC 对齐（腾讯 Speed 实测 ~5.3 字/秒）
    const chain = resolveBackendChain();
    const attempted: TtsBackendName[] = [];
    for (const name of chain) {
      const spec = BACKENDS[name];
      const ready = spec.ready();
      if (!ready.ok) {
        console.log(`ℹ️ TTS 跳过 ${name}：${ready.reason ?? "不可用"}`);
        continue;
      }
      attempted.push(name);
      if (await runBackend(name, spec.synth, script, out, date, spec.maxAttempts ?? MAX_RETRY)) {
        const archived = writeMp3Both(out, date, baseDir);
        return { mp3Path: archived, durationSec, backend: name };
      }
    }
    const chainLabel = chain.join(" → ");
    if (!attempted.length) {
      throw new Error(`TTS 无可用后端（链：${chainLabel}；检查 TENCENTCLOUD_SECRET_ID/KEY）→ 本期无音频`);
    }
    throw new Error(`所有 TTS 后端均失败（链：${chainLabel}）`);
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

/**
 * TtsPort 适配器（组合根装配）。启用条件：AUDIO_ENABLED === "true"
 * （CI 的 Generate 步骤显式注入；本地默认关闭，需要时在 .env 打开）。
 * 失败语义：抛错由管线 catch 降级为「页面无播放器」，不阻断发布。
 */
export class TtsAdapter implements TtsPort {
  private readonly root: string;
  private readonly cacheDir: string;

  constructor(root: string = process.cwd()) {
    this.root = root;
    this.cacheDir = path.join(root, "data", "tts-cache");
  }

  async synthesize(
    script: string,
    date: string,
    opts?: { fileBase?: string },
  ): Promise<TtsResult & { bytes: number }> {
    const baseName = `${opts?.fileBase ?? `briefing-${date}`}.mp3`;
    const key = ttsCacheKey(script);
    const cachedMp3 = path.join(this.cacheDir, `${key}.mp3`);
    const cachedMeta = path.join(this.cacheDir, `${key}.json`);
    // 同稿同音色配置 → 直接复用已合成音频（2026-12-30 P1：重跑不重复付 TTS 费用）
    try {
      if (fs.existsSync(cachedMp3)) {
        const meta = fs.existsSync(cachedMeta)
          ? (JSON.parse(fs.readFileSync(cachedMeta, "utf8")) as { backend?: TtsBackendName; durationSec?: number })
          : {};
        const archived = writeMp3Both(cachedMp3, date, this.root, baseName);
        const bytes = fs.statSync(archived).size;
        console.log(`♻️ TTS 缓存命中（同一口播稿已合成过，跳过腾讯合成，${key.slice(0, 10)}…）`);
        return {
          mp3Path: archived,
          durationSec: meta.durationSec ?? Math.max(1, Math.round(script.length / 5.2)),
          backend: meta.backend ?? "tencent",
          bytes,
        };
      }
    } catch (e) {
      console.warn(`⚠️ TTS 缓存读取失败（改为重新合成）：${e instanceof Error ? e.message : String(e)}`);
    }

    const r = await synthesizeAudio(date, script, opts, this.root);
    // 写入内容寻址缓存（供同稿重跑复用；写失败不阻断）
    try {
      fs.mkdirSync(this.cacheDir, { recursive: true });
      fs.copyFileSync(r.mp3Path, cachedMp3);
      fs.writeFileSync(
        cachedMeta,
        JSON.stringify({ backend: r.backend, durationSec: r.durationSec }),
        "utf8",
      );
    } catch {
      // 缓存写入失败不影响本次产物
    }
    // mp3Path 此时已是**归档持久路径**（临时目录在 synthesizeAudio 返回前清理），可安全 stat。
    // 仍留兜底：bytes 只用于日志，任何 stat 异常都不该连带丢掉「音频元数据」
    // —— 2026-09-15 线上事故即因 stat 临时路径抛 ENOENT，被管线 catch 后整页无播放器。
    let bytes = 0;
    try {
      bytes = fs.statSync(r.mp3Path).size;
    } catch {
      console.warn(`⚠️ 音频已归档但 stat 失败（bytes 记 0，不阻断播放器渲染）：${r.mp3Path}`);
    }
    return { ...r, bytes };
  }
}
