/**
 * 持久化适配器（唯一磁盘出口之一）：滚动历史库 / 内容记忆库 / 执行摘要归档。
 *
 * gzinfo 对应物：lib/output/history.ts（loadHistory/saveHistory 的 fs 部分）、
 * lib/memory/store.ts（loadEventMemory/saveEventMemory）、
 * lib/ai/executive-summary.ts（writeStore/loadStore）。
 *
 * 与 FileStore 端口（异步、注入式）并存的原因：gzinfo 上述模块为同步 API 且被
 * 同步纯函数链消费（exec-guard / history-step），改异步会波及行为等价性；
 * 本文件集中在 adapters 层，服务层经 lib/pipeline 编排调用（不违反门禁）。
 */

import fs from "node:fs";
import path from "node:path";

import type { HistoryStore } from "../services/memory/history";
import { reviveEventMemory, prepareEventMemory, MEMORY_RETAIN_DAYS } from "../services/memory/store";
import { emptyMemory, type EventMemoryStore } from "../services/memory/event-memory";
import type { DeliveryRecord } from "../services/memory/event-types";
import { REPORT_TZ, prevDateKey } from "../utils/time";
import type { ExecutiveSummary } from "../services/enrich/executive-summary";
import type { DailyReport, StockRecap, StockNewsItem } from "../contracts/report";
import { emptyPublishState, type PublishState } from "../services/publish/publish-state";
import { sanitizeInsightStock, type InsightStockStore } from "../services/select/insight-stock";

/**
 * 根目录覆盖（测试隔离用）：默认 process.cwd()（与 gzinfo 行为一致）；
 * e2e 测试注入临时目录，避免污染真实 data/。
 */
let baseDirOverride: string | undefined;
export function setPersistenceBaseDir(dir: string | undefined): void {
  baseDirOverride = dir;
}
function root(): string {
  return baseDirOverride ?? process.cwd();
}

// ---------- 通用同步 JSON IO ----------

function readJsonSync(p: string): unknown | undefined {
  try {
    if (!fs.existsSync(p)) return undefined;
    return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch {
    return undefined;
  }
}

function writeJsonSync(p: string, data: unknown): void {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify(data, null, 2), "utf8");
}

// ---------- 滚动历史库（data/article-history.json） ----------

const historyPath = (): string => path.resolve(root(), "data/article-history.json");

/**
 * 读取历史库；文件缺失/损坏/形状不符返回空库（不打断主流程）。
 */
export function loadHistoryStore(): HistoryStore {
  const raw = readJsonSync(historyPath());
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    return raw as HistoryStore;
  }
  return {};
}

/** 写入历史库（写盘失败静默忽略——归档失败不打断主流程，与 gzinfo 同策略）。 */
export function persistHistoryStore(store: HistoryStore): void {
  try {
    writeJsonSync(historyPath(), store);
  } catch {
    // ignore
  }
}

// ---------- 发布来源记账（data/publish-state.json） ----------

export interface PublishStateOpts {
  /** 便于单测隔离；默认 process.cwd()。 */
  baseDir?: string;
}

function publishStatePath(opts: PublishStateOpts): string {
  return path.resolve(opts.baseDir ?? root(), "data/publish-state.json");
}

/**
 * 读取发布来源记账；文件缺失/损坏/结构不符一律返回空库（不打断主流程）。
 * 容错口径与 gzinfo `scripts/record-publish-state.ts` 的 loadState 一致：
 * reports 缺失/非对象 → 空库重建；updatedAt 非字符串 → 空串。
 */
export function loadPublishState(opts: PublishStateOpts = {}): PublishState {
  const raw = readJsonSync(publishStatePath(opts));
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const r = raw as Partial<PublishState>;
    if (r.reports && typeof r.reports === "object" && !Array.isArray(r.reports)) {
      return {
        version: 1,
        updatedAt: typeof r.updatedAt === "string" ? r.updatedAt : "",
        reports: r.reports as PublishState["reports"],
      };
    }
  }
  return emptyPublishState();
}

/**
 * 写入发布来源记账（2 空格缩进 + 结尾换行，与 gzinfo record-publish-state 落盘格式一致）。
 * 写盘失败静默忽略——记账失败不阻断主流程（随后 git 提交会显式失败）。
 */
