# 判断层整改计划：从「两条独立生成」到「同源簇驱动」

- **日期**：2026-12-19
- **依据**：`docs/exp-2026-12-16/17/18/19-challenger-vs-champion.md`、`docs/exp-4day-summary-2026-12-16-to-19.md`（4 期 135 条入选材料）
- **范围**：只改**判断层**（hero_line / core_judgment / priorities / must_read / insights / 其来源引用 / 素材门禁），PASS1/PASS2 分类与摘要、抓取、渲染骨架不动
- **代码基线**：`496c219`（含欧央行降档词表修复）

---

## 0. 一页结论

挑战者胜在 5 件事：**按簇分槽、导语/重点同源、洞察可回溯、能识别噪音与残缺、重点固定 4 条**；
冠军胜在 2 件事：**分类骨架（94.9%~97.1% 一致）、字段与链路完整（why 文案 / delta / maturity 均可发布）**。

代码复检后的结论：这些差距**不是 prompt 措辞问题，是结构性设计问题**：

1. 判断层的"合法材料边界"是 **2 日 exec 池**（`exec-pool.ts`），不是读者能看到的终稿 `sections` → 洞察 7/23 不可回溯、12-17 引用 12-16 旧稿；
2. 判断层**看不到簇、tab、importance**：exec 池按相关性分数截 40 条，喂 LLM 的只有 finance 12 + gz 12 + ipo 20，条目字段只有 title/summary/subcategory → 大簇（理财/财富/养老金）天然 0 槽；
3. `priorities` 候选**只从 `must_read` 前 5 条借**（`brief.ts:64`）→ 4/4 天 must_read ≡ priorities，必读没有独立筛选；
4. `hero_line`（exec LLM）与 `core_judgment + priorities`（brief LLM）是**两条独立调用、两套底稿、零交叉 lint** → 导语∩重点 4/4 天不一致（12-18 为 0/3）；`core_judgment` 为空时整块 brief 丢弃、页面回退成导语原文（12-17）；
5. 素材门禁只有"空话/违禁词/英文标题 warn"三档 → 英文稿、单字标题、截断摘要、跨日旧稿、tech 8 日空 tab、IPO 全 imp=2 均无拦截；
6. 判断层在 `applyDisplayCaps` **之前**执行 → 被展示限额砍掉的条目仍可能被引用（读者在 5 个 tab 里找不到）。

**目标形态（Judge Layer v2）**：`终稿 sections → 聚类（簇表）→ 按簇分配四重点槽 → 一次同源 LLM 生成 hero / core_judgment / priorities / must_read / insights → 确定性 lint（失败重试 1 次，再失败按簇兜底）`，**URL 白名单是硬边界**。

**交付节奏**：D0 基准 → D1 白名单 → D2 簇分槽 → D3 同源 + lint → D4 素材门禁 → D5 尾部治理；每一步独立开关、独立回检、可单独回滚，合计约 6.5 人日。回检统一走 `scripts/judge-audit.ts`（4 日金标夹具），能逐项复现挑战者效果。

---

## 1. 挑战者效果 ↔ 当前实现根因

| # | 挑战者效果（四日证据） | 当前代码位置 | 根因判断 | 交付 |
|---|---|---|---|---|
| G1 | **按簇分槽**：最大簇 0 槽 4/4 天；同簇重复占槽 3/4 天；priorities 13/13 来自政策市场 | `exec-pool.ts:217-466`（2 日池、按分数截 40 条）；`executive-summary.ts:474-476`（只喂 12+12+20 条，§字段只有 title/summary/subcategory/when）；`exec-guard.ts:361`（必读按宏观分排，不校验 tier） | 判断层从未拿到"簇规模 / tab / importance"信号；同组功能只有 `pruneHomogeneousTopics`（`exec-pool.ts:489`，同题只留 1 条），只做删减、不做分槽 | D2 |
| G2 | **必读独立**：冠军 must_read 与 priorities URL 集合 4/4 天完全相同 | `brief.ts:54-78`（`collectBriefCandidates` = `report.must_read.slice(0,5)`） | `priorities` 的候选源就是 `must_read`，没有第二条来源 | D2 |
| G3 | **导语/核心判断/重点同源**：冠军 hero∩priorities 4/4 天不一致（12-18 0/3）；12-17 `core_judgment` 空 → 页面回退为 hero 原文；12-15 `core_takeaway` 空 | `executive-summary.ts:175-194`（hero 由 exec 生成）；`brief.ts:80-186`（core+priorities 第二次 LLM）；`exec-guard.ts:547+`（hero 各类 audit 只 warn 不改写）；`brief.ts:136-148`（core 空 → 整块 undefined）；`pipeline/index.ts:326`（takeaway 依赖 brief） | 两条生成路径、两套事实底稿、无交叉 lint；失败路径是"整块静默回退"而不是"按簇兜底" | D3 |
| G4 | **可追溯**：洞察不可回溯 7/23 = 30.4%；12-17 priority#1 / must_read#2 / attention[0].source_urls[0] 指向 12-16 的 `cnfin 4509521` | `executive-summary.ts:307-337`（`resolveInsightSources` 在 finance+gz 池内匹配）、`:602-631`（显式 sources 走 `urlById`/`knownUrl`）；`exec-guard.ts:330-359`；`pipeline/index.ts:97`（side outputs）在 `:110`（display caps）之前；`display-cap.ts:131-136`（gz 4/源·10、biz 4/源·8、policy 4/源·12）；`validator.ts:141` R1 只管 PASS2 的 sections vs 输入池 | 判断层的合法性边界是"2 日池"，不是"终稿 sections"；展示限额在判断之后执行，cap 砍掉的条目仍可被引用；R1 不覆盖判断层 | D1 |
| G5 | **素材门禁**：英文/噪音 4/4 天（stock_news 7/30）；12-19 标题退化为"每"+摘要空；12-17 IPO 摘要截断"披露: 2026-12-"；12-17 3 条非 IPO 跨日旧稿复现；tech 12-12 起连续 8 日 0 条；IPO 4/4 天全 imp=2 无分层；12-18 洞察与其材料摘要"影响有限"自相矛盾 | `validator.ts:364` R13 英文仅 warn；`validator.ts` 无 title/summary 必填与截断规则；`side-stock-news.ts:85` 无语言/来源过滤；`full.ts:294` tech `alwaysShow:false`（空 tab 直接消失、无告警）；`exec-pool.ts:700-748` IPO 池无状态分层；`executive-summary.ts:387-396` 仅市场观点过滤 | 素材层只挡"违禁"不挡"残缺/外文/旧稿"；展示层对空板块没有强制空态与健康告警；IPO importance 没人赋权 | D4 / D5 |
| G6 | **稳定条数**：挑战者重点 4 条/期、必读 4 条/期、洞察 5~6 条/期；冠军 3/3/3/4 不定 | `brief.ts:26-27`（MIN 3 / MAX 5）、`:180-184`（凑不够 min 则整块不带 priorities） | 目标条数没定死，导致"抽到几条算几条" | D2 / D3 |

**顺带确认的两件事**：①12-19 欧央行回榜的修复（`496c219`）已进代码，但"必读基础 3 条按宏观分排、不校验 tier"（`exec-guard.ts:361-381`，方案 2）仍未做，并入 D1；②`hero_line` 的 5 项 audit（`exec-guard.ts:547+`）均只写日志，不触发重试或改写——D3 会把它升级为硬 lint。

---

## 2. 目标设计：Judge Layer v2

### 2.1 边界与输入

- **唯一材料源**：当日**终稿 sections**（含 tab、importance、summary、source、url）。2 日窗口仍保留为"候选补充池"，但任何进入判断层的引用必须 ∈ 终稿 sections URL 集；不在集内的，一律剥离/降级，不靠 LLM 自觉。
- **顺序调整**：把 `applyDisplayCaps` 拆为 `applySectionCaps`（gz/biz/policy 每源与板块限额）+ 保留在末尾的 `applyStockNewsCaps`，把 section 限额**前移到 `buildSideOutputs` 之前**，让判断层看到的集合 = 读者看到的集合。若前移风险大，备选方案是"cap 豁免判断层引用条目"，D1 先做影子对比再选。
- **不再让 exec LLM 生成 `hero_line`**：hero / core_judgment / priorities / must_read / insights 由**同一簇表、同一次调用**产出（D3）；exec 只保留 `risk` 与 `guangdong_ipo` 槽位及 `spoken_*` 口播。**注**：合并还是两次调用见 §6 待拍板①。

