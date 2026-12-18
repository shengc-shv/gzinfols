/**
 * LLM 调用日志适配器（唯一副作用出口）。
 *
 * - 追加写 `logs/llm-calls.jsonl`（append-only），供 `scripts/quota-report.ts` 统计；
 * - 埋点失败绝不影响 LLM 主流程（全部 try/catch 吞掉）；
 * - 旁路：`LLM_TELEMETRY=off` 关闭写入（回滚 / 降噪用）；
 * - 测试隔离：`setLlmLogDir(tmp)` 可把落盘目录指到临时目录。
 *
 * 移植自 gzinfo `lib/ai/log.ts`；2.0 把 fs 收进适配器层，
 * 错误归类等纯逻辑留在 `services/metrics`。
 */
import fs from "node:fs";
import path from "node:path";
import type { AiCallMetric, LlmCallRecord } from "../contracts/metrics";

const LOG_REL = path.join("logs", "llm-calls.jsonl");

let overrideDir: string | undefined;

/** 测试用：覆盖日志根目录（传 undefined 还原为 process.cwd()）。 */
export function setLlmLogDir(dir?: string): void {
  overrideDir = dir;
}

function logPath(): string {
  return path.resolve(overrideDir ?? process.cwd(), LOG_REL);
}

/** 埋点总开关（LLM_TELEMETRY=off 关闭）。 */
export function llmTelemetryEnabled(): boolean {
  return process.env.LLM_TELEMETRY !== "off";
}

/** 追加一条调用记录；失败静默（不得影响主流程）。 */
export function logLlmCall(record: LlmCallRecord): void {
  if (!llmTelemetryEnabled()) return;
  try {
    const p = logPath();
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.appendFileSync(p, JSON.stringify(record) + "\n", "utf8");
  } catch {
    // 埋点失败不得影响 LLM 主流程
  }
}

/** 读取全部调用记录（损坏行跳过；旧记录补 backend 与 errorSnippet 别名）。 */
export function readLlmCallLog(): LlmCallRecord[] {
  const p = logPath();
  if (!fs.existsSync(p)) return [];
  const out: LlmCallRecord[] = [];
  for (const line of fs.readFileSync(p, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const rec = JSON.parse(line) as LlmCallRecord & { stderrSnippet?: string | null };
      // 兼容：早期记录用 stderrSnippet 存错误摘要
      if (!rec.errorSnippet && rec.stderrSnippet) rec.errorSnippet = rec.stderrSnippet;
      if (!rec.backend) rec.backend = "claude-cli";
      out.push(rec);
    } catch {
      // 跳过损坏行
    }
  }
  return out;
}

/**
 * 富集「少回」诊断转储（gzinfo ai/enrich.ts 内嵌 fs 写法外移至此）：
 * LLM 返回条目数远少于请求时，落盘原始输出供定位（截断/拒答/URL 改写）。
 */
export function dumpEnrichUndercount(
  scope: string,
  rawText: string,
  requested: number,
  returned: number,
): void {
  try {
    const p = path.resolve(overrideDir ?? process.cwd(), "logs");
    fs.mkdirSync(p, { recursive: true });
    const ts = new Date().toISOString().replace(/[:.]/g, "-");
    const tag = scope.replace(/[^a-z0-9]/gi, "-");
    fs.writeFileSync(
      path.join(p, `enrich-undercount-${tag}-${ts}.txt`),
      `scope=${scope}\nrequested=${requested}\nreturned=${returned}\n\n--- raw LLM output ---\n${rawText}`,
      "utf-8",
    );
    console.warn(
      `[enrich] ${scope}: undercount ${returned}/${requested} — raw dumped to logs/enrich-undercount-${tag}-${ts}.txt`,
    );
  } catch {
    // 诊断落盘失败不影响主流程
  }
}

/* ───────── stage 层（gzinfo lib/ai/metrics.ts 移植，2026-09-14）───────── */

const METRICS_DIR = path.join("data", "metrics");

/**
 * 阶段维度计数（append-only，按日一份 ai-calls-<date>.jsonl）。
 * 与明细层并存：本函数管 stage 维度与按日聚合，quota-report 按阶段汇总用。
 * 埋点失败绝不影响 LLM 主流程；LLM_TELEMETRY=off 一并关闭。
 */
export function recordAiCall(m: AiCallMetric): void {
  if (!llmTelemetryEnabled()) return;
  try {
    const dir = path.resolve(overrideDir ?? process.cwd(), METRICS_DIR);
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, `ai-calls-${m.date}.jsonl`), JSON.stringify(m) + "\n", "utf8");
  } catch {
    // 埋点失败不得影响 LLM 主流程
  }
}

/** 读取 stage 层埋点（缺省读全部日期；传 date 只读当日）。 */
export function loadStageCalls(date?: string): AiCallMetric[] {
  const dir = path.resolve(overrideDir ?? process.cwd(), METRICS_DIR);
  if (!fs.existsSync(dir)) return [];
  const files = date
    ? [path.join(dir, `ai-calls-${date}.jsonl`)]
    : fs
        .readdirSync(dir)
        .filter((f) => /^ai-calls-\d{4}-\d{2}-\d{2}\.jsonl$/.test(f))
        .map((f) => path.join(dir, f));
  const out: AiCallMetric[] = [];
  for (const f of files) {
    if (!fs.existsSync(f)) continue;
    for (const line of fs.readFileSync(f, "utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        out.push(JSON.parse(line) as AiCallMetric);
      } catch {
        // 跳过损坏行
      }
    }
  }
  return out;
}

/* ───────── 进程内调用计数（2026-09-21 补）─────────
 * 用途：管线末尾「观测汇总：LLM 调用 N 次（失败 M）」。
 * 背景：该汇总读的是 `ctx.stats.llmCalls`，但**全仓没有任何地方写入过它**
 *   → 恒为 undefined → ?? 0 → 日志永远打印「0 次」（2026-09-21 核查实锤）。
 * 为何放在这里：适配器层拿不到 ctx（服务层契约），而本模块已是 LLM 的唯一埋点出口，
 *   计数与日志同源、不会漂移。调用方取「相对本次运行起点的差值」，
 *   这样同一进程内多次运行（测试/批量）也不会互相污染。
 */
let callCount = 0;
let failureCount = 0;
/** 按 stage 的进程内计数（2026-12-18：排查「为何 14 次 / 12 次」用，明细与总数同源）。 */
const stageCounts = new Map<string, number>();

/** 记一次 LLM 调用（由 adapters/llm.ts 的成功/最终失败出口各调一次，重试算一次）。 */
export function bumpLlmCallStat(ok: boolean, stage?: string): void {
  callCount += 1;
  if (!ok) failureCount += 1;
  const key = stage ?? "other";
  stageCounts.set(key, (stageCounts.get(key) ?? 0) + 1);
}

/** 读取进程内累计计数（调用方做差值即得本次运行次数）。 */
export function llmCallStats(): { calls: number; failures: number; byStage: Record<string, number> } {
  return { calls: callCount, failures: failureCount, byStage: Object.fromEntries(stageCounts) };
}
