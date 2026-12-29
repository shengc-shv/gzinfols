/**
 * 站点专用解析器（C1 采集内部子模块）。
 *
 * 背景（gzinfo lib/sources/domestic-finance.ts / wealth-credit.ts / national-policy.ts，
 * 2026-09-13 移植）：4 个 enabled 的 scrape 源在 gzinfo 都有**站点专用正则解析**，
 * 能从 URL 路径 / 页面 `<span>` 提取真实发布时间；2.0 的通用 cheerio 抓取只认
 * `<time datetime>`，取不到 → 红线#1（无 publishedAt 丢弃）→ 这四个源实际产出≈0。
 *
 * 分层：本模块只做**纯解析**（html 字符串 → RawArticle[]），零 IO；
 * 抓取仍由 `providers.ts` 的 fetchScrape 经 HttpClient 端口完成（按 SITE_PLANS
 * 的 URL 清单逐个拉取）。日期全部来自 URL/页面标注（真实发布时间载体，合法兜底），
 * 与 gzinfo 逐字同口径（北京时间 08:00 显示的日期级粒度）。
 */
import type { RawArticle, ArticleCategory } from "../../contracts/article";
import type { SourceDef } from "../../contracts/source";
import { extractDateFromUrl } from "../../utils/time";

/** html 片段 → 纯文本（gzinfo clean 同款）。 */
function clean(s: string): string {
  return s
    .replace(/<[^>]+>/g, "")
    .replace(/&[a-z]+;/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** 日期级发布时间：北京时间零点（gzinfo 口径：`T00:00:00.000Z` 显示为京时 08:00）。 */
function dateAt(d: string): Date {
  return new Date(`${d}T00:00:00.000Z`);
}

/* ───────── 央视财经首页（cctv-finance）───────── */

export function parseCctvFinance(html: string, source: SourceDef, limit = 25): RawArticle[] {
  const re = /<a[^>]+href="(https?:\/\/finance\.cctv\.com\/[^"]+\.shtml)"[^>]*>([^<]{4,60})<\/a>/g;
  const seen = new Set<string>();
  const out: RawArticle[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null && out.length < limit) {
    const url = m[1];
    const title = clean(m[2]);
    if (seen.has(url)) continue;
    if (/VIDE[A-Za-z0-9]/.test(url)) continue; // 视频专题，非新闻
    if (/index\.shtml|node_|\/2012\/|\/2013\//.test(url)) continue; // 导航/旧栏
    seen.add(url);
    const d = /(\d{4})\/(\d{2})\/(\d{2})/.exec(url);
    out.push({
      sourceId: source.id,
      title,
      url,
      category: source.category,
      // 采集元数据透传（2026-09-21 修，同 providers.ts）
      ...(source.subcategory ? { subcategory: source.subcategory } : {}),
      publishedAt: d ? new Date(`${d[1]}-${d[2]}-${d[3]}T08:00:00+08:00`) : undefined,
    });
  }
  return out;
}

/* ───────── 中国政府网·国务院政策（govcn-policy）───────── */

function parseGovCnDate(s: string): Date | undefined {
  const m = String(s || "").match(/(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (!m) return undefined;
  return dateAt(`${m[1]}-${m[2].padStart(2, "0")}-${m[3].padStart(2, "0")}`);
}

export function parseGovCnPolicy(html: string, source: SourceDef, limit = 25): RawArticle[] {
  // 匹配 li 条目：<a href="...content_xxx.htm">标题</a> <span>2026-08-17</span>
  const re =
    /<li>\s*<a href="([^"]+)"[^>]*>\s*([^<]+?)\s*<\/a>\s*<span>\s*([^<]+?)\s*<\/span>/g;
  const out: RawArticle[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null && out.length < limit) {
    const href = m[1];
    const title = clean(m[2]);
    if (!/content_\d+\.htm/.test(href) || title.length < 8) continue;
    const url = href.startsWith("http") ? href : `https://www.gov.cn${href.replace(/^\.\//, "/")}`;
    const publishedAt = parseGovCnDate(m[3]);
    out.push({
      sourceId: source.id,
      title,
      url,
      excerpt: `【国务院政策】${title}`,
      ...(publishedAt ? { publishedAt } : {}),
      category: source.category,
      // 采集元数据透传（2026-09-21 修，同 providers.ts）
      ...(source.subcategory ? { subcategory: source.subcategory } : {}),
    });
  }
  return out;
}

/* ───────── 中国人民银行·新闻发布/规范性文件（pbc-news，2026-12-14 新增，12-29 扩栏目）───────── */

/**
 * 央行栏目页解析（T1 权威源）。
 *
 * 页面结构（服务端渲染，实测 2026-12-14 / 12-29）：
 *   <a href="/goutongjiaoliu/113456/113469/2026121415432414320/index.html"
 *      title="2026年11月金融统计数据报告" istitle="true">…</a><span class="hui12">2026-12-14</span>
 *
 * 时间真实性红线（R6）：publishedAt **从 URL 内嵌 YYYYMMDD 取**，页面 span 只作一致性旁证，
 * 绝不拿抓取日兜底。实测 15/15 条 URL 日期与页面标注一致（见 tests/site-parsers.test.ts）。
 *
 * 2026-12-29 P0 扩栏目：除新闻发布外，增补条法司「规范性文件」（/tiaofasi/144941/3581332/）
 * 与货币政策司（/zhengcehuobisi/125207/125213/）—— 央行规章/公告正文首发在这两栏。
 * ⚠️ 本源仍走既有 2 天采集窗；「发布早、生效远」的政策（大额存单 11-27）不在本次范围。
 */
export function parsePbcNews(html: string, source: SourceDef, limit = 25): RawArticle[] {
  const re =
    /<a href="(\/(?:goutongjiaoliu\/113456\/113469|tiaofasi\/144941\/3581332|zhengcehuobisi\/125207\/125213)\/(20\d{2})(\d{2})(\d{2})\d+\/index\.html)"[^>]*?title="([^"]+)" istitle="true">([^<]+)<\/a><\/font><span class="hui12">(20\d{2}-\d{2}-\d{2})<\/span>/g;
  const out: RawArticle[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null && out.length < limit) {
    const url = `https://www.pbc.gov.cn${m[1]}`;
    const title = clean(m[5] || m[4]);
    if (title.length < 8) continue;
    // URL 内嵌日期为权威；页面 span 仅作旁证，不参与取值（避免解析歧义污染时间）
    const publishedAt = dateAt(`${m[2]}-${m[3]}-${m[4]}`);
    out.push({
      sourceId: source.id,
      title,
      url,
      excerpt: `【央行发布】${title}`,
      ...(publishedAt ? { publishedAt } : {}),
      category: source.category,
      ...(source.subcategory ? { subcategory: source.subcategory } : {}),
    });
  }
  return out;
}

