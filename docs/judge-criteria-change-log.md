# 口径变更台账：判断层整改（D1–D6）

- **日期**：2026-12-19
- **依据**：用户 2026-12-19 21:19 指示——「后续导致口径变化的，必须举例告诉我变化前后的内容分别是什么，辅助我判断」
- **配套**：`docs/plan-2026-12-19-judge-layer-remediation.md`（计划）、`docs/judge-audit-2026-12-19.md`（基线）
- **约定**：本文件只记录「会改变判定/输出口径」的改动；每次交付前把新增口径按同一张卡补进来，**先给例子再改代码**；不影响口径的实现细节（重构/性能/测试）不在此列。

## 0. 口径卡格式（每次交付都按这 6 栏写）

| 栏 | 内容 |
|---|---|
| ① 口径名 | 一句话，读者一眼知道在说哪条规则 |
| ② 旧口径 | 现行实现位置（文件:行）+ 判定/文案原文 |
| ③ 新口径 | 改后位置 + 判定原文（含开关名） |
| ④ **前后实例** | 同一批真实材料下：旧输出是什么原文 → 新输出是什么原文（含被保留/被拦/被改写的条目标题、URL 尾、条数） |
| ⑤ 影响面 | 4 日夹具（12-16～12-19，135 条）合计受影响条数/天数；KPI 从多少变到多少 |
| ⑥ 可选项 | 若有多个合理口径，列 2~3 个选项 + 各自前后例子，等用户拍板后再锁定 |

---

## 1. 已可预见的 9 处口径变化（按 D1→D5，全部先给例子）

### C1 · 判断层引用边界：从「2 日池/历史库」收紧到「当日终稿 sections」（D1）

- **旧口径**：`executive-summary.ts` 的 `knownUrl` / `resolveInsightSources` 在**2 日 exec 池**（含 kept 兜底、历史补位、未过展示限额的条目）内匹配；引用只要在两日池里就算"可追溯"。R1 只校验 PASS2 的 sections vs 输入池，不管判断层。
- **新口径**：所有判断层 URL（priorities / must_read / insights.sources / risk / attention / hero 引用）必须 ∈ 当日终稿 sections 的 URL 集；越界即剥离并记 `report.judgeTrace.dropped[]`。
- **前后实例（12-17）**：
  - 旧：冠军 `priority#1`「一线房价同比由降转涨」与 `must_read#2`「一线房价同比由降转涨」，URL = `cnfin.cn/…/20261216/4509521_1.html`（12-16 旧稿，**不在 12-17 的 33 条 sections 里**；12-17 当日楼市只有 `[policy_market imp=2] 新华时评｜努力稳住房地产市场，这个"稳"字怎么看 4510109`）。
  - 新：这两条被剥离；12-17 的 priority 数 3→2（外债额度、新华时评），must_read 3→2。**D1 单独上线会出现"重点只剩 2 条"的中间态**（D2 簇分槽会补回 4 条）。
- **影响面**：4 日越界引用 11/57 = 19.3%（洞察 7 条 + 12-17 priority/must_read 各 1 + 12-17/12-18 attention 来源各 1）；`judge:audit` K1 → 0。

### C2 · 越界洞察的处置：保留展示 → 整条剥离（D1）

- **旧口径**：`insights` 来源用 `knownUrl` 在池内硬匹配；即使来源不在当日 sections，洞察照常展示（读者点不到来源）。
- **新口径**：先剥离越界 source；**一条洞察若 0 个来源 ∈ sections → 整条丢弃**（并记 `dropped`）。当日重生成（D3）时改由簇 ref 生成，从源头保证 ∈ sections。
- **前后实例**（7 条越界洞察均为"仅 1 个来源且当日无同题替代条目"）：
  - 12-16 `insights[0]` 六大行年末集体发声（来源 `stcn.com/…/4382568`，OUT）→ 新：丢弃；
  - 12-16 `insights[4]` 支付"软联通"落子澳门（`4380911`，OUT）→ 新：丢弃；
  - 12-17 `insights[2]` 6 亿基金资产待确权（`guancha.cn/…912666`，OUT）、`insights[4]` 年末不良贷款密集挂牌（`912715`，OUT）→ 新：丢弃；
  - 12-18 `insights[1]` 外资行亚洲架构调整（`21jingji…099f2e…`，OUT）、`insights[2]` 港股银行股续跌叠加网络攻击（`sina…inkekxit1663491`，OUT）→ 新：丢弃；
  - 12-19 `insights[4]` 大消费板块政策信号密集（`stcn.com/…/4386093`，OUT）→ 新：丢弃。
  - 查过当日 sections 标题+摘要：上述 7 个主题在当日**均无**同题条目可改挂（0/7）。
- **影响面**：洞察条数 23 → 16（12-16 6→4、12-17 6→4、12-18 6→4、12-19 5→4）。
- **待拍板 A**：①整条丢弃（默认，K1 最干净）；②保留洞察但标"来源未入稿"（K1 不降）；③D1 先 shadow 不丢，等 D3 同源重生成一次性解决（**中间态洞察会阶段性变少**）。建议 ①+在与 D3 之间尽量缩短间隔。

### C3 · 必读基础 3 条的候选资格（方案 2，D1）

- **旧口径**：`exec-guard.ts` 必读候选按 `scoreDualPerspective` 宏观视角分排序（欧央行类 100 分），**不校验 tier / 降档信号**。
- **新口径**：基础 3 条候选必须 `tier ∈ {must_read, insight}`（`drop`/`context` 只能进扩展槽或不进）。
- **前后实例（12-19）**：
  - 旧：冠军 `must_read[0]` =「欧洲央行年内三度加息至2.75%，上调通胀预测强化后续紧缩押注」（`912961`，imp=1），宏观视角分 100 → 排必读第 1；
  - 修 `496c219` 后复算该稿：`scoreBranchRelevance` 43 分、`tier=context`、信号"泛国际宏观稿（权重 1.0→0.5）" → 新口径把它挡住，顺延到下一条 must_read 档条目。
- **影响面**：12-19 必读第 1 位换人；`tests/global-macro-downgrade.test.ts` 4 例继续过。

### C4 · 重点槽分配：从「must_read 前 5 借、LLM 自选」到「按簇分槽、每簇 ≤1 槽」（D2）

- **旧口径**：`brief.ts:64` `collectBriefCandidates = report.must_read.slice(0,5)`；LLM 自由选 3~5 条，可同簇多条。
- **新口径**：终稿 sections 全量聚类 → 簇分 = 条数 × 最高 imp；重点固定 4 槽，每簇 ≤1 槽（簇 <4 取实际数）；候选 = 簇代表（含成员标题/条数/tab/imp）。
- **前后实例**：
  - 12-19 旧 `priorities[4]` = ①金融消保新规落地，投诉考核趋严（`626bddb`）②监管剑指代理维权与征信修复黑灰产（`4d0b863`）③欧央行年内三度加息至2.75%（`912961`）④沪市REITs迎统一标尺（`103497594`）→ ①②同簇占 2/4 槽；
    新 = ①金融消保"考核+打黑"双线收紧（**1 槽**）②银行理财年末遇冷：37 只募集折戟、442 款提前终止（`912972` 簇，3 条材料）③广州本地：省金融系统会议+小微培训（`4387970/4387567/4386567`）④财富配置端（REITs `103497594` + 个人养老金）。
  - 12-16 旧 `priorities[3]` = 社零0.5%（`955554289`）、外汇新政（`4382546`）、跨境资金净流入（`4509328`）→ 后两条同簇占 2/3；新 = 理财回撤簇 / 跨境簇 / 流动性簇（逆回购+M2）/ 楼市簇（房价+房企发债）。
- **影响面**：K2 最大簇进重点 0/4 → 4/4；K3 同簇重复 3/4 → 0/4；K4 policy 13/13 → ≤2/4。

### C5 · 必读与重点解耦（D2）

- **旧口径**：priorities 候选来自 must_read → 4/4 天 `must_read` 与 `priorities` URL 集合完全相同（仅换序）。
- **新口径**：重点槽按簇分（业务/本地/IPO 簇可入槽）；必读另按宏观/政策面筛 ≤4 条；两者不得同集合、**重合 ≤2**。
- **前后实例（12-16）**：
  - 旧：`must_read` 3 条 = {跨境净流入、社零0.5%、外汇新政} ≡ `priorities` 3 条（同集合）；
  - 新：重点 4 条含理财簇（非 policy 宏观面），必读 4 条按宏观面另选，重合 1~2 条。
- **影响面**：K5 同集合 4/4 → 0/4。
- **待拍板 B**：挑战者金标自身 12-16、12-18 两天必读与重点仍是同集合（重合 4/3/4/3）——「重合 ≤2」是比金标更严的新口径，是否照此执行？（建议执行，否则 K5 无意义。）

### C6 · 条数固定（D2/D3）