export function persistPublishState(state: PublishState, opts: PublishStateOpts = {}): void {
  try {
    const p = publishStatePath(opts);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, JSON.stringify(state, null, 2) + "\n", "utf8");
  } catch {
    // ignore
  }
}

// ---------- 内容记忆库（data/event-memory.json） ----------

export interface EventMemoryStoreOpts {
  /** 便于单测隔离；默认 process.cwd()。 */
  baseDir?: string;
  /** 清理时参照的「今天」YYYY-MM-DD；默认取当前日期。 */
  today?: string;
}

function resolveMemoryPath(opts: EventMemoryStoreOpts): string {
  return path.resolve(opts.baseDir ?? root(), "data/event-memory.json");
}

/**
 * 交付门禁独立存储（2026-12-04 sc：只拆存储，门禁语义零改动）。
 *
 * 物理上从 `data/event-memory.json` 拆出 `data/deliveries.json`，但**内存中的
 * EventMemoryStore 契约不变**（仍带 deliveries）—— 消费方（deliverySettlementGate /
 * exec-guard / beginDay）继续读 `store.deliveries`，无需任何改动。
 * 只有 adapters 层知道物理存储被拆：
 *   - loadEventMemory：读独立文件合并进 store.deliveries；
 *     若独立文件不存在，回落读旧库里的 deliveries（向下兼容未迁移的仓库）。
 *   - saveEventMemory：写旧库前剥离 deliveries，单独写独立文件。
 *
 * 外部校验「今天是否已推送」直接查 `data/deliveries.json` 的 date 字段即可，
 * 不必再翻 750KB 的 event-memory.json。
 */
function resolveDeliveriesPath(opts: EventMemoryStoreOpts): string {
  return path.resolve(opts.baseDir ?? root(), "data/deliveries.json");
}

function loadDeliveriesFromDisk(opts: EventMemoryStoreOpts): DeliveryRecord[] | undefined {
  const raw = readJsonSync(resolveDeliveriesPath(opts));
  const list = Array.isArray(raw)
    ? (raw.filter(
        (d: unknown) => !!d && typeof d === "object" && typeof (d as { date?: unknown }).date === "string",
      ) as DeliveryRecord[])
    : undefined;
  return list && list.length ? list : undefined;
}

/**
 * 读取记忆库；文件缺失/损坏/版本不符一律返回空库（不打断主流程）。
 * 绝不因读取失败而抛错——记忆层是**增强**，不是主链路。
 */
export function loadEventMemory(opts: EventMemoryStoreOpts = {}): EventMemoryStore {
  const raw = readJsonSync(resolveMemoryPath(opts));
  const store = reviveEventMemory(raw);
  // 独立门禁文件优先；缺失时沿用旧库内 deliveries（迁移期兼容）
  const deliveries = loadDeliveriesFromDisk(opts) ?? store.deliveries;
  return deliveries ? { ...store, deliveries } : store;
}

/**
 * ipoVoicing「并集写」防丢更新（2026-09-16）。
 *
 * 背景：`ipoVoicing`（企业 → 已口播日期数组）是**只增日志**（超期项由 recordIpoVoicing 按
 * IPO_VOICE_PRUNE_DAYS 裁剪），但写盘是「读旧文件 → 内存里追加 → 整体覆盖」。
 * 在「同一天有多个 run 写同一份记忆」时，后写的会抹掉先写的（实证：09-15 20:32 记录的
 * 优邦科技 09-15，37 秒后被另一条线覆盖成缺失，仅靠 git 合并侥幸救回；后续该企业的
 * 窗口计数从 2 掉到 1 → 本该跳过却重复口播）。
 *
 * 修法：落盘前把**磁盘上已有的日期做并集**再写 —— 任何写者都不可能再抹掉别人记录的日期。
 * 并集对「只增日志」语义完全等价（幂等、与写入顺序无关），且不需要额外裁剪：
 * 超窗日期不参与 `ipoShouldSkip` 判定，且会在该企业下次 recordIpoVoicing 时被正常裁掉。
 * 注意：`events`（最新状态语义）/`today`（本次运行真相）/`deliveries`（按日唯一）**不参与**并集。
 */