/* ───────── 国家金融监督管理总局·政策规章（nfra-policy，2026-12-29 P0 新增）───────── */

function isJsonRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * 金管总局政策规章接口（服务端 JSON，实测 2026-12-29）：
 *   https://www.nfra.gov.cn/cbircweb/DocInfo/SelectDocByItemIdAndChild?itemId=928&pageSize=18&pageIndex=1
 * 返回 `{ data: { rows: [{ docId, docTitle, docSubtitle, publishDate }] } }`。
 * publishDate 形如 "2026-12-25 16:40:28"（北京时间）→ 真实发布时间，R6 合规。
 * 官网前端是 SPA，直接抓首页只得到 1.4KB 壳；本接口是它的数据来源。
 */
export function parseNfraPolicy(text: string, source: SourceDef, limit = 20): RawArticle[] {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return [];
  }
  const data = isJsonRecord(json) ? json.data : undefined;
  const rows = isJsonRecord(data) ? data.rows : undefined;
  if (!Array.isArray(rows)) return [];
  const out: RawArticle[] = [];
  for (const row of rows) {
    if (out.length >= limit) break;
    if (!isJsonRecord(row)) continue;
    const title = clean(String(row.docSubtitle ?? row.docTitle ?? ""));
    const docId = String(row.docId ?? "");
    const dateStr = String(row.publishDate ?? "");
    if (title.length < 8 || !/^\d+$/.test(docId)) continue;
    const m = /^(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2}:\d{2})/.exec(dateStr);
    if (!m) continue; // 红线#1：无真实发布时间即丢弃
    out.push({
      sourceId: source.id,
      title,
      url: `https://www.nfra.gov.cn/cn/view/pages/ItemDetail.html?docId=${docId}&itemId=928`,
      excerpt: `【金管总局政策】${title}`,
      publishedAt: new Date(`${m[1]}T${m[2]}+08:00`),
      category: source.category,
      ...(source.subcategory ? { subcategory: source.subcategory } : {}),
    });
  }
  return out;
}

