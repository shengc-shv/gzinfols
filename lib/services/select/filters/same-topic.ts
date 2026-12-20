/**
 * 同主题判定（单一真源，2026-12-19 整改 D2 自 exec-pool.ts 抽出；2026-12-20 下沉 select 层）。
 *
 * 2026-12-20：从 `enrich/same-topic.ts` 下沉到 `select/filters`（层 1 口径层）——
 * 商机库存（`select/insight-stock.ts`，层 1）需要与 exec 池/聚类同一套「同事件」判定，
 * 低层不能反向依赖 enrich（层 2）。原路径 `enrich/same-topic.ts` 保留 re-export，调用方零改动。
 *
 * 判据（历史标定，不改）：
 *  - 共享 ≥1 个主体锚（`sharedSubjectAnchors`：排除数字锚与泛词）；
 *  - 锚集合 Jaccard ≥ 0.8；或措辞差异兜底：标题 Dice ≥ 0.55。
 *
 * 调用方：exec 池同质裁剪（`pruneHomogeneousTopics`）、终稿聚类（`services/assemble/cluster.ts`）
 * 与商机库存遗珠去重（`select/insight-stock.ts`）—— 必须同一口径，禁止各写一份。
 */
import { jaccard, sharedSubjectAnchors, titleSimilarityDice } from "./dedup-similar";

/** 锚集合 Jaccard 阈值（10-05 exec 池 30 条实测标定，取 0.8 留余量）。 */
export const TOPIC_MERGE_JACCARD = 0.8;

/** 措辞差异兜底：标题 Dice 阈值（8 期 1145 条实测标定：多合并 1 对、零误并）。 */
export const TOPIC_MERGE_DICE = 0.55;

/** 同主题判定：共享 ≥1 个主体锚 + 锚集合 Jaccard ≥ 0.8（或标题 Dice ≥ 0.55）。 */
export function isSameTopic(a: Set<string>, b: Set<string>, ta?: string, tb?: string): boolean {
  if (a.size === 0 || b.size === 0) return false;
  if (sharedSubjectAnchors([...a], [...b]) < 1) return false;
  if (jaccard(a, b) >= TOPIC_MERGE_JACCARD) return true;
  // 2026-10-29 sc 授权（方案 C）：**措辞差异兜底**。
  //
  // 为什么需要：同一事件的不同信源常常「实体锚一致、数字锚不一致」，Jaccard 被判到 0.5 以下
  // 而合不上。实测 10-29 三条同题稿：
  //   「8000亿元新型政策性金融工具投放完成，资金到位节奏快于预期」= {政策性金融工具, #8000亿元}
  //   「8000亿新型政策性金融工具投放完成，基建有望加速跑」        = {政策性金融工具}（无数字锚）
  //   「2026年8000亿元新型政策性金融工具完成投放」               = {政策性金融工具, #2026年, #8000亿元}
  //   → 两两 Jaccard 0.33~0.67，全部漏并，在 exec 池里连占 3 个候选位。
  //
  // 判据：**已共享 ≥1 个主体锚**（同一主体在谈同一主题）∧ 标题 Dice ≥ 0.55。
  // ⚠️ 阈值 0.55 是 8 期 1145 条实测标定：多合并 1 对、**零误并**。
  // ⛔ **不可改成「只算主体锚的 Jaccard」**（试过）：实测多合并 38 条且全是误并
  //    —— 「主动ETF发行火速定档」⇋「多只宽基ETF放量拉升」⇋「AI软件爆发涨停」会被并成一簇，
  //    「保险业要精准对接」⇋「中国人寿」⇋「北京市副市长」同理。数字锚是唯一区分力，不能剔。
  if (ta && tb && titleSimilarityDice(ta, tb) >= TOPIC_MERGE_DICE) return true;
  return false;
}
