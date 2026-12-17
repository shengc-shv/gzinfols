/**
 * 广东地区IPO 三道闸分类器
 * --------------------------------
 * 管线：爬回（含巨潮/港交/境外源） → ①地域(是否广东) → ②类型(IPO类/上市事件/非IPO) → ③市场(深/沪/京/港/境外)
 *
 * 设计取舍（与用户确认）：
 *  - 地域信号优先用结构化字段：文章自带 `registeredProvince` / `stockCode` → 查广东发行人注册表；
 *    旧管线里 sourceId 以 `gd-` 开头的视为已预过滤为广东（兼容历史数据）；最后才用关键词兜底。
 *  - 类型过滤：仅「股权融资/上市相关」事件进广东IPO；纯财报/分红/并购/关联交易/诉讼等归财经要点。
 *  - 市场分发：预备上市（辅导/招股/过会/注册）统一进 `ipo-tutoring`（卡片内可标拟登陆地）；
 *    已/将上市且有股票代码的按代码前缀归 深/沪/京；港交源→hkex；境外源→overseas。
 */

export interface ClassifyArticle {
  title: string;
  excerpt?: string;
  url?: string;
  sourceId: string;
  source?: string;
  publishedAt?: Date;
  /** 爬虫可直接给出的结构化信号（可选） */
  stockCode?: string;
  registeredProvince?: string;
}

/** 广东发行人注册表：股票代码 → 是否广东（结构化，优先于关键词） */
export interface GdIssuerRegistry {
  /** 股票代码（6位） → { name, city } */
  byCode: Record<string, { name: string; city: string }>;
}

export type GdSub =
  | "szse"
  | "sse"
  | "bse"
  | "hkex"
  | "ipo-tutoring"
  | "overseas";

export type GdClassifyResult =
  | { action: "keep"; sub: GdSub; basis?: string } // 广东 IPO 候选 → 对应子标签（含判定依据）
  | { action: "finance"; basis?: string } // 广东公司但非IPO类 → 财经要点
  | { action: "drop"; basis?: string }; // 非广东 → 丢弃

// 交易所代码前缀
function exchangeOfCode(code: string): "szse" | "sse" | "bse" | null {
  if (/^(300|301|002|000|003)/.test(code)) return "szse"; // 创业板 / 深市主板 / 中小板
  if (/^(600|601|603|605|688|689)/.test(code)) return "sse"; // 沪市主板 / 科创板
  if (/^(8|4|92)/.test(code)) return "bse"; // 北交所
  return null;
}

// 类型关键词
// 2026-11-19：「路演」改为配对词（与 enrich/heuristics.ts IPO_PROGRESS_RE 同口径），
// 裸「路演」会把「创业赛复赛路演」「招聘路演进校园」误判成 IPO 辅导线索。
const TUTORING_RE =
  /(辅导|备案|招股|过会|上市委|注册生效|询价|申购|(?:IPO|ipo|新股|首发|网上|网下|发行)路演|路演(?:推介|询价)|拟登陆|pre-?ipo|ipo)/i;
const EXCHANGE_EVENT_RE =
  /(限售|解禁|定增|增发|可转债|新股上市|上市公告|募资|配股|转板)/i;
const FINANCE_ONLY_RE =
  /(年报|季报|中报|财报|利润分配|分红派息|分红|并购|重组|关联交易|担保|诉讼|澄清|停牌|复牌|减持|增持|回购)/i;

const GD_REGION_KEYWORDS =
  /(广东|深圳|广州|珠海|佛山|东莞|中山|惠州|江门|肇庆|汕头|湛江|茂名|韶关|河源|梅州|清远|潮州|揭阳|云浮|南沙|前海)/;

const OVERSEAS_SOURCE_RE = /(techcrunch|eu-startups|crunchbase|overseas|境外|nasdaq|sgx)/i;
const HK_SOURCE_RE = /(hkex|hk|港交|港交所|hong\s*kong)/i;

/** 从文本中解析股票代码，如 "固高科技 (301510)" 或 "股票代码：301510" */
export function parseStockCode(text: string): string | null {
  const m = text.match(/(?:\(|码[：:]?\s*|股票代码[：:]?\s*)(\d{6})(?:\))?/);
  return m ? m[1] : null;
}

