/** 守护 scripts/takeaway.ts 与 daily.yml 接线（2026-12-04 sc 授权突破零 LLM）。 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import assert from "node:assert/strict";

const src = readFileSync(join(process.cwd(), "scripts/takeaway.ts"), "utf8");
const wf = readFileSync(join(process.cwd(), ".github/workflows/daily.yml"), "utf8");
const pkg = readFileSync(join(process.cwd(), "package.json"), "utf8");

test("takeaway 脚本：写回 JSON + 重渲染 HTML/MD + 重写口播稿（三处同源）", () => {
  assert.ok(src.includes("report.brief!.core_takeaway = takeaway"), "必须写回报告 JSON");
  assert.ok(src.includes("renderHtml(withIds"), "必须重渲染 HTML");
  assert.ok(src.includes("renderMarkdown(withIds"), "必须重渲染 MD");
  assert.ok(src.includes("assembleDecisionBriefingScript(report)"), "必须重写口播稿");
  assert.ok(src.includes("decision_audio_script.txt"), "口播稿落盘路径");
});

test("takeaway 降级：dump/replay 跳过、失败不阻断、已有人工版本不覆盖", () => {
  assert.ok(src.includes('backend === "dump" || backend === "replay"'), "无真实 LLM 时跳过");
  assert.ok(src.includes("已有 core_takeaway，保留人工版本"), "人工版本优先");
  assert.ok(src.includes("不阻断发布"), "LLM 失败不得阻断 daily");
  assert.ok(!src.includes("process.exit(1)"), "脚本顶层不得 exit 1 阻断发布");
});

test("takeaway 归纳纪律：不编统一主线、不给操作建议、≤50 字", () => {
  assert.ok(src.includes("不得编造统一主线"), "prompt 必须有反编造纪律");
  assert.ok(src.includes("不得得出与单条证据相反的结论"), "必须防反向归纳");
  assert.ok(src.includes("不写操作建议"), "禁操作建议");
  assert.ok(src.includes("MAX_TAKEAWAY = 50"), "字数上限 50");
  assert.ok(src.includes("建议|应当"), "校验层拦截建议词");
});

test("daily.yml：takeaway 步骤插在 daily 之后、归档之前，且透传 key", () => {
  const iDaily = wf.indexOf("run: npm run daily");
  const iTake = wf.indexOf("run: npm run takeaway");
  const iArchive = wf.indexOf("Archive reports to history/");
  assert.ok(iDaily > 0 && iTake > iDaily && iArchive > iTake, `步骤顺序错误 daily=${iDaily} takeaway=${iTake} archive=${iArchive}`);
  assert.ok(wf.includes("DEEPSEEK_API_KEY: ${{ secrets.DEEPSEEK_API_KEY }}"), "透传 LLM key");
  assert.ok(wf.includes("continue-on-error: true"), "步骤失败不阻断");
});

test("package.json 注册 takeaway 命令", () => {
  assert.ok(pkg.includes('"takeaway": "tsx scripts/takeaway.ts"'));
});
