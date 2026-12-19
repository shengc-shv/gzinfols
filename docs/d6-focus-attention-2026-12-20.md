# D6 重点专题提级管理层关注：实现与回检（2026-12-20）

- 触发：用户反馈「19 号和 18 号都有命中的重点经营专题内容，但没有被口播；后续年度重点、季度重点关键词命中的要提级到管理层关注板块，也需要被口播」
- 对象：`history/2026-12-18/2026-12-18.json`、`history/2026-12-19/2026-12-19.json`（真实产物）+ `fixtures/judge-replay/2026-12-{16,17,18,19}.json`
- 回检命令：`npm run judge:focus-replay`（确定性合并，零 LLM、零写盘）；单测 `tests/focus-attention.test.ts`、`tests/decision-briefing.test.ts`、`tests/decision-view.test.ts`
- 口径卡：`docs/judge-criteria-change-log.md` §8 C19 / C20

## 1. 问题确认（改前）

| 日期 | 命中的年度/季度重点（`focus_hits`） | 该条是否在旧 `report.attention` | 旧页面「管理层关注」 | 旧口播① |
|---|---|---|---|---|
| 2026-12-18 | 小微普惠（annual / S / M3）｜「央行普惠金融“年终总结”来了，细节数据披露，人均持卡量7.3张继续增长，银行继续淘汰ATM」 | **否**（`attention` 仅 1 条跨境客群） | 只渲染第 1 条：「跨境客群服务竞争格局与安全舆情风险同步变化」 | 只念第 1 条（跨境客群）；命中条在「第三件重点变化」按 ATM/信用卡角度被讲，未按重点专题进入管理层关注 |
| 2026-12-19 | 小微普惠（annual / S / M3）｜「广东省支持小微企业融资协调工作机制专题培训在广州举办」 | **否**（`attention` 2 条：消保投诉、投顾领罚） | 只渲染第 1 条：「年末投诉高发期叠加消保新规与黑灰产治理…」 | 只念第 1 条（消保投诉）；命中条仅在「商机线索」第二条顺带出现 |

- 根因有两条：① 管理关注候选池只取 `must_read / insights / risk`，重点命中条目未进候选、也无规则保证；② 页面与口播都硬编码只取 `attention[0]`，LLM 产出第 2/3 条（12-19 实际有 2 条）全部被丢弃，更不可能覆盖多条命中。

## 2. 用户拍板口径

| 口径点 | 拍板结果 |
|---|---|
| 命中口径 | **仅年度/季度重点 + S 级 + M3 标题关键词精准命中**（`focus_hits` 中 `layer ∈ {annual, quarterly}`、`grade === "S"`、`level === "M3"`）；`temporary`、非 S、M2 不提级（M1 本就不入 `focus_hits`） |
| 展示与口播 | **多条并列展示并播报**：管理层关注支持最多 3 条，提级条置顶、原 LLM 管理关注顺延；页面全部渲染（主卡 + 后续条目），口播逐条念（一是/二是…） |
| 生成方式 | **LLM 优先 + 规则兜底**：命中条目进管理关注候选池（排最前）并由 prompt 要求优先覆盖；LLM 未覆盖或异常时由确定性规则条补位置顶 |

## 3. 实现

### 3.1 命中目标与排序（`lib/services/assemble/focus-attention.ts`）

- `isPromotableHit`：`(layer === "annual" || layer === "quarterly") && grade === "S" && level === "M3"`。
- `focusPromotionTargets(report, max = 3)`：扫描 `sections`（仅取有 `url` 且有标题的条目），同一命中条目聚合多个命中；领域取 `primary_domain + related_domains` 过滤合法 id（缺省时退回 `report.focus.items` 该重点的领域，仍须合法，否则不提级）。
- 排序：**年度优先于季度 → grade（S>A>B）→ importance 降序 → 原板块序 → URL 稳定**；每日最多 3 条（与 `MAX_ATTENTION` 一致）。
- 规则兜底条 `fallbackAttentionFor`（零 LLM、可回溯、无命令式）：
  - `topic`：`重点专题·{重点名}：{标题 ≤28 字按标点收口}`
  - `rationale`：`{hit.reason}；条目事实：{summary ≤80 字}`
  - `significance`：`该条属于{年度/季度}经营重点「{重点名}」的精准命中（{hit.reason}），对{领域简称}方向的经营信号值得进一步关注，建议结合重点方向留意后续变化。`
  - `domains`：条目合法领域；`source_urls`：`[item.url]`；`supporting_facts`：`[summary]`；`confidence: "high"`；`promoted_focus: [重点名]`；`id: att-focus-N`。