### 2.2 流水线五步

```
终稿 sections (N≈30~40)
   │
   ├─ G1 Gather      条目快照 {url, tab, title, summary, source, importance, tags, published_at}
   │
   ├─ G2 Cluster     聚类：复用 eventFingerprint + isSameTopic（锚共享 + Jaccard ≥ 0.8）
   │                 簇分 = 条数 × 最高 importance（同分按 content 完整度、focus_hits 排）
   │                 输出：簇表（id / 代表条目 url / 成员 urls / tabs / count / maxImp / score）
   │
   ├─ G3 Allocate    重点槽固定 4 个：每簇 ≤ 1 槽，按簇分取前 4 簇
   │                 必读槽 ≤ 4 条：宏观视角分（tier ∈ {must_read,insight}，排除 drop/context）
   │                 约束：priorities 与 must_read 不得同集合（重合 ≤ 2 条）
   │
   ├─ G4 Generate    一次 LLM（temperature 0.25）输出：
   │                 {core_judgment, hero_line, priorities[4], must_read[≤4], insights[≤6]}
   │                 全部以簇 ref / 条目 id 引用；不得直接吐 url
   │
   └─ G5 Lint        确定性 lint（见 2.3）→ 失败带问题清单重试 1 次
                     → 再失败：fallbackJudge(clusters) 确定性兜底（按簇分选 + 模板 hero/core）
                     → 不出现"整块回退 must_read"
```

### 2.3 Lint 清单（D3 落地，纯函数，可单测）

| 编号 | 规则 | 来源证据 |
|---|---|---|
| L1 | 判断层所有 URL（must_read.url / priorities[].url / insights[].sources[] / risk.url / attention.source_urls / hero 引用）∈ 终稿 sections URL 集 | 7/23 不可回溯；12-17 旧稿 4509521 |
| L2 | 每簇最多 1 个 priorities 槽；priorities 固定 4 条（簇数 < 4 时取实际数，不凑） | 12-19 消保 2/4、12-17 楼市 2/3、12-16 跨境 2/3 |
| L3 | must_read 与 priorities 集合不得完全相同；重合 ≤ 2 条 | 4/4 天 must_read ≡ priorities |
| L4 | hero_line 的 N 个方面 ∩ priorities 簇代表 ≥ 2（N≥3 时 ≥2/3）；core_judgment 非空、≤90 字、与 hero 相似度 < 0.6（防复读） | 12-18 0/3；12-17 core 空 →回退 hero；12-16 core 主线不在导语 |
| L5 | insights 每条至少 1 个 source 且 ∈ sections；source 内容不得与 impact 极性矛盾（如摘要"影响有限" ↔ 洞察"需求上升"） | 7/23 不可回溯；12-18 银行板块回调矛盾 |
| L6 | 洞察非"市场观点"（沿用 `isMarketViewInsight`，不放松） | 10-23 既有口径 |
| L7 | 时间表述（`auditTimeWording`）、禁建议词（"建议/应/需/尽快…"）、违禁词沿用既有 audit，但升级为 block 级 lint | 现有 warn 只有日志 |
| L8 | 重点/必读/洞察不得出现空串、单字标题、截断摘要（由 D4 素材门禁先行保证） | 12-19 policy 标题"每"；12-17 IPO 截断 |

每条 lint 失败都带 `where + reason`，回填到重试 prompt（复用 `formatFeedback` 格式）。

### 2.4 保留不动的冠军强项

- PASS1/PASS2 分类、摘要生成、R1~R13（其中 R13 升级为 D4 门禁）；
- `must_read` 的 `why` 仍由 `scoreBranchRelevance` / `synthMustReadWhy` 产出（不改成 LLM 自由写）；
- 字段完整链路：`delta` 三态、`maturity`、`attention`、`focus_hits`、`stock_news`、`productCoverage` 都不动；
- 开关化：全部新路径走 env/config（`JUDGE_TRACE_GATE`、`JUDGE_CLUSTER`、`JUDGE_V2`、`MATERIAL_GATE`、`IPO_LAYER`、`TECH_EMPTY`），默认 shadow 模式先只记日志，再切 enforce。

---

## 3. 回检体系：每次交付统一验收入口

### 3.1 金标与夹具（D0 产出）

- `fixtures/judge-replay/2026-12-16.json`、`…17.json`、`…18.json`、`…19.json`：每期只放
  - `sections`（从 `history/<date>/<date>.json` 原样抽）
  - `champion`（当期真实报告判断层快照：hero_line、brief、must_read、insights）
  - `challenger`（4 份 exp 文档里的挑战者要点映射：重点簇、必读、洞察、硬伤编号）
- 不放任何历史库外材料，不依赖 LLM，可进 CI。

### 3.2 `scripts/judge-audit.ts`（D0 产出，新增 npm script `judge:audit`）

```bash
npm run judge:audit -- --dates 2026-12-16,2026-12-17,2026-12-18,2026-12-19
npm run judge:audit -- --target champion        # 复现冠军基线
npm run judge:audit -- --candidate out/report.json   # 回检新产物
```

输出固定 KPI 表（同时写 `docs/judge-audit-<date>.md`）：

| KPI | 定义 | 冠军基线（4 日） | 挑战者金标 | 达标线（交付后） |
|---|---|---|---|---|
| K1 不可回溯率 | 判断层 URL 不在 sections 的条数 / 判断层总引用 | 30.4%（7/23 洞察）+ 12-17 旧稿引用 | 0 | **0**（D1） |
| K2 最大簇进重点 | 簇分最高的簇是否至少占 1 个重点槽 | 0/4 天 | 4/4 天 | **4/4**（D2） |
| K3 同簇重复占槽 | 同簇占 ≥2 个重点槽的天数 | 3/4 天 | 0/4 | **0/4**（D2） |
| K4 重点 tab 分布 | priorities 来自 policy 的条数 / 总槽 | 13/13 全 policy | 4/4 天含 ≥2 个非 policy tab | policy ≤ 2/4（D2） |
| K5 必读≡重点 | must_read 与 priorities URL 集合相同或重合条数 | 4/4 天同集合 | 重合 1/4 | **同集合 0 天，重合 ≤2**（D2） |
| K6 导语∩重点 | hero 方面与 priorities 簇的覆盖 | 4/4 天不一致（12-18 0/3） | 4/4 天一致 | **≥2/3，4/4**（D3） |
| K7 核心判断健康 | core_judgment 空/等于 hero/超长；core_takeaway 空 | 1 天 core 空回退；12-15 takeaway 空 | 0 | **0**（D3） |
| K8 残缺/噪音 | 英文稿、单字标题、截断摘要、英文 stock_news | 4/4 天有；stock_news 7/30 | 0 | **0**（D4） |
| K9 IPO/tech | IPO 分层天数；tech 连续空 tab 天数 | 0/4 天有分层；tech 8 日空 | 4/4 天分层 | 4/4 天 ≥2 档（D5） |

### 3.3 两类回检运行

1. **deterministic（零 LLM，秒级，D0 起每次提交都跑）**：
   - 对当期冠军判断层直接施新门禁（白名单剥离 / 簇重算 / 分槽模拟 / lint 检查），输出"冠军产物过新门禁后会变成什么"；
   - 硬断言（单测）：12-16 洞察 2 条越界被剥离；12-17 4509521 从 priority#1+must_read#2+attention 移除、2 条越界洞察移除；12-18 洞察 2 条越界移除 + 矛盾洞察检出；12-19 标题"每"被素材门禁拦；12-17 截断摘要被拦。
2. **llm replay（真实重生成，每步切换默认前跑 1 次 4 期）**：
   - 用 4 日夹具的 sections 重建判断层输入，调 LLM 重生成，`judge:audit --candidate` 打分；未达标期人工看簇表 / lint 日志归因。
3. **线上回检（切换后每天）**：D+1 用真实报告产物跑 `judge:audit`，KPI 进 CI 日志；连续 2 天不达标自动回滚开关（脚本 `scripts/judge-rollback.ts` 或在 workflow 里判断）。

---

## 4. 分步交付（D0–D5）

> 每步均满足：可单独上线、可单独回滚；回检不通过不切默认。

### D0 · 回检基准与金标夹具（0.5 人日，不动线上）

**交付物**
- `fixtures/judge-replay/2026-12-{16,17,18,19}.json`
- `scripts/judge-audit.ts` + `package.json` 的 `judge:audit`
- `tests/judge-audit.test.ts`（对冠军基线数字做断言：K1=7/23、K5 4/4 同集合、K4 13/13 policy、K3 3/4、K6 12-18 0/3…）