- **旧口径**：`brief.ts` MIN 3 / MAX 5，抽到几条算几条：冠军重点 3/3/3/4 条（4 日），必读 3/3/3/4 条。
- **新口径**：重点固定 4 条（簇 <4 取实际）；必读目标 4 条（上限 5 不变）。
- **前后实例**：12-17 旧重点 3 条（且 P1 越界）→ 新 4 条；12-17 旧必读 3 条 → 新 4 条；12-19 旧必读 4 条 → 新 4 条（从"偶发 3 条"变"稳定 4 条"）。
- **影响面**：重点条数 4/4 天 = 4；必读 4/4 天 = 4（够材料时）。

### C7 · 导语 / 核心判断同源 + 字数上限（D3）

- **旧口径**：`hero_line` 由 exec LLM 生成（12-17 134 字，三方面式）；`core_judgment` 由 brief LLM 另一次生成；core 为空 → 整块 brief 丢弃，页面 `dv-core-text` **回退展示 hero_line 原文**（12-17 实测相等：`今天主要看三个方面：楼市与信贷，一线房价转涨、社融少增近九千亿；…`）。
- **新口径**：一次同源 LLM 产出 hero + core + priorities + must_read + insights；L4 校验 `hero 方面 ∩ priorities 簇 ≥2`；core 非空、与 hero 相似度 <0.6、**长度上限待定**；失败重试→`fallbackJudge`，不再回退 hero 原文。
- **前后实例（12-17）**：
  - 旧：页面"核心判断"整段 = 导语原文「今天主要看三个方面：楼市与信贷，一线房价转涨、社融少增近九千亿；跨境与汇率，美联储加息预期突变、科技企业外债额度放宽；财富与存款，居民存款多增九千九百亿、QDII限购。」（134 字，复读导语）
  - 新（挑战者口径）：「年末"跨境开放 + 低利率"两条线同时推进：跨境融资与支付场景扩容（科技企业外债额度放宽、横琴跨境支付通）给跨境客群打开窗口；利率下行让理财净值回血，但存款没搬家、QDII 限购说明客户风险偏好仍低，收益预期管理比推产品更重要；合规端互金协会通报与保险代理人 AI 红线，要求渠道与销售环节同步自查；六大行 2027 投向"六张网"可作对公与零售联动的提前参照。」（181 字）
- **待拍板 C（重要）**：计划 L4 写的「core ≤90 字」会**拦掉挑战者 4/4 天**（挑战者 core 实测 133 / 181 / 187 / 189 字）。三选一：
  - ① 硬上限 ≤90 字：12-19 需从 133 字压到 90 字，示意：「年末零售主线在合规与财富信任两端承压：投诉考核与代理维权黑灰产新规同步落地，投诉受理流程面临重排；理财募集遇冷、净值披露趋严，代销从"卖得出"转向"留得住"；本地看政银对接与小微。」（90 字，删掉了"外部利率与 REITs"与"土地回暖"）；
  - ② 上限放宽到 150 字（12-19 133 字可原样过；12-16 189、12-17 181、12-18 187 仍需压 30~40 字）；
  - ③ 不设硬上限，只做「≥60 字 + 非空 + 与 hero 相似度 <0.6 + 覆盖 ≥2 个重点簇」（推荐：匹配挑战者实际形态，防复读已有 L4）。
- **影响面**：K6 4/4 天一致；K7 core 空/复读 0/4。
- **拍板落地（2026-12-19）**：用户选 **③ 不设上限**；实现与前后实例见 §5 C13（L4 改为 ≥60 字 + 非空 + 相似度 <0.6 + 覆盖 ≥2 个重点簇；K7 回检由 `>90 字` 改为 `<60 字`）。

### C8 · 素材门禁：非中文 / 残缺 / 跨日旧稿 / stock_news（D4）

> ✅ **已交付（2026-12-19）**：落地口径卡 C15（`MATERIAL_GATE` / `CROSS_DAY_ACTION`，含拍板 D=② 保留标题+清空摘要）；回检见 `docs/d4-material-gate-2026-12-19.md`。

- **旧口径**：R13 英文只 warn；无 title/summary 必填与截断校验；跨日重复允许再入；`stock_news` 无语言/来源过滤。
- **新口径**：非中文稿（CJK 占比 <0.15 且拉丁词 ≥4）丢弃；标题 <4 码点/单字/纯符号丢弃；summary 以日期/省略号截断或 <12 字 → **按拍板 D=② 保留标题、清空摘要（`summaryCleared` 留痕）**；stock_news 加来源黑名单+语言判定+「附股」过滤；非 IPO 跨日重复默认 `mark`（打"续报"标，不删；可切 `drop`）。
- **前后实例**：
  - 12-16 `biz_insight#8`「Where Are They Now? SpaceX And Anthropic Up As 2026 Winds Down, But Other IPO Newcomers Posted Mixed Results」（Crunchbase News，imp=2）→ 旧：保留为业务启示第 8 条；新：丢弃（sections 29→28）。
  - 12-19 `policy_market` 第 5 条 标题「每」、summary 空（`…/103497495.html`）→ 旧：保留展示「每」；新：丢弃（policy 12→11）。
  - 12-17 `ipo` 道元工业「(辅导验收)」summary 尾部「披露: 2026-12-」→ 旧：展示截断句；新：按拍板 D=② 保留标题、清空摘要（`summaryCleared=true` 留痕）。
  - 12-17 跨日重复 3 条：`4382698`「全域市级统一法人改革再落地 贵州农信系统"1+9"两级架构成型」（12-16 `biz_insight imp=1` → 12-17 `policy_market imp=2`）、`4382680`「发债重启释放政策暖意 多家房企化债取得新进展」、`1956213920`「习近平将同美国总统特朗普举行会晤」→ 旧：原样再入；新：打「续报」标（`CROSS_DAY_ACTION=mark`），可选 `drop`（3→0）。
  - `stock_news` 旧直接展示 7/30 英文/附股：12-17 `sn[6]` Investing.com「MillerKnoll Q2 FY27 slides…」；12-18 `sn[6..8]` Investing.com ×3「BoE rate pause…」「Micron FQ1 2027 slides…」「Generation Income Properties…」+ `sn[1]` 东财「豆包世界模型"接棒"Astra！物理AI站上风口(附股)」；12-19 `sn[6]` CNBC「Anthropic is set to join the Nasdaq-100…」、`sn[7]` Investing.com「Playboy completes Miami Beach hotel…」→ 新：黑名单/语言判定后剔除，7/30 → 0。
- **影响面**：sections 残缺/噪音 6 条 → 0；stock_news 7/30 → 0。

### C9 · IPO 分层 / tech 空 tab（D5）

> ✅ **已交付（2026-12-19）**：落地口径卡 C16（`IPO_LAYER` / `TECH_EMPTY` / `INSIGHT_CONSIST`）；回检见 `docs/d5-tail-2026-12-19.md`。

- **旧口径**：`sections.ipo` 全部 importance=2（4 期 13/9/11/16 条全 2），无状态标签；tech `alwaysShow:false`，空则 tab 消失（12-17 md 无科技前沿小节）。
- **新口径**：IPO 按审核状态建议 importance：注册生效/过会/上市 → 3（每日 ≤1）；提交注册/问询/招股/申购 → 2；辅导备案/辅导验收/受理 → 1；条目加 `tags["状态:xx"]`，按状态分层排序。tech `alwaysShow:true` + 空态文案「今日暂无科技前沿」；连续 2 日 0 条告警。
- **前后实例（12-18 IPO 11 条）**：
  - 旧：全部 imp=2（含「龙行天下：IPO注册生效（拟主板）」「云洲智能：IPO问询中（拟科创板）」「华普微：IPO提交注册（拟创业板）」「广东彩龙新材料（辅导备案）」）；
  - 新：「龙行天下：IPO注册生效」→ imp=3 置顶；「云洲智能：IPO问询中」「华普微：IPO提交注册」→ imp=2；「广东彩龙新材料（辅导备案）」等 → imp=1；tags 带「状态:注册生效 / 问询中 / 提交注册 / 辅导备案」。
  - 12-17 旧 md/html 无科技前沿小节 → 新：出现「科技前沿」tab + 空态文字「今日暂无科技前沿」+ 告警。
- **影响面**：K9 IPO 分层 0/4 → 4/4；tech 空 tab 隐性消失 → 显式空态。

---

## 2. 待拍板汇总（影响口径锁定）

| 编号 | 待定口径 | 选项 | 拍板（2026-12-19 21:24） |
|---|---|---|---|
| A | 越界洞察处置 | ①整条丢弃（23→16）②保留+标来源未入稿 ③D1 只 shadow 等 D3 | ✅ **①整条丢弃**（并尽量缩短 D1→D3 间隔） |
| B | 必读∩重点 重合 ≤2 | 执行 / 放宽到"不得同集合"（重合 ≤3）/ 折中 ≤3+非重点簇设门 | ✅ **①「不得同集合」**（用户 21:33：旧挑战者内容更好、重要性更高；不强制执行重合 ≤2）。数据支持：挑战者必读 imp 均值 2.50/2.25/1.75/2.25（5 条 imp=3），被换入的非重点候选全为 imp=2（均值 2.0） |
| C | core_judgment 长度上限 | ①≤90 字 ②≤150 字 ③不设硬上限 | ✅ **③不设硬上限**：改为「≥60 字 + 非空 + 与 hero 相似度 <0.6 + 覆盖 ≥2 个重点簇」；L4 取消字数上限 |
| D | 截断摘要条目 | ①整条丢 ②保留标题+空摘要 | ✅ **②保留标题、清空摘要**（条目仍入 sections，摘要留空） |

