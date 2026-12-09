/**
 * 行情稿「交易日归属」识别（2026-12-09 sc 授权 A 方案）。
 *
 * 背景事故：12-09 报告同时出现两条方向相反的稿——
 *   · 12-08 06:15 东财「美股收跌、费半-4%」（讲 **美东 12-07 收盘**）
 *   · 12-09 06:15 东财「美股三大指数收涨」（讲 **美东 12-08 收盘**）
 * 两条都在 12-09 采集池（3 天窗），旧稿以 64 分挤进必读 → 与行情复盘的「收涨」相反。
 *
 * 根因：系统把「发布日期」当成「信息时效」，但**新闻发布日 ≠ 行情归属日**。
 * 本模块把「这条稿讲的是哪一天收盘」显式识别出来，供 exec-pool 排序降权。
 *
 * 口径（sc 2026-12-09 拍板）：
 *  - 只处理**行情稿**（美股/A股/港股/全球市场收盘类），政策/民生/IPO 不参与；
 *  - 能从标题或原文摘到明确交易日 → 高置信，按实际归属日判新旧；
 *  - **识别不到交易日 → 降权**（保守，不让不确定的行情稿占必读席位）；
 *  - 降权只排到池尾，**不丢弃** —— 符合「一天跌 10 个点值得关注，放文章稿没问题」。
 *
 * 纯函数、零 LLM、零 env。北京时间口径（R1）。
 */

/** 识别结果。 */
export interface MarketDateSignal {
  /** 是否为行情稿（非行情稿返回 false，调用方不得降权）。 */
  isMarket: boolean;
  /** 行情归属交易日（YYYY-MM-DD，北京）。识别不到为 undefined。 */
  marketDate?: string;
  /** 识别置信来源，便于日志与测试解释。 */
  basis?: "title-ymd" | "title-md" | "title-relative" | "none";
}

/** 行情稿特征：标题或原文出现「收盘复盘」语义 + 市场锚。 */
const MARKET_ANCHOR_RE =
  /全球市场|美股|纳斯达克|纳指|道琼斯|道指|标普|费城半导体|费半|A股|沪指|上证|深证|创业板|港股|恒生|恒指|三大指数/;
const CLOSING_RE =
  /收盘|收跌|收涨|收官|收高|收低|涨跌|夜盘|隔夜|三大指数|集体走强|集体走弱|反弹|重挫|大跌|暴跌|飙升|创新高|创新低|走高|走低|收报/;

/** 标题里的完整年月日：2026年12月8日 / 2026-12-08 / 2026/12/08。 */
const YMD_RE = /(20\d{2})\s*[年\-/]\s*(\d{1,2})\s*[月\-/]\s*(\d{1,2})\s*日?/;
/** 标题里的月日：12月8日 / 12/08（需结合 reportDate 年份）。 */
const MD_RE = /(\d{1,2})\s*[月/]\s*(\d{1,2})\s*日?/;
/** 相对日词（口语稿里「昨夜美股」= 报告日前一交易日）。 */
const RELATIVE_PREV_RE = /昨夜|昨晚|隔夜|上一交易日|前一日|昨日/;
const RELATIVE_TODAY_RE = /今晨|今日凌晨|今天凌晨/;