**回检**：`npm run judge:audit -- --target champion` 输出与本文件 §3.2 逐项一致；`npm test -- judge-audit` 通过。
**回滚**：纯新增，无风险。

**D0 已交付（2026-12-19 晚）**
- 夹具：`fixtures/judge-replay/2026-12-{16,17,18,19}.json`（sections 原样 + champion 判断层快照 + challenger 簇表/重点/必读/洞察/硬伤）。
- 工具：`scripts/judge-audit.ts` + `scripts/lib/judge-audit-lib.ts`；`package.json` 新增 `judge:audit`。
- 测试：`tests/judge-audit.test.ts` 14 例全过；`tsc --noEmit`、`architecture:check` 通过。
- 基准：`docs/judge-audit-2026-12-19.md`（冠军 K1 7/23=30.4%、K1b 11/57；K2 0/4；K3 3/4；K4 13/13；K5 4/4 同集合；K6 1/3、2/3、0/3、2/3；K7 core 空 1 天；K8 sections 6 条 + stock_news 7/30；K9 IPO 0/4 分层、tech 4/4 空）。
- **D0 新增发现（需 D2/D3 校准阈值）**：
  1. 挑战者金标自身 K5 同集合 2/4（12-16、12-18），重合 4/3/4/3 —— 「必读与重点重合 ≤2」是比金标更严的新约束，D2 必须显式定义必读的独立来源，不能照抄挑战者；
  2. 挑战者 `core_judgment` 133~189 字（4/4 天），全部超 §2.3 L4 的 90 字上限 —— D3 需定「≤90 字」是硬上限还是改为 120~150 字；
  3. 挑战者 K4 policy 10/16（12-16、12-18 各 3/4）—— 「policy ≤2/4」同样比金标更严，D2 分槽需设非 policy 簇保底槽；
  4. 挑战者金标未纳入 `stock_news` / `attention` 等字段，K8 的 stock_news 只评冠军快照（候选回检时按新产物自带字段评）；洞察条数 22 vs 冠军 23。
  5. 12-17~19 同一 IPO 摘要截断（道元工业“披露: 2026-12-”）实为 3 日重复入选，K8 按 3 条计（不止 4 日汇总里记的 12-17 一条）。

---

### D1 · 判断层白名单 + 展示面基准（0.5 人日）

**要解决的**：K1 不可回溯 30.4% → 0；12-17 旧稿引用；顺带落地方案 2。

**改动面**
- 新增 `lib/services/assemble/judge-trace.ts`
  - `sectionsUrlSet(report)`、`filterJudgeRefs(report, allowed)`：剥离不在集内的 `must_read` / `priorities`（brief 产出时）/ `insights.sources` / `risk.url` / `attention.source_urls`，并在 `report.judgeTrace` 记 `dropped[]`；
  - `assertJudgeTrace(report)`：返回越界明细，供日志与 CI；
- `lib/services/assemble/display-cap.ts`：拆 `applySectionCaps` 与 `applyStockNewsCaps`；`applyDisplayCaps` 变薄壳（先 caps 后 stock）；
- `lib/pipeline/index.ts`：把 `applySectionCaps` 提到 `buildSideOutputs` 之前（`side-exec-summary` 不再看到 cap 前 sections）；
- `lib/services/enrich/executive-summary.ts`：`knownUrl` / `resolveUrl` / `resolveInsightSources` 的材料集改为传入的"展示面条目"（不再包含 kept-articles 兜底里未展示的条目）；调用方 `side-exec-summary.ts:381-437` 传入终稿 sections + 2 日池中**仍在 sections 的**条目；
- `lib/services/memory/exec-guard.ts`：
  - 必读候选加"URL ∈ 展示面"过滤（在执行 `pickUntilTarget` 之前）；
  - **方案 2**：基础 3 条扩展校验 `tier ∈ {must_read, insight}`，`drop/context` 只能落扩展槽或直接跳过（不再只看宏观分）；
- 开关：`JUDGE_TRACE_GATE=shadow|enforce`（默认 shadow：只记 `dropped[]` 告警；回检通过次日切 enforce）。

**回检（deterministic on 4 日夹具）**
- 12-16：洞察 2 条 ≠ sections → 被剥离；12-17：`priority#1`、`must_read[1]`、`attention[0].source_urls[0]` 的 4509521 + 2 条洞察 → 被剥离；12-18：2 条洞察 → 剥离；12-19：1 条洞察 → 剥离；四日合计 K1=0。
- 12-17 之后 `must_read` 仍非空（回退到下一候补，而不是整块丢失）；12-19 欧央行用例回归：`tests/global-macro-downgrade.test.ts` 4 例继续通过。
- 新单测 `tests/judge-trace.test.ts`：构造 1 条越界 → 必须被剥离；构造 1 条在集 → 必须保留。

**回滚**：`JUDGE_TRACE_GATE=off`（恢复当前行为）；caps 前移若出现"高价值条被 cap 砍掉导致必读变少"→ 回滚前移并改走备选（cap 豁免判断层引用）。

---

### D2 · 簇分槽 + 必读/重点解耦（1.5 人日）

**要解决的**：K2 最大簇 0 槽 → 4/4；K3 同簇重复 3/4 → 0/4；K4 13/13 policy → ≤2/4；K5 4/4 同集合 → 0；重点稳定 4 条。

**改动面**
- 新增 `lib/services/assemble/cluster.ts`
  - 从 `exec-pool.ts:489-551` 抽出 `eventFingerprint` / `isSameTopic`（单一真源，不复写）；
  - `clusterSections(report)`：对终稿 sections 全量聚类 → `Cluster[] {id, rep, urls[], tabs, count, maxImp, score=count×maxImp}`；同簇代表选择顺序：maxImp ↓ → summary 完整度 ↓ → focus_hits ↓ → 相关性分 ↓ → 原顺序；
  - 单测 `tests/cluster.test.ts`：12-16 理财 4 条（+银保）并簇；12-17 楼市 2 条并簇；12-17 财富 4-5 条并簇；"跨境净流入"与"外债额度"不并（两次实验里是不同簇）；簇数 < 4 时返回实际数。
- `lib/services/assemble/brief.ts`
  - `collectBriefCandidates(report)` 改为 **簇代表**（不再读 `must_read`），每候选带 `{ref, clusterId, count, maxImp, tabs, memberTitles[≤4]}`；
  - `buildBriefPrompt`：加"每簇最多 1 槽；按簇分排序；固定输出 4 条 priorities；必读另按宏观面选 ≤4 条，不与重点同集合"；候选里附 tab 与 importance 便于 LLM 判断；
  - `parseBrief`：强制簇唯一（同 clusterId 的第二条丢弃）、`BRIEF_TARGET=4`（候选簇 ≥4 时必须凑满 4 条，否则重试/lint 报错）；
  - 输出 `ReportBriefPriority` 增加 `clusterId`（渲染层可忽略，回检用）。
- `lib/services/enrich/executive-summary.ts`
  - payload 增加条目 `tab`（由调用方把 finance/gz 池映射回 sections tab）与 `imp`（importance），`enc` 白名单同步；
  - must_read 条数目标与 priorities 一致为 4，写入 runtime 约束（`MUST_READ_PLAY_TARGET` 保持 5 上限，但提示词要求 4 条，够用即可）；
  - 新增 `tab` 字段到 `ExecPoolItem`（由 sections 映射）。
- `lib/services/memory/exec-guard.ts`
  - 必读资格新增 `dropThis`/`context` 拦截（与 D1 合并）、必读结果集合不得等于 priorities（守卫在 side-exec-summary 合并后做一次集合比较，相同则把必读按宏观分顺延一位）。

**回检（deterministic on 4 日夹具）**
- 对 4 日夹具的终稿 sections 跑 `clusterSections` + 分槽模拟：
  - 最大簇（12-16 理财 / 12-17 财富 / 12-18 养老金 / 12-19 理财）全部进入前 4 槽 → K2=4/4；
  - 同簇最多 1 槽 → K3=0/4；
  - priorities 的 tab 分布：policy ≤2/4；
  - 重点条数 = 4（4/4 天）。
- **llm replay（4 期）**：K2 ≥3/4 天、K3=0/4、K4 policy ≤2/4、K5 非同集合；未达期看簇表归因。
- 冠军 vs 新产物对照表写入 `docs/judge-audit-2026-12-19.md`。

**回滚**：`JUDGE_CLUSTER=0` → `collectBriefCandidates` 回读 must_read、prompt 回旧版。