function unionIpoVoicingWithDisk(store: EventMemoryStore, memoryPath: string): EventMemoryStore {
  const onDisk = reviveEventMemory(readJsonSync(memoryPath)).ipoVoicing ?? {};
  const companies = Object.keys(onDisk);
  if (companies.length === 0) return store;
  const merged: Record<string, string[]> = { ...(store.ipoVoicing ?? {}) };
  for (const company of companies) {
    merged[company] = [...new Set([...(merged[company] ?? []), ...onDisk[company]])].sort();
  }
  return { ...store, ipoVoicing: merged };
}

/** 写入记忆库（先并集 ipoVoicing、再清理、后落盘；写盘失败静默忽略）。 */
export function saveEventMemory(
  store: EventMemoryStore,
  opts: EventMemoryStoreOpts = {},
): void {
  try {
    const memoryPath = resolveMemoryPath(opts);
    const today =
      opts.today ??
      new Intl.DateTimeFormat("en-CA", {
        timeZone: REPORT_TZ,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      }).format(new Date());
    const unioned = unionIpoVoicingWithDisk(store, memoryPath);
    const cleaned = prepareEventMemory(unioned, today, MEMORY_RETAIN_DAYS);
    // 存储拆分：deliveries 单独落到 data/deliveries.json，旧库不再写该字段。
    // 顺序：先写门禁文件再写记忆库 —— 若中途失败，门禁已记录而 events 未结算，
    // 下次 beginDay 会按闸门补结算（自愈）；反过来则会重复结算。
    if (cleaned.deliveries?.length) {
      writeJsonSync(resolveDeliveriesPath(opts), cleaned.deliveries);
    }
    const { deliveries: _splitOut, ...withoutDeliveries } = cleaned;
    writeJsonSync(memoryPath, withoutDeliveries);
  } catch {
    // 归档失败不打断主流程
  }
}

// ---------- 商机库存账本（data/insight-stock.json，2026-12-20） ----------

/**
 * 商机库存「新鲜优先，遗珠补位」账本（`services/select/insight-stock.ts` 纯逻辑的磁盘出口）。
 *
 * 每天收尾用当日终稿 `sections`（基础分 ≥70）入账 + 记使用标记；生成日读出筛遗珠候选。
 * 读取宽容：文件缺失/损坏/形状不符一律退回空账本（绝不打断主流程）。
 * 写盘随 CI 归档提交（`daily.yml` 的 data 文件清单已加入本文件），跨 run 生效；
 * 调用方仅在 `PUBLISH_RUN === "true"` 时写盘（与内容记忆同口径，防验证 run 污染）。
 */
function insightStockPath(opts: { baseDir?: string } = {}): string {
  return path.resolve(opts.baseDir ?? root(), "data/insight-stock.json");
}

export function loadInsightStock(opts: { baseDir?: string } = {}): InsightStockStore {
  return sanitizeInsightStock(readJsonSync(insightStockPath(opts)));
}

export function saveInsightStock(store: InsightStockStore, opts: { baseDir?: string } = {}): void {
  try {
    const p = insightStockPath(opts);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, JSON.stringify(store, null, 2) + "\n", "utf8");
  } catch {
    // 归档失败不打断主流程
  }
}

// ---------- 执行摘要归档（history/<date>/store.json） ----------

/**
 * 执行摘要跨运行归档（gzinfo 2026-08-20；文件名 2026-08-20 改 store.json）。
 *
 * 背景：data/ai-assets/store.json 被 .gitignore 排除、CI 不提交，SKIP_AI 复用
 * 在 CI 里每次 runner 都是空 {}。解法：当天生成的执行摘要归档到 history/<date>/store.json
 * （随报告一起提交进 main），SKIP_AI / 正常模式重跑时优先从该文件复用，
 * 实现真正的零 LLM 成本重跑。baseDir 参数便于单测隔离（默认 process.cwd()）。
 */
export function writeExecStore(
  date: string,
  exec: ExecutiveSummary,
  opts: { baseDir?: string } = {},
): void {
  try {
    const dir = path.resolve(opts.baseDir ?? root(), "history", date);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, "store.json"),
      JSON.stringify({ date, updatedAt: new Date().toISOString(), executive: exec }, null, 2),
      "utf8",
    );
  } catch {
    // 归档失败不打断主流程
  }
}

/**
 * 读取 history/<date>/store.json；缺失或损坏返回 undefined。
 * 过渡兼容：若 store.json 不存在，再尝试读旧的 executive.json（一次性迁移后即可删）。
 */