### B 的效果差异（供拍板，拆成 URL 级 vs 簇级口径）

- 现状基线：冠军 4/4 天 `must_read` 与 `priorities` **同集合**；挑战者金标 URL 级「同集合 2/4（12-16、12-18）、重合 4/3/4/3」，但**簇级 4/4 天 = 必读 4 条全部取自 4 个重点簇**（每簇 1 条）。
- **口径①「不得同集合」**（URL 级，只禁完全相等）：冠军每天只需换 1 条 URL 过关；挑战者 12-17/12-19 已满足，12-16/12-18 各换 1 条同簇稿即可。**漏洞：同簇另一篇 URL 即可破同集合（如 12-19 把 `626bddb` 消保考核换成同簇 `4511154`「金融监管总局：推动金融消费投诉处理从被动响应向主动防控转变」，重合 3、不再同集合，但必读仍 4/4 来自重点簇）→ 读者感知不到区别**。
- **口径②「重合 ≤2」**（按簇）：4/4 天必读至少 2 条来自非重点簇 —— 12-16 旧必读 {理财回撤、外汇新政、逆回购、房价}（4/4 重点簇）→ 保留 2 + 换入「社零 0.5%」（`955554289`, policy imp=2）、「银保开门红」（`…261215`, biz imp=2）；12-17 旧 {外债额度、横琴支付通、10Y国债、互金通报} → 换入「新华时评稳楼市」（`4510109`）、「社融少增 8915 亿」（`912548`）；12-18 旧 {养老金倒计时、楼市新模式、支付牌照、券商试点} → 换入「持卡量 7.3 张/淘汰 ATM」（`7376970`）、「11 月理财缩水 6350 亿」（`1616231`）；12-19 旧 {消保考核、代理维权、理财瘦身、省金融会议} → 换入「上海空壳骗贷黑灰产」（`524d4042`）、「交行社保港澳」（`527907952`）。**效果：必读出现"重点之外的宏观/客群视角"；代价：2 条必读可能落在低簇分条目上（银保开门红、交行社保均仅 1 条材料 imp=2），分量弱于重点**。


---

## 3. D2 交付口径卡（2026-12-19 22:05，已实现；默认值已于 22:20 切 enforce，见 §4）

> 对应计划 D2「簇分槽 + 必读/重点解耦」。开关 `JUDGE_CLUSTER=off|shadow(默认)|enforce`；`0/off` 回旧口径，`1/enforce` 生效。

### C4 · 重点槽分配：从「must_read 前 5 自由选 3~5 条」→「终稿 sections 聚类 → 每簇 1 槽、固定 4 槽」

- **口径修正（实现时实测发现，需你知晓）**：计划稿写的「复用 isSameTopic 聚类」**单用不成立**——isSameTopic 只认「同一事件」（共享主体锚 + 锚 Jaccard≥0.8 / 标题 Dice≥0.55），四期夹具实测 29/33/33/39 条 → 29/33/33/37 簇（几乎全单条），如 12-16「11月理财规模回撤约1万亿元」「11月末14家理财公司缩水8000亿」「R2级破净率超17%」「四季度480只募集失败」4 条互相不共享主体锚/数字锚（Jaccard 0.33~0.5、Dice 0.04~0.21），不会并簇。
- **实际口径**：`clusterSections` =「同事件（isSameTopic）」∪「同主题（仅标题命中 `THEME_RULES`，如 理财|净值|破净|固收|债基|基金|存款|国债|QDII|黄金|REITs|分红险|银保 → wealth）」；IPO tab 不走主题并簇（16 条拟 IPO 各是独立公司），仅同事件合并。簇分 = 条数 × 最高 importance；簇排序 = 簇分↓ → 条数↓ → 最早出现↑。
- **前后实例（12-16，同一批 29 条）**：
  - 旧（isSameTopic 单用）：29 个簇、理财 4 条+银保 1 条互相独立（各 n=1，score 3/2/2/2/2）。
  - 新（+主题词表）：`c1/wealth n=5 maxImp=3 score=15` = 5 条（4 理财+分红险银保），代表 =「11月理财规模回撤约1万亿元，'固收+'成失血重灾区」；其后 c2/property n=3（一线房价×2+房企发债）、c3/crossborder n=2（外汇新政+跨境资金净流入）、c4/consume n=2、c5/monetary n=2（M2+逆回购）。
  - 12-17：c1/wealth n=6（10Y国债/黄金/QDII/债市/存款/社融，score 12）、c2/crossborder n=2（外债额度+横琴）、c3/bigsix n=2（六大行两篇，isSameTopic 没并上，靠新增 bigsix 词条并簇）、c4/property n=2；「美联储加息」不并入跨境（overseas 主题单条）。
  - 12-18：c1/pension n=3（个人养老金，maxImp=3）、c2/wealth n=3、c3/local n=2、c4/property n=2。
  - 12-19：c1/compliance n=4（黑灰产新规 imp=3 + 投诉考核 + 空壳骗贷 + 代理维权，score 12）、c2/wealth n=5（理财 3 + 广东债市 + REITs）、c3/local n=4（省金融会议+小微培训+越秀拿地+交行社保）、c4/overseas n=2（超级央行周+欧央行）。
- **重点输出变化（12-16 实例）**：
  - 旧 priorities（冠军，3 条）：①11月社零仅增0.5% ②外汇新政下月生效减负出海 ③11月跨境资金保持净流入（③与②同簇占 2 槽，理财大簇 0 槽）。
  - 新 priorities（enforce 模拟 top4 簇）：①理财回撤簇（5 条材料，m1）②楼市簇（3 条，m2）③跨境簇（2 条，m3）④消费社零簇（2 条，m4）；固定 4 条、每簇 1 槽。
- **影响面**：四期模拟 K2 最大簇进重点 4/4；K3 同簇重复 0/4；重点条数 4/4；K4 policy 槽 8/16（3/2/1/2）——**12-16 为 3/4 未达每日 ≤2/4**（挑战者金标同日也是 3/4，4 日合计 2.0 槽/天优于金标 2.5），未强设非 policy 保底槽（会把弱稿塞进重点），等真实 run 再定。
- **可选项**：若你希望每日硬性 ≤2 个 policy 槽，可在 parse 层加「非 policy 保底 1 槽」（12-16 实例：第 4 槽从消费社零换成 biz 单条「Where Are They Now? SpaceX…」等更弱稿）——代价明显，暂未做。

### C5 · 必读与重点解耦：从「候选 = must_read 前 5」→「候选 = 全板块簇代表」「不得同集合」

- **旧口径**：`collectBriefCandidates = report.must_read.slice(0,5)`；四期冠军 must_read 与 priorities 100% 同集合（仅换序）。
- **新口径**：`collectClusterBriefCandidates = clusterSections 前 8 簇代表`，候选覆盖全部 sections（不再依赖 must_read）；prompt 附【今日必读】清单并写明「priorities 不得与必读完全同集合，若恰好相同保留 3 条、第 4 条换簇分最高的非必读候选簇」；若 LLM 仍返回完全同集合，`divergePriorityFromMustRead` 确定性替换末槽（样例：12-16 若重点={u1..u4} 恰为 4 条必读 → 第 4 槽换成 m5「M2余额超360万亿元…」的候选，告警日志「⚠️ 重点与必读完全同集合…」）。
- **前后实例（12-16）**：
  - 旧：must_read = priorities = {11月跨境资金保持净流入、11月社零仅增0.5%、外汇新政下月生效减负出海}（完全同集合）。
  - 新（模拟）：重点 4 簇 = {理财回撤(4417370)、一线二手房房价(4509521/912485/4382680 簇代表)、外汇新政(4382546 簇代表)、社零0.5%(955554289 簇代表)}；与冠军 must_read 仅「社零、外汇新政」2 条重合（非同集合）。
- **影响面**：K5 同集合 4/4 天 → 0/4（结构性）；`ReportBriefPriority` 新增可选 `clusterId` 供回检。

### C6 · 条数固定：3~5 条 → 重点固定 4 条（候选簇 ≥4 时）

- **旧口径**：`BRIEF_MIN=3 / MAX=5`，抽到几条算几条：四期冠军重点 3/3/3/4 条。
- **新口径**：`BRIEF_CLUSTER_TARGET_PRIORITIES=4`；候选簇 ≥4 时必须凑满 4 槽（不足 4 槽视为整块不合格、只保留 core_judgment，沿用旧「不足则只留核心判断」行为）；同簇第二条在 parse 层丢弃并记日志。
- **前后实例（12-17）**：
  - 旧：重点 3 条「一线房价同比由降转涨（越界旧稿 4509521）/ 科技企业外债额度放宽至2000万美元 / 新华时评聚焦稳住楼市」，且 P1 引用不在当日 sections。
  - 新：固定 4 槽候选 = 理财簇 / 跨境外债额度簇 / 六大行簇 / 楼市时评簇（m1~m4）；D1 白名单后旧稿 4509521 已被剥离。