function isGuangdong(
  a: ClassifyArticle,
  registry?: GdIssuerRegistry,
): { gd: boolean; basis?: string } {
  // 1) 爬虫直接给的结构化省份
  if (a.registeredProvince) {
    if (/^广东|^GD$|guangdong/i.test(a.registeredProvince))
      return { gd: true, basis: `regloc=${a.registeredProvince}` };
    return { gd: false }; // 明确给了其他省份 → 非广东
  }
  // 2) 股票代码查注册表（结构化）
  const code = a.stockCode ?? parseStockCode(`${a.title} ${a.excerpt || ""}`);
  if (code && registry?.byCode?.[code])
    return { gd: true, basis: `代码命中注册表(${code})` };
  // 3) 关键词兜底（非首选；2026-08-23 移除 sourceId gd- 前缀判定——
  //    前缀与实际覆盖范围脱节曾导致北交所全国公告被误判广东）
  const text = `${a.title} ${a.excerpt || ""} ${a.url || ""}`;
  if (GD_REGION_KEYWORDS.test(text)) return { gd: true, basis: "地名命中" };
  return { gd: false };
}

export function classifyGdIpo(
  a: ClassifyArticle,
  opts?: { gdIssuers?: GdIssuerRegistry },
): GdClassifyResult {
  const text = `${a.title} ${a.excerpt || ""} ${a.url || ""}`;
  const gdRes = isGuangdong(a, opts?.gdIssuers);
  if (!gdRes.gd) return { action: "drop", basis: gdRes.basis };

  const isTutoring = TUTORING_RE.test(text) && !FINANCE_ONLY_RE.test(text);
  const isExchangeEvent = EXCHANGE_EVENT_RE.test(text);
  const isFinanceOnly =
    FINANCE_ONLY_RE.test(text) && !isTutoring && !isExchangeEvent;

  const basis = gdRes.basis;
  // ⚠️ 口径澄清（2026-09-14 C-4-3）：下面两处 `*_SOURCE_RE.test(a.sourceId)` **只用于决定
  // **市场子标签**（overseas / hkex），**不参与地域判定** —— 广东身份已由上面的
  // `isGuangdong()`（结构化省份 → 注册表代码 → 地名）单独裁决完毕，与源 ID 无关。
  // 故本用法**不违反**「无状态源架构红线」（红线禁止的是用 sourceId/category 决定
  // 最终渲染归属，例：`category==="gd-ipo" → 进 IPO 板块`，见 2026-09-14 P0-1）。
  // 历史注记：2026-08-23 移除的是「sourceId 的 `gd-` 前缀作为广东判定依据」，
  // 因为前缀与实际覆盖范围脱节，曾把北交所全国公告误判为广东。
  // 境外源：广东企业出海上市
  if (OVERSEAS_SOURCE_RE.test(a.sourceId)) {
    if (isTutoring) return { action: "keep", sub: "ipo-tutoring", basis };
    if (isFinanceOnly) return { action: "finance", basis };
    return { action: "keep", sub: "overseas", basis };
  }
  // 港交所源
  if (HK_SOURCE_RE.test(a.sourceId)) {
    if (isTutoring) return { action: "keep", sub: "ipo-tutoring", basis };
    if (isFinanceOnly) return { action: "finance", basis };
    return { action: "keep", sub: "hkex", basis };
  }

  // A 股：按股票代码定市场
  const code = a.stockCode ?? parseStockCode(text);
  if (code) {
    const ex = exchangeOfCode(code);
    if (ex) {
      if (isTutoring) return { action: "keep", sub: "ipo-tutoring", basis };
      if (isFinanceOnly) return { action: "finance", basis };
      return { action: "keep", sub: ex, basis };
    }
  }

  // 无代码：预备上市类 → 辅导；其余非IPO → 财经
  if (isTutoring) return { action: "keep", sub: "ipo-tutoring", basis };
  if (isFinanceOnly) return { action: "finance", basis };
  // 既无代码又非明确类型：保守归财经（避免把无关公告塞进IPO）
  return { action: "finance", basis };
}

