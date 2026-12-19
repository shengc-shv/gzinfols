/**
 * tech 漏斗诊断（D5 · 2026-12-19）。
 *
 * 用途：tech 板块连续 0 条时，一眼分清是「源里没有 tech 稿」还是「抓到了但被漏斗/过滤链砍了」。
 * 数据源（只读，不修改任何文件）：
 *   - sources.config.json                → category=tech 的源数与启用数
 *   - history/<date>/<date>-articles.json → 滚动池各 category 条数（tech 进场数）
 *   - history/<date>/<date>.json          → 终稿 sections.tech 条数
 *
 * 用法：
 *   npm run tech:funnel                       # 默认最近 7 个历史日期
 *   npm run tech:funnel -- --dates 2026-12-16,2026-12-17,2026-12-18,2026-12-19
 */
import fs from "node:fs";
import path from "node:path";

function arg(name: string, fallback = ""): string {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

function readJson<T>(p: string): T | undefined {
  try {
    return JSON.parse(fs.readFileSync(p, "utf8")) as T;
  } catch {
    return undefined;
  }
}

function historyDates(): string[] {
  const dir = path.resolve("history");
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => /^\d{4}-\d{2}-\d{2}$/.test(f) && fs.existsSync(path.join(dir, f, `${f}.json`)))
    .sort()
    .slice(-7);
}

interface SourceCfg {
  id: string;
  category?: string;
  enabled?: boolean;
}
interface ArticleSidecar {
  articles?: Array<{ category?: string }>;
}
interface ReportJson {
  sections?: { tech?: unknown[] };
}

const cfgRaw = readJson<SourceCfg[] | { sources?: SourceCfg[] }>(path.resolve("sources.config.json"));
const sources = Array.isArray(cfgRaw) ? cfgRaw : cfgRaw?.sources ?? [];
const techSources = sources.filter((s) => s.category === "tech");
const techEnabled = techSources.filter((s) => s.enabled !== false);
console.log(
  `🔎 tech 源：配置 ${techSources.length} 个 / 启用 ${techEnabled.length} 个` +
    (techSources.length
      ? `（${techSources.map((s) => `${s.id}${s.enabled !== false ? "" : "(停)"}`).join(" / ")}）`
      : ""),
);

const datesArg = arg("dates");
const dates = datesArg
  ? datesArg.split(",").map((s) => s.trim()).filter(Boolean)
  : historyDates();
if (dates.length === 0) {
  console.error("未找到历史日期（history/<date>/<date>.json）；可用 --dates 指定");
  process.exit(2);
}

console.log("");
console.log("| 日期 | 滚动池 tech 条数 | 滚动池总条数 | 终稿 sections.tech | 诊断 |");
console.log("|---|---|---|---|---|");
for (const d of dates) {
  const side = readJson<ArticleSidecar>(path.resolve("history", d, `${d}-articles.json`));
  const rep = readJson<ReportJson>(path.resolve("history", d, `${d}.json`));
  const arts = side?.articles ?? [];
  const techArts = arts.filter((a) => a.category === "tech").length;
  const techOut = rep?.sections?.tech?.length ?? 0;
  const diag =
    techOut > 0
      ? "正常"
      : techEnabled.length === 0
        ? "源里没有：tech 源全部停用/未配置"
        : techArts === 0
          ? "源里没有：滚动池无 category=tech 条目"
          : "被抓/漏斗砍：有 tech 条目但未进终稿";
  console.log(`| ${d} | ${techArts} | ${arts.length} | ${techOut} | ${diag} |`);
}
