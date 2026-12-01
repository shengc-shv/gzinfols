/**
 * 视角使用统计聚合（2026-12-01）：把前端写进 GitHub Issue 的 `[view-usage]` 事件
 * 汇总成静态 `usage.html`，供 sc 随时打开 gh-pages 查看新旧版使用占比。
 *
 * 数据链路：页面埋点 fetch → GitHub Issues（前端 token）→ 本脚本用 Actions 自带
 * GITHUB_TOKEN 只读 → 聚合 → 写 `usage.html` → workflow 推 gh-pages（只加这一个文件）。
 *
 * 纪律：
 *  - 只从 env 读 token/repo（脚本是允许直读 env 的边界），服务层零 env；
 *  - token 用 Actions 临时 token（只读 issues），**不是**前端那把可写 PAT；
 *  - 无 token / API 失败 → 非零退出，workflow 不覆盖已有 usage.html；
 *  - 按 sid 去重（同一会话多次冲刷只算一次首屏），按天聚合。
 *
 * 用法：npx tsx scripts/view-usage-report.ts [--out=<path>] [--issues-json=<path>]
 *   --issues-json 用于离线测试（喂 issue 数组），生产走 GitHub API。
 */
import "./_env";
import fs from "node:fs";
import path from "node:path";

export interface UsageEvent {
  t: "view" | "section";
  v?: "classic" | "decision";
  k?: "first" | "switch";
  s?: string;
}

export interface UsageIssue {
  title: string;
  body: string;
  created_at?: string;
}

export interface DayUsage {
  date: string;
  sessions: number;
  firstClassic: number;
  firstDecision: number;
  switchToDecision: number;
  switchToClassic: number;
  sections: Record<string, number>;
}

const ISSUE_PREFIX = "[view-usage]";

/** 纯函数：issue 数组 → 按天聚合。同一 sid 的首屏只算一次；非法 body 跳过。 */
export function aggregateUsage(issues: UsageIssue[]): DayUsage[] {
  const days = new Map<string, DayUsage>();
  const seenSid = new Set<string>(); // `${date}|${sid}`：同一会话多次冲刷只算一次（离页 + 8s 定时）

  const dayOf = (it: UsageIssue): string => {
    const m = /(?:^|\s)(\d{4}-\d{2}-\d{2})(?:\s|$)/.exec(it.title ?? "");
    return m?.[1] ?? "";
  };

  for (const it of issues) {
    if (!it?.title?.startsWith(ISSUE_PREFIX)) continue;
    const date = dayOf(it);
    if (!date) continue;
    let payload: { date?: string; sid?: string; events?: UsageEvent[] };
    try {
      payload = JSON.parse(it.body ?? "");
    } catch {
      continue; // 非 JSON body 跳过（人工误建的 issue 不污染统计）
    }
    if (!Array.isArray(payload.events)) continue;
    const sid = typeof payload.sid === "string" ? payload.sid : "unknown";
    const sidKey = `${date}|${sid}`;
    if (seenSid.has(sidKey)) continue; // 重复冲刷：整条跳过
    seenSid.add(sidKey);
    const d: DayUsage = days.get(date) ?? {
      date, sessions: 0, firstClassic: 0, firstDecision: 0,
      switchToDecision: 0, switchToClassic: 0, sections: {},
    };
    days.set(date, d);

    let countedSession = false;
    const seenSection = new Set<string>(); // 同一会话内同一板块只算一次
    for (const ev of payload.events) {
      if (!ev || typeof ev !== "object") continue;
      if (ev.t === "view") {
        if (ev.k === "first" && !countedSession) {
          d.sessions++;
          countedSession = true;
          if (ev.v === "decision") d.firstDecision++;
          else if (ev.v === "classic") d.firstClassic++;
        } else if (ev.k === "switch") {
          if (ev.v === "decision") d.switchToDecision++;
          else if (ev.v === "classic") d.switchToClassic++;
        }
      } else if (ev.t === "section" && ev.s && !seenSection.has(ev.s)) {
        seenSection.add(ev.s);
        d.sections[ev.s] = (d.sections[ev.s] ?? 0) + 1;
      }
    }
    // 没有 first 事件的 issue 也计 1 个会话（首屏事件丢失时）
    if (!countedSession) d.sessions++;
  }
  return [...days.values()].sort((a, b) => a.date.localeCompare(b.date));
}