/**
 * 上市阶段推断（2026-08-21 任务二）：把广东 IPO 企业按「上市进度」归栏，
 * 对齐用户"看最近有哪些 IPO 企业（已上市）/ 最近有哪些准备 IPO 的企业（拟上市）"需求。
 *
 * 五阶段（展示顺序即进度由后往前）：
 *  - stage-listed     已上市·新股（打新/员工持股/股权激励理财商机）
 *  - stage-registered 注册生效·过会（即将发行，募资入账机构合作商机）
 *  - stage-reviewing  在审·已受理（Pre-IPO 授信/投贷联动储备商机）
 *  - stage-coach-done 辅导完成·已验收（临近申报：授信落地窗口 / 股权激励托管）
 *  - stage-tutoring   辅导备案·Pre-IPO（最佳商机：Pre-IPO 授信/投贷联动/代发工资/高管私行/员工持股托管）
 *
 * 2026-09-11 新增 `stage-coach-done`：证监会辅导库列4「辅导状态」实测含「辅导验收 /
 * 辅导工作完成」，与「辅导备案」是**两个进程节点**（刚起步 vs 已完成，距上市差约 12 个月），
 * 此前 csrcfd 源一律硬编码 stage-tutoring 把二者抹平 → 商机分级失真。
 *
 * 判定优先级：未上市信号（注册生效 > 过会/核准 > 在审/受理 > 辅导备案）先于「已上市」，
 * 避免"注册生效 即将上市"这类标题被误判为已上市；无阶段词兜底归 Pre-IPO（预备上市）。
 */
export type GdStage =
  | "stage-listed"
  | "stage-registered"
  | "stage-reviewing"
  | "stage-coach-done"
  | "stage-tutoring";

/**
 * 合法阶段集合（**唯一**定义处）。
 *
 * P0-1（2026-09-10 回检）：此前 render.ts 与 gd-ipo.ts 各自维护一份阶段词表/集合，
 * 官方源给出的结构化阶段又在 side-output 边界丢失 → 同一张卡的分栏与徽章会打架
 * （实锤：上交所「注册生效」被判 stage-listed 进「已上市」，徽章却写「注册生效·过会」）。
 * 现在阶段判定只走 `inferStage` 一张词表 + 官方 `ipoStage` 结构化字段，本集合供两处共用。
 */
export const GD_STAGES: ReadonlySet<string> = new Set<GdStage>([
  "stage-listed",
  "stage-registered",
  "stage-reviewing",
  "stage-coach-done",
  "stage-tutoring",
]);

/** 是否为合法阶段值（外部透传字段校验用）。 */
export function isGdStage(v: unknown): v is GdStage {
  return typeof v === "string" && GD_STAGES.has(v);
}

/**
 * 广东 IPO 阶段展示顺序 —— 与 `BIZ_VALUE_RANK`（商机价值优先）**同序**：
 * 辅导备案（Pre-IPO，最佳商机）→ 辅导完成（临近申报）→ 注册发行（募资在即）→ 在审 → 已上市（已兑现）。
 * 刻意与顶部横滑卡保持同一顺序，避免同一份数据在页面里出现两种读法。
 *
 * 2026-09-11：与 GdStage/GD_STAGES/GD_IPO_STAGE_LABEL 收在同一文件，供「枚举四处同步」单一真源
 * （防止 gzinfo 那样新增阶段漏改某一处）。横滑卡排序链路（gd-ipo-spoken.BIZ_VALUE_RANK）与本序同源。
 */
export const IPO_STAGE_ORDER: GdStage[] = [
  "stage-tutoring",
  "stage-coach-done",
  "stage-registered",
  "stage-reviewing",
  "stage-listed",
];

/**
 * 页面展示聚焦阶段（2026-12-17 sc 口径）：底层链路（阶段判定/枚举/排序/口播）**不动**，
 * 只在最终呈现的页面效果上，只保留「对业务最有帮助」的几个阶段。
 *
 * 取商机价值排序前三：辅导备案（Pre-IPO 最佳商机）> 辅导完成（授信落地窗口）> 注册发行（募资入账在即）。
 * 在审（储备商机）、已上市（已兑现）不进页面展示 —— 数据仍在 report.sections.ipo，不丢。
 * 消费点：决策页「广东IPO 线索」/ 经典页「广东IPO动态」tab / 横滑卡（renderGdIpoStrip）。
 */
export const IPO_DISPLAY_FOCUS_STAGES: ReadonlySet<string> = new Set<GdStage>([
  "stage-tutoring",
  "stage-coach-done",
  "stage-registered",
]);