---

### D3 · 同源生成 + 一致性 lint（1.5 人日）

**要解决的**：K6 导语∩重点 4/4 不一致 → ≥2/3；K7 core 空/复读/回退 → 0；消除"两条 LLM 各写各的主线"。

**改动面**
- `lib/services/assemble/brief.ts`（升级为 judge 入口，或新增 `judge-v2.ts` 由 brief 转发）
  - 输入：簇表 + 簇代表材料（标题/摘要/tab/imp/成员标题），**一次调用**产出 `hero_line + core_judgment + priorities[4] + must_read[≤4] + insights[≤6]`；
  - 提示词合并原 `executive-summary.ts` §0（hero 口径）、`brief.ts:84-99`（三段式）、insights 口径（市场观点/不准建议/客群段），保留原字段约束（字数、禁止空转句、时间口径）；
  - 输出 schema：`{hero_line, core_judgment, priorities[{ref,short,what,impact,watch}], must_read[{ref,title,why}], insights[{topic,basis,impact,tag,segments,group,sources[]}]}`；全部 `ref` 引用簇 id，**不吐 url**；
  - `must_read.why` 仍由代码用 `synthMustReadWhy(scoreBranchRelevance(...))` 生成（不让 LLM 自写理由，保留冠军可发布文案）；
  - `insights.sources` 由代码从 ref → 簇内 URL 回填（保证 L1）。
- 新增 `lib/services/assemble/judge-lint.ts`
  - `validateJudge(judge, clusters, sectionsUrls)` 实现 §2.3 L1~L8；
  - `fallbackJudge(clusters, sections)`：确定性兜底——priorities = 按簇分 top4（short 取代表标题前 40 字、what/impact/watch 用模板+摘要首句拼装，不引入新事实）；must_read = 宏观分 top4 且与重点不同集合；hero = 按 priorities 簇的 tab 生成"今天主要看 N 个方面：…"；core_judgment = 取簇分最高两条各一句拼成 ≤90 字；保证**永不为空、永不复读 hero**。
- `lib/services/enrich/executive-summary.ts`
  - 删除/停用 hero_line 生成段落，只保留 `risk` / `guangdong_ipo` / `spoken_hero` / `spoken_insights` 槽位；
  - `auditHeroGrounding` / `auditHeroDimensions` / `auditHeroDisplayGrounding` 的判定逻辑迁移到 `judge-lint.ts`（由 warn 升为 lint）；
  - `generateExecutiveSummary` 的 `hero_line` 返回置空（由 brief 写回），调用方 `side-exec-summary.ts:486` 不再覆盖 hero。
- `lib/pipeline/index.ts`：`buildBrief` 之后调 `validateJudge`；失败重试 1 次（把 issues 作为 feedback 传入 prompt）；再失败走 `fallbackJudge`；`buildBrief` 返回值写回 `annotated.brief` 与 `annotated.hero_line` / `annotated.must_read` / `annotated.insights` 三者同源。
- 开关：`JUDGE_V2=1`（新路径）；回退 `JUDGE_V2=0` 走旧 exec+brief 两条路径。`JUDGE_LEGACY_HERO=0` 默认不生成旧 hero。

**回检**
- deterministic on 4 日夹具：
  - 12-17 `core_judgment==""` → 命中 L4 → 必须走重试/兜底，兜底产物 `core_judgment` 非空且与 hero 相似度 <0.6；
  - 12-18 hero∩priorities=0/3 → 命中 L4；
  - 12-19 priorities 消保拆 2 槽 → 命中 L2；
  - 12-16 core 主线（社零）不在 hero → 命中 L4；
  - 12-15 `core_takeaway` 空 → 走兜底生成，非空。
- llm replay：K6 ≥2/3 且 4/4 天；K7=0；K5 非同集合 4/4；`core_takeaway` 非空 4/4；hero 长度 15~70 字 4/4。
- 回归：`tests/brief.test.ts`、`tests/hero-line.test.ts`、`tests/hero-repeat.test.ts`、`tests/executive-summary.test.ts` 全绿（必要时按新契约更新断言并注明原因）。

**回滚**：`JUDGE_V2=0` 一键回旧双路径；`JUDGE_LEGACY_HERO=1` 恢复 exec 生成 hero。

---

### D4 · 素材门禁：噪音、残缺、跨日重复（1 人日）

**要解决的**：K8 英文/残缺 4/4 天 → 0；标题"每"+空摘要；IPO 截断；12-17 非 IPO 跨日旧稿复现。

**改动面**
- 新增 `lib/services/enrich/lang-gate.ts`
  - `cjkRatio(text) < 0.15` 且拉丁连续词 ≥4 → 非中文稿；用于 PASS2 输出过滤（sections 丢弃并日志）、stock_news 过滤；
  - `isTruncatedSummary(s)`：结尾命中 `[-—…\.\.\.]$`、`（\d{4}-\d{2}-?$`、`披露[:：]\s*\d{4}-$`、长度 <12 → true；
  - `isValidTitle(s)`：trim 后 ≥4 个码点、非纯符号、非单字中文（"每"）；
- `lib/services/enrich/pipeline.ts`：`degrade()` 增加上述兜底（PASS2 重试仍不合规 → 按条丢弃并写日志）；PASS2 提示词补"summary 不得以日期/省略号截断"；
- `lib/services/enrich/validator.ts`：R13 从 warn 升 block（只对 title_cn 拉丁词 ≥4 且无 CJK 的条目）；新增 R14（title 合法性）、R15（summary 截断）为 block；
- `lib/pipeline/side-outputs/side-stock-news.ts:85`：`stockNewsRelevant` 增加来源黑名单（Investing.com / CNBC / 英文 Playboy 等转译源）+ 语言判定 + A 股题材"附股"类过滤；
- 新增 `lib/services/enrich/cross-day-gate.ts`：非 IPO 条目若 URL 或标题在近 3 日 `history` 的 sections 出现过，且 `delta.state` 为 `followup` → 不入 sections（或保留但强制打 `续报` 标，由开关 `CROSS_DAY_ACTION=drop|mark` 决定；默认 `mark`，先观察 1 周误伤再切 `drop`）；
- 开关：`MATERIAL_GATE=1`；`CROSS_DAY_ACTION=mark`。

**回检（deterministic on 4 日夹具）**
- 12-16 Crunchbase 英文稿 → 被拦（sections 丢 1）；12-17/18/19 stock_news 英文条（Investing.com×3、CNBC、Playboy、东财附股）→ 黑名单/语言拦；合计 7/30 → 0；
- 12-19 policy 第 5 条标题"每"+空摘要 → R14/R15 拦；12-17 IPO 摘要以"2026-12-"结尾 → R15 拦；
- 12-17 贵州农信 4382698 / 房企发债 4382680 / 中美元首会晤 → 标续报（非 IPO 跨日重复 = 0 条未标记）；
- 误杀审计：4 日 135 条里被拦条目逐条人工看（脚本输出被拦清单），**误杀必须 0**；有误杀先调阈值不放行。
- 单测：`tests/lang-gate.test.ts`（中英混排、繁体、数字开头、标题"每"、截断日期各 1 例）。

**回滚**：`MATERIAL_GATE=0`；`CROSS_DAY_ACTION=off`。

---

### D5 · 尾部治理：IPO 分层、tech 空态/告警、洞察一致性（1.5 人日）

**要解决的**：K9 IPO 4/4 天全 imp=2 无分层、跨日重复 8~11 条/天；tech 连续 8 日 0 条无空态无告警；洞察-来源矛盾。

**改动面**
- `lib/services/enrich/ipo-stage.ts`（或并入 `exec-pool.ts`）
  - 审核状态词表（注册生效 / 上市 / 过会 > 提交注册 / 问询 > 辅导验收 / 辅导备案 / 受理），按状态给 importance 建议：`3`（注册生效/过会/上市，且每日 ≤1 条）> `2`（提交注册/问询/招股/申购）> `1`（辅导备案/受理/例行）；`sections.ipo` 按状态分层排序，新增 `tags: ["状态:xx"]`；
  - 跨日 IPO 重复保留但打 `续报` 标（与 D4 同口径，不重复实现）；
