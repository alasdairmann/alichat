// Usage guard: keeps a runaway query from locking the database for the rest of the day.
//
// 29 Nov 2026: one every-minute scan read 8.5M rows in a day, D1's free allowance (5M a day, shared by every database
// on the Cloudflare account) ran out, and every read failed until midnight UTC: console, bot and cron all down. This
// watches the same numbers Home's Cloudflare bar shows (src/cfusage.ts, refreshed every 10 min) and judges each daily
// allowance by its pace over the last 3 hours (WINDOW_MS): rows read in that window against the share of the day's
// allowance that window gets (limit ÷ 8). Three hours smooths over a one-off burst (a backfill, a heavy page load) and
// still catches a steady leak early: 29 Nov's 6k rows a minute trips it after about 1¾ h, 12% of the day gone.
//
// - WARN (phone alert, every 3 h): reading at the pace of 50%+ of an allowance a day, or 70% already used. Names the
//   heaviest queries.
// - TRIP (Workers Free only; on Paid going over is billed, not stopped): the last 3 h read more than their share of the
//   day (a pace that would use up the allowance), or 90% used. The background checks stop (shedding()): card catch, the
//   missed-DM and missed-comment checks, the "next post" fallback, profile pictures. DMs, comment replies, automations
//   and email capture keep going: they're what people are waiting on, and the background checks are where runaway
//   reads come from. A banner on every console page says what tripped it, and stays until the owner presses "Turn back
//   on" (then it can't trip again until the allowance resets).
//
// - DEPLOY CHECK: 30 min after a new version goes live (the CF_VERSION binding), compares each query's reads since then
//   with the 24 h before. A query on course for 10%+ of the daily allowance that reads twice as fast as before (or is
//   new), or all reads together on course for 50%+, gets a phone alert and a line on Home.

import { cloudflareUsage, fmt, limitFor, NAME, topQueries, WINDOW_MS, type CfUsage, type Key, type QueryUse } from "./cfusage";
import { esc } from "./admin";
import * as db from "./db";
import { alert } from "./health";
import type { Env } from "./setter";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

export const WARN_PCT = 70; // of the allowance used
export const WARN_PACE_PCT = 50; // reading at the pace of half the allowance a day
export const TRIP_USED_PCT = 90;
export const TRIP_PACE_PCT = 100; // the last 3 h read more than their share of the day
const MIN_WINDOW = 30 * MIN; // a pace over less than this is mostly noise
const WARN_EVERY = 3 * HOUR;
const DAILY: Key[] = ["requests", "d1_read", "d1_write", "queue", "do", "ai"]; // storage isn't a rate

export const DEPLOY_WAIT = 30 * MIN;
const DEPLOY_QUERY_SHARE = 0.1; // one query on course for 10% of the day's reads
const DEPLOY_TOTAL_PCT = 50;

export interface Pace {
  key: Key;
  used: number;
  limit: number;
  recent: number; // used in the window the pace is measured over
  windowMs: number;
  pacePct: number; // the allowance a whole period would use at the recent pace (free: a day)
  projected: number; // where it ends up at the reset, at the recent pace
  usedPct: number;
  projectedPct: number;
}

// Each allowance's recent pace: the readings of the last 3 h (u.history), adding up the rise between each pair; across
// a reset the count starts again from 0, so a pair that spans one adds the later reading. Before there's 30 min of
// history (a new install), the period's average so far, over at least 30 min. Cloudflare's numbers trail by a few
// minutes, which only makes this a little late.
export function paces(u: CfUsage): Pace[] {
  const points = [...(u.history ?? []).filter((h) => h.at >= u.at - WINDOW_MS - 10 * MIN), { at: u.at, since: u.since, meters: u.meters }];
  const span = u.at - points[0].at;
  const out: Pace[] = [];
  for (const m of u.meters) {
    if (!DAILY.includes(m.key)) continue;
    const limit = limitFor(u, m.key);
    if (!limit) continue;
    let recent = m.used;
    let windowMs = Math.max(u.at - u.since, MIN_WINDOW);
    if (span >= MIN_WINDOW) {
      recent = 0;
      for (let i = 1; i < points.length; i++) {
        const at = (p: (typeof points)[number]) => p.meters.find((x) => x.key === m.key)?.used ?? 0;
        recent += points[i].since === points[i - 1].since ? Math.max(0, at(points[i]) - at(points[i - 1])) : at(points[i]);
      }
      windowMs = span;
    }
    const rate = recent / windowMs;
    const projected = m.used + rate * Math.max(0, u.resets - u.at);
    out.push({
      key: m.key,
      used: m.used,
      limit,
      recent,
      windowMs,
      pacePct: (100 * rate * (u.resets - u.since)) / limit,
      projected,
      usedPct: (100 * m.used) / limit,
      projectedPct: (100 * projected) / limit,
    });
  }
  return out.sort((a, b) => b.pacePct - a.pacePct);
}

