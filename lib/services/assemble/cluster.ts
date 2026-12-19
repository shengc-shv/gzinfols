/**
 * 终稿 sections 同题/同主题聚类（整改 D2，2026-12-19）。
 *
 * 用途：判断层「重点 4 槽」按簇分配 —— 一簇最多 1 槽（同题不重复占槽、大簇不被挤出）。
 * 口径（与口径台账 C4 对应）：
 *  - 并簇条件（二选一）：
 *    ① 同事件：`enrich/same-topic.ts::isSameTopic`（与 exec 池同质裁剪同一真源，防同事件多篇）；
 *    ② 同主题：标题命中 `THEME_RULES` 词表同一主题（如「理财/净值/破净」→ wealth）。
 *       ⚠️ 只用标题、不用 summary：摘要常带跨主题背景词（12-19 实测「习近平会晤」摘要提跨境，
 *       用摘要会把时政稿误并进跨境簇）。
 *       ⚠️ IPO tab 不走主题并簇（16 条拟 IPO 公司各是独立公司，不是同一主题）；
 *       同一公司重复稿仍由 ① 同事件合并。
 *  - 簇分 = 成员条数 × 成员最高 importance；
 *  - 簇排序：簇分 ↓ → 条数 ↓ → 最早出现顺序 ↑（确定性）；
 *  - 代表条目：importance ↓ → 摘要完整度（summary 长度）↓ → focus_hits 数 ↓ → 相关性分 ↓ → 原顺序 ↑；
 *  - 只读纯函数：不 mutate 入参。
 */
import type { DailyReport, ReportItem } from "../../contracts/report";
import { eventFingerprint } from "../select/filters/dedup-similar";
import { isSameTopic } from "../enrich/same-topic";
import { relevanceScoreOf } from "./importance";

const TAB_ORDER = ["gz_local", "biz_insight", "policy_market", "tech", "ipo"] as const;

/**
 * 主题词表（标题匹配，首个命中即归属；顺序 = 具体 → 宽泛）。
 *
 * 为什么需要它：`isSameTopic` 只认「同一事件」（共享主体锚 + 锚 Jaccard ≥0.8 / 标题 Dice ≥0.55），
 * 对「同一主题、不同事件」的多篇稿（如 12-16 四篇理财稿分别谈规模/破净/募集失败）全部判为不同簇
 * （实测 12-16 29 条 → 29 个簇，按簇分槽失效）。主题词表把这组「同一业务主题」的稿并成一簇，
 * 才能复现「最大簇进重点、1 簇 1 槽」的效果（12-16 理财 4 条 + 银保 → 1 簇 n=5）。
 */
export const THEME_RULES: ReadonlyArray<readonly [string, RegExp]> = [
  ["payment", /支付牌照|支付机构|收单|第三方支付|支付业务|牌照/],
  ["card", /信用卡|持卡量|持卡|ATM/],
  ["pension", /个人养老金|养老金|养老金融|税优健康险/],
  ["compliance", /消保|消费者权益|消费投诉|投诉|黑灰产|代理维权|征信修复|整改不到位|罚单|违规|处罚|通报/],
  [
    "wealth",
    /理财|净值|破净|固收|债基|基金|存款|国债|债市|QDII|黄金|金币|贵金属|REITs|分红险|银保|募集|AUM|资管/,
  ],
  ["property", /楼市|房价|住房|房地产|房企|住宅|拿地|按揭|房贷|二手房/],
  ["crossborder", /跨境|外汇|外债|汇率|结售汇|出海|横琴|涉外|自贸|离岸/],
  ["overseas", /美联储|欧洲央行|欧央行|日本央行|英国央行|加息|超级央行周/],
  ["bigsix", /六大行|国有大行|六张网/],
  ["monetary", /逆回购|MLF|买断式|M2|流动性|降准|降息|货币政策|社融/],
  ["consume", /社零|社会消费品零售|服务消费|以旧换新|消费券|消费市场|零售总额|消费品/],
  ["local", /广州|广东|省金融|南沙|湾区/],
];

export interface ClusterMember extends ReportItem {
  tab: string;
  order: number;
}

export interface ReportCluster {
  id: string;
  /** 主题 id（THEME_RULES 首个命中；无命中/IPO 为 undefined） */
  theme?: string;
  rep: ClusterMember;
  members: ClusterMember[];
  urls: string[];
  tabs: string[];
  count: number;
  maxImp: number;
  /** 簇分 = count × maxImp */
  score: number;
}