### 3.2 候选池 / prompt / 校验（`lib/services/assemble/attention.ts`）

- `collectAttentionCandidates(report, { focusAttention })`：
  - 重点提级目标作为 `kind: "focus"` 候选排最前（`c1..`），带 `focus: hits`（重点名/层级/等级/命中理由）；同 URL 的必读/商机/风险候选不再重复给；候选上限 14 → 16。
  - 候选行格式：`[c1] (重点专题命中) 标题｜事实：…｜领域：…｜重点：小微普惠(年度/S级/M3：{reason})｜来源：url`。
- prompt 新增第 10 条：必须为每个「重点专题命中」候选输出管理关注（可与其他候选合并，须引用对应 `[cN]`），topic/significance 点明重点方向与经营含义不得漏项；其表述不受第 4 条限制，但仍要回答「管理层该了解什么」。
- `parseAttention` 确定性校验全部保留（来源 ∈ 候选、领域由来源支撑、事实可核、无命令式、主题去重、上限 3）；**唯一豁免**：引用了 `kind=focus` 候选的条目不再触发「必读/商机/风险复述」剔除（提级本身要求该条出现）。
- `buildAttention(report, { llm, log, focusAttention })`：LLM 优先 → `mergeFocusAttention` 合并；LLM 无端口/异常/返回空时，有提级目标则规则条兜底（不再因 LLM 故障丢失命中重点）。

### 3.3 合并（`mergeFocusAttention`）

1. LLM 条目 `source_urls` 命中目标 URL → 视为已覆盖，给该 LLM 条附加 `promoted_focus`（重点名）并置顶；
2. 未被覆盖的目标 → 规则兜底条补位（置顶段按目标优先级）；
3. 其余 LLM 管理关注按原顺序顺延；
4. 截断到 3 条；同日重跑确定性一致。

### 3.4 页面与口播多条并列

- **渲染** `lib/services/render/decision-view.ts`：`renderDecisionView(..., opts.attentionMulti)`；第 1 条仍用 `.dv-attn-top` 主卡，后续条目渲染 `<ol class="dv-attn-more"><li class="dv-attn-item">`（h3 + 管理意义 + 领域 chips + 关注依据 + 来源）；带 `promoted_focus` 的条目显示 chip「重点专题命中 · {重点名}」（`.dv-chip-focus`）。
- **口播** `lib/services/voice/decision-briefing.ts`：`assembleDecisionBriefingScript(report, { attentionMulti })`；单条保持原格式「管理层关注方面，{topic}。{significance}。」；多条改为「管理层关注方面，一是{topic}。{sig}；二是{topic}。{sig}。」（最多 3 条，`parts.management_attention` 用「；」拼接）。
- **透传**：`lib/pipeline/index.ts` 将 `ctx.config.focusAttention !== false` 传给 `buildAttention`、`assembleDecisionBriefingScript`、`renderHtml`；`scripts/takeaway.ts` / `scripts/tts-decision.ts` 经 `renderInjectionFromEnv()` 的 `attentionMulti` 同步（`FOCUS_ATTENTION=off` 时回退单条）。
- **契约**：`ReportAttention.promoted_focus?: string[]`、`RenderInjection.attentionMulti?: boolean`、`PipelineConfig.focusAttention?: boolean`。

## 4. 开关与回退

| 开关 | 默认 | 开（默认/未设/非法值） | 回退（`off` / `0` / `false`） |
|---|---|---|---|
| `FOCUS_ATTENTION` | **开** | 重点命中进候选 + prompt 要求；未覆盖规则补位；提级置顶、原关注顺延；页面/口播多条并列（≤3 条） | 不塞 `focus` 候选、不补位；页面/口播只取第 1 条（旧行为） |

- `ATTENTION_ENGINE=0` 仍整块关管理关注（在该开关之上，优先回退）。
- 配置唯一读取点：`lib/orchestrator/index.ts::defaultConfig()`；`renderInjectionFromEnv()` 透传 `attentionMulti`。

## 5. 前后实例（`npm run judge:focus-replay`）