- **影响面**：重点条数 4/4 天 = 4；必读条数 `MUST_READ_PLAY_TARGET` 上限仍 5（本轮不动 exec/guard，D3 同源时统一；四期冠军必读 3/3/3/4 条由 LLM 输出决定）。

### 开关与回退（D2）

- `JUDGE_CLUSTER=off/0`：`buildBrief` 完全走旧候选/旧提示词/旧解析（零变化）。
- `JUDGE_CLUSTER=shadow`（默认）：多跑一次确定性聚类 + 日志 `🧩 簇候选（shadow，不改产物）：旧 N 条 must_read → 簇候选 8 个（命中旧候选 k/8；最高簇 c1「…」×n条）`，**产物零变化**。
- `JUDGE_CLUSTER=enforce/1`：簇候选 + 簇提示词 + 簇解析（同簇唯一、固定 4 槽、K5 守卫）。
- 成本：brief 提示词 +约 1.0~1.1k token/日（旧 938~1,182 → 新 1,976~2,197）；shadow 不增加 LLM token。

---

## 4. 默认开关切换：从 shadow → enforce（2026-12-19 22:20 用户拍板）

> 用户指令：「可以，默认切 enforce，推送这 3 个提交」。本次**不改任何判定逻辑**，只把已实现并回检通过的 D1/D2 从「默认 shadow（只记日志、产物零变化）」改为「默认 enforce（生效）」；D1 与 D2 的默认值分属两个独立提交，可分开 revert 或 env 逐项回退。

### C10 · D1 运行默认：判断层边界由 shadow → enforce

| 栏 | 内容 |
|---|---|
| ① 口径名 | D1 判断层引用白名单的**运行默认**由 shadow 改为 enforce |
| ② 旧口径 | `lib/orchestrator/index.ts::defaultConfig`：未设 `JUDGE_TRACE_GATE` → shadow（只记越界日志，产物=旧口径） |
| ③ 新口径 | 未设 env（或非法值）→ **enforce**；回退 `JUDGE_TRACE_GATE=shadow`（只记日志）或 `off`（不跑；off/0/false 均可）。`lib/pipeline/index.ts`、`lib/pipeline/side-outputs/side-exec-summary.ts` 的代码缺省回退同步改为 enforce |
| ④ 前后实例（12-17） | 旧：`priorities` 3 条 ①一线房价同比由降转涨（`cnfin…4509521`，12-16 旧稿、不在 12-17 sections）②科技企业外债额度放宽至 2000 万美元 ③新华时评｜努力稳住房地产市场（`4510109`）；`must_read` 3 条含同一篇 4509521；洞察 6 条。新：4509521 从 `priorities#1` 与 `must_read#2` 同时剥离（3→2、3→2），重点剩外债额度、新华时评 2 条；洞察 6→4（「6 亿基金资产待确权」「年末不良贷款密集挂牌」整条丢）。**12-17 单独看 D1 会出现重点只剩 2 条的中间态，D2 簇分槽后补回 4 条** |
| ⑤ 影响面 | 4 期 57 条判断层引用剥 11 条（19.3%）；洞察 23→16（12-16 6→4、12-17 6→4、12-18 6→4、12-19 5→4）；K1 7/23=30.4% → 0；12-17/12-18 attention 各剥 1 个越界来源但条目保留 |
| ⑥ 可选项 | 直接切默认（已拍板）；回退 `JUDGE_TRACE_GATE=shadow|off`，不影响 D2 开关 |

### C11 · D2 运行默认：重点簇分槽由 shadow → enforce

| 栏 | 内容 |
|---|---|
| ① 口径名 | D2 重点簇分槽（簇候选 top8 + 固定 4 槽 + 每簇 ≤1 槽 + K5 守卫）的**运行默认**由 shadow 改为 enforce |
| ② 旧口径 | `lib/orchestrator/index.ts::defaultConfig`：未设 `JUDGE_CLUSTER` → shadow（只记 `🧩 簇候选（shadow…）` 日志，brief 仍走 must_read 前 5 候选、3~5 条自由选） |
| ③ 新口径 | 未设 env（或非法值）→ **enforce**；回退 `JUDGE_CLUSTER=shadow`（只记日志）或 `off`（旧口径；off/0/false 均可）。`lib/pipeline/index.ts` 的 `clusterGate` 缺省回退同步为 `enforce`（`brief.ts` 直接调用未传时仍 off，仅函数级兜底） |
| ④ 前后实例 | 见下方 D2 实例表（12-16/12-17/12-19；12-17 为 D1+D2 叠加） |
| ⑤ 影响面 | K2 最大簇进重点 0/4→4/4；K3 同簇重复 3/4→0/4；K5 必读与重点同集合 4/4→0/4；K6 重点固定 4 条 4/4；重点中 policy 槽 13/13→8/16（12-16 仍 3/4，未加强制保底槽）；brief 提示词 +1.0~1.1k token/日 |
| ⑥ 可选项 | 直接切默认（已拍板）；回退 `JUDGE_CLUSTER=shadow|off`，不影响 D1 开关。未采纳「非 policy 保底 1 槽」（会把弱稿塞进重点，如 12-16 第 4 槽换成 biz 单条弱稿） |

**D2 实例（enforce 模拟，确定性回检见 `docs/d2-cluster-slot-simulation-2026-12-19.md`）**

| 日期 | 旧（冠军 must_read≡priorities） | 新（簇分槽 top4，每簇 1 槽） |
|---|---|---|
| 12-16 | 3 条：①11月社零仅增 0.5%（`955554289`）②外汇新政下月生效减负出海（`4382546`）③11月跨境资金保持净流入（与②同簇，占 2 槽） | 4 条：①理财回撤簇代表「11月理财规模回撤约1万亿元」②楼市簇「一线二手房八连涨止步」③跨境簇「外汇新政下月生效」④消费簇「11月社零+0.5%」 |
| 12-17 | 3 条：①一线房价同比由降转涨（`4509521` 越界）②科技企业外债额度放宽至 2000 万美元 ③新华时评稳楼市；**理财/六大行最大簇 0 槽** | 4 条：①理财簇「QDII申购调整潮」②跨境簇「外汇局放宽科技企业外债额度至2000万美元」③六大行簇「六大行圈定2027年重点投向」④楼市簇「新华时评｜努力稳住房地产市场」 |
| 12-18 | must_read 3 条：欧央行年内第三次加息（`103495843`）/ 券商跨境业务试点拟扩大（`4386076`）/ 人均持卡量7.3张继续增长（`7376970`）；与 priorities 同集合 | 4 条：①养老金簇「个人养老金年度缴存，倒计时！」②理财簇「债基半个月收复失地」③本地簇「广州民政事业发展十五五规划」④楼市簇「三大交易所打开房企发债增量通道」 |
| 12-19 | 4 条：①金融消保新规落地，投诉考核趋严（`626bddb`）②监管剑指代理维权与征信修复黑灰产（`4d0b863`，与①同簇占 2 槽）③欧央行年内三度加息至2.75%（`912961`）④沪市REITs迎统一标尺（`103497594`） | 4 条：①合规簇「剑指代理维权征信修复黑灰产」（4 条材料 maxImp=3）②理财簇「37只募集折戟442款提前终止」（5 条）③本地簇「广东省金融系统工作会议在广州召开」（4 条）④海外簇「岁末超级央行周鹰声来袭」（2 条） |

- 说明：12-16 金标簇为理财/楼市/跨境/流动性，本实现第 4 槽为消费簇（流动性簇在 m5，命中 3/4）；全量数字：K2 4/4、K3 0/4、K5 0/4（非同集合）、K6 4/4、K4 8/16。

---

## 5. D3 交付口径卡（2026-12-19 22:45，已实现；交付时开关 `JUDGE_V2` 默认 shadow，22:50 用户拍板切默认 enforce，见 §6）

> 对应计划 D3「同源一次 LLM 生成 + 一致性 lint L1~L8 + 重试 1 次 + 确定性兜底」。`JUDGE_V2=off|0|false` 回旧双路径；`shadow` 只体检不改产物；`enforce|1|on|true`（现默认）生效；未设或非法值 → 现为 `enforce`（交付时为 `shadow`，见 §6 C14）。回检明细见 `docs/d3-judge-v2-2026-12-19.md`。

### C12 · 判断层五字段：exec + brief 两次独立 LLM 分头生成 → 同源一次 LLM + lint L1~L8 + 重试/兜底

