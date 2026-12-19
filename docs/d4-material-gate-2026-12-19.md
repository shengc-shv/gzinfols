# D4 素材门禁：确定性回检（12-16～12-19 金标夹具）

- 日期：2026-12-19
- 依据：`docs/plan-2026-12-19-judge-layer-remediation.md` §D4；口径卡 `docs/judge-criteria-change-log.md` §7 C15 / C17 / C18
- 输入：`fixtures/judge-replay/2026-12-{16,17,18,19}.json` 的 `sections`（终稿 135 条）与 `champion.stock_news`（30 条）
- 方法：`npm run judge:d4d5`（确定性回放，零 LLM）按真实装配顺序执行 `lang-gate` R13/R14/R15 + `degrade()`（拍板 D=②）、`stock_news` 噪音过滤、`cross-day-gate`（默认 `mark`），再用 `scripts/lib/judge-audit-lib.ts::auditFixtures` 重算 K8
- 说明：回放与 `tests/d4d5-replay.test.ts` 共用同一结果；冠军基线（`npm run judge:audit -- --target champion`）不变（夹具无 `summaryCleared` 留痕）

## 1. 开关与接线

| 开关（env） | 默认 | 行为 | 回退 |
|---|---|---|---|
| `MATERIAL_GATE` | 开（未设/非法值 → true） | `validator.ts` R13 升 block（仅无 CJK 且拉丁词 ≥4）、新增 R14 标题合法性 / R15 摘要截断为 block；`degrade()` R13/R14 丢条、R15 保留标题+清空摘要（置 `summaryCleared=true`）；`side-stock-news.ts` 过滤英文源黑名单/附股/非中文稿；PASS2 提示词补「摘要不得截断/留空」 | `MATERIAL_GATE=off|0|false`：R13 回 warn、R14/R15 不产出、stock_news 回旧过滤（`degrade` 不清摘要） |
| `CROSS_DAY_ACTION` | `mark`（未设/非法值 → mark） | `applyCrossDayGate`：非 IPO 条目 URL 或归一化标题（≥8 字）命中近 3 日 `history/<d>/<d>.json` sections → 保留并强制 `delta.state="followup"`（续报标）；IPO 恒 mark 不删（D5 联动） | `CROSS_DAY_ACTION=off` 不处理；`=drop` 删除非 IPO 跨日重复并清掉指向它的 `must_read` 引用 |

- 新增：`lib/services/enrich/lang-gate.ts`（判定纯函数）、`lib/services/enrich/cross-day-gate.ts`（跨日门禁纯函数）、`lib/adapters/persistence.ts::loadRecentReportSections`（读近 N 日 history sections）、`scripts/d4d5-replay.ts`。
- 接线：`lib/services/enrich/pipeline.ts::generateDaily/degrade`（`materialGate` 透传）、`lib/services/enrich/index.ts`、`lib/services/enrich/pass2.ts`（`isAllowedTag` 放行 `状态:`）、`lib/services/enrich/validator.ts`、`lib/services/enrich/prompts.ts`、`lib/pipeline/side-outputs/side-stock-news.ts`、`lib/pipeline/index.ts` ⑦.7b、`lib/services/render/report-item.ts`（续报徽章读 `delta`）、`lib/contracts/report.ts`（`ReportItem.delta`、`summaryCleared`）、`lib/contracts/pipeline.ts`、`lib/orchestrator/index.ts`。

## 2. 四期回检总表

| 日期 | sections 前→后 | R13/R14 丢条 | R15 清摘要 | stock_news 噪音/总数 前→后 | 非 IPO 续报标 | IPO 续报标 | K8 sections（后） | K8 stock（后） |
|---|---|---|---|---|---|---|---|---|
| 2026-12-16 | 29 → 28 | 1（英文稿） | 0 | 0/6 → 0/6 | 0 | 0 | 0 | 0/6 |
| 2026-12-17 | 33 → 33 | 0 | 1（道元工业） | 1/7 → 0/6 | 3 | 8 | 0 | 0/6 |
| 2026-12-18 | 34 → 34 | 0 | 1（道元工业） | 4/9 → 0/5 | 0 | 11 | 0 | 0/5 |
| 2026-12-19 | 39 → 38 | 1（标题「每」） | 1（道元工业） | 2/8 → 0/6 | 0 | 12 | 0 | 0/6 |
| **合计** | **135 → 133** | **2** | **3** | **7/30 → 0/23** | **3** | **31** | **0** | **0/23** |