/** 单条主题归属（标题匹配；IPO 不参与主题并簇，返回 undefined）。 */
export function themeOfItem(item: Pick<ReportItem, "title_cn" | "title_orig"> & { tab?: string }): string | undefined {
  if (item.tab === "ipo") return undefined;
  const title = item.title_cn || item.title_orig || "";
  if (!title) return undefined;
  for (const [id, re] of THEME_RULES) if (re.test(title)) return id;
  return undefined;
}

function orderedTabs(sections: Record<string, ReportItem[] | undefined>): string[] {
  const keys = Object.keys(sections ?? {});
  const head = TAB_ORDER.filter((k) => keys.includes(k));
  const tail = keys.filter((k) => !(TAB_ORDER as readonly string[]).includes(k));
  return [...head, ...tail];
}

function focusCount(it: ReportItem): number {
  return (it.focus_hits ?? []).filter((h) => h?.level === "M3" || h?.level === "M2").length;
}

function compareRep(a: ClusterMember, b: ClusterMember): number {
  if (b.importance !== a.importance) return b.importance - a.importance;
  const sa = (a.summary ?? "").trim().length;
  const sb = (b.summary ?? "").trim().length;
  if (sb !== sa) return sb - sa;
  const fa = focusCount(a);
  const fb = focusCount(b);
  if (fb !== fa) return fb - fa;
  const ra = relevanceScoreOf(a);
  const rb = relevanceScoreOf(b);
  if (rb !== ra) return rb - ra;
  return a.order - b.order;
}

/** 对终稿 sections 全量聚类；返回按簇分排序的簇表（簇数 < 4 时返回实际簇数）。 */
export function clusterSections(report: Pick<DailyReport, "sections">): ReportCluster[] {
  const sections = (report.sections ?? {}) as unknown as Record<string, ReportItem[] | undefined>;
  const items: ClusterMember[] = [];
  for (const tab of orderedTabs(sections)) {
    for (const it of sections[tab] ?? []) {
      if (!it) continue;
      items.push({ ...it, tab, order: items.length });
    }
  }
  const n = items.length;
  if (n === 0) return [];

  const themes = items.map((it) => themeOfItem(it));
  const fps = items.map((it) => eventFingerprint(it.title_cn || it.title_orig || ""));
  const parent = items.map((_, i) => i);
  const find = (x: number): number => (parent[x] === x ? x : (parent[x] = find(parent[x])));
  const union = (a: number, b: number): void => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent[rb] = ra;
  };
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      if ((themes[i] && themes[i] === themes[j]) || isSameTopic(fps[i], fps[j], items[i].title_cn, items[j].title_cn)) {
        union(i, j);
      }
    }
  }

  const groups = new Map<number, ClusterMember[]>();
  for (let i = 0; i < n; i++) {
    const r = find(i);
    const list = groups.get(r);
    if (list) list.push(items[i]);
    else groups.set(r, [items[i]]);
  }

  const clusters = [...groups.values()].map((members) => {
    const sorted = [...members].sort(compareRep);
    const rep = sorted[0];
    const maxImp = Math.max(...members.map((m) => m.importance ?? 0));
    const urls = [...new Set(members.map((m) => m.url).filter((u): u is string => !!u && !!u.trim()))];
    const tabs = [...new Set(members.map((m) => m.tab))];
    const theme = members.map((m) => themes[m.order]).find(Boolean);
    const order = Math.min(...members.map((m) => m.order));
    return {
      ...(theme ? { theme } : {}),
      members,
      rep,
      urls,
      tabs,
      count: members.length,
      maxImp,
      score: members.length * maxImp,
      order,
    };
  });
  clusters.sort((a, b) => b.score - a.score || b.count - a.count || a.order - b.order);
  return clusters.map(({ order: _order, ...c }, i) => ({ id: `c${i + 1}`, ...c }));
}

/** 按 URL 找所属簇 id（不在任何簇返回 undefined）。 */
export function clusterIdOfUrl(clusters: readonly ReportCluster[], url: string | undefined): string | undefined {
  if (!url) return undefined;
  for (const c of clusters) if (c.urls.includes(url)) return c.id;
  return undefined;
}
