/**
 * D5 洞察-来源一致性：**纯启发式判定**（零 LLM、零副作用）—— 2026-12-20 从
 * `assemble/insight-consistency.ts` 下沉到 classify（层 0）。
 *
 * 为什么下沉：`enrich/executive-summary.ts`（层 2）生成洞察时就要逐条打 `watch` 标，
 * 而原模块住在 `assemble`（层 4）→ 低层反向依赖高层，CI 架构门禁（Linux 正斜杠路径）
 * 直接拦截。检查本身是「文案极性/量级」分类规则，归属 classify 才是正确层级；
 * `assemble/insight-consistency.ts` 保留同名 re-export，旧引用与单测无需改路径。
 *
 * 依据：`docs/plan-2026-12-19-judge-layer-remediation.md` §D5；口径卡 C9。
 * 实测样例（12-18 冠军洞察）：
 *  - 洞察 topic「银行板块集体回调」impact「…资产配置沟通需求上升，权益类产品的波动解释压力增加」；
 *  - 来源摘要「银行板块集体回调、34家银行股下跌，属市场状态变化，对零售客户资产配置沟通影响有限」。
 *  → 来源称「影响有限」，洞察却放大为「需求上升/压力增加」：量级/归因冲突。
 */

export interface ContradictionInsight {
  topic?: string;
  impact?: string;
}

export interface ContradictionSource {
  title?: string;
  summary?: string;
}

export interface InsightContradiction {
  contradicted: boolean;
  reasons: string[];
}

/** 弱化/淡化表述（来源称影响有限或无影响）。 */
const WEAK_RE = /影响有限|影响不大|无实质影响|无影响|冲击有限|扰动有限/;
/** 强量级词（来源本身具备显著量级）。 */
const STRONG_RE = /集体|全面|大幅|显著|普遍|密集|超\s*\d+|\d+\s*家|重仓|暴跌|大跌/;
/** 升级/承压表述（洞察把影响放大为上升、压力、风险等）。 */
const ESCALATE_RE = /上升|增加|提高|扩大|加剧|压力|敏感|需求|关注度|风险|承压|冲击/;

/**
 * 检查单条洞察与其来源是否「极性/量级矛盾」。
 *
 * 规则（确定性、可解释）：
 *  1. 洞察称「影响有限/无影响」但来源量级强（集体/全面/大幅/34家/超X…）→ 量级冲突；
 *  2. 来源称「影响有限/无影响」但洞察称「上升/增加/扩大/压力/风险…」→ 量级/归因冲突。
 * 无来源或无摘要 → 无从核对，不判矛盾（宁漏勿误）。
 */
export function checkInsightContradiction(
  insight: ContradictionInsight,
  sources: ContradictionSource[],
): InsightContradiction {
  const reasons: string[] = [];
  const srcText = (sources ?? [])
    .map((s) => `${s?.title ?? ""} ${s?.summary ?? ""}`.trim())
    .filter(Boolean)
    .join(" ");
  if (!srcText) return { contradicted: false, reasons };
  const insightText = `${insight.topic ?? ""} ${insight.impact ?? ""}`;

  if (WEAK_RE.test(insight.impact ?? "")) {
    const strong = srcText.match(STRONG_RE);
    if (strong) {
      reasons.push(`洞察称影响有限，但来源量级强（命中「${strong[0]}」）`);
    }
  }
  if (WEAK_RE.test(srcText)) {
    const esc = insightText.match(ESCALATE_RE);
    if (esc) {
      reasons.push(`来源称影响有限，洞察却表述为「${esc[0]}」`);
    }
  }
  return { contradicted: reasons.length > 0, reasons };
}