- `lib/services/render/full.ts:294`：tech 改 `alwaysShow: true`，空态文案"今日暂无科技前沿"（与 gz 的"今日无广州本地要闻"一致）；
- `lib/pipeline/index.ts` `checkSectionCoverage` 扩展：tech 连续 2 日 0 条 → `::warning::` + 日志；同时 `scripts/` 加一个 tech 漏斗诊断（tech 类目进入 PASS1 数 / 保留数 / 最终 sections 数），定位是源里没有还是被关键词漏斗砍了；
- 新增 `lib/services/assemble/insight-consistency.ts`
  - `checkInsightContradiction(insight, sources)`：impact 的极性词（上升/下降/扩大/收缩/明显/有限/无影响）与来源摘要（或簇内代表 summary）相反或量级冲突 → 返回 issue；
  - `lib/services/enrich/executive-summary.ts:634-638` 的过滤处接入（先 warn 日志 + 标记 `watch`，不丢条；连续一周无误报后再考虑丢弃）；
  - 顺带把 §2.3 L5 的"来源 ∈ sections"与"矛盾检查"合成一张 `insightAudit` 落盘 `report.insightFunnel`。

**回检**
- 4 日夹具：每日 IPO 至少 2 档、有 1 条 imp=3 候选（或 3 档）、tags 带状态；tech 空 tab 在 4 日 md/html 中显式出现；12-18 "银行板块回调/影响有限" 洞察被 `checkInsightContradiction` 检出；洞察来源 100% ∈ sections（与 D1 联动）。
- 真实次日（12-20）跑 `judge:audit`：K9 达标。

**回滚**：`IPO_LAYER=0`、`TECH_EMPTY=0`、`INSIGHT_CONSIST=0` 各自独立。

---

## 5. 排期、依赖与上线方式

| 交付 | 预计 | 依赖 | 建议顺序 | 可并行 |
|---|---|---|---|---|
| D0 回检基准 | 0.5d | 无 | 立刻（12-19 晚/12-20 早） | — |
| D1 白名单 | 0.5d | D0 | 12-20 | 可与 D2 并行设计，但先合入 |
| D2 簇分槽 | 1.5d | D0、D1 的 sections 集合 | 12-20~21 | 与 D1 串行合入 |
| D3 同源+lint | 1.5d | D1、D2 | 12-21~22 | 不可前置 |
| D4 素材门禁 | 1d | D0 | 12-22 | 可与 D3 并行 |
| D5 尾部治理 | 1.5d | D0 | 12-23~24 | 可与 D3/D4 并行 |

**上线方式（每步一致）**：①代码合入但开关默认 shadow → 次日真实报告跑 `judge:audit` 看 KPI 与误杀；②达标后切 enforce → 连续 2 天线上 KPI 达标再进下一步；③任一指标回退即置 0 回滚。整条计划不要求一次性全部切换，任何一步都能独立交付、独立验收。

---

## 6. 不做的事、风险与待拍板

**明确不做**
- 不动分类层（4 日一致率 94.9%~97.1%，仅 5 条地域口径差，可另开"广东频道稿件归本地"小单）；
- 不推翻 `must_read.why` 的确定性文案；不推翻 delta / maturity / attention / focus 等已上线模块；
- 不重写旧报告、不回写 12-09 / 12-17 线上页面（本计划只影响之后新产出的报告，除非用户另行指示）；
- 不让 AI 无约束重排主线：**簇配额 + URL 白名单 + 人工开关** 三重限定，AI 只在簇内选代表、写解释。

**风险与对冲**

| 风险 | 影响 | 对冲 |
|---|---|---|
| 簇聚类误并 | 两条不同事件被并成一簇 → 重点丢一条 | 阈值沿用已标定的 Jaccard ≥0.8 + 共享主体锚；先只用于"分槽"，不删正文；`tests/cluster.test.ts` 固化 4 日正反例 |
| caps 前移 → exec 池变小 | 昨日高信号稿被 cap 砍后进不了判断层 | D1 先 shadow 对比"cap 前 vs cap 后"的 must_read/must_read 候选差异；异常则改用备选（cap 豁免判断层引用） |
| 合并为单次 LLM 后单点失败 | 失败则整块回退 | 保留 legacy 双路径开关；`fallbackJudge` 确定性兜底永不为空 |
| token 增长 | 单次输入从 12+12+20 条变 30~40 条簇表 | 单次调用替代两次调用，净成本持平；实测后按 `maxTokens` 控制 |
| 素材门禁误杀 | 误伤真新闻 | D4 默认"标续报/告警"不直接删；被拦清单逐条人工审；误杀 0 才切 enforce |

**已拍板（2026-12-19 21:05，用户确认全按建议执行）**
1. ✅ **单次同源 LLM**：一次生成 hero / core_judgment / priorities / must_read / insights；
2. ✅ **双视角分工**：重点槽按簇分（业务/本地/IPO 簇可入槽），必读按宏观政策面筛，允许同 URL 双呈现但不得同集合；
3. ✅ **上线方式**：shadow 1 天 → 默认开；每步独立开关、KPI 回退即回滚。

> 其余默认设置：`JUDGE_TRACE_GATE=shadow`、`JUDGE_CLUSTER=1`（D2 后）、`CROSS_DAY_ACTION=mark`、`MATERIAL_GATE=1`（D4 后先 shadow）。

**LLM 成本评估（2026-12-19 21:10，详见交付时回复）**：判断层 2 次调用 → 1 次，判断层 token 约 −8%~−10%，全天 token 约 −1%~−2%（基本持平），调用次数每日 −1 次；lint 返修采用"局部返修"避免整调用重试；shadow 期只跑确定性校验，不新增在线 LLM 调用。

---

## 7. 口径变更披露规范（2026-12-19 21:19 用户指示）

> 「后续导致口径变化的，必须举例告诉我变化前后的内容分别是什么，辅助我判断。」

- 每次交付若涉及判定/输出口径变化，**必须在回复与台账里按「口径卡」给出 6 栏**：①口径名 ②旧口径（位置+原文）③新口径 ④同一批真实材料下的前后实例（旧输出原文 → 新输出原文，含条目标题/URL/条数）⑤影响面（4 日夹具条数、KPI 变化）⑥可选项；无例子的口径变化不进入实现。
- 台账：`docs/judge-criteria-change-log.md`（已预列 D1–D5 可预见的 9 处口径变化 C1–C9 及前后实例，含 4 个待拍板项 A–D）。
- 交付顺序不变：先给口径卡与例子 → 用户对未定项拍板 → 再动代码。

---

## D1 已交付（2026-12-19 21:50）

- 新增 `lib/services/assemble/judge-trace.ts`：`sectionsUrlSet` / `filterJudgeRefs` / `assertJudgeTrace`（C1 白名单 + C2 越界洞察整条丢 + risk 保留正文剥引用 + attention 全越界丢弃）。
- `lib/services/assemble/display-cap.ts`：拆 `applySectionCaps`（可前移）与 `applyStockNewsCaps`（留末尾）；`applyDisplayCaps` 保留为薄壳（既有调用方/测试零改动）。
- `lib/pipeline/index.ts`：板块 caps 前移**仅在 enforce 时生效**（shadow 仍走旧路径，用 `applySectionCaps` 只读模拟算白名单集，默认零行为变化）；⑦.13.5 新增判断层白名单闸门（`JUDGE_TRACE_GATE=off|shadow|enforce`，默认 shadow 只记日志；enforce 才剥离）。
- `lib/pipeline/side-outputs/side-exec-summary.ts`：enforce 时 exec LLM 材料池（finance/gz/ipo/riskCandidates/guard pool）收窄到终稿 sections，并把 `requireReadableTier` 传给 guard。
- `lib/services/memory/exec-guard.ts`：`pickUntilTarget` 新增 `baseGate`；`GuardInput.requireReadableTier`（方案 2）= 必读基础位只收 `tier ∈ {must_read, insight}`，其余顺延下一候补。
- `lib/contracts/pipeline.ts` + `lib/orchestrator/index.ts`：`judgeTraceGate` 配置项（env `JUDGE_TRACE_GATE`，非法值回落 shadow）。
- 测试：`tests/judge-trace.test.ts` 5 例全过（11/57 剥离、洞察 23→16、12-17 4509521 从 priority+must_read 剥离、attention 保留、方案 2 baseGate 顺延）；`tests/display-cap.test.ts`、`judge-audit.test.ts`、`must-read-target.test.ts`、`global-macro-downgrade.test.ts`、`exec-insight-refill.test.ts` 36 例 + 旁路/执行摘要 41 例 + `pipeline-replay` 3 例全过；`tsc --noEmit` 与 `architecture:check` 通过。
- 回检（4 期冠军快照 deterministic）：总剥离 11/57 引用；洞察 7 条整条丢弃（23→16）；12-17 must_read 3→2、priorities 3→2；12-17/12-18 attention 各剥 1 个越界来源但条目保留。
- 上线节奏：12-20 真实 run 先看 shadow 日志（`判断层引用越界 N 条`），无异常再设 `JUDGE_TRACE_GATE=enforce`；回滚 `=off`（off 或 shadow 均为旧行为零变化）。