export function verdict(u: CfUsage): { trip: Pace | null; warn: Pace | null } {
  const ps = paces(u);
  const trip = u.plan === "free" ? (ps.find((p) => p.pacePct >= TRIP_PACE_PCT || p.usedPct >= TRIP_USED_PCT) ?? null) : null;
  const warn = ps.find((p) => p.pacePct >= WARN_PACE_PCT || p.usedPct >= WARN_PCT) ?? null;
  return { trip, warn };
}

type GuardState =
  | { state: "tripped"; at: number; key: Key; usedPct: number; pacePct?: number; projectedPct: number; resets: number }
  | { state: "override"; at: number; until: number };

async function readState(d1: D1Database): Promise<GuardState | null> {
  const raw = await db.getSetting(d1, "usage_guard");
  if (!raw) return null;
  try {
    return JSON.parse(raw) as GuardState;
  } catch {
    return null;
  }
}

// True while the switch is tripped: the cron skips its background checks.
export async function shedding(d1: D1Database): Promise<boolean> {
  return (await readState(d1))?.state === "tripped";
}

const pct = (n: number) => `${Math.round(n)}%`;
const hours = (ms: number) => (ms >= 90 * MIN ? `${+(ms / HOUR).toFixed(1)} h` : `${Math.round(ms / MIN)} min`);
const short = (q: string) => q.replace(/\s+/g, " ").trim().slice(0, 140);

async function heaviest(env: Env, account: string | undefined, key: Key, now: number): Promise<string> {
  if (!account || (key !== "d1_read" && key !== "d1_write")) return "";
  const top = await topQueries(env, account, now - HOUR, now, key === "d1_read" ? "rowsRead" : "rowsWritten", 3).catch(() => [] as QueryUse[]);
  if (!top.length) return "";
  const col = key === "d1_read" ? "rowsRead" : "rowsWritten";
  return `\n\nHeaviest in the last hour:\n${top.map((q) => `• ${fmt(q[col])} rows, ${q.runs}×: ${short(q.query)}`).join("\n")}`;
}

// Cron step. Judges each fresh reading once (the reading itself is fetched at most every 10 min).
let judged = 0;
export async function checkUsage(env: Env, now: number): Promise<void> {
  if (!env.CF_USAGE_TOKEN) return;
  const { usage } = await cloudflareUsage(env, now);
  if (!usage || usage.at === judged) return;
  judged = usage.at;
  const { trip, warn } = verdict(usage);
  const st = await readState(env.DB);
  const overridden = st?.state === "override" && now < st.until;

  if (trip && st?.state !== "tripped" && !overridden) {
    const s: GuardState = { state: "tripped", at: now, key: trip.key, usedPct: trip.usedPct, pacePct: trip.pacePct, projectedPct: trip.projectedPct, resets: usage.resets };
    await db.setSetting(env.DB, "usage_guard", JSON.stringify(s));
    await alert(
      env,
      "usage-trip",
      `background checks paused (${NAME[trip.key]} ${pct(trip.usedPct)})`,
      `${NAME[trip.key]}: ${fmt(trip.recent)} in the last ${hours(trip.windowMs)}, the pace of ${pct(trip.pacePct)} of the allowance a day. ` +
        `${fmt(trip.used)} of ${fmt(trip.limit)} used so far; at this pace ${pct(trip.projectedPct)} by midnight UTC. ` +
        `AliChat stopped its background checks so the allowance lasts; DMs and comment replies still go out. ` +
        `Turn them back on from the banner in the console once you've found the cause.` +
        (await heaviest(env, usage.account, trip.key, now)),
      now,
      0,
    );
    return;
  }
  if (warn) {
    await alert(
      env,
      `usage-warn:${warn.key}`,
      `${NAME[warn.key]} at the pace of ${pct(warn.pacePct)} of the allowance a day`,
      `${fmt(warn.recent)} in the last ${hours(warn.windowMs)}. ${fmt(warn.used)} of ${fmt(warn.limit)} used (${pct(warn.usedPct)}); at this pace ${pct(warn.projectedPct)} by midnight UTC.` +
        (usage.plan === "free" ? ` At 100% every read fails until then.` : "") +
        (await heaviest(env, usage.account, warn.key, now)),
      now,
      WARN_EVERY,
    );
  }
}

// "Turn back on": background checks run again, and the switch can't trip again until the allowance resets.
export async function resume(env: Env, now: number): Promise<void> {
  const st = await readState(env.DB);
  const until = st?.state === "tripped" && st.resets > now ? st.resets : Math.floor(now / DAY) * DAY + DAY;
  await db.setSetting(env.DB, "usage_guard", JSON.stringify({ state: "override", at: now, until } satisfies GuardState));
}

export async function usageBanner(d1: D1Database): Promise<string> {
  const st = await readState(d1);
  if (st?.state !== "tripped") return "";
  return `<div class="card takeover guard"><div><b>Background checks paused to save your Cloudflare allowance</b>
<p class="note">${esc(NAME[st.key])} was ${st.pacePct === undefined ? "" : `reading at the pace of ${pct(st.pacePct)} of the daily allowance over the last 3 hours, `}at ${pct(st.usedPct)} used and on course for ${pct(st.projectedPct)} by midnight UTC. At 100% every database read fails until then. DMs, comment replies and automations still go out. Paused: replies to another tool's cards, the missed-DM and missed-comment checks, and profile pictures.</p>
<p class="note">To find the cause, ask Claude to run <code>npx wrangler d1 insights alichat --sort-by reads --time-period 1d</code>.</p></div>
<div class="takeover-b"><form method="post" action="/admin/usage-guard/resume"><button>Turn back on</button></form></div></div>`;
}

