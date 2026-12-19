# 判断层回检 · 冠军（当期真实报告） · 2026-12-16 ~ 2026-12-19

- 数据源：`fixtures/judge-replay/`（4 期，合计 135 条 sections）
- 口径与实现：`scripts/lib/judge-audit-lib.ts`（D0 基准，确定性、零 LLM）
- 说明：D0 阶段 K2/K3 以夹具中的挑战者金标簇表为锚；D2 后用生产 cluster 结果替换。

## 一、KPI 总表

| KPI | 本期值 | 达标线 |
|---|---|---|
| K1 洞察不可回溯 | 7/23 = 30.4% | 0（洞察 + 全引用） |
| K1b 判断层引用越界 | 11/57 = 19.3% | 0 |
| K2 最大簇进重点 | 0/4 天 | 4/4 |
| K3 同簇重复占槽 | 3/4 天 | 0/4 |
| K4 重点来自 policy | 13/13（100%） tab={"policy_market":13} | policy ≤2/4 |
| K5 必读≡重点 | 同集合 4/4 天；各日重合 3/3/3/4 | 同集合 0 天，重合 ≤2 |
| K6 导语∩重点 | 不一致 4/4 天；全方面覆盖 0/4；低于 2/3 有 2 天；各日 1/3 / 2/3 / 0/3 / 2/3 | ≥2/3 且 4/4；core 健康 |
| K7 核心判断健康 | 空 1 天 / 有问题 1 天 / takeaway 空 0 天 | 0 |
| K8 残缺/噪音 | sections 问题 6 条（4 天）；stock_news 噪音 7/30；有噪音 4 天 | 0 |
| K9 IPO/tech | IPO 分层 0/4 天；tech 空 tab 4/4 天 | IPO 4/4 分层、tech 空态可解释 |

## 二、逐日明细

| 日期 | 条数（本地/业务/政策/科技/IPO） | K1 洞察 | K1b 引用 | K2 最大簇（分） | K3 同簇占槽 | K4 policy | K5 同集合/重合 | K6 导语∩重点 | K7 | K8 残缺/噪音 | K9 IPO档/tech |
|---|---|---|---|---|---|---|---|---|---|---|---|
| 2026-12-16 | 0/8/12/0/9（29） | 2/6 | 2/12 | 理财回撤（12=4×3） ✗ | 跨境（外汇新政+资金净流入） | 3/3 | 同集合/3 | 1/3 | — | 1 条（non-zh-title）；sn 0/6 | [2]/tech=0 |
| 2026-12-17 | 1/8/11/0/13（33） | 2/6 | 5/15 | 财富端（10Y国债/债市/存款/QDII/黄金）（10=5×2） ✗ | 楼市（房价+稳楼市时评） | 3/3 | 同集合/3 | 2/3 | core_judgment 为空 | 1 条（truncated-summary）；sn 1/7 | [2]/tech=0 |
| 2026-12-18 | 3/8/12/0/11（34） | 2/6 | 3/14 | 个人养老金（9=3×3） ✗ | — | 3/3 | 同集合/3 | 0/3 | — | 1 条（truncated-summary）；sn 4/9 | [2]/tech=0 |
| 2026-12-19 | 3/8/12/0/16（39） | 1/5 | 1/16 | 财富主题（理财3条+个人养老金）（8=4×2） ✗ | 消保双线（投诉考核+黑灰产新规） | 4/4 | 同集合/4 | 2/3 | — | 3 条（title-too-short,empty-summary,truncated-summary）；sn 2/8 | [2]/tech=0 |

## 三、越界引用明细（K1）

- **2026-12-16**（2 条）：
  - [insight] 工、农、中、建、交、邮储，六大行集体发声！ — https://www.stcn.com/article/detail/4382568.html
  - [insight] 支付“软联通”落子澳门 大湾区金融互联添便利 — https://www.stcn.com/article/detail/4380911.html
- **2026-12-17**（5 条）：
  - [priority] 一线房价同比由降转涨 — https://www.cnfin.com/hg-lb/detail/20261216/4509521_1.html
  - [must_read] 一线房价同比由降转涨 — https://www.cnfin.com/hg-lb/detail/20261216/4509521_1.html
  - [insight] 易方达发布“寻人启事”，6亿元资产2.23万户持有人待确权认领 — https://www.guancha.cn/GuanJinRong/2026_12_16_912666.shtml
  - [insight] 年末不良贷款密集挂牌，银行加速“甩包袱” — https://www.guancha.cn/GuanJinRong/2026_12_16_912715.shtml
  - [attention] 住房金融政策取向与房价预期变化下，按揭客群与涉房资产质量判断基准需跟踪 — https://www.cnfin.com/hg-lb/detail/20261216/4509521_1.html