/* ───────── 国家发展改革委·通知发布（ndrc-tzgg，2026-12-29 P0 新增）───────── */

/**
 * 发改委通知发布页（服务端渲染，实测 2026-12-29）：
 *   <li><a href="./202612/t20261223_1410782.html" target="_blank" title="关于深入贯彻民营经济促进法…">
 * 日期从 URL 中 `tYYYYMMDD` 提取（真实发布日，R6）。
 */
export function parseNdrcNotice(html: string, source: SourceDef, limit = 25): RawArticle[] {
  const re =
    /<li>\s*<a href="(\.\/\d{6}\/t(20\d{2})(\d{2})(\d{2})_\d+\.html)"[^>]*title="([^"]+)"[^>]*>/g;
  const out: RawArticle[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null && out.length < limit) {
    const title = clean(m[5]);
    if (title.length < 8) continue;
    out.push({
      sourceId: source.id,
      title,
      url: `https://www.ndrc.gov.cn/xxgk/zcfb/tz/${m[1].replace(/^\.\//, "")}`,
      excerpt: `【发改委通知】${title}`,
      publishedAt: dateAt(`${m[2]}-${m[3]}-${m[4]}`),
      category: source.category,
      ...(source.subcategory ? { subcategory: source.subcategory } : {}),
    });
  }
  return out;
}

/* ───────── 中国证券报（cs-top，2026-12-29 P0 新增）───────── */

/**
 * 中国证券报首页快讯列表（实测 2026-12-29）：
 *   <a href="https://www.cs.com.cn/qs/2026/12/29/detail_2026122910062737.html"
 *      target="_blank" title="...">
 * 日期从 detail_YYYYMMDD 取（真实发布日，R6）。补「现金管理类理财自律准则」等中证报首发稿。
 */