| 栏 | 内容 |
|---|---|
| ① 口径名 | 判断层五字段（`hero_line` / `core_judgment` / `priorities` / `must_read` / `insights`）由「exec 与 brief 两次独立 LLM 分头写」改为「同一次 LLM 从同一簇候选表同源生成 + 确定性 lint + 失败带问题重试 1 次 + 确定性兜底」 |
| ② 旧口径 | `lib/services/assemble/executive-summary.ts`（exec LLM）写 `hero_line` 与 `insights`；`lib/services/assemble/brief.ts`（brief LLM）写 `core_judgment` / `core_takeaway` / `priorities`（3~5 条自由选）/ `must_read` 校验；两条链路输入事实底稿不同（exec = 2 日池/终稿池，brief = must_read 前 5），互相不知道对方写了什么，失败时 core 空 → 整块 brief 丢弃、页面回退 hero 原文 |
| ③ 新口径 | 新增 `lib/services/assemble/judge-lint.ts` + `judge-v2.ts`。候选 = 终稿 `sections` 聚类 top8 簇代表（`[m1]…[m8]`，附同簇材料标题）；一次 LLM 输出 `{hero_line, core_judgment, core_takeaway?, priorities[{ref,short,what,impact,watch}], must_read[{ref}], insights[{topic,basis,impact,tag,segments,group,refs}]}`。**LLM 只允许返回 ref**：title/url/why 由系统按候选回填，未知 ref 与外部 URL 一律丢弃（`parseJudgeV2`）。<br>确定性 lint `validateJudge`：**L1** 所有判断层 URL ∈ 当日 sections；**L2** 重点固定 4 槽（簇 <4 取实际数）且每簇 ≤1 槽；**L3** 必读 1~4 条且不得与重点完全同集合（拍板 B=①）；**L4** hero 15~90 字、按「；」分 ≥2 方面且方面覆盖 ≥2/3（方面 ≤2 时全覆盖）、core 非空 ≥60 字（拍板 C=③ 不设上限）、与 hero 字符 bigram Dice <0.6、覆盖 ≥2 个重点簇；**L5** 洞察 4~6 条且每条 ≥1 个来源 ∈ sections；**L6** 洞察不得为纯市场观点（`isMarketViewInsight`）；**L7** 判断层文案（hero/core/priority 四段/insight 三段）不得含「建议/应当/应该/尽快/务必/抓紧/需尽快/需要尽快/重点推进/应立即/值得关注/值得重视/详见报告/持续跟踪」；**L8** 标题 ≥4 码点、必填字段非空、疑似截断拒绝。<br>失败把 `formatJudgeFeedback` 问题清单拼进 prompt 重试 1 次（`maxAttempts=2`，解析失败/LLM 抛错同样计一次）；两轮仍失败或 LLM 异常 → `fallbackJudge` 确定性兜底（簇分 top 取 4 槽、每簇 1 槽；必读从非重点簇补齐 4 条；hero 用主题标签「今天主要看N个方面：…」；core 由前 2 簇事实拼装；洞察取候选前 6 条），**永不为空、永不复读 hero**。enforce 时 `applyJudgeDraft` 写回并跳过 ⑦.13 旧 `buildBrief`；`shadow` 在 ⑦.16b 对成品只跑 `auditJudgeReport` 记日志；`off` 不跑 |
| ④ 前后实例（12-16～12-19；「新」为确定性兜底 `fallbackJudge` 在同一批夹具上的实跑产物，真实 LLM 产物待 12-20 真实 run 回检） | **12-16** 旧：hero 53 字「今天主要看三个方面：年末流动性，五千亿逆回购护航；理财货架，规模回撤约一万亿；跨境窗口，外汇新政下月生效。」；core 76 字「11月社零仅增0.5%…」；priorities 3 条（社零 0.5% / 外汇新政 / 11月跨境资金净流入，后两条同簇占 2 槽）；must_read 3 条（与重点完全同集合）。新：hero 30 字「今天主要看四个方面：财富理财；楼市住房；跨境外汇；社会消费。」；core 263 字（覆盖 3/4 重点簇，与 hero 相似度 0.01）；priorities 4 条（①11月理财规模回撤约1万亿元 ②一线二手房「八连涨」止步 ③外汇新政下月生效 ④11月社零+0.5%）；must_read 4 条（M2余额超360万亿元 / SpaceX IPO 追踪 / 监管总局明年重点工作 / 普惠金融指标报告，与重点重合 0）；insights 6 条。<br>**12-17** 旧：core_judgment 为空（brief 未生成）；hero 84 字；priorities 3 条（含 D1 应剥离的 4509521）；must_read 3 条；insights 6 条。新：hero 29 字「今天主要看四个方面：财富理财；跨境外汇；六大行；楼市住房。」；core 259 字（覆盖 QDII 限购与外汇局外债 2 簇，相似度 0.02）；priorities 4 条（①年末QDII申购调整潮 ②外汇局放宽科技企业外债额度至2000万美元 ③六大行圈定2027年重点投向 ④新华时评｜努力稳住房地产市场）；must_read 4 条（与重点重合 0）；insights 6 条。<br>**12-18** 旧：hero 73 字；core 76 字；priorities 3 条（券商跨境试点 / 欧央行第三次加息 / 人均持卡量7.3张）；must_read 3 条（同集合）；insights 6 条（D1 后 4 条）。新：hero 30 字「今天主要看四个方面：养老金融；财富理财；广州本地；楼市住房。」；core 238 字（覆盖 2/4，相似度 0.02）；priorities 4 条（①个人养老金年度缴存倒计时 ②债基半个月收复失地 ③广州民政事业发展十五五规划 ④三大交易所打开房企发债增量通道）；must_read 4 条（与重点重合 0）；insights 6 条。<br>**12-19** 旧：hero 73 字；core 70 字；priorities 4 条（消保考核 / 黑灰产，前两条同簇 / 欧央行 / REITs）；must_read 4 条（同集合）；insights 5 条。新：hero 30 字「今天主要看四个方面：合规消保；财富理财；广州本地；海外央行。」；core 265 字（覆盖 2/4，相似度 0.02）；priorities 4 条（①黑灰产新规 ②理财瘦身潮 ③广东省金融系统工作会议 ④岁末超级央行周）；must_read 4 条（与重点重合 1 条：黑灰产新规同时入 P1 与 M4，未同集合）；insights 6 条 |
| ⑤ 影响面 | 确定性回检（4 期 × lint L1~L8）：**4 期 lint 全部 0 问题**；K1 洞察越界 0/24、全引用越界 0/57；K2 4/4；K3 0/4；K4 policy 8/16；K5 同集合 0/4（各日重合 0/0/0/1）；K6 方面覆盖 4/4、3/4、4/4、3/4（均 ≥2/3，低于 2/3 为 0 天，全方面覆盖 2/4）；K7 core 空 0 天、问题 0 天、takeaway 空 0 天；兜底 core 238~265 字、与 hero 相似度 0.01~0.02。shadow 对冠军成品体检命中 7/7/5/3 条（共 22 条：L1 为 D1 已剥离范围、L2/L3 为旧 brief 条数/同集合结构问题、L4 为 hero 方面覆盖不足或 core 空、12-16 另有 1 条 L7 旧洞察空转句）。K8 残缺 6 条、K9 IPO 分层 0/4 与 D3 前一致（属 D4/D5）。判断层 LLM 调用 2 次/日 → 1 次/日，按计划估算判断层 token −8%~−10%，实测待 12-20 |
| ⑥ 可选项 | 交付时默认 `shadow`（只体检）；22:50 用户拍板切默认 `enforce`（见 §6 C14）：回退 `JUDGE_V2=off` 直接回旧 exec+brief 双路径，`shadow` 保留体检；非法值现回落 `enforce`。未采纳：交付时直接默认 enforce（无真实 LLM 产物回检）；不做兜底（LLM 挂时判断层为空） |

### C13 · K7 回检口径：core_judgment 超 90 字记问题 → 不足 60 字记问题（拍板 C=③，不设上限）

| 栏 | 内容 |
|---|---|
| ① 口径名 | `judge:audit` K7 的 `core_judgment` 长度判定由「>90 字记问题」改为「<60 字记问题（不设上限）」 |
| ② 旧口径 | `scripts/lib/judge-audit-lib.ts`：`if (codePointLen(core.trim()) > 90) coreIssues.push(\`core_judgment 超 90 字（…）\`)`；计划稿 L4 写「core ≤90 字」 |
| ③ 新口径 | `scripts/lib/judge-audit-lib.ts`：`if (codePointLen(core.trim()) < 60) coreIssues.push(\`core_judgment 不足 60 字（…）\`)`；`judge-lint.ts` L4 = 非空 + ≥60 字（不设上限）+ 与 hero 相似度 <0.6 + 覆盖 ≥2 个重点簇 |
| ④ 前后实例 | 挑战者金标 4 期 `core_judgment` 实测 133 / 181 / 187 / 189 字：旧 → 4/4 天均命中「超 90 字」，`coreIssueDays=4`；新 → `coreIssueDays=0`（且 4 期与 hero 相似度均 <0.6）。冠军 12-17 `core_judgment` 为空：旧/新均命中 1 天。兜底产物 4 期 238~265 字：新口径全部通过 |
| ⑤ 影响面 | `tests/judge-audit.test.ts` 挑战者断言改为 `coreIssueDays=0`、各日 `coreLen ≥60`、`heroCoreSim <0.6`；`scripts/lib/judge-audit-lib.ts` 注释同步；D3 兜底 4 期 K7=0 |
| ⑥ 可选项 | 拍板 ③（不设上限）；未采纳 ①≤90 字（会拦掉挑战者 4/4 天，需大改主判断）、②≤150 字（仍拦 12-16/12-17/12-18 三天） |