---

## D2 已交付（2026-12-19 22:05）

- 新增 `lib/services/enrich/same-topic.ts`：`isSameTopic` 单一真源（exec-pool `pruneHomogeneousTopics` 改 import 此处，不再各写一份）。
- 新增 `lib/services/assemble/cluster.ts`：`clusterSections`（并簇 = `isSameTopic` ∪ 标题主题词表 `THEME_RULES`；IPO 不走主题并簇）；簇分 = count × maxImp；代表按 imp↓→摘要长度↓→focus_hits↓→相关性分↓→原序；`themeOfItem` / `clusterIdOfUrl`。
  - **口径修正**：单用 `isSameTopic` 四期只并出 1 个多成员簇（29/33/33/39→29/33/33/37 簇），无法复现金标簇（12-16 理财 4 条 Dice 仅 0.04~0.21）。故加主题词表补「同一主题、不同事件」。
- `lib/services/assemble/brief.ts`：`collectClusterBriefCandidates`（top8 簇代表 + 簇元信息/同簇材料）、`buildBriefPrompt(..., {clusterMode, mustRead})`（固定 4 条/每簇 1 槽/不得与必读同集合）、`parseBrief(..., {clusterMode})`（同 clusterId 丢弃、max/target=4、不足 4 槽不合格）、`divergePriorityFromMustRead`（K5 确定性兜底换槽）；`buildBrief` 接 `clusterGate`。
- `lib/contracts/report.ts`：`ReportBriefPriority.clusterId?`；`lib/contracts/pipeline.ts` + `lib/orchestrator/index.ts`：`judgeCluster`（env `JUDGE_CLUSTER`：off/0、shadow 默认、enforce/1）；`lib/pipeline/index.ts` 传入 `ctx.config.judgeCluster`。
- 测试：`tests/cluster.test.ts` 7 例、`tests/brief-cluster.test.ts` 7 例全过；相关回归 40 例全过；`tsc --noEmit`、`architecture:check` 通过。
- 确定性回检：见 `docs/d2-cluster-slot-simulation-2026-12-19.md`（K2 4/4、K3 0/4、K6 4/4、K5 非同集合；K4 8/16 槽且 12-16 为 3/4 未达每日 ≤2/4，已如实记录）；口径卡见 `docs/judge-criteria-change-log.md` §3。
- 待办：12-20 真实 run 看 `JUDGE_CLUSTER=shadow` 日志 → 切 `enforce` 后用 `judge:audit --candidate` 复核 LLM 实际选槽（K2~K5）与误并。
- 独立提交，未推送（等用户确认推送）。

---

## D1 默认切 enforce（2026-12-19 22:20 用户拍板）

- 用户指令：「可以，默认切 enforce，推送这 3 个提交」；22:30 补：「拆成两个提交，D1 和 D2 可以分开回退」。
- 代码：`lib/orchestrator/index.ts::defaultConfig` 未设 `JUDGE_TRACE_GATE`（或非法值）→ `enforce`；`off|0|false` → off、`shadow` → shadow。`lib/pipeline/index.ts`、`lib/pipeline/side-outputs/side-exec-summary.ts` 的缺省回退同步为 `enforce`。判定逻辑零改动。
- 口径卡：`docs/judge-criteria-change-log.md` §4 C10（D1 12-17 剥离前后实例）。
- 回退：`JUDGE_TRACE_GATE=shadow`（只记日志）或 `off`（不跑）；只回退 D1，D2 默认不受影响。
- 测试：新增 `tests/judge-defaults.test.ts`（D1 部分：未设 env → enforce、off/shadow/非法值解析）；`tests/redline.test.ts` 红线① e2e、`tests/exec-fallback.test.ts` 2 例夹具 sections 为空，D1 enforce 会按 K1 剥离其 must_read 兜底，已显式固定 `judgeTraceGate: "off"` 并注明「专测红线①/兜底链路，不验 judge 层」；judge 层默认 enforce 由 `judge-defaults` + `judge-trace` + `judge-audit` 守护。

---

## D2 默认切 enforce（2026-12-19 22:20 用户拍板，独立提交）

- 代码：`lib/orchestrator/index.ts::defaultConfig` 未设 `JUDGE_CLUSTER`（或非法值）→ `enforce`；`off|0|false` → off、`shadow` → shadow。`lib/pipeline/index.ts` 的 `clusterGate` 缺省回退同步为 `enforce`（`brief.ts` 直接调用未传 `clusterGate` 仍为旧口径，pipeline 始终显式传配置）。判定逻辑零改动。
- 口径卡：`docs/judge-criteria-change-log.md` §4 C11（D2 12-16/12-17/12-18/12-19 前后对照 + 影响面）；模拟回检见 `docs/d2-cluster-slot-simulation-2026-12-19.md`。
- 回退：`JUDGE_CLUSTER=shadow` 或 `off`；只回退 D2，D1 默认不受影响。
- 测试：`tests/judge-defaults.test.ts` 补齐 D2 默认 enforce + off/shadow/非法值解析 1 例（合计 3 例）；`tests/redline.test.ts`、`tests/exec-fallback.test.ts` 的固定配置补齐 `judgeCluster: "off"`（与 D1 处同因，夹具 sections 为空）。
- 全量测试：1259 例，1244 过，15 失败与切默认前基线一致（13 条 architecture-gate 既有失败 + `pipeline.e2e` 既有失败 + topic 时间线既有失败），无新增失败；`tsc --noEmit`、`architecture:check` 通过。
- 12-20 真实 run 起按 enforce 产出；每日 `npm run judge:audit -- --candidate <报告>` 复核 K1~K6，关注 `判断层引用越界 …（enforce：已剥离）` / `⚠️ 重点与必读完全同集合` 告警。

---

## D3 已交付（2026-12-19 22:45；交付时默认 `JUDGE_V2=shadow`，22:50 已切默认 enforce，见下）