export function loadExecStore(
  date: string,
  opts: { baseDir?: string } = {},
): ExecutiveSummary | undefined {
  const dir2 = path.resolve(opts.baseDir ?? root(), "history", date);
  for (const name of ["store.json", "executive.json"]) {
    try {
      const p = path.join(dir2, name);
      if (!fs.existsSync(p)) continue;
      const raw = JSON.parse(fs.readFileSync(p, "utf8"));
      const exec = raw?.executive;
      if (exec && Array.isArray(exec.must_read) && Array.isArray(exec.insights))
        return exec as ExecutiveSummary;
    } catch {
      // 尝试下一个候选文件名
    }
  }
  return undefined;
}

// ---------- 股市复盘 / 股市清单归档（history/<date>/store.json 的字段级读写） ----------

/**
 * 读改写 history/<date>/store.json：保留 executive 等既有字段，写入 stock_recap。
 * 与 writeExecStore 互补——两者都对该文件做 read-modify-write，调用顺序无关
 * （谁先谁后都不会覆盖对方的字段）。gzinfo ai/stock-recap.ts 同款。
 */
export function writeStockRecapStore(
  date: string,
  recap: StockRecap,
  opts: { baseDir?: string } = {},
): void {
  modifyStoreField(date, "stock_recap", recap, opts);
}

/** 读取 history/<date>/store.json 的 stock_recap 字段；缺失或损坏返回 undefined。 */
export function loadStockRecapStore(
  date: string,
  opts: { baseDir?: string } = {},
): StockRecap | undefined {
  const obj = readStoreObject(date, opts);
  const r = obj?.stock_recap as StockRecap | undefined;
  if (r && r.us && r.aShare && r.hk) return r;
  return undefined;
}

/** 读改写 store.json：写入 stock_news（AI 归纳结果），随 SKIP_AI 复用。 */
export function writeStockNewsStore(
  date: string,
  items: StockNewsItem[],
  opts: { baseDir?: string } = {},
): void {
  modifyStoreField(date, "stock_news", items, opts);
}

/** 读取 history/<date>/store.json 的 stock_news；缺失/损坏返回 undefined。 */
export function loadStockNewsStore(
  date: string,
  opts: { baseDir?: string } = {},
): StockNewsItem[] | undefined {
  const obj = readStoreObject(date, opts);
  const arr = obj?.stock_news;
  if (Array.isArray(arr) && arr.length > 0) return arr as StockNewsItem[];
  return undefined;
}

function storeJsonPath(date: string, opts: { baseDir?: string }): string {
  return path.resolve(opts.baseDir ?? root(), "history", date, "store.json");
}

/** 读取 store.json 为对象（缺失/损坏 → undefined）；不抛错（归档层不阻断主流程）。 */
function readStoreObject(date: string, opts: { baseDir?: string }): Record<string, unknown> | undefined {
  try {
    const raw = readJsonSync(storeJsonPath(date, opts));
    if (raw && typeof raw === "object" && !Array.isArray(raw)) return raw as Record<string, unknown>;
  } catch {
    // 忽略损坏
  }
  return undefined;
}

/** 字段级写回（read-modify-write；写盘失败静默忽略）。 */
function modifyStoreField(
  date: string,
  key: string,
  value: unknown,
  opts: { baseDir?: string },
): void {
  try {
    const obj: Record<string, unknown> = readStoreObject(date, opts) ?? {};
    obj.date = date;
    obj.updatedAt = new Date().toISOString();
    obj[key] = value;
    writeJsonSync(storeJsonPath(date, opts), obj);
  } catch {
    // 归档失败不打断主流程
  }
}