---

## 6. D3 默认开关切换（2026-12-19 22:50 用户拍板）

> 用户指令：「先切 JUDGE_V2=enforce，跑 judge:audit 复核真实产物」。本次**不改任何判定逻辑与阈值**，只把 D3 判断层 v2 从「默认 shadow（只体检、产物零变化）」改为「默认 enforce（生效）」。

### C14 · D3 运行默认：判断层 v2 由 shadow → enforce

| 栏 | 内容 |
|---|---|
| ① 口径名 | D3 判断层 v2（同源一次 LLM 生成 + lint L1~L8 + 失败重试 1 次 + 确定性兜底）的运行默认由 shadow 改为 enforce |
| ② 旧口径 | `lib/orchestrator/index.ts::defaultConfig`：未设 `JUDGE_V2`（或非法值）→ `shadow`：旧 exec + brief 双路径照常各调 1 次 LLM；⑦.16b 只对成品跑 `auditJudgeReport` 记日志，产物零变化 |
| ③ 新口径 | 未设 env（或非法值）→ **enforce**；回退 `JUDGE_V2=off|0|false`（旧 exec + brief 双路径）或 `shadow`（只体检）；`enforce|1|on|true` → enforce。`lib/pipeline/index.ts` 的 `judgeV2Gate` 缺省同步为 `enforce`。判定逻辑与阈值零改动 |
| ④ 前后实例（2026-12-19 真实报告 sections，39 条） | 旧（shadow，线上 12-19 旧产物）：hero 73 字「今天主要看三个方面：金融消保新规落地，投诉考核与黑灰产治理同步收紧；岁末央行周偏鹰，欧央行加息至2.75%；广州涉宅地底价成交，本地房企拿地回暖。」；core 70 字「年末零售合规压力集中：…」；priorities 4 条（消保考核 / 黑灰产，前两条同簇 / 欧央行 / REITs）；must_read 4 条（与重点同集合）；shadow 体检命中 3 条 lint（L1「大消费板块政策信号密集」越界洞察、L2 黑灰产同簇重复占槽、L3 必读≡重点）。新（enforce：**本机无 LLM 凭据**，replay 空响应下两次解析失败 → `fallbackJudge` 兜底；真实 LLM 同源产物待线上后端回检）：hero 30 字「今天主要看四个方面：合规消保；财富理财；广州本地；海外央行。」；core 265 字（覆盖 2/4 重点簇、与 hero 相似度 0.02）；priorities 4 条（①剑指代理维权征信修复黑灰产 ②37只募集折戟442款提前终止 ③广东省金融系统工作会议在广州召开 ④岁末超级央行周鹰声来袭）；must_read 4 条（与重点重合 1 条：黑灰产新规同时入 P1 与 M4，未同集合）；insights 6 条；L1~L8 通过 0 问题 |
| ⑤ 影响面 | 12-19 真实产物回检（`judge:audit --candidate`）：旧产物 K1 1/5、K1b 1/16、K2 0/1、K3 1/1、K4 4/4、K5 同集合 1/1（重合 4）、K6 2/3、K7 0、K8 3 条 / stock 2/8、K9 0/1。enforce 兜底产物（真实 12-19 sections）：K1 0/6、K1b 0/17、K2 1/1、K3 0/1、K4 2/4、K5 非同集合（重合 1）、K6 3/4、K7 0、K8 3 条 / stock 2/8、K9 0/1。4 期夹具回检同 `docs/d3-judge-v2-2026-12-19.md`（lint 0 问题、K1 0/57 / 洞察 0/24、K2 4/4、K3 0/4、K4 8/16、K5 0/4、K6 均 ≥2/3、K7 0/4）。判断层 LLM 调用默认由旧双路径 2 次/日 → 同源 1 次/日（失败最多 2 次） |
| ⑥ 可选项 | 已拍板默认 enforce；回退 `JUDGE_V2=off`（旧 exec + brief 双路径，零变化）或 `shadow`（只体检不改产物），独立于 D1/D2。**未验证项**：本机无 LLM 凭据（无 `.env` / 无 `claude` CLI），真实 LLM 输出尚未回检；12-20 CI 真实 run 后用 `npm run judge:audit -- --candidate <报告>` 复核 K1~K7 与 token，异常可立即 `JUDGE_V2=off` 或 `shadow` 回退 |

---

## 7. D4/D5 交付口径卡（2026-12-19，已实现）

> 对应计划 `docs/plan-2026-12-19-judge-layer-remediation.md` §D4/§D5。回检脚本 `npm run judge:d4d5`（确定性回放 4 期夹具，零 LLM），回检明细见 `docs/d4-material-gate-2026-12-19.md`、`docs/d5-tail-2026-12-19.md`。

### C15 · D4 素材门禁：非中文/残缺/截断摘要/stock_news 噪音/跨日重复

| 栏 | 内容 |
|---|---|
| ① 口径名 | 素材门禁 `MATERIAL_GATE`（默认开）+ 跨日重复门禁 `CROSS_DAY_ACTION=mark`（默认）+ stock_news 噪音过滤 |
| ② 旧口径 | `validator.ts` R13 外文标题仅 `warn`；无 R14/R15；`degrade()` 只有 R1/R2/R3/R7/R10 丢条与 R5 降 importance，无标题/摘要兜底；PASS2 提示词未约束截断；`side-stock-news.ts` 只做业务/市场关键词弱相关（A 股直接放行，无语言/来源黑名单）；非 IPO 跨日重复原样再入 sections |
| ③ 新口径 | `lib/services/enrich/lang-gate.ts`：`isNonChinese`（CJK 占比 <0.15 且拉丁词 ≥4）、`isValidTitle`（≥4 码点、含字母/汉字）、`isTruncatedSummary`（空/<12 字/尾命中日期/省略号/破折号/披露日期）、`stockNoiseReason`（Investing.com/CNBC/Playboy 黑名单 / A 股「附股」/ 非中文稿）。`validator.ts`：**R13 升 block**（仅无 CJK 且拉丁词≥4）、新增 **R14 标题合法性**、**R15 摘要截断**为 block。`pipeline.ts::degrade()`：R13/R14 丢条；**R15 按拍板 D=② 保留标题、清空摘要并置 `summaryCleared=true` 留痕**；PASS2 提示词 §4 补「summary 不得以日期/破折号/省略号截断、不得空」。`side-stock-news.ts`：`stockNewsRelevant` 先过 `isStockNewsNoise`（A 股不豁免），`MATERIAL_GATE=off` 回旧过滤。`lib/services/enrich/cross-day-gate.ts`：非 IPO 条目 URL 或归一化标题（≥8 字）命中近 3 日 `history/<d>/<d>.json` sections → `mark`（强制 `delta.state="followup"`，`CROSS_DAY_ACTION=drop` 则删除并清悬空 must_read 引用，`off` 不处理）；IPO 恒 `mark` 不删（D5 联动）。`validator.ts::isAllowedTag` 放行 `状态:xx` 标签 |
| ④ 前后实例（4 期夹具 135 条） | **12-16** `biz_insight#8`「Where Are They Now? SpaceX And Anthropic Up As 2026 Winds Down, But Other IPO Newcomers Posted Mixed Results」：旧保留为业务启示第 8 条（29 条）→ 新 R13 丢条（28 条）。**12-19** `policy_market` 第 5 条「每」（空摘要）：旧保留展示（policy_market 12 条、当日 39 条）→ 新 R14 丢条（policy_market 11 条、当日 38 条）。**12-17/18/19** `ipo` 道元工业「深圳市道元工业股份有限公司 (辅导验收) [深圳证监局]」摘要尾「…| 披露: 2026-12-」：旧展示截断句 → 新保留标题、`summary=""` 且 `summaryCleared=true`（3 条）。**stock_news**：12-17 #7 Investing.com/MillerKnoll、12-18 #2 东财「…(附股)」+#7/#8/#9 Investing.com、12-19 #7 CNBC/Anthropic + #8 Investing.com/Playboy → 旧展示 7/30 → 新剔除 7 条（余 23 条）；**跨日重复**：12-17 `policy_market` 3 条（贵州农信 `https://www.stcn.com/article/detail/4382698.html` ←12-16 biz_insight；房企发债 `https://www.stcn.com/article/detail/4382680.html` ←12-16 policy_market；习近平会晤 `https://finance.eastmoney.com/a/202612163956213920.html` ←12-16 policy_market）→ 旧原样再入 → 新打「续报」标（`delta.state="followup"`，不删）；12-18/12-19 非 IPO 0 条；IPO 每日重复 8/11/12 条只标不删 |
| ⑤ 影响面 | `sections` 135 → 133（丢 2 条，清摘要 3 条留标题）；K8 sections 残缺 6 → 0（含 C17 留痕口径）、stock_news 噪音 7/30 → 0/23；跨日非 IPO 未标记 3 → 0；误杀审计：被处置 5 条 + stock 7 条 + 跨日 3 条逐条核对**误杀 0** |
| ⑥ 可选项 | 截断摘要已拍板 D=**②保留标题清空摘要**（未采纳 ①整条丢）；跨日重复默认 `mark`（先观察 1 周误伤再切 `drop`；`drop` 已实现可切）；回退 `MATERIAL_GATE=off|0|false`（R13 回 warn、R14/R15 不产出、stock_news 回旧过滤）、`CROSS_DAY_ACTION=off`（不处理跨日重复） |

