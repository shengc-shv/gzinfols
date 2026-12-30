/**
 * LLM 调用级内容寻址缓存（2026-12-30 P1 省钱改造）。
 *
 * 目的：同一份 prompt（同输入/同代码/同后端）重跑时**不再重复付费** —— 上次已付费拿到的
 * 输出直接复用；一旦 prompt / 候选 / 模型任一变化，key 变化 → 正常重新调用。
 *
 * key = sha256(backend + model + system + prompt + temperature + maxTokens + expectJson)
 * 存储：`data/llm-cache/<key 前2位>/<key>.txt`（随 CI actions/cache 跨 run 保留）。
 * 语义：只在成功返回时缓存（抛错不写）；写缓存失败不影响主流程。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { LlmPort, LlmRequest } from "../contracts/pipeline";

export function llmCacheKey(req: LlmRequest, backendTag = ""): string {
  const payload = JSON.stringify({
    backendTag,
    model: req.model ?? "",
    system: req.system ?? "",
    prompt: req.prompt,
    temperature: req.temperature ?? null,
    maxTokens: req.maxTokens ?? null,
    expectJson: Boolean(req.expectJson),
  });
  return crypto.createHash("sha256").update(payload).digest("hex");
}

export class CachedLlm implements LlmPort {
  private hits = 0;
  private misses = 0;
  private readonly cacheDir: string;

  constructor(
    private readonly inner: LlmPort,
    root: string = process.cwd(),
    private readonly backendTag: string = "",
    private readonly log: (msg: string) => void = () => {},
  ) {
    this.cacheDir = path.join(root, "data", "llm-cache");
  }

  get stats(): { hits: number; misses: number } {
    return { hits: this.hits, misses: this.misses };
  }

  async complete(req: LlmRequest): Promise<string> {
    // dump / replay 是离线占位后端，不落缓存（避免占位文本污染真实缓存）
    if (this.backendTag === "dump" || this.backendTag === "replay") return this.inner.complete(req);
    const key = llmCacheKey(req, this.backendTag);
    const file = path.join(this.cacheDir, key.slice(0, 2), `${key}.txt`);
    try {
      if (fs.existsSync(file)) {
        const cached = fs.readFileSync(file, "utf8");
        this.hits++;
        this.log(`♻️ LLM 缓存命中（stage=${req.stage ?? "?"} key=${key.slice(0, 10)}…，跳过真实调用）`);
        return cached;
      }
    } catch {
      // 读缓存失败 → 退回真实调用
    }
    const text = await this.inner.complete(req);
    this.misses++;
    if (!text.trim()) return text; // 空输出不缓存（可能是一次性故障，下次应重试）
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = `${file}.tmp`;
      fs.writeFileSync(tmp, text, "utf8");
      fs.renameSync(tmp, file);
    } catch {
      // 写缓存失败不影响主流程
    }
    return text;
  }
}
