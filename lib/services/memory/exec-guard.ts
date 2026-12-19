/**
 * 内容记忆守卫：把「事件记忆」落到四大板块的产出上。
 *
 * 定位：LLM 之后、写盘之前的**确定性闸门**。
 *  - LLM 生成前：由 buildMemoryBrief + formatMemoryBrief 注入提示（避开重复、给出建议角度）；
 *  - LLM 生成后：本模块逐条判定，过滤/降级重播项，板块不足时兜底补齐。
 *
 * 关键设计：
 *  1. 判定顺序 = hero → must_read → insights → risk（板块优先级）。
 *     边判边写记忆（rememberBroadcast），因此**同一板块内同事件只留第一条**
 *     ——LLM 常把同一事件拆成两条必读，靠这个天然收敛。
 *  2. 同日跨板块不互斥：定调一句话 + 必读展开是合理呈现，只要求基本增量。
 *  3. 兜底（永不产出空板块，守住「定调/必读永不空」红线）：
 *     ① 必读 / 商机：上游多给候选（`*_CANDIDATE_POOL`），顺序判重 + 顺延补足；
 *     ② 定调被去重：由**本次报告自身**的必读 + 商机归纳一段「关注导语」
 *        （`deriveHeroLine`，2026-09-27 sc 口径）——**不再从两天池另挑一条事件**；
 *     ③ 仍无（必读/商机均为空）→ 保留 LLM 原产出（宁可重复，不留空）
 *
 * 演进记录（不要再走回头路）：
 *  - 2026-09-24：曾加「定调补位须避开当天其他板块已用事件」（`collectUsedEvents`）——
 *    那是为「池内另挑一条事件」打的补丁；2026-09-27 改为归纳式兜底后**整条机制失去意义**
 *    （归纳素材本就来自当日板块，不存在「与别处撞车」问题），已连同 `pickFreshFromPool` 一并删除。
 *  - 2026-09-27：曾加「补位候选地域/层级门槛」（`isHeroFallbackEligible` / `NATIONAL_POLICY_ACTORS`）
 *    拦外省琐闻 —— 同样随池补位的取消而删除（不挑事件，自然不需要挑地域）。
 */

import type { ExecutiveSummary, ExecInsight, ExecRisk } from "../enrich/executive-summary";
import type { InsightFunnel, MustReadFunnel } from "../../contracts/report";
import {
  HERO_MIN_DIMENSIONS,
  auditHeroDimensions,
  auditHeroDisplayGrounding,
  auditHeroGrounding,
  deriveHeroLine,
} from "../enrich/executive-summary";
import { scoreBranchRelevance } from "../select/filters/relevance-score";
import { scoreDualPerspective, DUAL_THRESHOLD } from "../select/filters/dual-perspective";
import { formatBroadcastAt } from "./broadcast-time";
import {
  beginDay,
  deliverySettlementGate,
  evaluateCandidate,
  rememberBroadcast,
  nextAngle,
  MUST_READ_PLAY_TARGET,
  INSIGHT_PLAY_TARGET,
  mustReadTargetFor,
  insightTargetFor,
  type EventMemoryStore,
  type EventRecord,
  type MemoryCandidate,
  type MemoryDecision,
  type MemorySection,
} from "./event-memory";

/**
 * 两天可评分池条目（`enrich/exec-pool.ts#collectTwoDayArticles` 产出）。
 *
 * 用途：必读段按 url 回查条目，**用池内的完整 summary 重算分行关联度**
 * （比「标题 + why」更准，且影响「重大事件打破冷却」的 peakScore）——
 * 拿不到就退回标题+why 兜底（口径统一）。
 *
 * ⚠️ 2026-09-27：定调兜底改为「由必读+商机归纳」后，本池**不再**参与定调补位
 *    （旧用法 `pickFreshFromPool` 已删），只剩必读打分这一处用途。
 */
export interface GuardPoolItem {
  title: string;
  summary?: string;
  subcategory?: string;
  source?: string;
  sourceId?: string;
  url?: string;
  locale?: string;
  category?: string;
}

export interface GuardInput {
  exec: ExecutiveSummary;
  store: EventMemoryStore;
  /** 今天 YYYY-MM-DD。 */
  today: string;
  /** 两天可评分池（必读段按 url 回查完整 summary 重算关联度；不再用于定调补位）。 */
  pool?: GuardPoolItem[];
  /**
   * 当天**页面真的会展示**的资讯清单（板块卡 + 必读/商机），2026-10-06 sc 口径。
   *
   * 用途：定调审计的素材面。给了就用它（更严），没给则退回「两天池 + 必读/商机」的旧口径。
   * 为什么必须收窄：旧口径下池内**有**、页面**无**的内容会被放行 —— 10-06 实测定调写了
   * 「口岸新高」，而其素材「横琴口岸单日客流突破15万人次」从未进任何卡片。
   */
  displayTexts?: readonly string[];
  /**
   * 必读基础 3 条的 tier 门槛（整改 D1 方案 2，2026-12-19）：
   * true 时基础位只收 tier ∈ {must_read, insight}（挡住 context/drop 档的宏观稿），
   * 其余候选顺延到下一条；扩展位门槛不变。缺省 false = 旧行为。
   */
  requireReadableTier?: boolean;
  /**
   * 参照时刻（**必填**，2026-09-14 C-3）。由编排层注入 `ctx.startTime`：
   * 用于计算记忆库的播报时刻 `broadcastAt`（服务层不隐式读系统时钟）。
   */
  now: Date;
}