/**
 * 阶段展示标签（徽章 / 分栏标题 / 筛选条共用；`""` = 无阶段信号的待定组）。
 *
 * 🔴 本表是**契约阶段**（GdStage）的标签真源 → 键数必须恒等于 `GD_STAGES.size + 1`
 * （`tests/gd-ipo-stage.test.ts` 钉死）。展示层派生值（如「辅导进展」）**不得**混进来，
 * 否则「枚举四处同步」的守卫会被稀释 —— 派生值一律进 `IPO_DISPLAY_STAGE_LABEL`。
 */
export const GD_IPO_STAGE_LABEL: Record<string, string> = {
  "stage-tutoring": "辅导备案",
  "stage-coach-done": "辅导完成",
  "stage-registered": "注册发行",
  "stage-reviewing": "在审",
  "stage-listed": "已上市",
  "": "IPO",
};

/**
 * 辅导进展报告的期次（2026-10-19）。
 *
 * 🔴 为什么需要它：证监会辅导源披露的是「辅导工作**进展**报告（第 N 期）」，而 crawler 把
 * 这类标题统一标成「(辅导备案)」→ 展示层据此判成「刚备案的 Pre-IPO」，把
 * 「已辅导多年的老企业按期交作业」误读成「今天有新备案」。
 *
 * 实测证据（2026-10-19，22 条）：备案年份横跨 2021~2026（最早 2021 年），
 * 其中 19 条 excerpt 都写着「报告: 辅导进展情况报告」；官网 PDF 原文亦为
 * 「辅导工作进展情况报告（第五期）」。所谓「IPO 备案激增」由此产生。
 *
 * @returns 「第 N 期」原文；非进展报告返回 ""（即首次备案）。
 */
export function tutoringProgressOf(text: string): string {
  // 措辞有两种（都来自同一批披露）：
  //   「辅导工作进展情况报告（第五期）」—— csrcfd 的 excerpt / 官网 PDF 正文
  //   「辅导备案进展（第二十二期）」  —— 部分标题的写法
  if (!/辅导[^，。；|]{0,4}进展/.test(text)) return "";
  const m = text.match(/第\s*([0-9一二三四五六七八九十百]+)\s*期/);
  return m ? `第${m[1]}期` : "进展中";
}

/**
 * 「辅导进展（第 N 期）」= **季度例行报送**，不是今天的新事件。
 *
 * 🔴 2026-10-19 sc 口径：「例行的，都不配进入口播。让行长关注真正有价值的商机。」
 *   - 展示层：单独成组并**默认折叠**（`ipo-panel.ts`），组头标注「季度例行报送」；
 *   - 口播/横滑：整类排除（`gd-ipo-spoken.gdIpoCandidates` 的 `excludeRoutine`）。
 * ⛔ 底部完整列表仍保留（可回溯「哪家还在辅导期」这个事实），只是不抢注意力。
 */
export const IPO_ROUTINE_STAGE = "stage-tutoring-progress";

/** 例行组说明（组头副文案 / 折叠提示，单一真源）。 */
export const IPO_ROUTINE_NOTE = "季度例行报送 · 非新增备案";

/**
 * 展示层阶段顺序（含「辅导进展」）。
 *
 * ⚠️ 与 `IPO_STAGE_ORDER` 的关系：后者是**契约阶段**（GdStage，五值，口播/商机评分同源）；
 * 本常量是**展示分组**，多一个「辅导进展」派生值 —— 不扩契约，避免影响商机排序与口播口径。
 *
 * 🔴 2026-10-19：`stage-tutoring-progress` 由「紧跟辅导备案」**改为排在最后** ——
 * 板块首屏应当先给「真有动静的几家」（首次备案 → 辅导验收 → 在审 → 注册 → 上市），
 * 季度例行报送沉底并折叠。顺序同时决定筛选条 chip 顺序（两处同源，勿各写一份）。
 */
export const IPO_DISPLAY_STAGE_ORDER: string[] = [
  "stage-tutoring",
  "stage-coach-done",
  "stage-registered",
  "stage-reviewing",
  "stage-listed",
  IPO_ROUTINE_STAGE,
];

/**
 * 展示层阶段标签（= 契约标签 + 展示派生值）。
 *
 * 分栏组头、筛选条 chip 一律读本表；`GD_IPO_STAGE_LABEL` 保持「只管契约阶段」，
 * 让枚举一致性测试（键数 = 合法阶段数 + 1）继续有效。
 */
