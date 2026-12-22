/**
 * 推送导读专用去重判据（2026-12-22 sc：罚单在「最该留意」和「焦点」重复、LPR 在「焦点」和
 * 「值得一扫」重复）。
 *
 * 定位：**只用于企微推送导读的轻量去重**，不碰全局判重/聚类口径。
 *  - 全局 `isSameTopic` 能判罚单这类（共享主体锚 + Jaccard/Dice）；
 *  - 但 LPR 这类「措辞差异大、只共享一个专名锚」的漏判（实测 12-22：焦点「LPR连续19个月不变」
 *    vs 扫一扫「LPR年内未调整！宽货币延续」→ 全局判 false）。
 * 因此这里加一层「强主题锚」兜底：共享任一高特异专名锚（LPR / IPO / 降准…）即判同。
 *
 * ⛔ 不改全局阈值——那会影响判重、聚类、库存全链路（历史标定 0.55/0.8 不可动）。
 */
import { eventFingerprint, subjectAnchors } from "./dedup-similar";
import { isSameTopic } from "./same-topic";

/** 泛词锚：出现太广，单靠它判同会误并。 */
const WEAK_TOPIC_ANCHORS = new Set([
  "利率", "罚", "处罚", "违规", "整改", "通报", "不良", "逾期", "违约", "爆雷",
  "客群", "获客", "新客", "开户", "代发", "上市", "注册", "过会", "敲钟",
  "基金", "保险", "黄金", "养老", "存款", "理财", "债基", "信托", "资管",
]);

/** 强主题锚：排除泛词与数字锚后的高特异业务主题词。 */
export function strongTopicAnchors(title: string): Set<string> {
  return new Set(subjectAnchors([...eventFingerprint(title)]).filter((a) => !WEAK_TOPIC_ANCHORS.has(a)));
}

/** 导读同题判定：全局同主题 OR 共享任一强主题锚。 */
export function isSameDigestTopic(a: string, b: string): boolean {
  if (!a || !b) return false;
  if (isSameTopic(eventFingerprint(a), eventFingerprint(b), a, b)) return true;
  const A = strongTopicAnchors(a);
  if (A.size === 0) return false;
  const B = strongTopicAnchors(b);
  for (const x of A) if (B.has(x)) return true;
  return false;
}
