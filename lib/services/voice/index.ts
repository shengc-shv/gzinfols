/**
 * 语音服务 C8：口播稿拼装（自 gzinfo lib/audio/audio.ts 移植口径，纯函数、零副作用）。
 *
 * 与 gzinfo 对齐的口径（2026-09-11 版）：
 *  - 章节字数上限：hero 90 / must_read 250 / insights 520 / ipo 150 / risk 90 / stock 520；
 *  - 总时长目标 3:00 ~ 4:10（SCRIPT_MAX_CHARS = 250s × 5.2 字/秒 ≈ 1300 字）；
 *  - 股市段吃「总上限 − 已拼 − 收尾」的剩余额度，自适应让位；
 *  - 消毒（URL/Markdown/易碎符号/句界粘连清理）+ 句界截断（不念半句）；
 *  - 任何失败不阻断发布：全部章节缺失 → null（页面不出播放器）。
 *
 * 与 gzinfo 的差异（后续 parity 项，见 docs 差分清单）：
 *  - gzinfo 的 spoken_* 分稿由 executive-summary LLM 同次产出并持久化；2.0 暂从
 *    DailyReport 已有字段（hero_line/must_read/insights/risk）拼装，口径一致；
 *  - 广东IPO 段用 gzinfo 同款「进度词表 + guangdong 注册表」双层判定（确定性、免 LLM）；
 *    事件记忆库（同一企业 2 天口播去重）尚未移植，属 memory 差分项；
 *  - 股市段挂钩 StockRecap（C10 落地后自动接入），未产出时跳过该段（gzinfo 同款降级）。
 */
import { QUOTE_FETCH_FAILED_REASON } from "../../contracts/market";
import type { DailyReport, ReportItem, StockRecap } from "../../contracts/report";
import type { TtsBackendName } from "../../contracts/pipeline";
import type { ExecutiveSummary } from "../enrich/executive-summary";
import { buildStockSpoken } from "./stock-spoken";
import { condenseSpeech, formatOverlapLog, type SpeechOverlapStats } from "./condense";
import { formatCnDate, formatCnDateShort } from "../market/market-status";
import { ipoShouldSkip } from "../memory/event-memory";
import {
  buildGdIpoSpoken,
  buildGdIpoPushLine,
  pickGdIpoCompanies,
  companyNameOf,
  pickSpokenItems,
  isIpoDisplayFocus,
} from "../classify/gd-ipo-spoken";
// 广东企业注册表（纯数据模块，与卡面判定同源；类型由 lib/guangdong.d.mts 提供）
import { isGuangdongEnterprise } from "../../guangdong.mjs";

/** 播放器元数据：renderHtml 注入 sticky 播放器时使用。 */
/** 音频段落（gzinfo AudioSegment 逐字）：与 HTML 卡片 data-audio-section 匹配，timeupdate 驱动高亮。 */
export interface AudioSegment {
  id: string;
  /** 段落在脚本中的起止秒（估算） */
  startSec: number;
  durationSec: number;
  /** 该段提到的文章 URL 列表（关联卡片的 data-audio-section） */
  refs: string[];
  /** 段落纯文本（调试用） */
  text: string;
}

export interface AudioMeta {
  /** 报告页相对路径（`audio/briefing-<date>.mp3`）→ 实际落在 `site/<date>/audio/`（B-3 子目录布局） */
  src: string;
  /** 展示用时长文案（如「约 2 分 0 秒」） */
  duration: string;
  /** 合成后端（字面量单一真源见 `contracts/pipeline.ts#TtsBackendName`） */
  backend?: TtsBackendName;
  /** v2 段落信息：用于 HTML timeupdate 联动高亮（播放器段落联动） */
  segments?: AudioSegment[];
}

// （2026-09-17 清理）此处原本重复声明了一份 AudioSegment，与上方第 29 行的定义逐字相同。
// TS 接口合并使其不报错，但注释里写着已废弃的 data-audio-ref（实际用的是 data-audio-section），
// 属误导性死代码，已删除；类型以第 29 行的定义为准。