四期逐板块条数（前 → 后）：

| 日期 | 本地/业务/政策/科技/IPO（前） | 本地/业务/政策/科技/IPO（后） |
|---|---|---|
| 2026-12-16 | 0/8/12/0/9（29） | 0/7/12/0/9（28） |
| 2026-12-17 | 1/8/11/0/13（33） | 1/8/11/0/13（33） |
| 2026-12-18 | 3/8/12/0/11（34） | 3/8/12/0/11（34） |
| 2026-12-19 | 3/8/12/0/16（39） | 3/8/11/0/16（38） |

## 3. 被拦 / 被处置清单（误杀逐条人工审）

### 3.1 sections（R13/R14 丢条 2 条、R15 清摘要 3 条）

| 日期 | 板块 | 动作 | 条目 | 人工审结论 |
|---|---|---|---|---|
| 12-16 | biz_insight | R13 丢条 | 「Where Are They Now? SpaceX And Anthropic Up As 2026 Winds Down, But Other IPO Newcomers Posted Mixed Results」（Crunchbase 英文稿，全英文无中文） | 非误杀：英文原稿，中文读者不可读 |
| 12-19 | policy_market | R14 丢条 | 「每」（1 字标题 + 空摘要） | 非误杀：标题残缺、无正文摘要 |
| 12-17 | ipo | R15 清摘要 | 「深圳市道元工业股份有限公司 (辅导验收) [深圳证监局]」摘要尾「报告: 辅导工作完成报告 \| 披露: 2026-12-」 | 非误杀：截断尾（信息披露日期截断） |
| 12-18 | ipo | R15 清摘要 | 同上（同一企业摘要每日截断） | 非误杀：同上 |
| 12-19 | ipo | R15 清摘要 | 同上 | 非误杀：同上 |

- 误杀：**0**。三张清单全部为真实残缺/外文，未命中任何正常中文稿（中英混排「SpaceX IPO 追踪：估值创新高」等由 `isNonChinese` 显式放行，见 `tests/lang-gate.test.ts`）。

### 3.2 stock_news 噪音（7/30）

| 日期 | 序号 | 原因 | 来源 / 标题 | 人工审结论 |
|---|---|---|---|---|
| 12-17 | #7 | 英文源黑名单 | Investing.com News — MillerKnoll Q2 FY27 slides: guidance cut sends stock tumbling 18% | 非误杀：英文转译源美股个股稿 |
| 12-18 | #2 | A股题材附股 | 东方财富 — 豆包世界模型“接棒”Astra！物理AI站上风口(附股) | 非误杀：题材清单「附股」稿 |
| 12-18 | #7 | 英文源黑名单 | Investing.com News — BoE rate pause, ECB hike open door to possible policy divergence from Fed | 非误杀 |
| 12-18 | #8 | 英文源黑名单 | Investing.com News — Micron FQ1 2027 slides: record $63.6B revenue, AI demand drives outlook | 非误杀 |
| 12-18 | #9 | 英文源黑名单 | Investing.com News — Generation Income Properties receives Nasdaq notice on minimum market value | 非误杀 |
| 12-19 | #7 | 英文源黑名单 | CNBC Investing — Anthropic is set to join the Nasdaq-100. The shares should be in demand | 非误杀 |
| 12-19 | #8 | 英文源黑名单 | Investing.com News — Playboy completes Miami Beach hotel acquisition and amends credit agreement | 非误杀 |

- 误杀：**0**（其余 23 条中文股市稿全部保留；A 股正常稿不在黑名单/附股/非中文口径内）。

### 3.3 跨日重复（非 IPO 3 条，`mark`）

| 日期 | 板块 | 条目 | 命中历史 | 人工审结论 |
|---|---|---|---|---|
| 12-17 | policy_market | 「全域市级统一法人改革再落地 贵州农信系统“1+9”两级架构成型」`https://www.stcn.com/article/detail/4382698.html` | 12-16 biz_insight（URL） | 非误杀：12-16 旧稿跨日再入（原样同 URL） |
| 12-17 | policy_market | 「发债重启释放政策暖意 多家房企化债取得新进展」`https://www.stcn.com/article/detail/4382680.html` | 12-16 policy_market（URL） | 非误杀：同上 |
| 12-17 | policy_market | 「习近平将同美国总统特朗普举行会晤」`https://finance.eastmoney.com/a/202612163956213920.html` | 12-16 policy_market（URL） | 非误杀：同上 |

