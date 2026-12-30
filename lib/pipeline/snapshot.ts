/**
 * 输入快照（2026-12-30 P1）：当天首次采集后冻结 ingest 结果（`data/snapshots/<date>.json`）。
 *
 * 目的：失败重跑时喂同一批输入 → 上层 LLM 缓存才能命中、结果可复现；避免第二次抓取
 * 带入新条目把 prompt 改掉，导致已经付过的 LLM 调用全部失效重付。
 * 需要主动刷新当日输入时设 `REUSE_SNAPSHOT=off`（或删除快照文件）。
 *
 * ⚠️ JSON 序列化会把 Date 变字符串；RawArticle.publishedAt/fetchedAt 在归一化层直接调
 * `.getTime()`，所以读出时必须把这两个字段还原成 Date（无效日期交给归一化层按红线丢弃）。
 */
import type { IngestResult } from "../contracts/pipeline";
import type { CrawledArticle, RawArticle } from "../contracts/article";

function reviveDate(v: unknown): Date | undefined {
  if (v instanceof Date) return v;
  if (typeof v !== "string" && typeof v !== "number") return undefined;
  const d = new Date(v);
  return d;
}

export function serializeIngest(ingest: IngestResult): unknown {
  return {
    ...ingest,
    articles: ingest.articles.map((a) => ({
      ...a,
      ...(a.publishedAt instanceof Date ? { publishedAt: a.publishedAt.toISOString() } : {}),
      ...(a.fetchedAt instanceof Date ? { fetchedAt: a.fetchedAt.toISOString() } : {}),
    })),
  };
}

export function deserializeIngest(raw: unknown): IngestResult | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const o = raw as { articles?: unknown; crawled?: unknown };
  if (!Array.isArray(o.articles) || o.articles.length === 0) return null;
  const articles = o.articles
    .filter((x): x is Record<string, unknown> => !!x && typeof x === "object")
    .map((x) => {
      const publishedAt = reviveDate(x.publishedAt);
      const fetchedAt = reviveDate(x.fetchedAt);
      const { publishedAt: _p, fetchedAt: _f, ...rest } = x;
      return {
        ...rest,
        ...(publishedAt ? { publishedAt } : {}),
        ...(fetchedAt ? { fetchedAt } : {}),
      } as unknown as RawArticle;
    });
  const c = (o.crawled ?? {}) as Record<string, unknown>;
  const arr = (v: unknown): CrawledArticle[] => (Array.isArray(v) ? (v as CrawledArticle[]) : []);
  return {
    articles,
    crawled: { ipo: arr(c.ipo), gz: arr(c.gz), stocks: arr(c.stocks) },
  };
}
