// The Automation page's "Meta API" panel: the live allowance (src/metausage.ts) and, from what's stored, what's
// spending it: each background check's calls per hour against Meta's ~200 an hour. No Instagram call to draw it.
// docs/META-API-BUDGET.md has the long version; keep the two in step.

import { esc } from "./admin";
import { commentPlan } from "./comment_sync";
import { NEXT_POST } from "./comments";
import * as db from "./db";
import { BUSY_PCT, readMetaUsage } from "./metausage";
import { PER_TICK } from "./profiles";

const APP_LIMIT = 200; // Meta: 200 × the app's daily users an hour; one user is the usual setup
const level = (p: number) => (p >= 90 ? " hi" : p >= BUSY_PCT ? " mid" : "");
const bar = (p: number) => `<span class="cfu-mini${level(p)}"><i style="width:${Math.min(100, Math.max(p, 2)).toFixed(1)}%"></i></span>`;
const pctTxt = (p: number) => (p > 0 && p < 1 ? "&lt;1%" : `${Math.round(p)}%`);

export interface UsageLine {
  label: string;
  detail: string;
  perHour: number;
}

// What each background check costs an hour right now.
export async function usageLines(d1: D1Database, now: number): Promise<UsageLine[]> {
  const c = await commentPlan(d1, now);
  const hot = (await db.getSetting(d1, "dm_sync_hot")) === "1";
  const stale = await d1
    .prepare(
      // Only ever shows up to PER_TICK, so stop counting there: a full count read a month of contacts on every load.
      `SELECT COUNT(*) AS n FROM (SELECT 1 FROM leads WHERE (profile_at IS NULL OR profile_at < ?1) AND members IS NULL
         AND COALESCE(last_at, created_at) > ?2 ORDER BY COALESCE(last_at, created_at) DESC LIMIT ?3)`,
    )
    .bind(now - 3 * 24 * 60 * 60_000, now - 30 * 24 * 60 * 60_000, PER_TICK)
    .first<{ n: number }>();
  const armed = await d1.prepare(`SELECT 1 FROM triggers WHERE source = 'comment' AND media_id = ?1 AND enabled = 1 AND deleted_at IS NULL LIMIT 1`).bind(NEXT_POST).first();
  const lines: UsageLine[] = [];
  if (c.recent || c.older)
    lines.push({
      label: "Missed-comment checks",
      detail: `${c.recent} new post${c.recent === 1 ? "" : "s"} hourly, ${c.older} older once a day${c.anyPost ? ", +1 to list your newest posts" : ""}`,
      perHour: c.perHour,
    });
  lines.push(hot ? { label: "Missed-DM check", detail: "every minute right now: it's catching DMs Instagram dropped", perHour: 60 } : { label: "Missed-DM check", detail: "every 15 minutes", perHour: 4 });
  lines.push({ label: "Profile pictures", detail: `${Math.min(PER_TICK, stale?.n ?? 0)} to refresh this hour, at most ${PER_TICK}`, perHour: Math.min(PER_TICK, stale?.n ?? 0) });
  if (armed) lines.push({ label: "Next Post finder", detail: "every 15 minutes while one waits", perHour: 4 });
  lines.push({ label: "Meter check", detail: "every 15 minutes", perHour: 4 });
  return lines;
}

export async function usagePanel(d1: D1Database, now: number): Promise<string> {
  const u = await readMetaUsage(d1);
  const lines = await usageLines(d1, now);
  const total = lines.reduce((s, l) => s + l.perHour, 0);
  const app = u.app && now - u.app.at < 2 * 60 * 60_000 ? u.app : null;
  const ig = u.ig && now - u.ig.at < 26 * 60 * 60_000 ? u.ig : null;
  const limited = u.limited && u.limited.until > now;
  const meter = (label: string, clock: string, p: number | null) =>
    `<div class="au-use-m"><span>${label} <small>${clock}</small></span><span>${p === null ? "–" : `${bar(p)}<b>${pctTxt(p)}</b>`}</span></div>`;
  const rows = lines
    .map((l) => `<li><div><span>${esc(l.label)}</span><b>≈ ${l.perHour}</b></div><small>${esc(l.detail)}</small></li>`)
    .join("");
  const share = (total / APP_LIMIT) * 100;
  return `<section class="au-use" aria-label="Meta API usage">
<h3>Meta API <span class="au-use-q" tabindex="0" aria-describedby="au-use-tip">?<span role="tooltip" id="au-use-tip">Every time AliChat talks to Instagram it uses a call. Meta allows your app about ${APP_LIMIT} an hour (more if more people use your Meta app). Background checks pause at ${BUSY_PCT}%, and DMs Meta turns away are retried. The full breakdown is docs/META-API-BUDGET.md in your AliChat folder.</span></span></h3>
${limited ? `<p class="au-use-lim">Meta is refusing calls right now. Background checks are paused; refused DMs will be retried.</p>` : ""}
${meter("App", "hourly", app ? app.pct : null)}${meter("Instagram", "24 h", ig ? ig.pct : null)}
<h4>Background checks, per hour</h4>
<ul>${rows}</ul>
<div class="au-use-t"><div><span>Total</span><b>≈ ${total} of ~${APP_LIMIT}</b></div>${bar(share)}<small>DMs themselves don't count here: Meta limits messaging per second (100 a second), and comment DMs to 750 an hour, separately.</small></div>
</section>`;
}

export const USAGE_CSS = `<style>
.au-use{margin-top:24px;padding:12px;border:1px solid var(--line);border-radius:10px;background:var(--panel);font-size:13px;line-height:18px;color:var(--ink)}
.au-use h3{display:flex;align-items:center;gap:6px;font-size:14px;line-height:20px;margin:0 0 8px}
.au-use h4{font-size:12px;line-height:16px;margin:12px 0 4px;color:var(--mut);font-weight:600}
.au-use small{color:var(--mut);font-size:12px;line-height:16px}
.au-use-m{display:flex;justify-content:space-between;align-items:center;gap:8px;padding:3px 0}
.au-use-m>span:first-child{min-width:0}.au-use-m>span:last-child{display:inline-flex;align-items:center;white-space:nowrap;flex:none}
.au-use-m .cfu-mini{width:28px;margin-right:6px}
.au-use b{font-weight:600;font-variant-numeric:tabular-nums;white-space:nowrap}
.au-use ul{list-style:none;margin:0;padding:0}
.au-use li{padding:5px 0;border-top:1px solid var(--line)}
.au-use li>div,.au-use-t>div{display:flex;justify-content:space-between;gap:8px}
.au-use-t{margin-top:6px;padding-top:8px;border-top:1px solid var(--line)}
.au-use-t .cfu-mini{width:100%;margin:6px 0 4px}
.au-use-lim{color:var(--red);margin:0 0 8px}
.au-use-q{position:relative;display:inline-grid;place-items:center;width:16px;height:16px;border-radius:50%;border:1px solid var(--line);color:var(--mut);font-size:11px;cursor:default;outline:0}
.au-use-q>span{display:none;position:absolute;left:0;top:calc(100% + 6px);width:240px;z-index:20;padding:10px 12px;border:1px solid var(--line);border-radius:8px;background:var(--panel);color:var(--ink);font-weight:400;font-size:12px;line-height:16px;box-shadow:0 8px 24px rgba(0,0,0,.18)}
.au-use-q:hover>span,.au-use-q:focus>span{display:block}
@media (max-width:767px){.au-use{display:none}}
</style>`;