- 新增 `lib/services/assemble/judge-lint.ts`：`validateJudge` 实现 L1~L8（L1 URL ∈ sections、L2 固定 4 槽且每簇 ≤1 槽、L3 必读 1~4 条且不得与重点同集合、L4 hero 15~90 字/方面覆盖 ≥2/3/core ≥60 字不设上限/与 hero bigram Dice <0.6/覆盖 ≥2 重点簇、L5 洞察 4~6 条且每条 ≥1 来源、L6 非市场观点、L7 禁建议词/空转句、L8 残缺/截断），导出 `formatJudgeFeedback`、`bigramDice`、`heroAspects`、`heroCoveredAspects`、`coreCoveredPriorities`、`targetPrioritySlots`；常量 `JUDGE_CORE_MIN_CHARS=60`、`JUDGE_CORE_MAX_SIMILARITY=0.6`、`JUDGE_HERO_MIN_CHARS=15`、`JUDGE_HERO_MAX_CHARS=90`、`JUDGE_MUST_READ_MAX=4`、`JUDGE_INSIGHTS_MAX=6`。
- 新增 `lib/services/assemble/judge-v2.ts`：`collectJudgeV2Candidates`（终稿 sections top8 簇代表 + 同簇材料）、`judgeLintContext`、`buildJudgeV2Prompt`（一次输出五字段、只允许 ref、固定 4 槽/每簇 1 槽/必读不得同集合/字数与禁建议约束）、`parseJudgeV2`（ref 回填 title/url/why，未知 ref 与外部 URL 丢弃）、`fallbackJudge`（按簇确定性兜底：4 槽 + 非重点簇补必读 + 主题标签 hero + 事实拼装 core + 簇来源洞察，永不为空、永不复读 hero）、`runJudgeV2`（LLM → lint → 带问题重试 1 次 → 兜底，`maxTokens:2200`）、`auditJudgeReport`（shadow 只读体检）、`applyJudgeDraft`。
- `lib/contracts/pipeline.ts` + `lib/orchestrator/index.ts`：新增 `judgeV2` 配置（env `JUDGE_V2`：`off/0/false` → off、`enforce/1/on/true` → enforce、未设/非法值 → shadow）。
- `lib/pipeline/index.ts`：⑦.4b `JUDGE_V2=enforce` 时在 `applyStockNewsCaps` 后调 `runJudgeV2`，有可用产出（`core_judgment || priorities.length`）才 `applyJudgeDraft` 并置 `judgeV2Applied`，⑦.13 用 `if (ctx.config.briefEngine && !judgeV2Applied)` 跳过旧 `buildBrief`；无候选/异常告警并保留旧判断层，不影响发布。⑦.16b `JUDGE_V2=shadow` 时对成品调 `auditJudgeReport` 只记日志（零 LLM、不改产物）。
- `scripts/lib/judge-audit-lib.ts`：K7 按拍板 C=③ 改为「core_judgment 不足 60 字」记问题（去掉 >90 字上限）；`tests/judge-audit.test.ts` 挑战者金标断言同步（`coreIssueDays 4→0`、`coreLen ≥60`、`heroCoreSim <0.6`）。
- 口径卡：`docs/judge-criteria-change-log.md` §5 C12（同源生成五字段，含 12-16~12-19 前后实例）与 C13（K7 回检口径）。
- 测试：新增 `tests/judge-v2.test.ts` 7 例（兜底 4 期 lint 全过且 KPI 达标、parse 丢弃未知 ref/外部 URL、L1~L8 逐条命中、首轮失败带反馈重试成功、两轮失败/抛错走兜底、shadow 体检、prompt 约束与反馈段）；`tests/judge-defaults.test.ts` 增 D3 开关 1 例（未设 → shadow、off/shadow/enforce/非法值解析）；D3 相关 44 例全过；全量测试结果见交付回复。
- 确定性回检：`docs/d3-judge-v2-2026-12-19.md`（4 期兜底 lint 0 问题；K1 0/57、洞察 0/24；K2 4/4；K3 0/4；K4 8/16；K5 同集合 0/4、重合 0/0/0/1；K6 4/4·3/4·4/4·3/4 均 ≥2/3；K7 0/4）。shadow 体检冠军成品命中 7/7/5/3 条 lint。
- 已知残留（不在 D3 范围）：sections 残缺 6 条 / stock_news 噪音 → D4；IPO 分层 0/4、tech 空 4/4 → D5；12-19 K5 重合 1 条（未同集合，符合拍板 B=①）。
- 上线节奏：12-20 真实 run 先用默认 `JUDGE_V2=shadow` 看体检日志 → 无异常切 `JUDGE_V2=enforce` → `npm run judge:audit -- --candidate <报告>` 复核 LLM 真实产物 K1~K7 与 token 实测。回退 `JUDGE_V2=off`（回旧 exec+brief 双路径），独立于 D1/D2。
- 独立提交，未推送（等用户确认推送）。

---

## D3 默认切 enforce（2026-12-19 22:50 用户拍板）

- 用户指令：「先切 JUDGE_V2=enforce，跑 judge:audit 复核真实产物」。
- 代码：`lib/orchestrator/index.ts::defaultConfig` 未设 `JUDGE_V2`（或非法值）→ `enforce`；`off|0|false` → off、`shadow` → shadow。`lib/pipeline/index.ts` 的 `judgeV2Gate` 缺省同步为 `enforce`。判定逻辑与阈值零改动。
- 口径卡：`docs/judge-criteria-change-log.md` §6 C14（12-19 真实报告前后实例 + 影响面）。
- 回退：`JUDGE_V2=off`（回旧 exec+brief 双路径）或 `shadow`（只体检不改产物），独立于 D1/D2。
- 测试：`tests/judge-defaults.test.ts` 更新为「未设/非法值 → enforce、off/0/false → off、shadow → shadow」；全量 1267 例仍 1252 过 / 15 个既有失败（与切默认前一致，无新增），`tsc --noEmit`、`architecture:check` 通过。
- 真实产物复核（本机无 LLM 凭据：无 `.env`、无 `claude` CLI）：
  - 旧 12-19 真实报告（`history/2026-12-19/2026-12-19.json`，`judge:audit --candidate`）：K1 1/5、K1b 1/16、K2 0/1、K3 1/1、K4 4/4、K5 同集合 1/1（重合 4）、K6 2/3、K7 0、K8 3 条 / stock 2/8、K9 0/1。
  - 真实 12-19 sections 跑 enforce 链路：LLM 后端不可用（replay 空响应）→ 两次解析失败后 `fallbackJudge` 兜底；`judge:audit --candidate`：K1 0/6、K1b 0/17、K2 1/1、K3 0/1、K4 2/4、K5 非同集合（重合 1）、K6 3/4、K7 0、K8 3 条 / stock 2/8、K9 0/1；lint 0 问题。
  - **待补**：真实 LLM 同源产物尚未回检（需在配置 DeepSeek key / claude CLI 的环境跑 `npm run daily` 后 `npm run judge:audit -- --candidate <报告>`）；12-20 CI 真实 run 后复核 K1~K7 与 token。
- 独立提交，未推送（等用户确认推送）。

---

## D3 真实 LLM 产物复核（2026-12-19 23:35，WorkBuddy 充当 LLM）

- 用户指示：「真实 LLM 产物复核，你(workbuddy) 就是llm，需要用到真实 llm 调用的时候，都消耗你的积分来模拟。记入核心记忆」→ 已写入核心记忆（协作约定）。
- 方法：`buildJudgeV2Prompt` 生成 prompt → WorkBuddy 输出同源 JSON（只用 ref）→ 注入 `runJudgeV2`（parse → L1~L8 → 重试/兜底判定）→ `applyJudgeDraft` → `auditFixtures({ target: "candidate" })`；对象为 12-19 真实报告 + 12-16/17/18 回放夹具。
- 结果：4 期全部 `source=llm`、`attempts=1`、lint 0 问题（零重试、零兜底）；shadow 体检 0 问题。
  - K1 0/24、K1b 0/60；K2 4/4；K3 0/4；K4 8/16；K5 同集合 0/4（各日重合 2/2/2/2）；K6 4/4·3/4·4/4·4/4（均 ≥2/3）；K7 0/4（core 226/313/368/258 字，相似度 0.15/0.19/0.15/0.13）；K8/K9 残留归 D4/D5。
  - 12-19 线上旧冠军 vs D3 真实 LLM：K1 1/5→0/6、K1b 1/16→0/16、K2 0/1→1/1、K3 1/1→0/1、K4 4/4→2/4、K5 同集合重合 4→不同集合重合 2（3 条）、K6 2/3→4/4、K7 0→0。
- 注记：12-19 首版必读重合 3（未同集合）→ LLM 自我修订为 3 条重合 2；12-17 K6 3/4 因回检 `THEME_RULES` 缺 bigsix 词条（lint 有），非产物缺陷。
- 文档：`docs/d3-judge-v2-2026-12-19.md` §7；临时产物 `D:/workstation/.tmp/{llm-,d3-llm-}2026-12-*.json`（未入库）。
- 独立提交（docs），未推送（等用户确认推送）。

---

## D4 已交付（2026-12-19，独立提交）

- 用户指令：「D4 和 D5 都做了吧」。D4 素材门禁全部落地，默认开，独立开关回退。
- 新增 `lib/services/enrich/lang-gate.ts`（`isNonChinese`：CJK 占比 <0.15 且拉丁词 ≥4；`isValidTitle`：≥4 码点且含字母/汉字；`isTruncatedSummary`：空/<12 字/日期/省略号/破折号/披露日期尾；`stockNoiseReason`：Investing.com/CNBC/Playboy 黑名单、A 股「附股」、非中文稿）、`lib/services/enrich/cross-day-gate.ts`（非 IPO 近 3 日 URL/归一化标题命中 → `mark|drop|off`，IPO 恒 mark；drop 清悬空 must_read 引用）、`scripts/d4d5-replay.ts`。
- `validator.ts`：R13 升 block（仅无 CJK 且拉丁词 ≥4）、新增 R14 标题合法性 / R15 摘要截断为 block、`isAllowedTag` 放行 `状态:xx`。`pipeline.ts::degrade()`：R13/R14 丢条；**R15 按拍板 D=② 保留标题、清空摘要并置 `summaryCleared=true` 留痕**（`ReportItem` 新增 `summaryCleared?: boolean`；R15 复验跳过留痕条目）；`prompts.ts` PASS2 补「summary 不得以日期/破折号/省略号截断/留空」。`side-stock-news.ts`：`stockNewsRelevant` 先过 `isStockNewsNoise`（`MATERIAL_GATE` 开时；A 股不豁免）。`pipeline/index.ts` ⑦.7b 接线跨日门禁（读 `loadRecentReportSections(ctx.date,3)`），`render/report-item.ts` 展示续报徽章。`scripts/lib/judge-audit-lib.ts` K8 跳过 `summaryCleared` 留痕（口径卡 C17，D0 基线 6 条不变）。
- 开关：`MATERIAL_GATE` 默认开（`off/0/false` 回退）；`CROSS_DAY_ACTION` 默认 `mark`（`off` 不处理、`drop` 删除）；配置在 `defaultConfig()`。
- 回检（`docs/d4-material-gate-2026-12-19.md`）：4 期 sections 135→133（R13 丢 12-16 英文稿 1、R14 丢 12-19「每」1、R15 清 3 条道元工业截断摘要保留标题）；stock_news 7/30→0/23；12-17 非 IPO 跨日重复 3 条标续报（12-18/19 0 条；IPO 每日 8/11/12 条只标）；K8 sections 6→0、K8 stock 7/30→0/23；被处置 5 条 + stock 7 条 + 跨日 3 条逐条人工审**误杀 0**。
- 测试：新增 `tests/lang-gate.test.ts`、`tests/cross-day-gate.test.ts`、`tests/d4d5-replay.test.ts`；更新 `tests/validator.test.ts`、`tests/stock-news-relevance.test.ts`、`tests/judge-defaults.test.ts`、`tests/render.test.ts`。全量 `npm test` 1303 例：1288 过 / 15 失败（与既有基线一致）；`tsc --noEmit`、`architecture:check` 通过。
- 回退：`MATERIAL_GATE=0`、`CROSS_DAY_ACTION=off`（或切 `drop`）；独立于 D5 开关。
- 独立提交，未推送（等用户确认推送）。