export interface GuardOutput {
  exec: ExecutiveSummary;
  /** 已记录本次播报的记忆库（供调用方落盘）。 */
  store: EventMemoryStore;
  /** 逐条判定明细（日志/测试用）。 */
  decisions: MemoryDecision[];
  /** 人类可读日志行。 */
  log: string[];
  /**
   * 定调被**规则**改写过（悬空维度剔除 / 全悬空重归纳）—— 供上层决定是否再请 LLM 重写一次。
   *
   * 为什么需要：规则路径只能拿必读/商机的**标题原文**拼提纲（无看点、偏事件化），
   * 而 LLM 能写成「维度，看点」。标出这个状态，上层（`side-exec-summary`）在有 LLM 时
   * 可以用**定稿后的**内容再问一次（2026-10-03 sc 同意的「方案 A：二次 LLM 定调」）；
   * LLM 不可用时保持规则产出，不阻断发布。
   */
  heroRewriteNeeded?: boolean;
  /** 商机漏斗计数（2026-10-23 sc：直接落盘，不再靠翻 CI 日志反推）。 */
  insightFunnel?: InsightFunnel;
  /** 必读漏斗计数（2026-10-27 sc：必读塌到 2 条时能直接看出原因）。 */
  mustReadFunnel?: MustReadFunnel;
  /**
   * 商机候选里**未入选**的 topic 清单（被记忆判重跳过 + 选满即停后未评估的）。
   * 用途：口播稿校验的「防讲被去重内容」判据 —— LLM 写稿时看不到去重结果，
   * 会把它已经写进候选、但被判重挡掉的条目又讲一遍（10-24 实测：「理财规模重回扩容」）。
   */
  unplayedInsightTopics?: string[];
}

/**
 * 顺序判重选单（2026-09-18 口径；2026-11-28 增加扩展门槛）：
 * 按候选顺序依次判重 —— 未命中重复 → 选入并写记忆；命中重复 → 跳过、顺延到下一条候补，
 * 直到选满 `target` 即停。传入 `baseTarget` 时，前 `baseTarget` 条只过判重，
 * 之后每条还须过 `extensionGate`（必读第 4/5 条的高质量门槛）。
 *
 * ⚠️ 判重依据**完全复用** `evaluateCandidate`（事件指纹匹配：锚点 Jaccard / 标题 Dice /
 * 主题标签辅助 + 冷却期）。本函数**不改动任何判定规则**，只负责「选谁 / 跳过谁 /
 * 何时停」—— 判重口径与历史保持一致，且与板块策略解耦、可单独测试。
 *
 * 边界（规则 4）：候补用尽仍不足 `target` → 按实际剩余返回，**不强行补位**（宁缺勿滥）。
 */
export function pickUntilTarget<T>(opts: {
  items: T[];
  toCandidate: (item: T) => MemoryCandidate;
  section: MemorySection;
  today: string;
  broadcastAt: string;
  /** 上限；选满即停。 */
  target: number;
  /**
   * 基础条数（2026-11-28 必读=3）：前 `baseTarget` 条只过判重；
   * 之后每一条还必须过 `extensionGate`，否则跳过并继续看后面候补（⛔ 不降标准凑数）。
   * 不传时行为与旧版完全一致（商机路径）。
   */
  baseTarget?: number;
  /**
   * 基础位门槛（整改 D1 方案 2，2026-12-19）：前 `baseTarget` 条除判重外还须过它，
   * 不过则跳过顺延下一条候补（与扩展门槛同结构；不传 = 旧行为）。
   * 用途：必读基础 3 条只收 tier ∈ {must_read, insight}，挡住已降档的宏观稿（12-19 欧央行）。
   */
  baseGate?: (item: T, decision: MemoryDecision) => boolean;
  extensionGate?: (item: T, decision: MemoryDecision) => boolean;
  store: EventMemoryStore;
}): {
  chosen: Array<{ item: T; decision: MemoryDecision }>;
  skipped: MemoryDecision[];
  /** 其中被扩展门槛拦下的条数（与判重跳过分开记账）。 */
  gateRejected: number;
  store: EventMemoryStore;
} {
  let store = opts.store;
  const chosen: Array<{ item: T; decision: MemoryDecision }> = [];
  const skipped: MemoryDecision[] = [];
  let gateRejected = 0;
  const base = opts.baseTarget ?? opts.target;
  for (const item of opts.items) {
    if (chosen.length >= opts.target) break; // 选满即停，其后候选留作备用候补
    const cand = opts.toCandidate(item);
    const d = evaluateCandidate({ cand, section: opts.section, today: opts.today, store });
    if (d && !d.allow) {
      skipped.push(d); // 命中重复 → 跳过，继续顺延下一条候补
      continue;
    }
    if (chosen.length < base && opts.baseGate && !opts.baseGate(item, d)) {
      skipped.push(d);
      gateRejected++;
      continue; // 基础位不合格 → 顺延下一条候补（不降标准）
    }
    if (chosen.length >= base && opts.extensionGate && !opts.extensionGate(item, d)) {
      skipped.push(d);
      gateRejected++;
      continue; // 扩展位不合格 → 继续看后面的候补，绝不降低门槛补位
    }
    chosen.push({ item, decision: d });
    store = rememberBroadcast(store, {
      cand,
      section: opts.section,
      date: opts.today,
      novelty: d.novelty,
      broadcastAt: opts.broadcastAt,
      ...(d.requiredAngle ? { angle: d.requiredAngle } : {}),
    });
  }
  return { chosen, skipped, gateRejected, store };
}

