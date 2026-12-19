/**
 * 判断层回检 CLI（D0 · 零线上风险，只读 fixture / 报告文件，写一份 Markdown 报告）。
 *
 * 用法：
 *   npm run judge:audit -- --dates 2026-12-16,2026-12-17,2026-12-18,2026-12-19
 *   npm run judge:audit -- --target champion            # 复现冠军基线（4 期）
 *   npm run judge:audit -- --target challenger          # 挑战者金标自检
 *   npm run judge:audit -- --candidate out/report.json  # 回检某期新产物
 * 选项：
 *   --fixtures <dir>   夹具目录（默认 fixtures/judge-replay）
 *   --out <file>       输出 Markdown（默认：champion/challenger → docs/judge-audit-<最新日期>.md；
 *                      候选 → docs/judge-audit-<日期>-candidate.md）
 *   --no-write         只打印 Markdown，不写盘
 */
import fs from "node:fs";
import path from "node:path";
import {
  auditFixtures,
  formatAuditCompact,
  formatAuditMarkdown,
  loadFixtures,
  type JudgeReplayFixture,
  type JudgeReportLike,
} from "./lib/judge-audit-lib";

function arg(name: string, fallback = ""): string {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}
const hasFlag = (name: string): boolean => process.argv.includes(`--${name}`);

const fixtureDir = path.resolve(arg("fixtures", "fixtures/judge-replay"));
const allFixtures = loadFixtures(fixtureDir);
if (!allFixtures.length) {
  console.error(`未找到夹具：${fixtureDir}（需要 YYYY-MM-DD.json）`);
  process.exit(2);
}

const candidatePath = arg("candidate");
let target = arg("target", candidatePath ? "candidate" : "champion");
let fixtures = allFixtures;
let reports: Record<string, JudgeReportLike> | undefined;

if (candidatePath) {
  const raw = JSON.parse(fs.readFileSync(path.resolve(candidatePath), "utf8")) as
    | JudgeReportLike
    | { report?: JudgeReportLike; date?: string };
  const report: JudgeReportLike = (raw as { report?: JudgeReportLike }).report ?? (raw as JudgeReportLike);
  const date = report.date || (raw as { date?: string }).date || "";
  if (!date) {
    console.error("候选报告缺少 date 字段，无法定位夹具");
    process.exit(2);
  }
  const fixture: JudgeReplayFixture | undefined = allFixtures.find((f) => f.date === date);
  if (!fixture) {
    console.error(`无 ${date} 的夹具（${fixtureDir}）`);
    process.exit(2);
  }
  fixtures = [fixture];
  reports = { [date]: report };
  target = arg("target", "candidate");
}

const datesArg = arg("dates");
if (datesArg && !candidatePath) {
  const wanted = new Set(datesArg.split(",").map((s) => s.trim()).filter(Boolean));
  fixtures = fixtures.filter((f) => wanted.has(f.date));
  if (!fixtures.length) {
    console.error(`--dates=${datesArg} 未匹配任何夹具`);
    process.exit(2);
  }
}

const summary = auditFixtures(fixtures, { target, reports });
const markdown = formatAuditMarkdown(summary);

const latest = summary.dates[summary.dates.length - 1];
const defaultOut =
  target === "candidate"
    ? path.resolve("docs", `judge-audit-${latest}-candidate.md`)
    : path.resolve("docs", `judge-audit-${latest}.md`);
const outPath = arg("out") ? path.resolve(arg("out")) : defaultOut;

console.log(formatAuditCompact(summary));
console.log("");
console.log(markdown);
if (!hasFlag("no-write")) {
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, markdown, "utf8");
  console.log(`\n已写入 ${outPath}`);
}