export interface AudioBuildResult {
  script: string;
  parts: Record<string, string>;
  durationSec: number;
  segments: AudioSegment[];
  /**
   * 跨段收敛统计（A+C，2026-09-25）：定调↔必读 / 必读↔商机 的同源收敛情况。
   * 供调用方打日志与测试断言（让「口播重复」可观测，不再只靠人耳发现）。
   */
  speechOverlap?: SpeechOverlapStats;
  /**
   * 企微推送「广东IPO」行（2026-11-10 sc）：与口播段**同源不同体裁**的精简行，
   * 由同一批 `pickSpokenItems.selected` 拼出「简称+阶段标签」，不带「今天的」/工商全称。
   * ⛔ 刻意不进 `parts`：parts 会写进 audio_parts.json 供音频段对齐，不是推送素材。
   */
  ipoPushLine?: string;
}

/**
 * 各章节口播字数上限（**2026-09-28 sc 口径重分配**）。
 *
 * 重分配依据（09-28 实测：opener+定调 212+必读 283+商机 662+风险 ≈ 1303 字，尚未含
 * IPO 与股市段 → 定调/必读/商机三段全部尾部截断）：
 *  - `hero` 90 → 70 → **90**（2026-10-06 sc 口径：定调内容可以扩，**口播 20 秒以内都可以**）。
 *    换算：语速 5.2 字/秒 × 20 秒 ≈ 104 字，减去段过渡语「先看今天的整体定调。」(11 字)
 *    → spoken_hero 上限取 **90 字**（90 × 5.2 ≈ 17.3 秒 + 过渡 2.1 秒 ≈ 19.4 秒，留余量）；
 *    动机：70 字时 LLM 会把 4 个方面压成整齐的四字对仗，读起来像顺口溜（10-06 实测），
 *    放宽字数才装得下「具体看点」；
 *  - `must_read` 250 → 320：定调不再给理由后，必读的 why 是唯一「为什么重要」来源，不能再被截；
 *  - `insights` 520 → 280：商机口播改为**按客群归并 3~4 条**（LLM 优先、兜底归并），
 *    天然比逐条 1:1 短，280 足够；
 *  - `risk` 90 → 140：原 90 字连 impact 都念不完（09-28 实测 action 被整句砍掉）；
 *  - `stock` 520：吃「总上限 − 已拼 − 收尾」的剩余额度，自适应让位（不变）。
 */
export const AUDIO_SPEAK_LIMITS = {
  hero: 90,
  must_read: 320,
  insights: 280,
  ipo: 150,
  risk: 140,
  stock: 520,
} as const;

/** 总时长目标窗口（秒）：3 分 00 ~ 4 分 10。 */
export const AUDIO_DURATION_MIN_SEC = 180;
export const AUDIO_DURATION_MAX_SEC = 250;

// v2：去掉「行长」等称呼；「今天播报结束。」收尾，不下命令。
const OPENER = "早上好。";
const CLOSER = "今天播报结束。";

/**
 * 开场白（2026-09-28 sc 口径）：**声明报告日**，让后续「今天 / 昨天 / 昨晚」有明确锚点。
 *
 * 听众在车里、看不见屏幕 —— 不给日期参照，就分不清正文里的「今天」指的是哪一天，
 * 这是「时间表述认知割裂」的根源之一（sc 实证）。缺日期时退回原开场白（不硬造）。
 */
function openerOf(date: string | undefined): string {
  const d = date ? formatCnDateShort(date) : "";
  return d ? `早上好，这是${d}的早报。` : OPENER;
}
/** 广东IPO 段过渡语（2026-09-10 修正：口播窗口实为 2 天，「近两日」与卡面一致）。 */
const IPO_TRANSITION = "近两日有IPO动态的广东企业。";
/** 中文 TTS 语速估算（字/秒）：腾讯 Speed=1（1.2 倍）实测约 5.3 字/秒，取 5.2（2026-08-24 校准）。 */
const CHARS_PER_SEC = 5.2;
/** 全稿字数硬上限 = 时长上限 × 语速（250s × 5.2 ≈ 1300 字）。 */
export const SCRIPT_MAX_CHARS = Math.round(AUDIO_DURATION_MAX_SEC * CHARS_PER_SEC);

/**
 * IPO 进展词表（gzinfo lib/output/render/cards.ts IPO_PROGRESS_RE 逐字移植）。
 * 口径纪律：与卡面判定共用同一份词表，避免「播报与卡片两套正则漂移」。
 */