/**
 * 把「企微推送广东IPO精简行」写回 `store.json` 的
 * `executive.guangdong_ipo.push_line`（2026-11-10 sc）。
 *
 * 背景：`notify-daily.ts` 读该槽位作为推送「🏦 广东IPO」行，而口播段由
 * `pickSpokenItems` / `buildGdIpoSpoken` 确定性选出 3 席。此前推送读的是 exec 的 LLM 稿
 * （从 2 天窗全量池自行挑企业），11-10 实测「推送讲注册生效/今天上市、口播讲辅导备案」
 * 两拨公司。组合根在 voice 拼装完成后，用同一批 selected 生成**精简行**写回本字段。
 *
 * 🔴 为什么不覆盖 `spoken`：它是 exec 的 LLM 稿，也是 `assembleBriefingScript` 第 ③ 兜底的
 * 输入。同一天重跑时若已被覆盖成推送行，兜底口径会漂移（企业简称匹配不上工商全称）。
 * 两个字段并存：spoken 保留原稿可回溯，push_line 专供推送；notify 取 `push_line ?? spoken`。
 *
 * ⚠️ 字段级 read-modify-write：store 里还有 stock_recap / stock_news / deliveries / events，
 *    整份覆盖（writeExecStore）会静默清空它们，与 writeStockRecapStore 同款约束。
 * ⚠️ 三态：文件缺失 / JSON 损坏 / 无合法 executive → **拒写**，绝不新建半个 store
 *    （台账 corrupt 拒写口径；静默造库比不写更危险）。
 * ⚠️ 口播没念 IPO 时由调用方传空串 → 推送整行消失，杜绝「口播不念、推送照念」。
 */
/**
 * 字段级回写 `store.json` 的 `executive.hero_line`（2026-12-30 修复 12-30 事故）。
 *
 * 背景：judge-v2 定调单一真源回填原先调 `writeExecStore(ctx.date, {...prevExec, hero_line})`，
 * 那是**整份覆盖写**，只写 `{date, updatedAt, executive}` —— 12-30 实测把先写入的
 * `stock_recap` / `stock_news` 整段抹掉，微信通知因此丢了股市行情段（页面读 report.stock_recap 正常）。
 * 此处改为 read-modify-write：只改 `executive.hero_line`，其余顶层字段与 exec 其余键原样保留。
 * 三态：文件缺失 / JSON 损坏 / 无合法 executive → 拒写（不新建半个 store）。
 */
export function writeExecHeroLineStore(
  date: string,
  heroLine: string,
  opts: { baseDir?: string } = {},
): void {
  try {
    const obj = readStoreObject(date, opts);
    if (!obj) return;
    const exec = obj.executive;
    if (!exec || typeof exec !== "object" || Array.isArray(exec)) return;
    (exec as Record<string, unknown>).hero_line = heroLine;
    obj.updatedAt = new Date().toISOString();
    writeJsonSync(storeJsonPath(date, opts), obj);
  } catch {
    // 归档失败不打断主流程
  }
}

export function writeIpoPushLineStore(
  date: string,
  line: string,
  opts: { baseDir?: string } = {},
): void {
  try {
    const obj = readStoreObject(date, opts);
    if (!obj) return; // missing / corrupt → 拒写
    const exec = obj.executive;
    if (!exec || typeof exec !== "object" || Array.isArray(exec)) return;
    const prev = (exec as Record<string, unknown>).guangdong_ipo;
    const prevObj =
      prev && typeof prev === "object" && !Array.isArray(prev)
        ? (prev as Record<string, unknown>)
        : {};
    (exec as Record<string, unknown>).guangdong_ipo = { ...prevObj, push_line: line };
    obj.updatedAt = new Date().toISOString();
    writeJsonSync(storeJsonPath(date, opts), obj);
  } catch {
    // 归档失败不打断主流程
  }
}

/**
 * 读取近 N 日（不含 baseDate 当日）的历史日报 sections（D4 跨日重复 / D5 tech 连续空告警共用）。
 *
 * 数据源：`history/<date>/<date>.json`（publishReport 落盘的日报 JSON）。
 * 文件缺失/损坏的日期直接跳过（不抛错、不阻断主流程）；返回按日期**由近到远**排列。
 * 只做读取，不写盘、不改历史报告（不回溯既有产物）。
 */
export function loadRecentReportSections(
  baseDate: string,
  days = 3,
): Array<{ date: string; sections: Partial<Record<keyof DailyReport["sections"], unknown[]>> }> {
  const out: Array<{ date: string; sections: Partial<Record<keyof DailyReport["sections"], unknown[]>> }> = [];
  for (let i = 1; i <= days; i++) {
    const d = prevDateKey(baseDate, i);
    const raw = readJsonSync(path.resolve(root(), `history/${d}/${d}.json`));
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const sections = (raw as { sections?: unknown }).sections;
    if (!sections || typeof sections !== "object" || Array.isArray(sections)) continue;
    out.push({ date: d, sections: sections as Record<string, unknown[]> });
  }
  return out;
}

/** 测试/工具用：确保空库形状可得（与 gzinfo emptyMemory 对齐的导出转发）。 */
export { emptyMemory };
