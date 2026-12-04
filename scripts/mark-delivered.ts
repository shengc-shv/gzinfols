/**
 * 标记当日「人工确认交付」（自 gzinfo scripts/mark-delivered.ts 移植，2026-09-15）。
 *
 * 由 .github/workflows/notify.yml 在**微信/企业微信推送成功**后调用：把
 * {date, pushedAt, runId, reportRunId, reportSha} 追加进**独立门禁文件
 * data/deliveries.json**（2026-12-04 存储拆分；同日重复推送 → 覆盖 pushedAt），
 * **并立即把当日暂存区（today）结算进长期记忆（events）**。
 * 内存 API 不变：loadEventMemory 会把独立文件合并进 store.deliveries，
 * saveEventMemory 写盘时剥离并单独落盘 —— 门禁判定代码零改动。
 *
 * ⚠️ **本文件是「只有发送成功的才算入记忆」这条语义的唯一写入端**：
 *   渲染（daily）只把当日播报写进**暂存区 today**，不碰长期 events；
 *   只有推送真正送达（notify 退出 0 → notify.yml 执行本步）才结算进 events，
 *   代表「客户已经看过这些数据」。未送达 → 不结算，宁漏勿误：
 *   次日同源新闻允许重播，也不让没发出去的内容冷却掉真实发布。
 *   （读取端闸门在 services/memory 的 deliverySettlementGate / beginDay，早已就位；
 *     此前缺的正是本写入端 —— deliveries 恒空 → events 永不结算 → 冷却机制失效。）
 *
 * ⚠️ 生效判据 = **触达即生效**：群机器人（Webhook，2026-09-17 起的唯一外发通道）
 * 推送送达即视为正式交付 —— 渠道无「客户已读」回执，已读不可观测。
 * （公众号与企业微信自建应用已永久移除，不再参与交付判定。）
 *
 * 版本指纹（reportRunId / reportSha）：从 gh-pages 当天 html 的最新 commit 反查被推送
 * 版本对应的发布 run 与 commit sha，仅作溯源留存，不参与结算闸门。
 *
 * env：
 *   GITHUB_RUN_ID    可选 触发推送的 run id（溯源）
 *   GITHUB_REPOSITORY 可选 owner/repo（反查 gh-pages；CI 自动注入）
 *   GH_TOKEN         可选 GitHub token（反查 gh-pages；notify.yml 注入 secrets.GITHUB_TOKEN）
 *
 * 用法：npm run mark-delivered           # 正式：写 deliveries + 结算 + 落盘
 *       npm run mark-delivered -- --dry-run  # 演练：只打印将要写入的内容，不落盘
 */
import "./_env";
import { loadEventMemory, saveEventMemory } from "../lib/adapters/persistence";
import { appendDelivery, settleTodayIntoEvents } from "../lib/services/memory/event-memory";
import { extractReportRunId } from "../lib/services/memory/publish-run-id";
import { formatBroadcastAt, memoryTimeZone } from "../lib/services/memory/broadcast-time";
import { REPORT_TZ } from "../lib/utils/time";

function log(msg: string) {
  console.log(`[mark-delivered] ${msg}`);
}

/** 反查 gh-pages 当天 html 的最新 commit → 被推送版本的发布 run id + commit sha。 */
async function resolvePushedVersion(
  dateStr: string,
): Promise<{ reportRunId?: string; reportSha?: string }> {
  const repo = process.env.GITHUB_REPOSITORY;
  const token = process.env.GH_TOKEN;
  if (!repo || !token) {
    log("⚠️ 无 GITHUB_REPOSITORY / GH_TOKEN，跳过版本反查（交付记录不带版本指纹）");
    return {};
  }
  try {
    const url = `https://api.github.com/repos/${repo}/commits?path=${dateStr}/${dateStr}.html&sha=gh-pages&per_page=1`;
    const res = await fetch(url, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
      },
    });
    if (!res.ok) {
      log(`⚠️ 反查 gh-pages 发布版本失败（HTTP ${res.status}）——当天目录可能尚未发布或被清理，不带版本指纹`);
      return {};
    }
    const list = (await res.json()) as { sha?: string; commit?: { message?: string } }[];
    const top = list?.[0];
    if (!top?.sha) {
      log("⚠️ gh-pages 当天无 commit，不带版本指纹");
      return {};
    }
    const reportRunId = extractReportRunId(top.commit?.message);
    log(
      reportRunId
        ? `🔎 反查成功：当天 gh-pages 由 run ${reportRunId} 发布（commit ${top.sha.slice(0, 7)}）`
        : `🔎 当天 gh-pages commit message 未含 run id（commit ${top.sha.slice(0, 7)}），仅记 sha`,
    );
    return {
      ...(reportRunId ? { reportRunId } : {}),
      reportSha: top.sha,
    };
  } catch (e) {
    log(`⚠️ 反查 gh-pages 发布版本异常：${e instanceof Error ? e.message : String(e)}（不带版本指纹，照常记录交付）`);
    return {};
  }
}

async function main(): Promise<void> {
  const dryRun = process.argv.includes("--dry-run");
  // 时区固定北京时间（REPORT_TZ 单一真源；不接受 env 覆盖）
  const dateStr = new Intl.DateTimeFormat("en-CA", {
    timeZone: REPORT_TZ,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());

  const pushedAt = formatBroadcastAt(new Date(), memoryTimeZone());
  const runId = process.env.GITHUB_RUN_ID ?? "";
  const fp = await resolvePushedVersion(dateStr);
  const store = loadEventMemory();
  let next = appendDelivery(store, {
    date: dateStr,
    pushedAt,
    ...(runId ? { runId } : {}),
    ...(fp.reportRunId ? { reportRunId: fp.reportRunId } : {}),
    ...(fp.reportSha ? { reportSha: fp.reportSha } : {}),
  });
  // 推送成功即把当日暂存结算进长期记忆：发微信本身就是最权威的「已交付」信号，
  // 不再二次对账；结算后暂存区被清空（settleTodayIntoEvents 内置），避免重复结算。
  const stagedBefore = next.today?.entries.length ?? 0;
  next = settleTodayIntoEvents(next, dateStr);
  const settledNow = (next.today?.entries.length ?? 0) === 0 && stagedBefore > 0;
  if (dryRun) {
    log(
      `🧪 --dry-run：将写入交付记录 ${dateStr} @ ${pushedAt}` +
        `${runId ? `（run ${runId}）` : ""}${fp.reportRunId ? `｜版本 run ${fp.reportRunId}` : "｜无版本指纹"}，` +
        `并将结算当日暂存 ${stagedBefore} 条（现 events ${Object.keys(store.events ?? {}).length} → ${Object.keys(next.events).length} 条）；**未落盘**`,
    );
    return;
  }
  saveEventMemory(next, { today: dateStr });
  log(
    `✅ 已记录交付并结算：${dateStr} @ ${pushedAt}${runId ? `（notify run ${runId}）` : ""}` +
      (fp.reportRunId ? `｜被推送版本 = gh-pages run ${fp.reportRunId}` : "｜⚠️ 无发布 run 指纹"),
  );
  if (settledNow) {
    log(`🧠 当日 ${stagedBefore} 条口播已结算进长期记忆（events 现 ${Object.keys(next.events).length} 条）；同日后续重推若无新内容则不重复结算。`);
  } else {
    log(`🧠 当日暂存区为空（已结算或尚未落盘），未触发结算。`);
  }
}

main().catch((e) => {
  console.error(`[mark-delivered] 失败: ${e instanceof Error ? e.message : String(e)}`);
  process.exitCode = 1;
});