// 2026-11-19：「路演」改为配对词（与 enrich/heuristics.ts 同口径），裸词会误判赛事/招聘路演。
export const IPO_PROGRESS_RE =
  /注册生效|同意注册|IPO注册|首次公开发行|过会|上会|上市委|提交注册|注册申请|辅导备案|IPO辅导|辅导验收|招股|申购|(?:IPO|ipo|新股|首发|网上|网下|发行)路演|路演(?:推介|询价)|敲钟|新股上市|递表|拟上市|发行审核|发行注册|注册制上市|IPO已?受理|IPO已?问询/;

/** 去除 URL / Markdown / 链接 / 易碎符号，保留可朗读纯文本。 */
export function sanitize(t: string): string {
  if (!t) return "";
  let s = t;
  s = s.replace(/https?:\/\/\S+/g, ""); // 链接
  s = s.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1"); // markdown 链接 → 文字
  s = s.replace(/[#*_`~>|]/g, ""); // 易碎符号
  s = s.replace(/^\s*[-+\d.、]\s*/gm, ""); // 列表前缀
  s = s.replace(/\n{2,}/g, "\n").trim();
  // 清理句界粘连（如「客户。；第二」「A，。B」）避免断句符号叠加
  s = s.replace(/([。！？])[；;]/g, "$1");
  s = s.replace(/[；;]([。！？])/g, "$1");
  s = s.replace(/，。/g, "。");
  s = s.replace(/。，/g, "，");
  return s;
}

/**
 * 剥离口播稿开头的问候语（2026-09-28 sc 口径安全网）。
 *
 * 全稿已有固定开场白 `OPENER`（「早上好。」），若 LLM 的 spoken_hero 又自带问候，
 * 会念成「早上好。各位早上好。…」（09-28 实测）。提示词已要求「不要问候语」，
 * 本函数是确定性兜底：只剥**开头一个**问候（不碰正文里的「各位」）。
 */
export function stripSpeechGreeting(t: string): string {
  if (!t) return "";
  return t.replace(
    /^(?:各位|大家)?(?:早上好|上午好|中午好|下午好|晚上好|大家好)[，,。！!；;、\s]*/,
    "",
  );
}

/** 在句界（。！？；）截断到 limit 内，避免字数超限时断在半句。 */
export function truncateAtSentence(text: string, limit: number): string {
  const hard = Math.round(limit * 1.05);
  if (text.length <= hard) return text;
  const cut = text.slice(0, hard);
  for (let i = cut.length - 1; i >= 0; i--) {
    if ("。！？；".includes(cut[i])) return cut.slice(0, i + 1);
  }
  return cut;
}

/**
 * 视觉指代词（2026-09-28 sc 口径）：听众是**早上在车里听的行领导** —— 看不见屏幕、不能回看，
 * 「该政策 / 上述 / 如下 / 见表」这类依赖视觉上下文的表达，读出来等于没说。
 *
 * 用于口播稿的**听觉自检**（只告警、不阻断发布）：提示词已明令 LLM 不用这类词，
 * 这里是确定性兜底，让跑偏在 CI 日志里可见（同「口播跨段收敛」的可观测思路）。
 */
export const VISUAL_REF_RE =
  /该政策|上述|如下|见表|如下图|见下文|详见正文|前述|参见报告|详见报告|见报告|见附表/g;

/** 找出稿中的视觉指代词（去重；空数组 = 听觉友好）。 */
export function detectVisualRefs(text: string): string[] {
  return [...new Set(text.match(VISUAL_REF_RE) ?? [])];
}

export function estimateDurationSec(chars: number): number {
  return Math.max(1, Math.round(chars / CHARS_PER_SEC));
}

export function formatDuration(secs: number): string {
  if (secs < 60) return `约 ${secs} 秒`;
  const m = Math.floor(secs / 60);
  const s = secs % 60;
  return `约 ${m} 分 ${s} 秒`;
}

/**
 * 从 IPO 板块条目挑出广东企业线索（gzinfo detectGdIpo 同款双层判定）：
 * 「粤」标优先（side-output 结构化条目标记），进度词表 + guangdong 注册表兜底
 * （「粤芯半导体：注册申请材料已受理」这类无地域字样的广东企业不漏）。
 */
export function detectGdIpo(ipoItems: ReportItem[]): string[] {
  const out: string[] = [];
  for (const it of ipoItems) {
    const title = it.title_cn || "";
    const summary = it.summary || "";
    const text = `${title} ${summary}`.trim();
    const isGd = it.tags?.includes("粤") || (IPO_PROGRESS_RE.test(text) && isGuangdongEnterprise(text));
    if (isGd && text) {
      out.push(text.slice(0, 200));
      if (out.length >= 5) break;
    }
  }
  return out;
}

/**
 * 拼装口播稿：gzinfo 链路对齐——执行摘要（store.json 的 exec）为主输入：
 * spoken_hero / spoken_must_read / spoken_insights / spoken_risk 优先（AI 生成或
 * syncNarration 从卡面确定性派生，1:1 对齐），缺失时回退 report 字段拼装（口径一致）。
 * 全部内容段缺失时返回 null（调用方降级：页面不出播放器、不阻断发布）。
 */
export async function assembleBriefingScript(
  report: DailyReport,
  opts: {
    exec?: ExecutiveSummary | null;
    stockRecap?: StockRecap | null;
    /** IPO 线索兜底生成用（gzinfo fallbackGdIpo；组合根注入，纯函数不直连 LLM）。 */
    llmRunner?: (systemPrompt: string, userPrompt: string) => Promise<string>;
    /**
     * IPO 口播事件记忆（gzinfo ipoVoicing，2 天去重）：由组合根注入读结果与写回回调，
     * 本函数保持纯函数（不直连 fs）；注入即可用，缺省视为记忆关闭。
     */
    ipoMemory?: {
      skip: Set<string>;
      onVoiced: (companies: string[]) => void;
    };
  } = {},
): Promise<AudioBuildResult | null> {
  // A+C（2026-09-25，用户反馈「听起来重复较多」）：**先跨段收敛，再按章节截断**。
  // 顺序有实质意义 —— 原实现直接截断，520 字上限会把「唯一不与别段重复的新信息」砍掉，
  // 而重复内容全部保留（实证 09-25：商机第 6 条「粤芯半导体」被截掉，三件重复的事全留下）。
  // 收敛只改口播文本，不改 `report`、不写盘（store.json 仍是完整稿，可回溯、幂等）。
  const condensed = opts.exec ? condenseSpeech(opts.exec) : null;
  const exec = condensed?.exec ?? null;
  const overlapStats = condensed?.stats ?? null;
  const opener = openerOf(report.date);
  const parts: string[] = [opener];
  const partMap: Record<string, string> = {};
  const segments: AudioSegment[] = [];
  let cursor = estimateDurationSec(opener.length);
  let found = 0;

  segments.push({ id: "intro", startSec: 0, durationSec: cursor, refs: [], text: opener });

  // —— 今日定调：只读 exec.spoken_hero（gzinfo 口径——口播稿的唯一来源是执行摘要的
  // spoken_* 字段，由 LLM 产出或 syncNarration 由卡面 1:1 确定性派生；不读 report.hero_line）——
  // 2026-09-28 sc 口径：定调是「今天主要看哪几个方面」的**纲**，过渡语点明「整体」二字，
  // 与紧接着的必读（讲事件）在听感上分层。
  const hero = stripSpeechGreeting(sanitize(exec?.spoken_hero ?? ""));
  if (hero) {
    const t = truncateAtSentence(hero, AUDIO_SPEAK_LIMITS.hero);
    const segText = `先看今天的整体定调。${t}`;
    parts.push(segText);
    partMap.hero = t;
    const dur = estimateDurationSec(segText.length);
    segments.push({ id: "hero", startSec: cursor, durationSec: dur, refs: [], text: segText });
    cursor += dur;
    found++;
  }

  // —— 今日必读（exec.spoken_must_read 优先：syncNarration 1:1 由卡面派生）——
  // 过渡语报出条数，让听众知道这一段的体量（「纲」之后进「目」）。
  if (exec?.spoken_must_read) {
    const t = truncateAtSentence(sanitize(exec.spoken_must_read), AUDIO_SPEAK_LIMITS.must_read);
    const mrCount = (exec.must_read ?? report.must_read ?? []).length;
    const segText = `接着看今日必读${mrCount > 0 ? `，共${mrCount}条` : ""}。${t}`;
    parts.push(segText);
    partMap.must_read = t;
    const dur = estimateDurationSec(segText.length);
    const mrUrls = (report.must_read ?? []).map((m) => m.url).filter(Boolean);
    segments.push({ id: "must", startSec: cursor, durationSec: dur, refs: mrUrls, text: segText });
    cursor += dur;
    found++;
  }

  // —— 商机洞察（exec.spoken_insights 优先：LLM 按客群归并稿，缺失时由 syncNarration 归并兜底）——
  if (exec?.spoken_insights) {
    const t = truncateAtSentence(sanitize(exec.spoken_insights), AUDIO_SPEAK_LIMITS.insights);
    const segText = `下面是商机洞察，按客群看。${t}`;
    parts.push(segText);
    partMap.insights = t;
    const dur = estimateDurationSec(segText.length);
    const insightUrls = (report.insights ?? [])
      .flatMap((i) => (i.sources ?? []).map((s) => s.url))
      .filter(Boolean);
    segments.push({ id: "insight", startSec: cursor, durationSec: dur, refs: insightUrls, text: segText });
    cursor += dur;
    found++;
  }

  // —— 风险预警（exec.spoken_risk 优先；M 层，30s 预算；当日无风险 → 跳过）——
  if (exec?.spoken_risk) {
    const t = truncateAtSentence(sanitize(exec.spoken_risk), AUDIO_SPEAK_LIMITS.risk);
    const segText = `最后是风险预警。${t}`;
    parts.push(segText);
    partMap.risk = t;
    const dur = estimateDurationSec(segText.length);
    const riskUrls = (report.risk?.sources ?? []).map((s) => s.url).filter(Boolean);
    segments.push({ id: "risk", startSec: cursor, durationSec: dur, refs: riskUrls, text: segText });
    cursor += dur;
    found++;
  }

  if (found === 0) {
    console.warn("⚠️ 定调/必读/洞察/风险口播内容全部缺失，无法生成语音播报（降级：页面不出播放器）");
    return null;
  }

  // —— 广东IPO（gzinfo 三级链 + 事件记忆 2 天去重）：确定性拼装优先，与横滑卡同池同序同量——
  // 2026-12-17 sc：与页面同白名单——旧版口播/推送也不讲非展示聚焦阶段（IPO 优化后微信触达同源）
  const ipoItems = (report.sections.ipo ?? []).filter(isIpoDisplayFocus);
  const llmIpo = exec?.guangdong_ipo?.spoken ? sanitize(exec.guangdong_ipo.spoken) : "";
  let ipo = "";
  let ipoPushLine = "";
  let ipoRefs: string[] = [];
  const skipCompanies = opts.ipoMemory?.skip ?? new Set<string>();
  const voicedCompanies: string[] = [];
  // 窗口内候选 = 唯一选择口径（与渲染横滑卡同源）。**口播 IPO 段的存在性门槛**（2026-09-16 修复）：
  // 窗口内 0 候选就整段不播 —— 杜绝「上游 exec 槽位（IPO 池为 7 天窗口）的内容被塞进 2 日窗口的
  // 口播」造成「播了 IPO、却没有对应卡片」（用户实证：优邦科技卡面为 09/14，2 日窗口内无卡仍被播）。
  const ipoPick = pickSpokenItems(ipoItems, { skipCompanies, today: report.date });
  const ipoWindowItems = [...ipoPick.redchip, ...ipoPick.regular];
  if (ipoPick.totalCandidates > 0) {
    // ① 确定性拼装（免 LLM，AI / SKIP_AI 双模式可用；同一企业 2 天去重由 skipCompanies 承担）
    // 窗口以「报告日」为基准（不读隐式时钟），与渲染横滑卡同口径
    const spokenIpo = buildGdIpoSpoken(ipoItems, { skipCompanies, today: report.date });
    if (spokenIpo) {
      ipo = sanitize(spokenIpo);
      ipoRefs = ipoPick.selected.map((it) => it.url).filter((u): u is string => Boolean(u));
      voicedCompanies.push(
        ...pickGdIpoCompanies(ipoItems, { skipCompanies, today: report.date }),
      );
    } else {
      // ② 媒体源线索 → LLM 兜底（仅在确实有线索且提供 runner 时）
      // 线索取自**窗口内候选**（不再用全量 ipoItems），保证兜底稿不离窗口。
      const clues = detectGdIpo(ipoWindowItems);
      if (clues.length && opts.llmRunner) {
        try {
          const fb = await opts.llmRunner(
            "你是中文新闻播报员。只输出纯口播文本：无 Markdown、无 URL、无 emoji，不超60字，直接输出正文。",
            "以下是今日简报中与广东IPO相关的原文片段。请改写为不超过60字的中文口播稿：说清企业名称、上市板块与最新进展，一两句话即可，不要念链接。\n\n" +
              clues.join("\n"),
          );
          const t = fb.trim();
          if (t.length >= 8) {
            ipo = sanitize(t);
            ipoRefs = ipoWindowItems.map((it) => it.url).filter((u): u is string => Boolean(u));
            voicedCompanies.push(
              ...pickGdIpoCompanies(ipoItems, { skipCompanies, today: report.date }),
            );
          }
        } catch {
          // 兜底生成失败，跳过该语块（不阻断）
        }
      }
      // ③ 最后兜底：exec 的上游 LLM 槽位（仅 ①② 皆空时使用，罕见路径）。
      // 双闸门：窗口内确有候选（外层已保证）**且**稿子里点到的企业全部落在窗口内候选里
      // —— 只要提到窗口外的企业就整段丢弃（否则又会播「没有卡片」的内容）。
      if (!ipo && llmIpo) {
        const inWindow = new Set(
          ipoWindowItems.map((it) => companyNameOf(it.title_cn || "")).filter(Boolean),
        );
        const mentioned = ipoItems
          .map((it) => companyNameOf(it.title_cn || ""))
          .filter((c) => c && llmIpo.includes(c));
        if (mentioned.length > 0 && mentioned.every((c) => inWindow.has(c))) {
          ipo = llmIpo;
          ipoRefs = ipoItems
            .filter((it) => mentioned.includes(companyNameOf(it.title_cn || "")))
            .map((it) => it.url)
            .filter((u): u is string => Boolean(u));
          voicedCompanies.push(...mentioned);
        }
      }
    }
  }
  // 写回 IPO 口播记忆：组合根决定闸门（PUBLISH_RUN）与持久化；本函数只回调
  if (voicedCompanies.length && opts.ipoMemory) {
    opts.ipoMemory.onVoiced(voicedCompanies);
  }
  if (ipo) {
    // 兜底/上游口播稿若已自带「另外，关注…广东IPO…」过渡语，先剥离避免与固定过渡语重复
    ipo = ipo
      .replace(/^(?:另外[，,]?\s*)?(?:关注(?:一条)?)?广东IP[ＯO]?[^。：:]*[。：:]?\s*/, "")
      .trim();
    ipo = truncateAtSentence(ipo, AUDIO_SPEAK_LIMITS.ipo);
    const segText = `${IPO_TRANSITION}${ipo}`;
    parts.push(segText);
    partMap.guangdong_ipo = ipo;
    // 企微推送行（sc 2026-11-10）：与口播同一批 selected，只换体裁 —— 不带「今天的」、
    // 工商全称、「XX行业、目前…」等听觉冗余。spokenText 传**截断后**的稿，保证只列真正念到的企业。
    ipoPushLine = buildGdIpoPushLine(ipoPick.selected, {
      totalCandidates: ipoPick.totalCandidates,
      spokenText: ipo,
    });
    const dur = estimateDurationSec(segText.length);
    segments.push({ id: "ipo", startSec: cursor, durationSec: dur, refs: ipoRefs, text: segText });
    cursor += dur;
  }

  // —— 股市解读（gzinfo 口径：整体行情 → 结构分化 → 重点板块，跨市场预算轮转）——
  // 2026-08-30 用户（tz）：美股标「美东时间」、A股/港股标「北京时间」；
  // 同时说清是「上个交易日 X月X日」收盘（听众所处时间不确定，只说"昨日"无法定位）。
  const stockRecap = opts.stockRecap ?? report.stock_recap ?? null;
  if (stockRecap) {
    const ms = stockRecap.marketStatus;
    // 2026-09-20 重构：按各市场「隔夜新鲜度」决定播不播该市场（判据见 market/market-status.ts）；
    // 旧 store.json（无 markets 字段）回退旧行为（三市场全播）。
    const mkOf = (k: "aShare" | "hk" | "us") => ms?.markets?.[k];
    const isFresh = (k: "aShare" | "hk" | "us"): boolean =>
      !ms || !ms.markets ? true : !!ms.markets[k]?.fresh;
    const freshKeys = (["aShare", "hk", "us"] as const).filter(isFresh);

    // gzinfo 2026-09-03 修：旧 store.json 里没有 marketStatus 时退回 quoteDate（行情取值日）
    const dataDate = ms?.dataDate || stockRecap.quoteDate || "";
    const shortDateOf = (k: "aShare" | "hk" | "us"): string => {
      const dd = mkOf(k)?.dataDate || dataDate;
      return dd ? formatCnDateShort(dd) : "";
    };
    // 2026-08-31 用户：口播须点明具体交易日，且作为 IPO→股市 的链接词。
    // 2026-09-20：日期取「新鲜市场」的（各市场可能不同）；全无隔夜行情时不提日期。
    const introDate = freshKeys.map(shortDateOf).find(Boolean) ?? "";
    const stockIntro = introDate
      ? `下面是${introDate}股市收盘信息。`
      : "下面是股市收盘信息。";

    // 预算：股市段吃「总上限 − 已拼内容 − 收尾语」的剩余额度，但不超过 AUDIO_SPEAK_LIMITS.stock。
    // 非股市内容饱满时股市自动让位，整稿始终 ≤4 分 10 秒（2026-09-11 上限扩至 4:10）。
    const usedChars = parts.join("").length + stockIntro.length;
    const stockBudget = Math.max(
      0,
      Math.min(AUDIO_SPEAK_LIMITS.stock, SCRIPT_MAX_CHARS - usedChars - CLOSER.length),
    );

    // 口播顺序 A股 → 港股 → 美股（与 buildStockSpoken 的 MARKET_ORDER 一致）
    const markets: Array<{ key: "aShare" | "hk" | "us"; label: string; tz: string }> = [
      { key: "aShare", label: "A股", tz: "北京" },
      { key: "hk", label: "港股", tz: "北京" },
      { key: "us", label: "美股", tz: "美东" },
    ];
    // 各市场用**自己的数据日期**（可能不同：如周日 A股为上周五、美股为当天凌晨）
    const prefixOf = (m: { key: "aShare" | "hk" | "us"; label: string; tz: string }) => {
      const dd = mkOf(m.key)?.dataDate || dataDate;
      const cd = dd ? formatCnDate(dd) : "";
      return `${m.label}${cd ? `（${m.tz}时间${cd}收盘）` : ""}：`;
    };
    const labelChars: Partial<Record<"aShare" | "hk" | "us", number>> = {};
    for (const m of markets) labelChars[m.key] = prefixOf(m).length;

    // maxSectors: 2 = gzinfo 2026-09-03 晚间拍板：股市口播压缩 ~30%，每市场只详述打分最高 2 板块
    const built = buildStockSpoken(stockRecap, { budget: stockBudget, labelChars, maxSectors: 2 });

    if (freshKeys.length === 0) {
      // 三市场均无隔夜行情（休市 / 数据未更新）：按用户 2026-09-20 口径**只说明、不播行情**。
      // ⚠️ 2026-10-03 口播审查 P0-1：原实现补「，行情详情请参见报告。」—— 听众在**车上、
      //   看不见屏幕**，指向报告等于没说；且与提示词「严禁…详见报告」的空转句禁令自相矛盾。
      //   改为**自足表述**（说完就成立，不依赖任何视觉载体）。
      const t = (ms?.spokenNote?.trim() || "三地股市今日均无隔夜行情").replace(/[。．.]+$/, "");
      const segText = `${t}。`;
      parts.push(segText);
      partMap.stock_recap = t;
      const dur = estimateDurationSec(segText.length);
      segments.push({ id: "stock", startSec: cursor, durationSec: dur, refs: [], text: segText });
      cursor += dur;
      found++;
      console.log("📊 股市口播：三市场均无隔夜行情 → 仅说明情况，不播行情");
    } else {
      const segs: string[] = [];
      for (const m of markets) {
        if (!isFresh(m.key)) continue; // 该市场无隔夜行情 → 不播（页面仍展示其日期）
        let body = built.texts[m.key];
        if (!body) {
          // 兜底：overview/sectors 都缺（如纯指数合成的卡）时退回 LLM 的 spoken
          const sp = sanitize(stockRecap[m.key]?.spoken ?? "");
          if (sp) body = truncateAtSentence(sp.replace(/[。.]+$/, ""), 140);
        }
        if (!body) continue;
        segs.push(`${prefixOf(m)}${body.replace(/[。.]+$/, "")}`);
      }
      if (segs.length) {
        // 市场之间以「。」连接，末尾补「。」收句（buildStockSpoken 已按预算控制总量）
        const combined = truncateAtSentence(segs.join("。"), AUDIO_SPEAK_LIMITS.stock + 40) + "。";
        // 有市场因无隔夜行情 / 取数失败未播 → **直接点名**说明（不再引「请参见报告」）：
        // 听众在车上、看不见屏幕，只有把「哪个市场今天没行情」说出来才成立。
        // ⚠️ 2026-10-03 口播审查 P0-1（页面照常展示该市场的日期，不靠口播引导）。
        // 2026-12-25：区分「取数失败」与「真休市」，前者口播「因网络异常未获取成功」。
        const missing = markets.filter((m) => !isFresh(m.key));
        const failedTail = missing.filter(
          (m) => ms?.markets?.[m.key]?.reason === QUOTE_FETCH_FAILED_REASON,
        );
        const closedTail = missing.filter(
          (m) => ms?.markets?.[m.key]?.reason !== QUOTE_FETCH_FAILED_REASON,
        );
        const tailParts = [
          failedTail.length
            ? `${failedTail.map((m) => m.label).join("、")}${QUOTE_FETCH_FAILED_REASON}`
            : "",
          closedTail.length ? `${closedTail.map((m) => m.label).join("、")}今日无隔夜行情` : "",
        ].filter(Boolean);
        const tail = tailParts.length ? `${tailParts.join("；")}。` : "";
        const segText = `${stockIntro}${combined}${tail}`;
        parts.push(segText);
        partMap.stock_recap = combined;
        const dur = estimateDurationSec(segText.length);
        segments.push({ id: "stock", startSec: cursor, durationSec: dur, refs: [], text: segText });
        cursor += dur;
        found++;
        console.log(
          `📊 股市口播：A股 ${built.sectorCounts.aShare} / 港股 ${built.sectorCounts.hk} / 美股 ${built.sectorCounts.us} 个板块要点，播出 ${segs.length} 个市场，合计 ${combined.length} 字（预算 ${stockBudget}）`,
        );
      } else {
        console.warn("⚠️ 章节「昨日股市解读」新鲜市场口播稿均缺失，跳过");
      }
    }
  }

  parts.push(CLOSER);
  const script = parts.join("\n");
  const durationSec = estimateDurationSec(script.length);

  if (script.length > SCRIPT_MAX_CHARS) {
    console.warn(`::warning:: 口播稿 ${script.length} 字，超出 ${SCRIPT_MAX_CHARS} 字上限（约 4 分 10 秒）`);
  }
  // 听觉自检（2026-09-28）：听众在车里、看不见屏幕 → 视觉指代词必须为 0
  const visualRefs = detectVisualRefs(script);
  if (visualRefs.length) {
    console.warn(
      `::warning:: 口播稿出现视觉指代词（听众在车里、看不见屏幕，读出来等于没说）：${visualRefs.join(" / ")}`,
    );
  }
  // C 项：跨段收敛可观测（此前「口播重复」完全不可见，只能靠人耳发现）
  if (overlapStats) {
    console.log(
      `🎙️ ${formatOverlapLog(overlapStats)}；成稿 ${script.length} 字（约 ${durationSec}s）`,
    );
  }
  if (durationSec < AUDIO_DURATION_MIN_SEC - 10 || durationSec > AUDIO_DURATION_MAX_SEC + 5) {
    console.warn(
      `::warning:: 估算音频时长 ${durationSec}s 超出目标窗口（${AUDIO_DURATION_MIN_SEC}~${AUDIO_DURATION_MAX_SEC}s），请检查口播稿字数`,
    );
  }

  return {
    script,
    parts: partMap,
    durationSec,
    segments,
    ...(overlapStats ? { speechOverlap: overlapStats } : {}),
    ...(ipoPushLine ? { ipoPushLine } : {}),
  };
}

// 新版「重点经营情报」语音稿：独立确定性改写链路，不复用旧版 exec.spoken_*。
export { assembleDecisionBriefingScript, type DecisionAudioBuild } from "./decision-briefing";