---

## D5 已交付（2026-12-19，独立提交）

- 新增 `lib/services/enrich/ipo-stage.ts`（审核状态词表 + `ipoStatusOf` + `ipoImportanceOf`：注册生效/上市/过会→3 每日 ≤1；提交注册/问询中/招股/申购→2；辅导验收/辅导工作完成/辅导备案/已受理/其他→1；`applyIpoLayer` 加 `tags:["状态:xx"]` 并按 imp↓→状态优先↑→日期↓→原序重排）、`lib/services/assemble/insight-consistency.ts`（`checkInsightContradiction` / `auditInsights` / `attachInsightAudit`）、`scripts/tech-funnel.ts`。
- 接线：`side-gd-ipo.ts`（今日/滚动存量均 `applyIpoLayer`，`IPO_LAYER` 开时）、`assemble/importance.ts`（已带 `状态:` 的 IPO 板块跳过重标）、`executive-summary.ts`（矛盾命中只 warn + `watch` 不丢条；`ExecInsight.watch` 序列化）、`side-exec-summary.ts`（传 `insightConsist`）、`full.ts`（tech `alwaysShow: techEmpty!==false`，空态「今日暂无科技前沿」）、`markdown.ts`/`render/index.ts`（空 tech 小节）、`pipeline/index.ts`（⑦.6 前 tech 漏斗日志；`checkSectionCoverage` tech 连续 ≥2 日 0 条 `::warning::`；⑦.9b 洞察审计落 `report.insightFunnel.audit`；render 透传 `techEmpty`）。
- 开关：`IPO_LAYER` / `TECH_EMPTY` / `INSIGHT_CONSIST` 均默认开（`off/0/false` 各自独立回退）；`renderInjectionFromEnv` 透传 `techEmpty`。
- 回检（`docs/d5-tail-2026-12-19.md`）：IPO 四期 9/13/11/16 条全部 [1,2,3] 三档、每日 imp3=1、状态标签 100%（9/9、13/13、11/11、16/16），K9 IPO 分层 0/4→4/4；tech 4/4 天 md/html 显式空态 + 连续 2 日告警，`tech:funnel` 实测 14 个 tech 源全部 `enabled:false`（滚动池 tech 0 / 总 165/172/189/191，根因=源里没有，非漏斗砍）；洞察四期 23 条仅 12-18「银行板块集体回调」1 条命中矛盾（watch 不丢条），12-16/17/19 0 误报。
- 测试：新增 `tests/ipo-stage.test.ts`、`tests/insight-consistency.test.ts`、`tests/d4d5-replay.test.ts`；更新 `tests/render-invariants.test.ts`、`tests/render.test.ts`、`tests/gd-ipo-side-output.test.ts`（D5 默认分层断言）、`tests/judge-defaults.test.ts`（三开关独立回退）。全量 `npm test` 1303 例：1288 过 / 15 失败（与既有基线一致）；`tsc --noEmit`、`architecture:check` 通过。
- 口径卡：`docs/judge-criteria-change-log.md` §7 C15/C16/C17/C18（含前后实例与可选项）。
- 回退：`IPO_LAYER=0`、`TECH_EMPTY=0`、`INSIGHT_CONSIST=0` 各自独立。
- 待后续：12-20 真实 run `judge:audit --candidate` 复核 K9 达标；tech 源是否启停另行拍板；洞察观察 1 周无误报后再考虑是否升级处置。
- 独立提交，未推送（等用户确认推送）。

---

## D6 后续反馈：重点专题提级管理层关注（2026-12-20，独立提交）

- 用户指令：「我发现19号和18号，都有命中的重点经营专题的内容，但应该没有被口播，这样，后续对于年度重点，季度重点的关键词命中的，需要提级到管理层关注那个板块里面去，也需要被口播。」
- 拍板（AskUserQuestion 三项）：① 命中口径 = **仅年度/季度 + S 级 + M3 标题关键词命中**；② 展示与口播 = **多条并列**（管理层关注最多 3 条：提级置顶、原 LLM 关注顺延，页面全部渲染、口播逐条念）；③ 生成方式 = **LLM 优先 + 规则兜底**。
- 新增 `lib/services/assemble/focus-attention.ts`：`isPromotableHit` / `focusPromotionTargets`（年度→季度 → grade → importance↓ → 原序 → URL；每日 ≤3）/ `fallbackAttentionFor`（规则条：`重点专题·{重点名}：{标题}` + 命中理由 + 事实 + 审慎意义，`promoted_focus`、`domains`/`source_urls` 可回溯）/ `mergeFocusAttention`（LLM 覆盖条置顶并标 `promoted_focus`，未覆盖规则补位，其余 LLM 顺延，截断 3）。
- `lib/services/assemble/attention.ts`：候选池新增 `kind:"focus"`（排最前；同 URL 必读/商机/风险候选去重；上限 14→16）；prompt 第 10 条要求为每个重点候选输出管理关注；`parseAttention` 仅对引用 focus 候选的条目豁免复述检查；`buildAttention` 支持 `focusAttention` 并在 LLM 未覆盖/异常/无端口时规则兜底。
- 展示与口播：`decision-view.ts` 管理层关注支持主卡 `.dv-attn-top` + 后续 `.dv-attn-more > .dv-attn-item`（提级条 `dv-chip-focus`「重点专题命中 · {名}」）；`decision-briefing.ts` 多条口播「一是…；二是…。」（单条保持旧格式）；`pipeline/index.ts`、`scripts/takeaway.ts`、`scripts/tts-decision.ts` 透传 `attentionMulti`。
- 开关：`FOCUS_ATTENTION` 默认开（`off/0/false` 回退：不塞 focus 候选、不补位、页面/口播只取第 1 条）；`ATTENTION_ENGINE=0` 仍整块关管理关注。
- 回检（`docs/d6-focus-attention-2026-12-20.md`，`npm run judge:focus-replay`）：18/19 日真实产物各命中 1 条年度 S 级 M3（小微普惠）；提级后 12-18 `attention` 1→2 条、12-19 2→3 条，原 LLM 关注 0 丢失；页面主卡 1 + 后续 1/2、提级标 1；口播由只念第 1 条变为「一是重点专题·小微普惠…；二是…（；三是…）」；汇总 2/2 命中、2/2 提级入管理层关注、2/2 口播覆盖。
- 测试：新增 `tests/focus-attention.test.ts`（8 例）；更新 `tests/decision-briefing.test.ts`、`tests/decision-view.test.ts`、`tests/judge-defaults.test.ts`（`ENV_KEYS` 9 个）、`tests/takeaway-script.test.ts`。全量 `npm test` 1314 例：1299 过 / 15 失败（与既有基线一致）；`tsc --noEmit`、`architecture:check` 通过。
- 口径卡：`docs/judge-criteria-change-log.md` §8 C19/C20。
- 回退：`FOCUS_ATTENTION=off`；独立于 D4/D5 开关。
- 独立提交，未推送（等用户确认推送）。