- 12-16 无历史不标；12-18/12-19 非 IPO 0 条；IPO 每日重复 8/11/12 条只标续报不删（7 天滚动窗口正常形态）。
- 误杀：**0**；`mark` 不删条，仅加 `delta.state="followup"`，卡片/口播按既有增量徽章展示。

## 4. K8 回检对照与 `summaryCleared` 口径（C17）

| 对象 | K8 sections 残缺 | K8 stock_news 噪音 |
|---|---|---|
| D0 冠军基线（`judge:audit --target champion`） | 6 条 / 4 天（12-16 英文 1；12-17 截断 1；12-18 截断 1；12-19 标题「每」1 + 空摘要 1 + 截断 1） | 7/30（4 天） |
| D4 后（`judge:d4d5`） | **0 条** | **0/23** |

- 拍板 D=②：截断摘要条目保留标题、清空摘要。若 K8 不区分「按 D4 清空」与「原始空摘要」，3 条道元工业会被继续记 `empty-summary`（6→3）。因此 `degrade()` 清空时置 `ReportItem.summaryCleared=true` 留痕，`scripts/lib/judge-audit-lib.ts` K8 跳过带留痕条目；冠军夹具无留痕，基线 6 条不变；`validator.ts` R15 对带留痕条目不重复记（degrade 后复验幂等）。
- 单测：`tests/lang-gate.test.ts`（R13/R14/R15、混排/繁体不误伤、degrade 拍板 D=② + `summaryCleared` + 幂等）、`tests/stock-news-relevance.test.ts`（英文源/非中文/附股 + `materialGate:false` 回退）、`tests/cross-day-gate.test.ts`（mark/drop/off、IPO 恒 mark、lazy 不 mutate）、`tests/judge-defaults.test.ts`（开关默认值与独立回退）、`tests/d4d5-replay.test.ts`（四期回放总表与清单锁定）、`tests/validator.test.ts`（R13 升 block/R14/R15 与关闭回退、R4 用例措辞避开 R15）。

## 5. 回退与验证

- 一键回退：`MATERIAL_GATE=off`（R13 回 warn、R14/R15/MATERIAL gate stock_news 回旧行为）；`CROSS_DAY_ACTION=off`（不标不删）；或 `CROSS_DAY_ACTION=drop` 切删除（默认仍 `mark` 先观察 1 周）。
- KPI 未达/回退判定：`judge:d4d5` 的 K8 sections 或 stock_news 若回升 → 先置 `MATERIAL_GATE=0`；非 IPO 续报误伤 → `CROSS_DAY_ACTION=off`；均无需回滚代码。
- 验证命令：
  - `npm run judge:d4d5`（四期回放，输出本文件 §2~§4 同源清单）
  - `npm run judge:audit -- --target champion --no-write`（确认 D0 基线仍为 K8 6 条 / stock 7/30）
  - `node --import tsx --test tests/lang-gate.test.ts tests/cross-day-gate.test.ts tests/stock-news-relevance.test.ts tests/validator.test.ts tests/judge-defaults.test.ts tests/d4d5-replay.test.ts`
  - 全量 `npm test`：1303 例，1288 过 / 15 失败（13 条 architecture-gate 元测试 + `pipeline.e2e` + topic 时间线既有失败，与 D4 前基线一致）；`npx tsc --noEmit` 通过；`npm run architecture:check` 通过。

## 6. 残留与后续

- **tech 空 4/4**（`sections.tech = 0`）属 D5 范围，见 `docs/d5-tail-2026-12-19.md`；根因是 14 个 tech 源全部 `enabled:false`（源里没有），与 D4 门禁无关。
- **IPO 同企业跨日重复**（道元工业 12-17/18/19）：D4 只清摘要（拍板 D=②）+ 续报标；未做企业级跨日去重（滚动 7 天窗口内保留跟踪）。
- **stock_news 黑名单**：当前覆盖 Investing.com / CNBC / Playboy；如后续出现其他英文转译源，按 `STOCK_SOURCE` 词表补规则（仅改 `lang-gate.ts` 常量，口径卡同步）。
- **跨日重复切 drop**：`CROSS_DAY_ACTION=drop` 已实现并单测；观察 1 周误伤 = 0 后再考虑切默认 drop（届时需更新口径卡）。
