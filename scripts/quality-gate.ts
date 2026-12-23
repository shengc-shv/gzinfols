/**
 * 发布前质量门（2026-12-23）：读 daily_reports/<date>/<date>.json → 有问题 exit 1 阻断发布。
 *
 * 用法：npm run quality:gate [-- --date=YYYY-MM-DD]（缺省取 REPORT_DATE 或北京时间今天）
 * 门禁口径见 lib/services/publish/quality-gate.ts。
 */
import "./_env";
import { NodeFsAdapter, SystemClock } from "../lib/adapters";
import type { DailyReport } from "../lib/contracts/report";
import { qualityGateIssues } from "../lib/services/publish/quality-gate";

async function main() {
  const clock = new SystemClock();
  const argDate = process.argv
    .find((a) => a.startsWith("--date="))
    ?.slice("--date=".length);
  const date = argDate || process.env.REPORT_DATE || clock.todayKey();
  const p = `daily_reports/${date}/${date}.json`;
  const fs = new NodeFsAdapter();
  const report = await fs.readJson<DailyReport>(p);
  if (!report) {
    console.error(`[quality-gate] ✗ 找不到产物 ${p}（生成步骤未产出/日期不对）`);
    process.exit(1);
  }
  const issues = qualityGateIssues(report);
  if (issues.length) {
    console.error(`[quality-gate] ✗ ${date} 报告未过质量门（${issues.length} 项）：`);
    for (const x of issues.slice(0, 12)) {
      console.error(`  - [${x.code}] ${x.where}：${x.detail}`);
    }
    console.error(
      "  处理：回看 CI 日志中 judge-v2 告警（L1~L8 具体 lint 问题）→ 修复后重跑 workflow。本次不发布。",
    );
    process.exit(1);
  }
  console.log(`[quality-gate] ✓ ${date} 报告通过质量门`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