/** 生成静态 HTML（零外部依赖、零 JS，纯展示）。 */
export function renderUsageHtml(days: DayUsage[]): string {
  const totalSessions = days.reduce((s, d) => s + d.sessions, 0);
  const totalFirstD = days.reduce((s, d) => s + d.firstDecision, 0);
  const totalFirstC = days.reduce((s, d) => s + d.firstClassic, 0);
  const totalSwitchD = days.reduce((s, d) => s + d.switchToDecision, 0);
  const totalSwitchC = days.reduce((s, d) => s + d.switchToClassic, 0);
  const pct = (n: number) => (totalSessions ? ((n / totalSessions) * 100).toFixed(1) : "0.0");
  const esc = (s: string) => s.replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c] ?? c));

  const rows = [...days].reverse().map((d) => {
    const sec = Object.entries(d.sections).sort((a, b) => b[1] - a[1]).slice(0, 6);
    const secText = sec.length
      ? sec.map(([k, v]) => `${esc(k.replace(/^dv-/, ""))} ${v}`).join(" · ")
      : "—";
    const dPct = d.sessions ? ((d.firstDecision / d.sessions) * 100).toFixed(1) : "0.0";
    return `<tr><td>${esc(d.date)}</td><td>${d.sessions}</td><td>${d.firstDecision} (${dPct}%)</td>` +
      `<td>${d.firstClassic}</td><td>${d.switchToDecision}</td><td>${d.switchToClassic}</td>` +
      `<td>${secText}</td></tr>`;
  }).join("\n");

  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>视角使用统计</title>
<style>
body{font:15px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;margin:0;padding:1.2rem;
  color:var(--fg,#222);background:var(--bg,#fff)}
h1{font-size:1.2rem;margin:0 0 .3rem}
p.sub{color:#888;font-size:.85rem;margin:0 0 1rem}
.cards{display:flex;flex-wrap:wrap;gap:.6rem;margin:0 0 1.2rem}
.card{flex:1 1 140px;border:1px solid #ddd;border-radius:8px;padding:.7rem .9rem}
.card b{display:block;font-size:1.4rem;color:#e60012}
.card span{font-size:.78rem;color:#888}
table{border-collapse:collapse;width:100%;font-size:.85rem}
th,td{border-bottom:1px solid #eee;padding:.45rem .5rem;text-align:left;vertical-align:top}
th{background:#fafafa;white-space:nowrap}
td:last-child{color:#666;font-size:.8rem}
nav a{color:#e60012}
</style></head><body>
<nav><a href="./index.html">← 返回今日简报</a></nav>
<h1>视角使用统计</h1>
<p class="sub">数据来源：页面埋点写入的 GitHub Issue（[view-usage]），每日聚合。只统计打开过页面并产生交互的会话。</p>
<div class="cards">
  <div class="card"><b>${totalSessions}</b><span>总会话</span></div>
  <div class="card"><b>${pct(totalFirstD)}%</b><span>首屏选新版（${totalFirstD}/${totalFirstC}）</span></div>
  <div class="card"><b>${totalSwitchD}</b><span>切到新版</span></div>
  <div class="card"><b>${totalSwitchC}</b><span>切回旧版</span></div>
</div>
<table><thead><tr><th>日期</th><th>会话</th><th>首屏新版</th><th>首屏旧版</th><th>切新版</th><th>切旧版</th><th>板块浏览 TOP</th></tr></thead>
<tbody>${rows || '<tr><td colspan="7">暂无数据</td></tr>'}</tbody></table>
</body></html>`;
}

async function fetchIssues(repo: string, token: string): Promise<UsageIssue[]> {
  const out: UsageIssue[] = [];
  for (let page = 1; page <= 10; page++) {
    const resp = await fetch(
      `https://api.github.com/repos/${repo}/issues?state=all&per_page=100&page=${page}&sort=created&direction=desc`,
      {
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
        },
      },
    );
    if (!resp.ok) throw new Error(`GitHub API ${resp.status}: ${await resp.text()}`);
    const batch = (await resp.json()) as UsageIssue[];
    if (!Array.isArray(batch) || batch.length === 0) break;
    out.push(...batch.filter((it) => it.title?.startsWith(ISSUE_PREFIX)));
    if (batch.length < 100) break;
  }
  return out;
}

async function main() {
  const args = process.argv.slice(2);
  const arg = (k: string) => args.find((a) => a.startsWith(`--${k}=`))?.split("=").slice(1).join("=");
  const outPath = arg("out") ?? "site/usage.html";
  const issuesJson = arg("issues-json");

  let issues: UsageIssue[];
  if (issuesJson) {
    issues = JSON.parse(fs.readFileSync(issuesJson, "utf8")) as UsageIssue[];
  } else {
    const token = process.env.GITHUB_TOKEN?.trim() || "";
    const repo = process.env.VIEW_USAGE_REPO?.trim() || "";
    if (!token || !repo) throw new Error("需要 GITHUB_TOKEN 与 VIEW_USAGE_REPO（或用 --issues-json 离线输入）");
    issues = await fetchIssues(repo, token);
  }

  const days = aggregateUsage(issues);
  const html = renderUsageHtml(days);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, html, "utf8");
  console.log(`[view-usage] ${issues.length} 条 issue → ${days.length} 天 → ${outPath}（${html.length} bytes）`);
}

// 只有直接运行才拉 API（测试 import 纯函数时不触发 IO）
if (process.argv[1] && import.meta.url === `file://${path.resolve(process.argv[1])}`) {
  main().catch((e) => {
    console.error(e instanceof Error ? e.stack : e);
    process.exit(1);
  });
}