function ymd(y: number, m: number, d: number): string | undefined {
  if (m < 1 || m > 12 || d < 1 || d > 31) return undefined;
  return `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

/**
 * 识别一条稿的行情归属日。
 *
 * @param title 标题（优先识别）
 * @param body  原文摘要 / excerpt（标题识别不到时兜底）
 * @param reportDate 报告日（YYYY-MM-DD，北京）—— 相对日词与 MD 补年份都靠它
 */
export function detectMarketDate(
  title: string,
  body?: string,
  reportDate?: string,
): MarketDateSignal {
  const t = (title ?? "").trim();
  const b = (body ?? "").trim();
  const text = `${t} ${b}`.trim();
  if (!text) return { isMarket: false };

  // 非行情稿直接返回，调用方一看 isMarket 就跳过
  if (!MARKET_ANCHOR_RE.test(text) || !CLOSING_RE.test(text)) return { isMarket: false };

  // ① 标题里的完整年月日（最可信）
  const mYmd = t.match(YMD_RE);
  if (mYmd) {
    const d = ymd(Number(mYmd[1]), Number(mYmd[2]), Number(mYmd[3]));
    // 同样要求日期紧邻行情词（「2026年12月8日美股收跌」而非「…发布会，美股收跌」）
    const afterMd = t.slice((mYmd.index ?? 0) + mYmd[0].length);
    const beforePause = afterMd.split(/[，。、；:]/)[0].trim();
    if (d && MARKET_ANCHOR_RE.test(beforePause)) {
      return { isMarket: true, marketDate: d, basis: "title-ymd" };
    }
  }

  // ② 报告日在手时，解析标题月日与相对日
  if (reportDate) {
    const mYear = reportDate.slice(0, 4);
    const mRmd = reportDate.match(/-(\d{2})-(\d{2})$/);
    const mMd = t.match(MD_RE);
    if (mRmd && mMd) {
      const d = ymd(Number(mYear), Number(mMd[1]), Number(mMd[2]));
      // ⚠️ 日期必须**紧邻行情词**（如「12月8日美股收跌」），否则「12月8日发布会…美股收跌」
      //    会把发布会的日期误当行情归属日 → 错判新旧（12-09 排查实测）。
      const afterMd = t.slice((mMd.index ?? 0) + mMd[0].length);
      // 只取到第一个标点为止（「12月8日美股收跌」命中；「12月8日广州发布会，美股…」不命中）
      const beforePause = afterMd.split(/[，。、；:]/)[0].trim();
      const nearMarket = MARKET_ANCHOR_RE.test(beforePause);
      // 只接受「不晚于报告日、且过去 7 天内」的日期，避免把无关日期当交易日
      if (nearMarket && d && d <= reportDate) {
        const gap = Math.round(
          (Date.parse(`${reportDate}T00:00:00Z`) - Date.parse(`${d}T00:00:00Z`)) / 86_400_000,
        );
        if (gap >= 0 && gap <= 7) return { isMarket: true, marketDate: d, basis: "title-md" };
      }
    }
    // ③ 相对日词：昨夜/隔夜 → 报告日前一日；今晨 → 报告日
    if (RELATIVE_PREV_RE.test(t)) {
      const base = Date.parse(`${reportDate}T00:00:00Z`);
      const prev = new Date(base - 86_400_000).toISOString().slice(0, 10);
      return { isMarket: true, marketDate: prev, basis: "title-relative" };
    }
    if (RELATIVE_TODAY_RE.test(t)) {
      return { isMarket: true, marketDate: reportDate, basis: "title-relative" };
    }
  }

  // ④ 正文兜底：只认完整年月日（正文里的月日歧义太多）
  const bYmd = b.match(YMD_RE);
  if (bYmd) {
    const d = ymd(Number(bYmd[1]), Number(bYmd[2]), Number(bYmd[3]));
    const afterMd = b.slice((bYmd.index ?? 0) + bYmd[0].length);
    const beforePause = afterMd.split(/[，。、；:]/)[0].trim();
    if (d && MARKET_ANCHOR_RE.test(beforePause)) {
      return { isMarket: true, marketDate: d, basis: "title-ymd" };
    }
  }

  // ⛔ 识别失败：明确标记 none，调用方据此降权（sc 口径）
  return { isMarket: true, basis: "none" };
}

/**
 * 从 URL 内嵌的 YYYYMMDD 取发布日期（东财/新浪等主流稿件格式）。
 * 这是**发布日期**，不是行情归属日 —— 仅作时效代理，不冒充 marketDate。
 */
export function publishDateFromUrl(url?: string): string | undefined {
  if (!url) return undefined;
  const m = url.match(/\/(20\d{2})(\d{2})(\d{2})\d{6,}\.html/);
  return m ? ymd(Number(m[1]), Number(m[2]), Number(m[3])) : undefined;
}

/**
 * 行情稿时效降权（标题识别不到交易日时的兜底信号）。
 *
 * 口径：行情稿「发布日期」距报告日越远越旧 —— 12-08 发的"美股收跌"（讲 12-07 收盘）
 * 在 12-09 报告里已滞后一天，12-09 发的"美股收涨"才是当日该播的。
 * ⚠️ 这是**时效代理**，不是断言"发布日 = 归属日"；只用于排序降权，不用于事实陈述。
 */
export function stalenessPenalty(publishDate: string | undefined, reportDate?: string): number {
  if (!publishDate || !reportDate) return 0;
  const gap = Math.round(
    (Date.parse(`${reportDate}T00:00:00Z`) - Date.parse(`${publishDate}T00:00:00Z`)) / 86_400_000,
  );
  return Math.min(24, Math.max(0, gap) * 8);
}

/**
 * 行情稿排序降权分（越大越靠后）。
 *
 * @param expectedDate 报告应覆盖的最新交易日（不晚于报告日；通常由调用方给 reportDate）
 * @returns 0 = 不降权；正数 = 降权幅度
 */
export function marketDatePenalty(
  signal: MarketDateSignal,
  expectedDate?: string,
): number {
  if (!signal.isMarket) return 0;
  // 识别失败 → 降权（保守口径）
  if (!signal.marketDate) return 12;
  // 没有基准日时不猜：识别成功也不奖惩
  if (!expectedDate) return 0;
  if (signal.marketDate >= expectedDate) return 0;
  const gap = Math.round(
    (Date.parse(`${expectedDate}T00:00:00Z`) - Date.parse(`${signal.marketDate}T00:00:00Z`)) /
      86_400_000,
  );
  // 归属日越旧，降权越多（封顶 24，防止旧稿彻底沉底后完全无机会）
  return Math.min(24, Math.max(0, gap) * 8);
}
