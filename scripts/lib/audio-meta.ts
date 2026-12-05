/**
 * 重渲染时恢复已产出音频的元数据（脚本共享，2026-12-06）。
 *
 * 背景：`scripts/render.ts` / `scripts/takeaway.ts` 都只消费报告 JSON 重渲染 HTML，
 * 而音频元数据（audio / decisionAudio）是运行期变量、从未写进 JSON。
 * 历史上两处都没把音频传给 renderHtml → 一旦执行重渲染，页面播放器整块消失
 * （2026-12-06 线上事故：takeaway 事后补写，页面音频区不见了）。
 *
 * 两级来源：
 *  ① 上一版 HTML 的 `<audio>` 标签（duration / segments 精确）；
 *  ② 标签已被旧版重渲染抹掉时，按约定文件名探测 mp3，时长用口播稿估算。
 * 只有 mp3 实际存在才接回，绝不制造 404 播放器。
 */
import type { FileStore } from "../../lib/contracts/pipeline";
import type { AudioMeta } from "../../lib/services/voice";

/** 从 HTML 中取指定 id 的 <audio> 标签（src 属性可能出现在 id 前后）。 */
function playerTagOf(html: string, audioId: string): string | null {
  const re = new RegExp(`<audio\\b[^>]*\\bid="${audioId}"[^>]*>`, "i");
  const m = html.match(re);
  return m ? m[0] : null;
}

/** 取该播放器标题里的时长文案（audio 标签之前最近的 player-dur）。 */
function durationBefore(html: string, index: number): string {
  const before = html.slice(0, index);
  const durs = [...before.matchAll(/<span class="player-dur">([^<]*)<\/span>/g)];
  return durs.length ? durs[durs.length - 1][1] : "";
}

function unescapeHtml(s: string): string {
  return s
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

/** 稿子时长粗估（与 decision-briefing 的 5.2 字/秒同口径；仅旧产物无法给出精确值时兜底）。 */
function estimateDuration(script: string | null): string {
  const n = (script ?? "").trim().length;
  if (!n) return "";
  const secs = Math.max(1, Math.round(n / 5.2));
  if (secs < 60) return `约 ${secs} 秒`;
  return `约 ${Math.floor(secs / 60)} 分 ${secs % 60} 秒`;
}

/**
 * 恢复 daily 已产出的音频元数据（仅当 mp3 实际存在）。
 * 恢复失败只是让该播放器不出现 —— 与修复前的错误行为一致，不会更糟。
 */
export async function recoverAudioMeta(
  fs: FileStore,
  date: string,
  prevHtml: string | null,
): Promise<{ audio?: AudioMeta; decisionAudio?: AudioMeta }> {
  const out: { audio?: AudioMeta; decisionAudio?: AudioMeta } = {};
  const html = prevHtml ?? "";

  // ① 新版播报
  const decisionTag = playerTagOf(html, "decision-audio-player");
  const decisionSrc =
    decisionTag?.match(/\bsrc="([^"]+)"/)?.[1] ?? `audio/decision-briefing-${date}.mp3`;
  if (await fs.exists(`site/${date}/${decisionSrc}`)) {
    out.decisionAudio = {
      src: decisionSrc,
      duration: decisionTag
        ? durationBefore(html, html.indexOf(decisionTag))
        : estimateDuration(await fs.readText(`daily_reports/${date}/decision_audio_script.txt`)),
    };
  }

  // ② 旧版简报
  const classicTag = playerTagOf(html, "audio-player");
  const classicSrc = classicTag?.match(/\bsrc="([^"]+)"/)?.[1] ?? `audio/briefing-${date}.mp3`;
  if (await fs.exists(`site/${date}/${classicSrc}`)) {
    let segments: AudioMeta["segments"];
    const seg = html.match(
      /<script type="application\/json" id="audio-segments">([\s\S]*?)<\/script>/,
    );
    if (seg) {
      try {
        segments = JSON.parse(unescapeHtml(seg[1]));
      } catch {
        segments = undefined;
      }
    }
    out.audio = {
      src: classicSrc,
      duration: classicTag
        ? durationBefore(html, html.indexOf(classicTag))
        : estimateDuration(await fs.readText(`daily_reports/${date}/audio_script.txt`)),
      segments,
    };
  }
  return out;
}