- **2026-12-18**（3 条）：
  - [insight] 花旗亚洲银行业务启用“双联席主管” — https://m.21jingji.com/article/20261217/herald/b099f2e0433dbed9b2c60cb85e9619da.html
  - [insight] 港股银行股继续下跌，汇丰中银香港刷新阶段新低，香港金融业接连遭遇网络攻击 — https://finance.sina.com.cn/stock/hkstock/2026-12-17/doc-inkekxit1663491.shtml
  - [attention] 跨境客群服务竞争格局与安全舆情风险同步变化 — https://finance.sina.com.cn/stock/hkstock/2026-12-17/doc-inkekxit1663491.shtml
- **2026-12-19**（1 条）：
  - [insight] 政策信号密集释放 大消费板块关注度升温 — https://www.stcn.com/article/detail/4386093.html

## 四、导语方面 ↔ 重点命中（K6）

- **2026-12-16**：1/3
  - 方面「年末流动性，五千亿逆回购护航」 themes=[liquidity] → 0 命中
  - 方面「理财货架，规模回撤约一万亿」 themes=[wealth] → 0 命中
  - 方面「跨境窗口，外汇新政下月生效」 themes=[crossborder] → #2 外汇新政下月生效减负出海 / #3 11月跨境资金保持净流入
- **2026-12-17**：2/3
  - 方面「楼市与信贷，一线房价转涨、社融少增近九千亿」 themes=[property] → #1 一线房价同比由降转涨 / #3 新华时评聚焦稳住楼市
  - 方面「跨境与汇率，美联储加息预期突变、科技企业外债额度放宽」 themes=[overseas_cb,crossborder] → #2 科技企业外债额度放宽至2000万美元
  - 方面「财富与存款，居民存款多增九千九百亿、QDII限购」 themes=[wealth] → 0 命中
- **2026-12-18**：0/3
  - 方面「楼市制度文件出齐，住房金融口径待落地」 themes=[property] → 0 命中
  - 方面「个人养老金缴存倒计时，货架扩容至上千只」 themes=[pension,wealth] → 0 命中
  - 方面「支付牌照缩至150张，收单合作方存续资质需关注」 themes=[payment] → 0 命中
- **2026-12-19**：2/3
  - 方面「金融消保新规落地，投诉考核与黑灰产治理同步收紧」 themes=[compliance] → #1 金融消保新规落地，投诉考核趋严 / #2 监管剑指代理维权与征信修复黑灰产
  - 方面「岁末央行周偏鹰，欧央行加息至2.75%」 themes=[overseas_cb] → #3 欧央行年内三度加息至2.75%
  - 方面「广州涉宅地底价成交，本地房企拿地回暖」 themes=[property,local] → 0 命中

## 五、残缺与噪音明细（K8）

- **2026-12-16**：sections 1 条，stock_news 0/6
  - [sections/non-zh-title] Where Are They Now? SpaceX And Anthropic Up As 2026 Winds Down, But Other IPO Ne
- **2026-12-17**：sections 1 条，stock_news 1/7
  - [sections/truncated-summary] 深圳市道元工业股份有限公司 (辅导验收) [深圳证监局] … 辅导工作完成报告 | 披露: 2026-12-
  - [stock_news#7/英文源黑名单] Investing.com News — MillerKnoll Q2 FY27 slides: guidance cut sends stock tumbling 18%
- **2026-12-18**：sections 1 条，stock_news 4/9
  - [sections/truncated-summary] 深圳市道元工业股份有限公司 (辅导验收) [深圳证监局] … 辅导工作完成报告 | 披露: 2026-12-
  - [stock_news#2/A股题材附股] 东方财富 — 豆包世界模型“接棒”Astra！物理AI站上风口(附股)
  - [stock_news#7/英文源黑名单] Investing.com News — BoE rate pause, ECB hike open door to possible policy divergence from Fed
  - [stock_news#8/英文源黑名单] Investing.com News — Micron FQ1 2027 slides: record $63.6B revenue, AI demand drives outlook
  - [stock_news#9/英文源黑名单] Investing.com News — Generation Income Properties receives Nasdaq notice on minimum market value
- **2026-12-19**：sections 3 条，stock_news 2/8
  - [sections/title-too-short] 每
  - [sections/empty-summary] 每
  - [sections/truncated-summary] 深圳市道元工业股份有限公司 (辅导验收) [深圳证监局] … 辅导工作完成报告 | 披露: 2026-12-
  - [stock_news#7/英文源黑名单] CNBC Investing — Anthropic is set to join the Nasdaq-100. The shares should be in demand
  - [stock_news#8/英文源黑名单] Investing.com News — Playboy completes Miami Beach hotel acquisition and amends credit agreement