### C16 · D5 尾部治理：IPO 状态分层 / tech 空态与告警 / 洞察-来源一致性

| 栏 | 内容 |
|---|---|
| ① 口径名 | IPO 审核状态分层与每日 imp3≤1（`IPO_LAYER`，默认开）+ tech 空态显式展示（`TECH_EMPTY`，默认开）+ 洞察-来源矛盾 watch 与审计落盘（`INSIGHT_CONSIST`，默认开） |
| ② 旧口径 | `sections.ipo` 全 imp=2、无状态 tags、按日期排序；`recalibrateImportance` 会按相关性重标全部板块；`full.ts:294` tech `alwaysShow:false`（空 tab 消失）、md 不输出 tech 小节；`checkSectionCoverage` 无 tech 连续 0 条专项告警；`executive-summary.ts` 只看 `isMarketViewInsight`，无矛盾检查、无 `insightFunnel.audit` |
| ③ 新口径 | `lib/services/enrich/ipo-stage.ts`：状态词表（上市/注册生效/过会/提交注册/问询中/招股/申购/辅导验收/辅导工作完成/辅导备案/已受理/其他），`ipoStatusOf` 依次读摘要「状态: xxx」→标题括号→标题去括号→摘要；importance 建议：注册生效/上市/过会→3（**每日 ≤1 条**，多条按状态优先→日期新→原序取 1，其余降 2）、提交注册/问询中/招股/申购→2、辅导验收/辅导工作完成/辅导备案/已受理/其他→1；`applyIpoLayer` 清旧 `状态:` 后加 `tags:["状态:xx"]`（其他不加），按 imp↓→状态优先↑→日期↓→原序排并重赋 rank；`side-gd-ipo.ts` 今日/滚动存量均接入；`assemble/importance.ts::recalibrateImportance` 对已带 `状态:` 的 IPO 板块跳过重标。**tech**：`full.ts` `p-tech` `alwaysShow: techEmpty!==false`（空态「今日暂无科技前沿」）、`markdown.ts` 空 tech 输出 `## 科技前沿\n\n（今日暂无科技前沿）`；`checkSectionCoverage` 读近 2 日 history，tech 连续 ≥2 日 0 条输出 `::warning::` 并提示 `npm run tech:funnel`；`scripts/tech-funnel.ts` 输出源启停/滚动池/终稿漏斗；管线 ⑦.6 前打「科技前沿漏斗」日志。**洞察一致性**：`lib/services/assemble/insight-consistency.ts` `checkInsightContradiction`（来源称「影响有限/无影响」而洞察含「上升/增加/扩大/压力/风险…」→ 矛盾；洞察称影响有限而来源强量级「集体/全面/大幅/34家…」→ 量级冲突），`executive-summary.ts` 接入只 `console.warn` + `watch` **不丢条**；`auditInsights` 统计来源 ∈ sections 与矛盾条数，`attachInsightAudit` 落 `report.insightFunnel.audit`（管线 ⑦.9b） |
| ④ 前后实例（4 期夹具） | **IPO 12-18（11 条）**：旧全 imp=2 → 新 3 档；「龙行天下：IPO注册生效（拟主板）」imp=3 置顶；「云洲智能：IPO问询中」「华普微：IPO提交注册」imp=2；「广东彩龙新材料（辅导备案）」等 imp=1；tags 11/11 带 `状态:xx`。四期档位分布：12-16 9 条（注册生效×2/提交注册×1/问询中×1/辅导验收×3/辅导备案×2，imp3=1）、12-17 13 条、12-18 11 条、12-19 16 条（含柳鑫 过会 imp=3、已受理×1），每日均为 1/2/3 三档且 imp3=1、状态标签覆盖 9/9、13/13、11/11、16/16。**tech**：12-17 旧 md 无科技前沿小节 → 新 md 出现 `## 科技前沿` + 「（今日暂无科技前沿）」（4/4 天）；html tab 常驻；`tech:funnel` 实测 14 个 tech 源**全部 `enabled:false`**（源里没有，非漏斗砍；滚动池 tech 0 条 / 总 165/172/189/191）。**洞察**：12-18 冠军洞察「银行板块集体回调」impact「…资产配置沟通需求上升，权益类产品的波动解释压力增加」vs 来源摘要「…对零售客户资产配置沟通影响有限」→ 新 `watch:["来源称影响有限，洞察却表述为「上升」"]` + warn，不丢条；4 期 23 条仅此 1 条命中，12-16/17/19 为 0 |
| ⑤ 影响面 | K9 IPO 分层 0/4 → 4/4（每日 3 档、imp3=1）；tech 空 4/4 显式空态 + 连续 2 日告警；洞察矛盾 1/23（仅 12-18），洞察总数 23 不变（不丢条）；`insightFunnel.audit` 落盘（total/sourcesInSections/outOfSections/grounded/contradicted/items） |
| ⑥ 可选项 | 三个开关独立回退：`IPO_LAYER=off|0|false`（回全 imp=2、无状态标签、旧排序）、`TECH_EMPTY=off|0|false`（空 tech tab 隐藏、md 无空态）、`INSIGHT_CONSIST=off|0|false`（不检查矛盾、不打 watch、不落盘 audit）；矛盾检查先只观察不丢条（连续一周无误报后再考虑丢弃）；未采纳「tech 无数据仍造数填充」 |

### C17 · K8 回检口径细化：D4 拍板 D=② 清空摘要留痕（`summaryCleared`）

| 栏 | 内容 |
|---|---|
| ① 口径名 | `judge:audit` K8 的 `empty-summary` 判定：带 D4 处置留痕 `summaryCleared=true` 的条目不再记「空摘要残缺」 |
| ② 旧口径 | `scripts/lib/judge-audit-lib.ts`：`if (!summary) sectionIssues.push({ kind: "empty-summary", ... })`，不区分空摘要是原始残缺还是 D4 拍板 D=② 清空结果 |
| ③ 新口径 | `ReportItem.summaryCleared?: boolean`（`degrade()` R15 清空 summary 时置 true，渲染忽略）；`JudgeSectionItem` 同步字段；K8：`if (!summary) { if (!it.summaryCleared) push empty-summary }`；`validator.ts` R15 跳过带留痕条目（degrade 后复验幂等）。未留痕空摘要仍记问题 |
| ④ 前后实例 | 冠军基线（夹具无留痕）：sections 残缺仍 **6 条**不变（12-16 英文 1、12-17 截断 1、12-18 截断 1、12-19 标题「每」1 + 空摘要 1 + 截断 1）。D4 后：英文丢、标题「每」丢、3 条道元工业摘要清空且 `summaryCleared=true` → K8 sections **6 → 0**；若不加留痕口径，旧 K8 会把这 3 条已按拍板 D=② 处置的条目继续记 `empty-summary` 3 条（停 3 条） |
| ⑤ 影响面 | `tests/judge-audit.test.ts` 冠军基线断言 6 条不变；`tests/d4d5-replay.test.ts` 锁定 D4 后 0 条；`tests/lang-gate.test.ts` 断言 `summaryCleared=true` 且复验不重复 R15 |
| ⑥ 可选项 | 采用 `summaryCleared` 留痕（保留 D0 基线 6 不变，且 K8 仍能抓未处置空摘要）；未采纳「K8 一律不记空摘要」（基线需从 6 重算为 5）或「接受 K8 残留 3 条」（与拍板 D=② 的预期处置冲突） |

### C18 · D4/D5 运行默认与独立回退（2026-12-19）

| 栏 | 内容 |
|---|---|
| ① 口径名 | 素材门禁 / 跨日重复动作 / IPO 分层 / tech 空态 / 洞察一致性的**运行默认** |
| ② 旧口径 | 交付前无这些开关；默认行为 = 门禁关闭、跨日重复原样、IPO 全 imp=2、tech 空 tab 隐藏、无洞察矛盾检查 |
| ③ 新口径 | `lib/orchestrator/index.ts::defaultConfig()`：`MATERIAL_GATE` 未设/非法 → true（`off/0/false` → false）；`CROSS_DAY_ACTION` 未设/非法 → `mark`（`off/0/false` → off、`drop` → drop）；`IPO_LAYER` / `TECH_EMPTY` / `INSIGHT_CONSIST` 未设/非法 → true（`off/0/false` → false）；`renderInjectionFromEnv` 透传 `techEmpty`。契约 `PipelineConfig` 新增 5 字段并注明回退值 |
| ④ 前后实例 | 未设 env 跑 4 期夹具：`judge:d4d5` 回放得到 C15/C16 的「新」列（sections 133、K8 0、stock 0/23、非 IPO 续报 3、IPO 三档 4/4、tech md 空态 4/4、矛盾 1/23）；显式关闭任一开关回到对应旧列（`tests/judge-defaults.test.ts` 逐开关断言）；`judge:audit --target champion` 仍复现 D0 基线（fixtures 无留痕） |
| ⑤ 影响面 | `tests/judge-defaults.test.ts` 覆盖 8 个 env 默认值 + D4/D5 五开关各自独立回退；全量测试 1303 例：1288 过 / 15 失败（与既有基线一致：13 条 architecture-gate 元测试 + pipeline.e2e + topic 时间线）；`tsc --noEmit`、`architecture:check` 通过 |
| ⑥ 可选项 | 按用户约定「每步独立开关、独立回检、默认开、KPI 回退即回滚」直接默认开；回退粒度：`MATERIAL_GATE` / `CROSS_DAY_ACTION` / `IPO_LAYER` / `TECH_EMPTY` / `INSIGHT_CONSIST` 互不影响，任一 KPI 回退可单独置 0/off，无需回滚代码 |