// ---------- after a deploy ----------

export interface DeployCheck {
  version: string;
  at: number; // when this version was first seen running
  done?: boolean;
  checkedAt?: number;
  projectedPct?: number; // all reads, per day, at the pace since the deploy
  flagged?: { query: string; perDay: number; beforePerDay: number }[];
  error?: string;
}

// Rows read per day by query, at the pace of [from, to].
function perDay(rows: QueryUse[], from: number, to: number): Map<string, number> {
  const span = Math.max(to - from, MIN);
  const m = new Map<string, number>();
  for (const r of rows) m.set(r.query, (m.get(r.query) ?? 0) + (r.rowsRead * DAY) / span);
  return m;
}

export function judgeDeploy(before: QueryUse[], after: QueryUse[], at: number, now: number, dailyLimit: number): Pick<DeployCheck, "projectedPct" | "flagged"> {
  const was = perDay(before, at - DAY, at);
  const is = perDay(after, at, now);
  const total = [...is.values()].reduce((a, b) => a + b, 0);
  const flagged = [...is.entries()]
    .filter(([q, n]) => n >= DEPLOY_QUERY_SHARE * dailyLimit && n >= 2 * (was.get(q) ?? 0))
    .map(([query, n]) => ({ query, perDay: Math.round(n), beforePerDay: Math.round(was.get(query) ?? 0) }))
    .sort((a, b) => b.perDay - a.perDay);
  return { projectedPct: (100 * total) / dailyLimit, flagged };
}

export async function deployCheck(env: Env, now: number): Promise<void> {
  const version = env.CF_VERSION?.id;
  if (!version || !env.CF_USAGE_TOKEN) return;
  let st: DeployCheck | null = null;
  try {
    st = JSON.parse((await db.getSetting(env.DB, "deploy_check")) ?? "null");
  } catch {}
  if (st?.version !== version) {
    await db.setSetting(env.DB, "deploy_check", JSON.stringify({ version, at: now } satisfies DeployCheck));
    return;
  }
  if (st.done || now - st.at < DEPLOY_WAIT) return;
  const { usage } = await cloudflareUsage(env, now);
  const done: DeployCheck = { ...st, done: true, checkedAt: now };
  if (!usage?.account) {
    done.error = "couldn't read Cloudflare usage";
  } else {
    try {
      const daily = usage.plan === "paid" ? limitFor(usage, "d1_read")! / 30 : limitFor(usage, "d1_read")!;
      const [before, after] = await Promise.all([topQueries(env, usage.account, st.at - DAY, st.at), topQueries(env, usage.account, st.at, now)]);
      Object.assign(done, judgeDeploy(before, after, st.at, now, daily));
      if (done.flagged!.length || done.projectedPct! >= DEPLOY_TOTAL_PCT) {
        await alert(
          env,
          "deploy-check",
          `the new version reads more (${pct(done.projectedPct!)} of a day's allowance at this pace)`,
          `${Math.round((now - st.at) / MIN)} min after the deploy, all queries together are on course for ${pct(done.projectedPct!)} of the daily reads.` +
            (done.flagged!.length
              ? `\n\nReading much more than before:\n${done.flagged!.slice(0, 3).map((f) => `• ${fmt(f.perDay)}/day (was ${fmt(f.beforePerDay)}): ${short(f.query)}`).join("\n")}`
              : ""),
          now,
          0,
        );
      }
    } catch (e) {
      done.error = e instanceof Error ? e.message : String(e);
    }
  }
  await db.setSetting(env.DB, "deploy_check", JSON.stringify(done));
}

// One line for Home's Cloudflare popover.
export async function deployLine(d1: D1Database, now: number): Promise<string> {
  let st: DeployCheck | null = null;
  try {
    st = JSON.parse((await db.getSetting(d1, "deploy_check")) ?? "null");
  } catch {}
  if (!st) return "";
  const when = `${Math.max(1, Math.round((now - st.at) / HOUR))} h ago`;
  if (!st.done) return `<p class="cfu-f">Latest deploy (${Math.round((now - st.at) / MIN)} min ago): reads get checked 30 min after it.</p>`;
  if (st.error) return `<p class="cfu-f">Deploy check (${when}) couldn't run: ${esc(st.error)}.</p>`;
  if (st.flagged?.length || (st.projectedPct ?? 0) >= DEPLOY_TOTAL_PCT)
    return `<p class="cfu-f"><b>Deploy check (${when}):</b> reads on course for ${pct(st.projectedPct ?? 0)} a day; ${st.flagged?.length ?? 0} quer${st.flagged?.length === 1 ? "y" : "ies"} reading much more than before.</p>`;
  return `<p class="cfu-f">Deploy check (${when}): reads fine, ${pct(st.projectedPct ?? 0)} of a day's allowance at that pace.</p>`;
}