export const IPO_DISPLAY_STAGE_LABEL: Record<string, string> = {
  ...GD_IPO_STAGE_LABEL,
  [IPO_ROUTINE_STAGE]: "辅导进展",
};

/**
 * 是否「季度例行的辅导进展报告」（纯文本版，供没有 `ReportItem` 的链路使用）。
 *
 * ⚠️ 与 `gd-ipo-spoken.isRoutineIpoItem(it)` 的分工：
 *   - 有 `ReportItem` → 用 `isRoutineIpoItem`（会先看官方 `ipoStage` 结构化字段）；
 *   - 只有原始标题/摘要（如 exec 池的 articles 分支）→ 用本函数（回退 `inferStage`）。
 * 二者终态都是「阶段=辅导中 ∧ 说明这是第 N 期例行报送」，⛔ 不要各写一套期次正则。
 */
export function isRoutineTutoringReport(title: string, excerpt?: string): boolean {
  if (inferStage(title, excerpt) !== "stage-tutoring") return false;
  return tutoringProgressOf(`${title} ${excerpt || ""}`) !== "";
}

/**
 * 阶段词表（**唯一**实现，P0-1 收敛）。
 *
 * ⚠️ 与旧版的两处修正（2026-09-10 用户拍板口径：「注册生效」进「注册发行」而非「已上市」）：
 *  - `提交注册`：原判 stage-reviewing，改判 **stage-registered**（过会后的注册环节，
 *    与官方源 SSE_STATUS[4]/BSE_STATUS.P06 口径统一）；
 *  - `注册生效`：原判 stage-registered，官方源曾误判 stage-listed → **官方源已对齐到本条**。
 */
export function inferStage(title: string, excerpt?: string): GdStage {
  const text = `${title} ${excerpt || ""}`;
  // 1) 注册生效 / 同意注册 / 注册结果 / 注册批准 / 注册完成 / 注册通过（即将发行）
  if (/(注册生效|注册获准|同意注册|注册结果|注册批准|注册完成|注册通过)/.test(text))
    return "stage-registered";
  // 2) 过会 / 核准 / 提交注册 / 上市委会议通过（注册前最后一步，接近发行）
  if (/(过会|核准|提交注册|上市委会议通过)/.test(text)) return "stage-registered";
  // 3) 在审 / 已受理：受理 / 问询 / 上会 / 审核 / 上市委 / 反馈意见 / 问询函 / 问询回复 / 暂缓审议
  if (/(受理|问询|上会|审核|上市委|反馈意见|问询函|问询回复|暂缓审议)/.test(text))
    return "stage-reviewing";
  // 4) 辅导验收 / 辅导工作完成（2026-10-19 sc）：与「辅导备案」是**两个进程节点**——
  //    备案 = 刚起步（最佳 Pre-IPO 商机），验收 = 辅导期结束、即将申报（授信落地窗口）。
  //    此前二者被同一行判成 stage-tutoring，实测「富兰克科技（辅导验收）」被归进「辅导进展」组，
  //    商机排序也把「已完成辅导」当成「刚起步」。
  //    ⚠️ 必须排在下面「辅导备案」之前：csrcfd 的 excerpt 形如
  //    「辅导机构：华泰联合｜辅导验收」，「辅导机构」会先命中 rule 5 的辅导词表。
  if (/(辅导验收|辅导完成|辅导工作完成|验收通过|已完成辅导)/.test(text))
    return "stage-coach-done";
  // 5) 辅导备案 / Pre-IPO：辅导备案 / IPO辅导 / 辅导机构 / 辅导协议 / 股份制改造 / 备案登记
  if (/(辅导备案|IPO辅导|辅导机构|辅导协议|股份制改造|备案登记|pre-?ipo)/i.test(text))
    return "stage-tutoring";
  // 6) 已上市信号（精准词，避免"拟上市/即将上市"误判）
  if (
    /(挂牌|上市公告|新股上市|发行结果|中签结果|敲钟|首日|上市交易|已上市|成功上市|正式上市|登陆(沪|深|京|港)交易所)/.test(
      text,
    )
  )
    return "stage-listed";
  // 7) 裸"上市"（无未上市信号）→ 默认已上市（多数语境即已上市）
  if (/上市/.test(text)) return "stage-listed";
  // 8) 完全无阶段词：预备上市兜底归 Pre-IPO
  return "stage-tutoring";
}