| 日期 | 提级命中目标 | 原 `attention` | 合并后 `attention`（置顶→顺延） | 页面 DOM | 口播 |
|---|---|---|---|---|---|
| 2026-12-18 | 小微普惠（年度/S/M3） | 1 条 / **未覆盖命中**（首条：跨境客群…） | **2 条**：①`重点专题·小微普惠：央行普惠金融“年终总结”来了，细节数据披露…`〔提级·规则〕 → ②跨境客群服务竞争格局与安全舆情风险同步变化〔原关注顺延〕 | 主卡 1 + 后续 1；提级标 1 | 前：`管理层关注方面，跨境客群服务竞争格局与安全舆情风险同步变化。…`<br>后：`管理层关注方面，一是重点专题·小微普惠：央行普惠金融“年终总结”来了，细节数据披露…。该条属于年度经营重点「小微普惠」的精准命中（标题命中关键词「普惠金融、普惠金融」，领域匹配（customer_growth））；二是跨…` |
| 2026-12-19 | 小微普惠（年度/S/M3） | 2 条 / **未覆盖命中**（首条：年末投诉高发期…） | **3 条**：①`重点专题·小微普惠：广东省支持小微企业融资协调工作机制专题培训在广州举办`〔提级·规则〕 → ②年末投诉高发期叠加消保新规与黑灰产治理…〔原关注顺延〕 → ③投顾机构集中领罚，合作机构资质与展业边界面临重估〔原关注顺延〕 | 主卡 1 + 后续 2；提级标 1 | 前：`管理层关注方面，年末投诉高发期叠加消保新规与黑灰产治理，投诉受理与考核口径面临调整。…`<br>后：`管理层关注方面，一是重点专题·小微普惠：广东省支持小微企业融资协调工作机制专题培训在广州举办。该条属于年度经营重点「小微普惠」的精准命中（标题命中核心词「小微企业、小微」，领域匹配（customer_growth））；二…` |

- 回检汇总：**命中年度/季度 S 级 M3 天数 2/2；提级进入管理层关注 2/2；口播多条覆盖命中 2/2**。
- 规则兜底条 `promoted_focus: ["小微普惠"]`、`source_urls` = 命中条目 URL、`domains` 全部合法、无命令式措辞；两日提级均置顶且原 LLM 管理关注 0 条丢失（18 原 1 条保留为第 2；19 原 2 条保留为第 2/3）。

## 6. LLM 优先路径（单测锁定）

- 命中条目进候选池后，fake LLM 引用 `c1`（focus 候选）输出条目：`parseAttention` 保留（复述豁免），`mergeFocusAttention` 不重复补位、LLM 条置顶并标 `promoted_focus`；`topic` 与命中标题一致时也保留。
- 同为该回复但 `focusAttention:false`（普通必读候选）：仍按旧口径判复述剔除（豁免仅限引用 focus 候选）。
- LLM 返回 `[]`、抛错、无 LLM 端口：有命中目标时规则条兜底；无命中目标时保持原行为（空数组 / 异常不冒错）。

## 7. 测试与门禁

- 新增 `tests/focus-attention.test.ts`（8 例）：命中口径、18/19 真实产物、排序与过滤、候选/prompt + LLM 未覆盖兜底、LLM 覆盖 + 复述豁免、多条合并与上限 3、LLM 异常/无 LLM 兜底、`focusAttention=false` 回退。
- 更新：`tests/attention.test.ts`（既有用例全部兼容）、`tests/decision-briefing.test.ts`（多条口播 + `attentionMulti:false`）、`tests/decision-view.test.ts`（主卡 + 后续条目 + 提级标 + 回退单条）、`tests/judge-defaults.test.ts`（`FOCUS_ATTENTION` 默认开与回退）、`tests/takeaway-script.test.ts`（脚本透传 `attentionMulti`）。
- 全量 `npm test`：**1314 例，1299 过 / 15 失败**（15 个失败与既有基线完全一致：13 条 architecture-gate 元测试 + `pipeline.e2e` + topic 时间线）；`npx tsc --noEmit`、`npm run architecture:check` 通过。

## 8. 已知边界与后续

- 规则兜底条为保证「必出」的模板化研判，深度低于 LLM 条；正常运行由 LLM 优先覆盖（prompt 第 10 条 + 候选置顶 + 复述豁免），规则条仅作保底。若真实 LLM 稳定覆盖，可观测 `管理关注｜重点专题提级 N 条（命中 M 条）` 日志中的覆盖情况，再评估是否收紧兜底文案。
- `history/2026-12-18/19` 为回放对象，不回写历史产物（历史日报不重算口径）；下一次真实 run 起生效。
- tech 源仍全部停用（D5 遗留），本次未改动。