/**
 * 构建定调**防编造**的比对素材面（2026-10-04 sc T4）。
 *
 * 为什么素材面要用「**两天 exec 池**」而不是仅必读/商机：
 * 综述式定调会引用**被必读/商机筛掉**的当日信息（如数字人民币当天上过版面但未进必读）。
 * 10-04 实测三种素材面的差异：
 *  - 仅必读/商机 `title+topic` → 合规综述**可**通过，但编造检测偏弱；
 *  - 必读/商机 `+why/impact` → 🔴 **编造检测完全失效**（越界数归零，因 LLM 写的 why 就在讲那些内容）；
 *  - **两天 exec 池全量** → 合规综述与编造用例 4/4 判对 ✅（采用）。
 *
 * 拼 `title + summary` 是为了给主体锚更多命中面（`eventFingerprint` 是子串匹配）。
 * ⚠️ 池为空时返回空数组 → `auditHeroGrounding` 会**放行**（宁可保留，不误杀真实内容）。
 */
function buildDailyGroundingTexts(next: ExecutiveSummary, pool: readonly GuardPoolItem[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const push = (t?: string) => {
    const v = (t ?? "").trim();
    if (!v || seen.has(v)) return;
    seen.add(v);
    out.push(v);
  };
  for (const it of next.must_read ?? []) push(`${it.title ?? ""} ${it.why ?? ""}`);
  for (const it of next.insights ?? []) push(`${it.topic ?? ""} ${it.impact ?? ""}`);
  for (const p of pool) push(`${p.title ?? ""} ${p.summary ?? ""}`);
  return out;
}

/**
 * 定调跨天重复判据（2026-10-25 sc）。
 *
 * 为什么需要：定调不走事件判重、不写事件记忆，跨天重复无人发现（10-25 实测：
 * 定调第一个方面与昨日逐字相同）。本条只做**标记**（触发 `heroRewriteNeeded`
 * 让二次 LLM 重写），不做规则替换 —— 与 10-04「绝不用规则替换」同口径。
 *
 * 判据 = **按「方面」切分后取最大 bigram Jaccard**：
 *   定调形如「今天主要看三个方面：A；B；C。」，按「；」切成各方面，
 *   今日任一方面与昨日任一方面相似度 ≥ HERO_REPEAT_JACCARD → 判重复。
 *
 * 🔴 为什么不用数字锚：实测 10-24/10-25 那两个重复方面（「广东经济增速创五年新高」）
 *   **都不含数字」——总量类表述常写作「创五年新高」而非「增长 5.2%」。
 *   数字锚在这里反而抓不到，必须靠实义 bigram。
 *
 * 🔴 为什么按「方面」而不是整句比：整句 Jaccard 会被「今天主要看 N 个方面」的
 *   固定前缀与无关方面稀释；且只要**有一个方面**重复就已构成「行长昨天听过」。
 *
 * 阈值依据（四期真实数据实测，见 tests/hero-repeat.test.ts）：
 *   10-25 vs 10-24 重复方面 = 0.68；同期非重复方面 ≤ 0.18 → 阈值取 0.35。
 */
export const HERO_REPEAT_JACCARD = 0.35;

/** 文本 → bigram 集合（去标点后按连续两字切；单字文本退化为自身）。 */
function bigramsOf(text: string): Set<string> {
  const clean = (text ?? "").replace(/[^\p{L}\p{N}]+/gu, "");
  const out = new Set<string>();
  for (let i = 0; i < clean.length - 1; i++) out.add(clean.slice(i, i + 2));
  if (clean.length === 1) out.add(clean);
  return out;
}

/** 按「；」切分方面（兼容「，」分隔的短定调：无分隔符时整句视为一个方面）。 */
export function heroAspectsOf(heroLine: string): string[] {
  const body = (heroLine ?? "").replace(/^.*?：/, "");
  return body
    .split(/[；;]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/** 今日定调是否与昨日定调存在重复方面（返回命中的方面对，供日志留痕）。 */
export function heroRepeatsPrev(
  today: string,
  prev: string,
): { repeat: boolean; matched?: string } {
  const a = heroAspectsOf(today);
  const b = heroAspectsOf(prev);
  let best = 0;
  let matched: string | undefined;
  for (const x of a) {
    const bx = bigramsOf(x);
    if (bx.size === 0) continue;
    for (const y of b) {
      const by = bigramsOf(y);
      let inter = 0;
      for (const g of bx) if (by.has(g)) inter++;
      const j = inter / (bx.size + by.size - inter);
      if (j > best) {
        best = j;
        matched = `${x.slice(0, 18)} ↔ ${y.slice(0, 18)}`;
      }
    }
  }
  return { repeat: best >= HERO_REPEAT_JACCARD, ...(matched ? { matched } : {}) };
}

/**
 * 主入口：对四大板块执行记忆去重 + 兜底补齐。
 * 纯函数（不改入参），返回新 exec 与更新后的记忆库。
 */
export function applyMemoryGuard(input: GuardInput): GuardOutput {
  const { exec, today, pool = [], displayTexts = [] } = input;
  // 播报时刻：由注入的 now 显式换算（不再回落 new Date()）
  const broadcastAt = formatBroadcastAt(input.now);
  const log: string[] = [];
  // 结算指纹预检（2026-09-03）：昨天有暂存播报但「人工推送的版本 ≠ 落盘版本」
  // （deliveries.reportRunId ≠ today.runId）时，beginDay 将按 deliverySettlementGate
  // 不结算（宁漏勿误）——此处把拦截原因留痕进日志，供人工核查。
  {
    const p = input.store.today;
    if (p && p.date !== today && p.entries.length > 0) {
      const g = deliverySettlementGate(input.store, p.date);
      if (g.reason === "fingerprint-mismatch") {
        const rec = (input.store.deliveries ?? []).find((d) => d && d.date === p.date);
        log.push(
          `🧠 结算拦截：昨日交付版本（gh-pages run ${rec?.reportRunId ?? "?"}）≠ 昨日落盘版本（run ${p.runId ?? "?"}）→ 昨天播报不结算（推送内容与 gh-pages 落盘内容不一致，请人工核查后重推或清理 deliveries）`,
        );
      }
    }
  }
  // 开启新的一天：结算昨天的播报进长期记忆 + 清空当天暂存区（保证同日重跑幂等）
  let store: EventMemoryStore = beginDay(input.store, today);
  const decisions: MemoryDecision[] = [];
  const next: ExecutiveSummary = { ...exec };
  /** 定调是否被**规则**改写（详见 `GuardOutput.heroRewriteNeeded`）。 */
  let heroRewriteNeeded = false;
  /** 商机漏斗计数（insights 段填，末尾随 GuardOutput 返回）。 */
  let insightFunnel: InsightFunnel | undefined;
  /** 必读漏斗计数（must_read 段填）。 */
  let mustReadFunnel: MustReadFunnel | undefined;
  /** 商机候选里未入选的 topic 清单（insights 段填，末尾随 GuardOutput 返回）。 */
  let unplayedInsightTopics: string[] = [];

  // ---- 2) must_read（今日必读）----
  {
    // ① 构造候选：补「与广州分行的关联度」分。池内有对应条目时取其完整 summary 打分
    //    （更准，且用于「重大事件打破冷却」），池内没有则用标题+why 兜底 —— 口径统一。
    const cands: Array<{
      m: { title: string; why: string; url?: string };
      cand: MemoryCandidate;
      macro: number;
    }> = (exec.must_read ?? []).map((m) => {
      const cand: MemoryCandidate = {
        title: m.title,
        text: m.why,
        ...(m.url ? { url: m.url } : {}),
      };
      const meta = m.url ? pool.find((p) => p.url === m.url) : undefined;
      const rel = meta
        ? scoreBranchRelevance({
            title: meta.title,
            ...(meta.summary ? { summary: meta.summary } : {}),
          })
        : scoreBranchRelevance({ title: m.title, summary: m.why });
      cand.score = rel.score;
      cand.tier = rel.tier;
      if (rel.override) cand.override = true;
      // 2026-10-23 sc：必读榜改按**宏观视角分**降序（原为分行关联度）。
      // 分行关联度仍写进 cand.score —— 记忆判重的「重大事件打破冷却」要用 peakScore，
      // 那套口径不变，只是**排序键**换成宏观分，让「市场/政策怎么变」的内容排前面。
      const macro = scoreDualPerspective(
        meta
          ? { title: meta.title, ...(meta.summary ? { summary: meta.summary } : {}) }
          : { title: m.title, summary: m.why },
      ).macro;
      return { m, cand, macro };
    });

    // ② 按**宏观视角分**从高到低排序（同分保持 LLM 原序 —— 稳定排序）
    cands.sort((a, b) => b.macro - a.macro);

    // ③ 动态 3—5 条（2026-11-28 sc 拍板）：
    //    基础 3 条只过判重；第 4/5 条必须额外满足「业务线档 must_read + 宏观分达标 + 有原始来源 URL」，
    //    门槛全部复用现有评分器（scoreBranchRelevance / scoreDualPerspective / evaluateCandidate），
    //    ⛔ 不新造刻度、不为凑满 5 条降标准；周末同口径（原周末 4 条档已被覆盖）。
    const mrBase = mustReadTargetFor(today);
    const mrTarget = MUST_READ_PLAY_TARGET;
    const r = pickUntilTarget({
      items: cands,
      toCandidate: (c) => c.cand,
      section: "must_read",
      today,
      broadcastAt,
      baseTarget: mrBase,
      target: mrTarget,
      // D1 方案 2：基础 3 条要求可读档位（must_read / insight），降档稿不进基础位
      ...(input.requireReadableTier
        ? {
            baseGate: (c: (typeof cands)[number]) =>
              c.cand.tier === "must_read" || c.cand.tier === "insight",
          }
        : {}),
      extensionGate: (c) =>
        c.cand.tier === "must_read" && c.macro >= DUAL_THRESHOLD && Boolean(c.m.url),
      store,
    });
    store = r.store;
    decisions.push(...r.chosen.map((c) => c.decision), ...r.skipped);
    if (r.chosen.length > 0) next.must_read = r.chosen.map((c) => c.item.m);

    const extended = Math.max(0, r.chosen.length - mrBase);
    if (r.skipped.length > 0 || r.chosen.length < mrTarget) {
      log.push(
        `🧠 必读：候选 ${cands.length} 条（按宏观视角分降序）→ 播出 ${r.chosen.length}/${mrTarget} 条` +
          `（基础 ${mrBase} + 扩展 ${extended}；命中重复跳过 ${r.skipped.length - r.gateRejected} 条` +
          `，扩展门槛拦下 ${r.gateRejected} 条：${r.skipped.map((d) => d.verdict).join(",") || "无"}）`,
      );
    }
    mustReadFunnel = {
      candidates: cands.length,
      played: r.chosen.length,
      skippedByMemory: r.skipped.length - r.gateRejected,
      gateRejected: r.gateRejected,
      baseTarget: mrBase,
      extended,
      target: mrTarget,
    };
  }

  // ---- 3) insights（商机洞察）----
  // 2026-09-21：与「必读」同构 —— 候选池 + 顺序判重 + 顺延补足（用户拍板：候选 12 条 → 补足 5~6 条）。
  // 背景：此前是「生成 → 判重 → 剩多少算多少」，没有候补顺延。周末连跑两天后，周一候选与已播商机
  //   大面积撞冷却 → 实证 09-21：8 → 3 条（去重 5 条：exhausted,refresh,refresh,cooldown,cooldown），
  //   洞察板块内容腰斩、口播时长掉到 128s。与 09-17「3 件事只剩 2 件」是同一个病。
  // 顺序：保持 LLM 给出的优先级顺序（不额外打分排序，避免改动相关性口径）；判重复用 evaluateCandidate。
  {
    // 🔴 2026-10-23 sc 授权改版：**双视角独立选榜**，撤销 2026-10-04 的「商机与必读同 URL 互斥」。
    // 撤销理由（10-23 线上事故）：LLM 把「债基限购」「理财规模」等**既是市场信号又是落地商机**
    //   的素材同时写进两个板块，互斥规则单边删商机侧 → 6 条塌成 1 条；而口播稿不走该过滤，
    //   仍讲 5~6 条 → 卡片与口播双重失真。
    // 根因：两个板块本是**同一批事实的两个解读视角**（must_read = 市场/政策怎么变；
    //   insights = 客群/产品怎么动），不该互斥删除，而应各自按视角分选优、同事件可双呈现。
    //   （10-04 那条互斥口径的完整论证见 git 历史，此处不复述。）
    //
    // 新逻辑：① 商机候选按 **biz 视角分**降序（同分保持 LLM 原序，稳定排序）；
    //   ② 与 must_read 同 url **不再剔除**；③ 口播层重复由 spoken_insights 侧兜底
    //   （锚点重叠度，见 side-exec-summary）。
    const bizOf = (it: ExecInsight): number =>
      scoreDualPerspective({ title: it.topic, summary: it.impact }).biz;
    const allInsights = exec.insights ?? [];
    const cands: Array<{ it: ExecInsight; biz: number; cand: MemoryCandidate }> = allInsights.map(
      (it) => ({
        it,
        biz: bizOf(it),
        cand: {
          title: it.topic,
          text: `${it.impact ?? ""} ${it.action ?? ""}`.trim(),
          ...(it.sources?.[0]?.url ? { url: it.sources[0].url } : {}),
        },
      }),
    );
    cands.sort((a, b) => b.biz - a.biz);

    // 依次取：未命中重复 → 选入并写记忆；命中重复 → 跳过、顺延下一条候补，直到选满
    // INSIGHT_PLAY_TARGET。候补用尽仍不足 → 按实际剩余，不强拉池内条目凑数（宁缺勿滥）。
    const inTarget = insightTargetFor(today);
    const r = pickUntilTarget({
      items: cands,
      toCandidate: (c) => c.cand,
      section: "insights",
      today,
      broadcastAt,
      target: inTarget,
      store,
    });
    store = r.store;
    decisions.push(...r.chosen.map((c) => c.decision), ...r.skipped);
    next.insights = r.chosen.map((c) => c.item.it);

    // 未入选候选的 topic（判重跳过 + 选满即停后未评估的）→ 供口播稿「防讲被去重内容」判据
    const chosenSet = new Set(r.chosen.map((c) => c.item.it));
    unplayedInsightTopics = cands
      .filter((c) => !chosenSet.has(c.it))
      .map((c) => c.it.topic ?? "");

    if (r.skipped.length > 0 || r.chosen.length < inTarget) {
      log.push(
        `🧠 商机：候选 ${cands.length} 条（按商机视角分降序）→ 播出 ${r.chosen.length}/${inTarget} 条` +
          `（命中重复跳过 ${r.skipped.length} 条：${r.skipped.map((d) => d.verdict).join(",") || "无"}）`,
      );
    }
    // 可观测：双视角候选量（biz ≥ 阈值 且 macro ≥ 阈值 → 与必读同源时卡片双呈现）
    const dualCands = cands.filter(
      (c) =>
        c.biz >= DUAL_THRESHOLD &&
        scoreDualPerspective({ title: c.it.topic, summary: c.it.impact }).macro >= DUAL_THRESHOLD,
    ).length;
    if (dualCands > 0) {
      log.push(`🧠 双视角候选 ${dualCands} 条（与必读同源者按 10-23 新口径双呈现，不再互斥剔除）`);
    }
    insightFunnel = {
      candidates: cands.length,
      played: r.chosen.length,
      skippedByMemory: r.skipped.length,
      dualCandidates: dualCands,
      // 与必读同源且仍被保留的条数：旧口径下它们会被互斥删掉，新口径下双呈现
      sameAsMustRead: r.chosen.filter((c) =>
        (c.item.it.sources ?? []).some(
          (s) => s?.url && (next.must_read ?? []).some((m) => m.url === s.url),
        ),
      ).length,
      target: inTarget,
    };
  }

  // ---- 4) risk（风险提示）----
  // 风险可以为 null：去重命中即不预警（当日没有新风险是正常状态），
  // 不做 L2 补位——编造风险比没有风险更糟。
  if (exec.risk) {
    const r: ExecRisk = exec.risk;
    // 透传分行相关性分，使 risk 板块事件跨天结算时也能拿到真实 peakScore。
    const riskSummary = `${r.evidence ?? ""} ${r.impact ?? ""}`.trim();
    const riskRel = scoreBranchRelevance({
      title: r.topic,
      ...(riskSummary ? { summary: riskSummary } : {}),
    });
    const cand: MemoryCandidate = {
      title: r.topic,
      text: `${riskSummary} ${r.action ?? ""}`.trim(),
      ...(r.url ? { url: r.url } : {}),
      score: riskRel.score,
      ...(riskRel.override ? { override: true } : {}),
    };
    const d = evaluateCandidate({ cand, section: "risk", today, store });
    decisions.push(d);
    if (d.allow) {
      store = rememberBroadcast(store, {
        cand,
        section: "risk",
        date: today,
        novelty: d.novelty,
        broadcastAt,
        ...(d.requiredAngle ? { angle: d.requiredAngle } : {}),
      });
      log.push(`🧠 风险：${d.verdict}（增量 ${d.novelty.toFixed(2)}）— ${d.reason}`);
    } else {
      next.risk = undefined;
      next.spoken_risk = undefined;
      log.push(`🧠 风险命中去重（${d.verdict}，增量 ${d.novelty.toFixed(2)}）→ 今日不重复预警`);
    }
  }

  // ---- 5) hero（今日定调）----
  // ⚠️ 必须放在**最后**（必读/商机定稿之后）：校验依据必须是**实际会呈现的内容**。
  //
  // 口径演进：
  //  · 10-03 sc「定调是必读/商机的提纲」→ **维度可回溯**校验（`auditHeroDimensions`）；
  //  · 10-04 sc「定调是**综合提炼**，不需要一一匹配信息源」→ 改为**防编造**校验
  //    （`auditHeroGrounding`）：定调里的业务主体锚必须都能在**当天全量信息源**里找到。
  //
  // 为什么必须改（10-04 实测）：可回溯会**误剔合理的跨条目综述** ——
  // 「合规成本上行 / 涉外窗口打开 / 存量压力集中在基金客户体验」被剔掉 2/3 个维度
  // （它们是对多条信息的提炼，不是任一条的复述）。而 10-04 实测的线上定调只有 1 个方面，
  // 与该守卫削维度直接相关。
  //
  // 为什么不走事件判重：提纲与必读/商机共享主题是**设计使然**，但旧行为把它当事件候选走
  // `findMatchingEvent` —— 10-03 实证被匹配到「按揭」事件（定调含「房贷」「贴息」两个锚 →
  // sim 0.5，而该事件已播 9 次）→ 判 `cooldown` 拦下 → 兜底重写。
  //
  // ⚠️ 定调**不写入事件记忆**：写进去会变成一个「事件」并被后续必读/商机匹配到（两者本就共享
  //    主题）→ 反过来把正常必读判成重复。定调的跨天一致性由必读/商机的判重间接保证。
  if (next.hero_line && next.hero_line.trim()) {
    // 防编造素材面（2026-10-06 sc 口径收窄）= **当天页面真的会展示的清单**。
    // 旧口径用「两天 exec 池全量」→ 会放行「池内有、页面无」的内容（10-06 实测：
    // 定调写了「跨境客群，口岸新高」，其素材「横琴口岸…创口岸启用以来新高」从未进任何卡片）。
    // 🔴 仍必须是**全量**清单而非仅必读/商机：综述式定调会引用被必读/商机筛掉的当日资讯。
    // ⚠️ 调用方未提供清单时退回旧素材面（不误杀）。
    const dailyTexts =
      displayTexts.length > 0 ? [...displayTexts] : buildDailyGroundingTexts(next, pool);
    const grounding = auditHeroGrounding(next.hero_line, dailyTexts);
    // 可回溯**降级为诊断信息**（仍算，供日志观察「综述式定调有几个维度能在下方找到对应」）
    const trace = auditHeroDimensions(next.hero_line, next.must_read, next.insights);
    // 展示落点（2026-10-06 sc 口径）：每个方面都要能在展示清单里找到出处。
    const displayAudit =
      displayTexts.length > 0 ? auditHeroDisplayGrounding(next.hero_line, displayTexts) : null;
    const ungrounded = displayAudit && !displayAudit.skipped ? displayAudit.ungrounded : [];
    if (!grounding.grounded) {
      // 🔴 防编造不过：定调里有当天素材中不存在的业务主体锚 → **改由必读/商机重归纳**。
      // 归纳不出则**保留原定调**（红线：宁可重复，也不留空、更不发布编造内容）。
      const derived = deriveHeroLine(next);
      if (derived) {
        next.hero_line = derived;
        next.spoken_hero = undefined;
        heroRewriteNeeded = true;
        log.push(
          `🧠 定调：出现当天素材中不存在的主体锚 ${JSON.stringify(grounding.escapedAnchors)}` +
            `（比对 ${grounding.sourceCount} 条当日信息）→ 改由必读+商机归纳：${derived}`,
        );
      } else {
        log.push(
          `🧠 定调：出现越界主体锚 ${JSON.stringify(grounding.escapedAnchors)}、` +
            `且必读/商机为空 → 保留原定调（宁重复，不发布编造）`,
        );
      }
    } else if (ungrounded.length > 0) {
      // 🔴 防编造通过，但**某些方面在展示清单里找不到出处**（2026-10-06 sc 口径）。
      // 这些词多是抽象概括（「跨境客群」「海外市场」）→ 抽不出主体锚，主体锚审计拦不住，
      // 必须靠与本清单逐条的实义 bigram 比对才能发现。
      //
      // 🔴 同样**只标记、不用规则替换**（10-04 sc 口径）：`deriveHeroLine` 取的是必读/商机
      //    **标题原文**，替换结果 = 把下面的清单抄一遍，反而不如这条精炼的总结。
      //    重写后仍无出处 → 保留原定调（宁重复，不给复读），日志留痕供人工核查。
      heroRewriteNeeded = true;
      log.push(
        `🧠 定调：防编造通过，但 ${ungrounded.length}/${displayAudit!.dims.length} 个方面` +
          `在当天展示清单里找不到出处 ${JSON.stringify(ungrounded)} → 标记二次 LLM 重写` +
          `（不采用规则替换：那只是把必读标题抄一遍）`,
      );
    } else if (trace.dims.length >= HERO_MIN_DIMENSIONS) {
      // 🔴 下限守卫必须用**实际维度数**（`dims.length`），不能用「可在下方回溯的维度数」
      // （`kept.length`）—— 后者是 10-03「维度可回溯」口径的遗留，与 T4 冲突：
      // 10-04 实测合规综述「合规成本上行 / 涉外窗口打开 / 存量压力集中在基金客户体验」
      // 三个维度**都**不回溯到任一条必读/商机（它们是跨条目提炼，正是 T4 要放行的形态），
      // 若拿 kept=0 去比下限 → **误判为「维度不足」**，白白触发二次 LLM 重写。
      log.push(
        `🧠 定调：防编造通过（无越界主体锚，比对 ${grounding.sourceCount} 条当日信息）｜` +
          `${trace.dims.length} 个维度中 ${trace.kept.length} 个可在下方回溯（综述式属正常）→ 保留原定调`,
      );
    } else {
      // 防编造通过，但**维度数低于下限**（2026-10-04 实测：LLM 只给 1 个方面）。
      //
      // 🔴 **只标记、不用规则替换**（2026-10-04 sc 纠正）：
      //    `deriveHeroLine` 取的是 `must_read.title` / `insights.topic` **原文**，
      //    用它补足的结果 = **把下面的必读标题抄一遍**（实测输出「今天主要看五个方面：9月银行业罚没2.07亿、
      //    贷款明白纸全面铺开、…」—— 与「今日必读」列表逐字相同）。
      //    这**恰好违反 §0 自己的禁令**：「不做事件摘要、不得换个说法复述某一条必读 —— 定调是纲、必读是目」。
      //    sc 的判断：**「如果是重复下面的内容，还不如原来的那一条总结」** ——
      //    1 条精炼的纲 > 5 条复读的目。
      //
      //    ∴ 这里只置 `heroRewriteNeeded`，让**二次 LLM 定调**去补（它有能力把维度概括成
      //    「领域词组 + 看点」）；LLM 不可用时**保留原定调**（宁可少，不要复读）。
      heroRewriteNeeded = true;
      log.push(
        `🧠 定调：防编造通过、但仅 ${trace.dims.length} 个维度（下限 ${HERO_MIN_DIMENSIONS}）→ 标记二次 LLM 重写` +
          `（不采用规则补足：那只是把必读标题抄一遍，反而不如这条精炼的总结）`,
      );
    }

    // 🔴 跨天重复判据（2026-10-25 sc）—— **独立于上面三道审计**，放在最后：
    //    上面的 grounding/displayAudit 判「有没有出处」，本条判「昨天是不是讲过」。
    //    10-25 实测：定调第一个方面与昨日逐字相同，但它在当天板块卡里有出处 →
    //    三道审计全过，只有本条能发现。
    //    ⚠️ 只标记、不用规则替换（与 10-04 口径一致）：重写交给二次 LLM，
    //       LLM 不可用时保留原定调（宁重复，不复读必读标题）。
    const prevHero = input.store.lastHeroLine;
    if (prevHero && !heroRewriteNeeded) {
      const rep = heroRepeatsPrev(next.hero_line, prevHero);
      if (rep.repeat) {
        heroRewriteNeeded = true;
        log.push(
          `🧠 定调：与昨日定调存在重复方面（${rep.matched}，Jaccard ≥ ${HERO_REPEAT_JACCARD}）` +
            ` → 标记二次 LLM 重写（行长昨天听过，今天须有新增量）`,
        );
      }
    }
  }

  // 今日定稿的定调覆写回 store —— 下一次运行读到它就是「昨日定调」
  // （10-25 sc：定调跨天一致性依赖这一份原文；此前系统里根本不存）。
  if (next.hero_line && next.hero_line.trim()) {
    store = { ...store, lastHeroLine: next.hero_line };
  }

  return {
    exec: next,
    store,
    decisions,
    log,
    heroRewriteNeeded,
    ...(insightFunnel ? { insightFunnel } : {}),
    ...(mustReadFunnel ? { mustReadFunnel } : {}),
    ...(unplayedInsightTopics.length ? { unplayedInsightTopics } : {}),
  };
}

/**
 * 生成前调用：给出「本次应避开 / 应换角度」的事件清单，
 * 供调用方注入 LLM 提示词（见 formatMemoryBrief）。
 */
export function suggestAngles(
  store: EventMemoryStore,
  today: string,
): Array<{ id: string; title: string; angle: string; guide: string }> {
  const out: Array<{ id: string; title: string; angle: string; guide: string }> = [];
  for (const rec of Object.values(store.events ?? {})) {
    if (rec.lastBroadcastAt !== today) continue;
    const last = (rec.samples ?? []).filter((s) => s.date === today).slice(-1)[0];
    if (!last) continue;
    const a = nextAngle(rec as EventRecord);
    out.push({ id: rec.id, title: last.title, angle: a, guide: ANGLE_GUIDE_TEXT[a] });
  }
  return out;
}

const ANGLE_GUIDE_TEXT: Record<string, string> = {
  政策变化: "只讲政策/规则本身变了什么、何时生效、适用范围",
  市场反应: "讲市场与机构的第一反应，少复述政策条文",
  受影响人群: "讲哪一类客户被直接影响，需求发生了什么变化",
  数据验证: "用最新数据验证进展（规模/增速/占比），用数字说话",
  同业动作: "讲同业已经怎么做了（产品/定价/流程），突出竞争位次",
  客户行动: "讲分行与该客群当下可执行的动作",
};
