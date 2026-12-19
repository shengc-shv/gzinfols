/**
 * D4 素材门禁（纯函数，零副作用、零 LLM）。
 *
 * 依据：`docs/plan-2026-12-19-judge-layer-remediation.md` §D4、口径卡 C8。
 * 解决的问题：素材层此前只挡「违禁词」，不挡「残缺 / 外文 / 噪音旧稿」：
 *  - 12-16 biz_insight 英文 Crunchbase 稿；
 *  - 12-17/18/19 IPO 摘要尾部「披露: 2026-12-」截断；
 *  - 12-19 policy 标题「每」+ 空摘要；
 *  - 12-17/18/19 stock_news 英文源（Investing.com / CNBC）与 A 股「(附股)」稿。
 *
 * 本文件只提供判定（供 validator R13~R15、pipeline degrade、side-stock-news 复用），
 * 不直接读写文件、不读时钟、不读 env。
 */

/** 连续拉丁单词（≥3 字母）判定非中文稿的下限（与 R13 同口径）。 */
export const NON_ZH_LATIN_WORDS = 4;
/** 非中文稿的 CJK 字符占比上限（< 15%）。 */
export const NON_ZH_CJK_RATIO = 0.15;
/** 标题最少码点数（< 4 视为残缺：单字「每」/ 英文缩写等）。 */
export const TITLE_MIN_CODEPOINTS = 4;
/** 摘要最少字数（< 12 视为残缺/截断）。 */
export const SUMMARY_MIN_LEN = 12;

export const CJK_CHAR_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;
const LATIN_WORD_RE = /[A-Za-z]{3,}/g;
const UNICODE_LETTER_RE = /\p{L}/u;

/** 摘要截断尾特征（K8 与校验器 R15 同口径）。 */
export const TRUNCATED_SUMMARY_RE =
  /(?:[-—…]|\.{3}|（?\d{4}[-/]\d{1,2}[-/]?|披露[:：]\s*\d{4}[-/]?\d{0,2}[-/]?)$/;

/** stock_news 英文转译源黑名单（source / url 命中即噪音）。 */
export const STOCK_NOISE_SOURCE_RE = /investing\.com|cnbc|playboy/i;

/** 统计字符串码点数（与 validator charCount 同口径，按码点计）。 */
export function codePointLen(s: string): number {
  return [...(s ?? "")].length;
}

/**
 * 文本的 CJK 字符占比（CJK 码点数 / 非空白码点数；空文本返回 0）。
 * 繁体字亦属 CJK 统一表意文字（\u4e00-\u9fff），不会因简繁差异误判。
 */
export function cjkRatio(text: string): number {
  const chars = [...(text ?? "")].filter((c) => !/\s/.test(c));
  if (chars.length === 0) return 0;
  let cjk = 0;
  for (const c of chars) if (CJK_CHAR_RE.test(c)) cjk++;
  return cjk / chars.length;
}

/** 连续拉丁单词个数（≥3 字母，与 R13 原判定一致）。 */
export function latinWordCount(text: string): number {
  return ((text ?? "").match(LATIN_WORD_RE) ?? []).length;
}

/** 是否含至少一个 CJK 字符。 */
export function hasCjk(text: string): boolean {
  return CJK_CHAR_RE.test(text ?? "");
}

/**
 * 是否非中文稿：CJK 占比 < 0.15 且连续拉丁词 ≥ 4 个。
 * 中英混排（如「SpaceX IPO 追踪：估值创新高」）CJK 占比高，不误判。
 */
export function isNonChinese(text: string): boolean {
  const s = text ?? "";
  return cjkRatio(s) < NON_ZH_CJK_RATIO && latinWordCount(s) >= NON_ZH_LATIN_WORDS;
}

/**
 * 标题是否合法：trim 后 ≥4 码点、至少含一个字母/汉字（排除纯符号、纯数字）。
 * 例：「每」→ false；「广州房贷利率下调」→ true；「2026年政策落地」→ true；「——」→ false。
 */
export function isValidTitle(title: string): boolean {
  const t = (title ?? "").trim();
  if (codePointLen(t) < TITLE_MIN_CODEPOINTS) return false;
  if (!UNICODE_LETTER_RE.test(t)) return false;
  return true;
}

/**
 * 摘要是否残缺/截断：
 *  - 空 / < 12 字；
 *  - 结尾命中截断尾：破折号/省略号、日期残尾（「2026-12-」「披露: 2026-」等）。
 */
export function isTruncatedSummary(summary: string): boolean {
  const s = (summary ?? "").trim();
  if (codePointLen(s) < SUMMARY_MIN_LEN) return true;
  if (TRUNCATED_SUMMARY_RE.test(s)) return true;
  return false;
}

export interface StockNewsLike {
  url?: string;
  source?: string;
  title_cn?: string;
  title?: string;
  summary?: string;
}

/**
 * stock_news 噪音原因（空串 = 非噪音）：
 *  1. 英文转译源黑名单（Investing.com / CNBC / Playboy 等）；
 *  2. A 股题材「(附股)」清单稿；
 *  3. 非中文稿（CJK 占比 <15% 且拉丁词 ≥4）。
 */
export function stockNoiseReason(n: StockNewsLike): string {
  const src = `${n.source ?? ""} ${n.url ?? ""}`;
  if (STOCK_NOISE_SOURCE_RE.test(src)) return "英文源黑名单";
  const title = n.title_cn || n.title || "";
  if (/附股/.test(title)) return "A股题材附股";
  if (isNonChinese(`${title} ${n.summary ?? ""}`)) return "非中文稿";
  return "";
}

/** 是否 stock_news 噪音（见 stockNoiseReason）。 */
export function isStockNewsNoise(n: StockNewsLike): boolean {
  return stockNoiseReason(n) !== "";
}