export function parseCsTop(html: string, source: SourceDef, limit = 30): RawArticle[] {
  const re =
    /<a href="(https:\/\/www\.cs\.com\.cn\/[^"]*?\/detail_(20\d{2})(\d{2})(\d{2})\d+\.html)"[^>]*title="([^"]+)"[^>]*>/g;
  const seen = new Set<string>();
  const out: RawArticle[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null && out.length < limit) {
    const url = m[1];
    const title = clean(m[5]);
    if (seen.has(url) || title.length < 8) continue;
    seen.add(url);
    out.push({
      sourceId: source.id,
      title,
      url,
      excerpt: `【中国证券报】${title}`,
      publishedAt: dateAt(`${m[2]}-${m[3]}-${m[4]}`),
      category: source.category,
      ...(source.subcategory ? { subcategory: source.subcategory } : {}),
    });
  }
  return out;
}

/* ───────── 第一财经（yicai，2026-12-17 新增）───────── */

/**
 * 第一财经新闻页在 `<script>` 内嵌 JSON 数组（`var firstlist = [{...}]`），
 * 字段 NewsTitle / url / CreateDate。实测 2026-12-17。
 * 时间真实性（R6）：CreateDate 是真实发布时间；解析失败或缺失即跳过，不兜底。
 */
export function parseYicai(html: string, source: SourceDef, limit = 30): RawArticle[] {
  const out: RawArticle[] = [];
  const seen = new Set<string>();
  // 找 `var xxx = [` 后用括号配对截取（页面数组末尾不一定是 `];`）
  for (const vm of html.matchAll(/var\s+\w+\s*=\s*\[/g)) {
    const arrStart = vm.index! + vm[0].length - 1;
    let depth = 0;
    let arrEnd = -1;
    let inStr = false;
    let escaped = false;
    for (let i = arrStart; i < html.length && i < arrStart + 500000; i++) {
      const c = html[i];
      if (inStr) {
        if (escaped) escaped = false;
        else if (c === "\\") escaped = true;
        else if (c === '"') inStr = false;
        continue;
      }
      if (c === '"') inStr = true;
      else if (c === "[") depth++;
      else if (c === "]") {
        depth--;
        if (depth === 0) {
          arrEnd = i + 1;
          break;
        }
      }
    }
    if (arrEnd < 0) continue;
    let arr: unknown;
    try {
      arr = JSON.parse(html.slice(arrStart, arrEnd));
    } catch {
      continue;
    }
    if (!Array.isArray(arr)) continue;
    for (const o of arr) {
      if (out.length >= limit) break;
      if (!o || typeof o !== "object") continue;
      const x = o as Record<string, unknown>;
      const title = clean(String(x.NewsTitle ?? ""));
      const urlPath = String(x.url ?? "");
      const dateStr = String(x.CreateDate ?? "");
      if (title.length < 8 || !/^\/news\/\d+\.html$/.test(urlPath)) continue;
      const d = /^(20\d{2}-\d{2}-\d{2})T/.exec(dateStr);
      if (!d) continue; // R6：无真实时间即丢弃
      const url = `https://www.yicai.com${urlPath}`;
      if (seen.has(url)) continue;
      seen.add(url);
      out.push({
        sourceId: source.id,
        title,
        url,
        excerpt: `【第一财经】${title}`,
        publishedAt: dateAt(d[1]),
        category: source.category,
        ...(source.subcategory ? { subcategory: source.subcategory } : {}),
      });
    }
  }
  return out;
}

/* ───────── 新浪财经·理财频道（sina-money）───────── */

/** 财富业务关键词（理财/保险/基金/黄金/存款/利率） */
const WEALTH_KW =
  /理财|保险|基金|黄金|存款|利率|养老金|资管|信托|债券基金|净值|申购|赎回|寿险|财险|贵金属/;

export function parseSinaMoney(html: string, source: SourceDef, limit = 20): RawArticle[] {
  const re = /<a href="([^"]+)"[^>]*>([^<]{10,60})<\/a>/g;
  const out: RawArticle[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null && out.length < limit) {
    const href = m[1];
    const title = clean(m[2]);
    if (href.startsWith("javascript:") || title.length < 10) continue;
    if (!WEALTH_KW.test(title)) continue; // 只留财富业务相关
    const url = href.startsWith("http") ? href : `https://finance.sina.com.cn${href}`;
    // 列表页无内联日期 → URL 路径含 YYYY-MM-DD（/roll/2026-08-21/doc-*.shtml）兜底
    const d = extractDateFromUrl(url);
    out.push({
      sourceId: source.id,
      title,
      url,
      excerpt: `【财富管理】${title}`,
      // 2026-09-27 修复：此前硬编码 "gz"，与源配置（sina-money = finance）矛盾，
      // 等于用「源」决定归属（违反无状态源红线），并把全国性内容塞进广州商机。
      // 改为跟随源配置；「全国业务线并入广州商机」的正确机制在 group.ts#CN_BIZ_MAP
      // （按 subcategory 内容判定 cn-wealth/cn-credit/cn-private），不靠源级硬编码。
      category: source.category,
      // 采集元数据透传（2026-09-27 补，同 providers.ts 2026-09-21 的修法）：
      // 漏传 subcategory 会让 relevance-score#sourceScore 的 cn-policy/cn-finance 加分变死代码。
      ...(source.subcategory ? { subcategory: source.subcategory } : {}),
      ...(d ? { publishedAt: dateAt(d) } : {}),
    });
  }
  return out;
}

/* ───────── 21 世纪经济报道（21jingji-finance，金融 + 粤港澳双频道）───────── */

/**
 * 采集期标题过滤词（21jingji 双频道共用）。
 *
 * 2026-12-06 补「理财」：实测金融频道 39 条标题中，加此词多救回 3 条真财富稿
 * （信托调节理财收益空间收窄 / 固收+期权九成负收益 / 固收+权益六成浮亏），
 * 粤港澳频道 38 条中新增 0 条 —— 净收益、无噪声。与 sina-money 的 WEALTH_KW 口径对齐。
 *
 * ⛔ 刻意不加「湾区」「跨境」：实测「湾区」在粤港澳频道会引入农产品展销稿
 * （「70款渝农优品直通大湾区」），且这类稿标题命中 GD_RE 拿地域分 0.9，
 * 比普通噪声更难挡。「跨境理财通」等长词组两频道均 0 命中，加了无效。
 */
const CREDIT_KW =
  /房贷|消费贷|普惠|信贷|贷款|按揭|首付|利率|融资|助贷|信用卡|公积金|LPR|银行|金融|债券|存款|人民币|货币|监管|理财/;

