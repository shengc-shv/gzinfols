/** 守护 scripts/takeaway.ts 与 daily.yml 接线（2026-12-04 sc 授权突破零 LLM）。 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import assert from "node:assert/strict";

const src = readFileSync(join(process.cwd(), "scripts/takeaway.ts"), "utf8");
const service = readFileSync(join(process.cwd(), "lib/services/assemble/takeaway.ts"), "utf8");
const pipeline = readFileSync(join(process.cwd(), "lib/pipeline/index.ts"), "utf8");
const wf = readFileSync(join(process.cwd(), ".github/workflows/daily.yml"), "utf8");
const pkg = readFileSync(join(process.cwd(), "package.json"), "utf8");

test("takeaway 脚本：写回 JSON + 重渲染 HTML/MD + 重写口播稿（三处同源） 等2项", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["takeaway 脚本：写回 JSON + 重渲染 HTML/MD + 重写口播稿（三处同源）", async () => {
  assert.ok(src.includes("report.brief!.core_takeaway = takeaway"), "必须写回报告 JSON");
  assert.ok(src.includes("renderHtml(withIds"), "必须重渲染 HTML");
  assert.ok(src.includes("renderMarkdown(withIds"), "必须重渲染 MD");
  assert.ok(
    src.includes("assembleDecisionBriefingScript(report, { attentionMulti: injection.attentionMulti })"),
    "必须重写口播稿（与渲染注入同源，支持 FOCUS_ATTENTION 回退）",
  );
  assert.ok(src.includes("decision_audio_script.txt"), "口播稿落盘路径");
}],
    ["takeaway 降级：dump/replay 跳过、失败不阻断、已有人工版本不覆盖", async () => {
  assert.ok(src.includes('backend === "dump" || backend === "replay"'), "无真实 LLM 时跳过");
  assert.ok(src.includes("已有 core_takeaway，保留人工版本"), "人工版本优先");
  assert.ok(src.includes("不阻断发布"), "LLM 失败不得阻断 daily");
  assert.ok(!src.includes("process.exit(1)"), "脚本顶层不得 exit 1 阻断发布");
}],
  ];
  const failures: string[] = [];
  for (const [name, fn] of cases) {
    try {
      await fn();
    } catch (e) {
      failures.push(`${name} → ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  if (failures.length) throw new Error(`${failures.length} 项用例失败：\n` + failures.join("\n"));
});

test("takeaway 归纳纪律：与核心判断同源、不编统一主线、不给操作建议、≤80 字 等2项", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["takeaway 归纳纪律：与核心判断同源、不编统一主线、不给操作建议、≤80 字", async () => {
  assert.ok(service.includes("不得编造统一主线"), "prompt 必须有反编造纪律");
  assert.ok(service.includes("不得得出与单条证据相反的结论"), "必须防反向归纳");
  assert.ok(service.includes("不写操作建议"), "禁操作建议");
  assert.ok(service.includes("必须与【核心判断】同源"), "落点必须看着核心判断写，不得各说一套");
  assert.ok(service.includes("【核心判断（落点必须与它同源）】"), "提示词必须把核心判断原文喂给模型");
  assert.ok(service.includes("优先归纳成一句"), "分簇是最后手段，不得默认分簇");
  assert.ok(service.includes("不要复述事项"), "落点不得把重点换个说法重念一遍");
  assert.ok(service.includes("MAX_TAKEAWAY = 80"), "字数上限 80（三簇场景实测 58/59 字被 50 上限拒收）");
  assert.ok(service.includes("建议|应当"), "校验层拦截建议词");
}],
    ["takeaway 生成在管线内、且早于口播/TTS（音频必须念到这句）", async () => {
  const iTake = pipeline.indexOf("generateCoreTakeaway(annotated");
  const iVoice = pipeline.indexOf("assembleDecisionBriefingScript(annotated");
  assert.ok(iTake > 0, "管线必须生成 core_takeaway（不再依赖事后脚本）");
  assert.ok(iVoice > iTake, `顺序错误：takeaway=${iTake} 口播=${iVoice}`);
  assert.ok(pipeline.includes("core_takeaway: takeaway"), "必须写回 brief 供渲染/口播同源读取");
}],
  ];
  const failures: string[] = [];
  for (const [name, fn] of cases) {
    try {
      await fn();
    } catch (e) {
      failures.push(`${name} → ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  if (failures.length) throw new Error(`${failures.length} 项用例失败：\n` + failures.join("\n"));
});

test("事后重渲染必须接回音频，否则播放器整块消失（2026-12-06 事故） 等2项", async () => {
  const cases: Array<[string, () => unknown]> = [
    ["事后重渲染必须接回音频，否则播放器整块消失（2026-12-06 事故）", async () => {
  assert.ok(src.includes("recoverAudio"), "必须恢复 audio / decisionAudio");
  assert.ok(src.includes("...restored"), "renderHtml 必须收到恢复后的音频元数据");
  const iRecover = src.indexOf("const restored = await recoverAudio");
  const iRender = src.indexOf("renderHtml(withIds");
  assert.ok(iRecover > 0 && iRender > iRecover, "先恢复再渲染");
}],
    ["daily.yml：takeaway 步骤插在 daily 之后、归档之前，且透传 key", async () => {
  const iDaily = wf.indexOf("run: npm run daily");
  const iTake = wf.indexOf("run: npm run takeaway");
  const iArchive = wf.indexOf("Archive reports to history/");
  assert.ok(iDaily > 0 && iTake > iDaily && iArchive > iTake, `步骤顺序错误 daily=${iDaily} takeaway=${iTake} archive=${iArchive}`);
  assert.ok(wf.includes("DEEPSEEK_API_KEY: ${{ secrets.DEEPSEEK_API_KEY }}"), "透传 LLM key");
  assert.ok(wf.includes("continue-on-error: true"), "步骤失败不阻断");
}],
  ];
  const failures: string[] = [];
  for (const [name, fn] of cases) {
    try {
      await fn();
    } catch (e) {
      failures.push(`${name} → ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  if (failures.length) throw new Error(`${failures.length} 项用例失败：\n` + failures.join("\n"));
});

test("package.json 注册 takeaway 命令", () => {
  assert.ok(pkg.includes('"takeaway": "tsx scripts/takeaway.ts"'));
});