---

## 8. D6 交付口径卡：重点专题提级管理层关注（2026-12-20，已实现）

> 用户反馈：18/19 日命中重点经营专题但未进入口播；要求「年度重点、季度重点关键词命中的提级到管理层关注板块，也需要被口播」。
> 回检：`npm run judge:focus-replay`（18/19 真实产物）；明细见 `docs/d6-focus-attention-2026-12-20.md`。

### C19 · 重点专题提级管理层关注（`FOCUS_ATTENTION`）

| 栏 | 内容 |
|---|---|
| ① 口径名 | 命中年/季 S 级重点 M3 的条目提级进入「管理层关注」并成为页面/口播内容；管理层关注改为多条并列展示与播报 |
| ② 旧口径 | `attention.ts::collectAttentionCandidates` 只取 `must_read / insights / risk`；prompt 无重点专题要求；`parseAttention` 对所有「只引一条且标题高度相似」判复述剔除（无豁免）；`buildAttention` 异常/空 LLM 返回 `[]`、无重点补位；`decision-view.ts` 只渲染 `attnRows[0]`（`dv-attn-top`）；`decision-briefing.ts` 只念 `attention[0]`；`ReportAttention` 无提级标记 |
| ③ 新口径 | 新增 `lib/services/assemble/focus-attention.ts`。**触发**：`focus_hits` 中 `layer ∈ {annual, quarterly}` 且 `grade === "S"` 且 `level === "M3"`（临时专项/非 S/M2 不提级；M1 不入库）；**排序**：年度→季度 → grade → `importance` 降序 → 原板块序 → URL，每日最多 3 条。**LLM 优先**：`collectAttentionCandidates(report, { focusAttention })` 将目标作为 `kind:"focus"` 候选排最前（`c1..`，同 URL 必读/商机/风险候选去重），候选行带 `重点：{name}({年度/季度}/{grade}级/M3：{reason})`；prompt 第 10 条要求为每个重点候选输出管理关注并引用 `[cN]`；`parseAttention` 仅对引用 `kind:"focus"` 候选的条目豁免「复述」检查（来源/领域/事实/命令式/主题去重校验照旧）。**规则兜底**：`fallbackAttentionFor` 生成 `id=att-focus-N`、`topic=重点专题·{重点名}：{标题≤28字}`、`rationale={命中理由}；条目事实：{summary}`、`significance=该条属于{年度/季度}经营重点「{名}」的精准命中（{命中理由}），对{领域简称}方向的经营信号值得进一步关注，建议结合重点方向留意后续变化。`、合法 `domains`、`source_urls=[url]`、`confidence:"high"`、`promoted_focus:[重点名]`。`mergeFocusAttention`：LLM 条 `source_urls` 命中目标 URL → 视为已覆盖（附加 `promoted_focus`）并置顶，未覆盖目标规则补位置顶，其余 LLM 关注顺延，截断 3 条；LLM 异常/无端口时命中目标仍规则兜底。**展示**：`decision-view.ts` 第 1 条 `.dv-attn-top` + 后续 `.dv-attn-more > .dv-attn-item`（全部条目）；提级条带 `dv-chip-focus`「重点专题命中 · {名}」。**口播**：`decision-briefing.ts` 多条时「管理层关注方面，一是…；二是…。」（≤3 条），单条保持旧格式；`parts.management_attention` 多条以「；」拼接。契约新增 `ReportAttention.promoted_focus?: string[]`、`RenderInjection.attentionMulti?: boolean` |
| ④ 前后实例（18/19 真实产物） | **12-18** 命中「小微普惠（年度/S/M3）」条目「央行普惠金融“年终总结”来了，细节数据披露，人均持卡量7.3张继续增长，银行继续淘汰ATM」。旧：`attention` 1 条（跨境客群服务竞争格局与安全舆情风险同步变化），未覆盖命中；页面只显示跨境；口播「管理层关注方面，跨境客群服务竞争格局与安全舆情风险同步变化。…」。新：`mergeFocusAttention` 后 2 条 = ①`重点专题·小微普惠：央行普惠金融“年终总结”来了，细节数据披露…`〔提级规则〕→ ②原跨境关注顺延；页面主卡 1 + 后续 1、提级标 1；口播「管理层关注方面，一是重点专题·小微普惠：…；二是跨境…」。**12-19** 命中「小微普惠（年度/S/M3）」条目「广东省支持小微企业融资协调工作机制专题培训在广州举办」。旧：`attention` 2 条（消保投诉、投顾领罚），均未覆盖命中，但页面/口播只取第 1 条（消保投诉）；新：3 条 = ①重点专题·小微普惠（规则提级）→ ②年末投诉高发期… → ③投顾机构集中领罚…；页面主卡 1 + 后续 2；口播「一是重点专题·小微普惠…；二是…；三是…」 |
| ⑤ 影响面 | 回放 `judge:focus-replay`：命中年度/季度 S 级 M3 天数 2/2、提级进入管理层关注 2/2、口播多条覆盖命中 2/2；原 LLM 管理关注 0 丢失（18 1→2 条、19 2→3 条）；规则条 `domains` 合法、`source_urls` 可回溯、无命令式措辞。测试：新增 `tests/focus-attention.test.ts` 8 例；更新 `tests/decision-briefing.test.ts`、`tests/decision-view.test.ts`、`tests/judge-defaults.test.ts`、`tests/takeaway-script.test.ts`；全量 1314 例：1299 过 / 15 失败（既有基线一致）；`tsc --noEmit`、`architecture:check` 通过 |
| ⑥ 可选项 | 已拍板：命中口径=仅 M3 且 S 级（未采纳 M2+M3 / 仅 S 但含临时专项）；展示与口播=多条并列（未采纳仅置顶 1 条 / 固定 2 条）；生成方式=LLM 优先+规则兜底（未采纳纯规则 / 仅规则跳过 LLM）。回退 `FOCUS_ATTENTION=off|0|false`：不塞 focus 候选、不补位，页面/口播只取第 1 条（旧行为） |

### C20 · D6 运行默认与回退（2026-12-20）

| 栏 | 内容 |
|---|---|
| ① 口径名 | 重点专题提级管理层关注（`FOCUS_ATTENTION`）的运行默认 |
| ② 旧口径 | 交付前无 `FOCUS_ATTENTION`；管理关注仅 LLM 从必读/商机/风险提炼、页面/口播只 1 条 |
| ③ 新口径 | `lib/orchestrator/index.ts::defaultConfig()`：未设/非法值 → `focusAttention: true`；`off/0/false` → false；`renderInjectionFromEnv()` 透传 `attentionMulti`；`pipeline/index.ts` 将 `ctx.config.focusAttention !== false` 传 `buildAttention` / `assembleDecisionBriefingScript` / `renderHtml`；`scripts/takeaway.ts` / `scripts/tts-decision.ts` 经 `renderInjectionFromEnv().attentionMulti` 同步；契约 `PipelineConfig.focusAttention?: boolean` 注明回退值 |
| ④ 前后实例 | 未设 env 跑 18/19 真实产物：`judge:focus-replay` 输出 C19「新」列（18：2 条含提级、口播一是/二是；19：3 条含提级、口播一是/二是/三是）；显式 `FOCUS_ATTENTION=off`：`collectAttentionCandidates` 无 `focus` 候选、`buildAttention` 不补位（LLM 空即 0 条）、页面/口播只第 1 条（`tests/judge-defaults.test.ts`、`tests/focus-attention.test.ts` ⑧、`tests/decision-view.test.ts`、`tests/decision-briefing.test.ts` 断言）；`ATTENTION_ENGINE=0` 仍整块关管理关注 |
| ⑤ 影响面 | `tests/judge-defaults.test.ts` `ENV_KEYS` 扩至 9 个并加 D6 回退用例；管理关注候选池上限 14→16（含 ≤3 条 focus 候选）；页面新增多条样式 `.dv-attn-more/.dv-attn-item/.dv-chip-focus`；全量测试 1314 例：1299 过 / 15 失败（与既有基线一致） |
| ⑥ 可选项 | 按「每步独立开关、默认开、KPI 回退即回滚」直接默认开；独立回退 `FOCUS_ATTENTION=off`（不影响 D4/D5 开关）；未采纳「仅改页面不改口播」或「仅 LLM 不改规则兜底」 |