export function parse21jingji(
  html: string,
  channelName: string,
  source: SourceDef,
  limit = 20,
): RawArticle[] {
  const re = /<a[^>]+href="([^"]+)"[^>]*title="([^"]{10,80})"[^>]*>/g;
  const out: RawArticle[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null && out.length < limit) {
    const href = m[1];
    const title = clean(m[2]);
    if (!CREDIT_KW.test(title)) continue; // 只留信贷/金融监管相关
    const url = href.startsWith("http") ? href : `https://www.21jingji.com${href}`;
    // 文章 URL 含 YYYYMMDD（m.21jingji.com/article/20260820/...）→ 兜底补日期
    const d = extractDateFromUrl(url);
    out.push({
      sourceId: source.id,
      title,
      url,
      excerpt: `【21财经·${channelName}】${title}`,
      // 2026-09-27 修复：此前硬编码 "gz"，与源配置（21jingji-finance = finance，
      // notes 明写「全国性资讯，归宏观政策·国内财经，不作广州商机」）直接矛盾。
      // 实证：河南取水权贷款等全国性内容带着 gz 标签入库 → 进定调补位池后被选中当「今日定调」。
      category: source.category,
      // 采集元数据透传（2026-09-27 补，同 providers.ts 2026-09-21 的修法）
      ...(source.subcategory ? { subcategory: source.subcategory } : {}),
      ...(d ? { publishedAt: dateAt(d) } : {}),
    });
  }
  return out;
}

/* ───────── 站点抓取计划（fetchScrape 按此分派）───────── */

export interface SitePlan {
  /** 要抓的 URL 清单（21jingji 需要金融 + 粤港澳两个频道）。 */
  urls: string[];
  /** 请求头（gzinfo 用 curl + 浏览器 UA；这里的源多有反爬）。 */
  headers: Record<string, string>;
  /** 是否强制走 curl 子进程（WAF 站点）。 */
  useCurl?: boolean;
  /** 单频道超时覆盖（毫秒）；缺省继承 source.timeoutMs。 */
  timeoutMs?: number;
  parse: (html: string, url: string, source: SourceDef) => RawArticle[];
}

const BROWSER_HEADERS: Record<string, string> = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36",
  "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
};

/** 源 id → 专用抓取计划（无计划的 scrape 源走通用 cheerio 解析）。 */
export const SITE_PLANS: Record<string, SitePlan> = {
  "cctv-finance": {
    urls: ["https://finance.cctv.com/"],
    headers: BROWSER_HEADERS,
    parse: (html, _url, source) => parseCctvFinance(html, source),
  },
  "govcn-policy": {
    urls: ["https://www.gov.cn/zhengce/"],
    headers: BROWSER_HEADERS,
    parse: (html, _url, source) => parseGovCnPolicy(html, source),
  },
  "pbc-news": {
    urls: [
      "http://www.pbc.gov.cn/goutongjiaoliu/113456/113469/index.html",
      "http://www.pbc.gov.cn/tiaofasi/144941/3581332/index.html",
    ],
    headers: BROWSER_HEADERS,
    parse: (html, _url, source) => parsePbcNews(html, source),
  },
  "nfra-policy": {
    urls: [
      "https://www.nfra.gov.cn/cbircweb/DocInfo/SelectDocByItemIdAndChild?itemId=928&pageSize=18&pageIndex=1",
    ],
    headers: BROWSER_HEADERS,
    parse: (text, _url, source) => parseNfraPolicy(text, source),
  },
  "ndrc-tzgg": {
    urls: ["https://www.ndrc.gov.cn/xxgk/zcfb/tz/"],
    headers: BROWSER_HEADERS,
    parse: (html, _url, source) => parseNdrcNotice(html, source),
  },
  "cs-top": {
    urls: ["https://www.cs.com.cn/"],
    headers: BROWSER_HEADERS,
    parse: (html, _url, source) => parseCsTop(html, source),
  },
  "yicai-news": {
    urls: ["https://www.yicai.com/news/"],
    headers: BROWSER_HEADERS,
    parse: (html, _url, source) => parseYicai(html, source),
  },
  "sina-money": {
    urls: ["https://finance.sina.com.cn/money/"],
    headers: BROWSER_HEADERS,
    parse: (html, _url, source) => parseSinaMoney(html, source),
  },
  "21jingji-finance": {
    urls: [
      "https://www.21jingji.com/channel/finance",
      "https://www.21jingji.com/channel/GHM_GreaterBay",
    ],
    headers: BROWSER_HEADERS,
    // 双频道：按抓取的 URL 区分频道名
    parse: (html, url, source) =>
      parse21jingji(html, url.includes("GHM_GreaterBay") ? "粤港澳" : "金融", source),
  },
};

/** 类型收窄辅助（ArticleCategory 由 config 透传）。 */
export type { ArticleCategory };
