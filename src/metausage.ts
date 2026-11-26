// Meta's two allowances (src/meta.ts usageState): the Application rate limit (every call the Meta app makes, per
// rolling hour) and the Instagram rate limit (this account's calls, per rolling 24 hours). Saved in `settings`, shown
// as two bars on Home next to Cloudflare's, and checked by the background jobs before they spend calls.
//
// Why it matters: the app's hourly cap is roughly 200 calls × its daily users, and AliChat's own safety nets (missed-DM
// sync, missed-comment check, profile refresh, Next Post) share it with the DMs people are waiting on. When either
// allowance runs high the safety nets stand down and replies get what's left.

import { esc } from "./admin";
import * as db from "./db";
import { probeAppUsage, usageState, type Gauge } from "./meta";
import type { Env } from "./setter";

const KEY = "meta_usage";
export const BUSY_PCT = 75; // at or over this, background checks skip their turn
const APP_FRESH_MS = 20 * 60_000; // the hourly number: a reading older than this says nothing about the hour we're in
const IG_FRESH_MS = 2 * 60 * 60_000; // the 24-hour number moves slowly
export const PROBE_EVERY_MS = 15 * 60_000;
// While the hourly number is past half, look every 5 minutes instead, so the 75% line trips (and lifts) in time.
export const PROBE_BUSY_MS = 5 * 60_000;
const BUSY_WATCH_PCT = 50;

export interface MetaUsage {
  app: Gauge | null;
  ig: Gauge | null;
  limited: { at: number; until: number; error: string } | null;
}

export async function readMetaUsage(d1: D1Database): Promise<MetaUsage> {
  try {
    const v = JSON.parse((await db.getSetting(d1, KEY)) ?? "null") as Partial<MetaUsage> | null;
    return { app: v?.app ?? null, ig: v?.ig ?? null, limited: v?.limited ?? null };
  } catch {
    return { app: null, ig: null, limited: null };
  }
}

const newer = <T extends { at: number }>(a: T | null, b: T | null) => (!a ? b : !b ? a : a.at >= b.at ? a : b);

// Saves this isolate's newest readings if they changed. Called once at the end of each cron run, webhook and queue
// batch: one settings write at most, and none on a quiet run.
export async function flushMetaUsage(d1: D1Database): Promise<void> {
  if (!usageState.dirty) return;
  usageState.dirty = false;
  const cur = await readMetaUsage(d1);
  const limited = !cur.limited || (usageState.limited && usageState.limited.until >= cur.limited.until) ? usageState.limited : cur.limited;
  await db.setSetting(d1, KEY, JSON.stringify({ app: newer(usageState.app, cur.app), ig: newer(usageState.ig, cur.ig), limited }));
}

// Cron: ask Meta for the app's hourly number every 15 minutes (it's only reported to app-token calls).
export async function probeIfDue(env: Env, now: number): Promise<void> {
  const last = Number((await db.getSetting(env.DB, "meta_probe_at")) ?? 0);
  const app = usageState.app ?? (await readMetaUsage(env.DB)).app;
  const every = app && now - app.at < APP_FRESH_MS && app.pct >= BUSY_WATCH_PCT ? PROBE_BUSY_MS : PROBE_EVERY_MS;
  if (now - last < every - 5_000) return;
  await db.setSetting(env.DB, "meta_probe_at", String(now));
  await probeAppUsage(env.META_IG_APP_ID, env.META_APP_SECRET);
}

const highApp = (g: Gauge | null, now: number) => Boolean(g && now - g.at < APP_FRESH_MS && g.pct >= BUSY_PCT);
const highIg = (g: Gauge | null, now: number) => Boolean(g && now - g.at < IG_FRESH_MS && g.pct >= BUSY_PCT);

// Should the background checks sit this one out? Yes while Meta is refusing calls, or either allowance is 75%+ used.
export async function metaBusy(d1: D1Database, now: number): Promise<boolean> {
  const live = usageState;
  if ((live.limited && live.limited.until > now) || highApp(live.app, now) || highIg(live.ig, now)) return true;
  const u = await readMetaUsage(d1);
  return Boolean((u.limited && u.limited.until > now) || highApp(u.app, now) || highIg(u.ig, now));
}

const level = (p: number) => (p >= 90 ? " hi" : p >= BUSY_PCT ? " mid" : "");
const pctTxt = (p: number) => (p > 0 && p < 1 ? "&lt;1%" : `${Math.round(p)}%`);
const ago = (ms: number) => {
  const m = Math.round(ms / 60_000);
  return m < 1 ? "just now" : m < 60 ? `${m} min ago` : `${Math.round(m / 60)} h ago`;
};
const mini = (p: number) => `<span class="cfu-mini${level(p)}"><i style="width:${Math.min(100, Math.max(p, 2)).toFixed(1)}%"></i></span>`;

// The title-bar meter: two bars, like Meta's own dashboard (Application rate limit, Instagram rate limit). Shares the
// Cloudflare meter's styles (src/cfusage.ts usageWidget).
export function metaWidget(u: MetaUsage, now: number): string {
  const limitedNow = u.limited && u.limited.until > now ? u.limited : null;
  const app = u.app && now - u.app.at < 2 * 60 * 60_000 ? u.app : null;
  const ig = u.ig && now - u.ig.at < 26 * 60 * 60_000 ? u.ig : null;
  const pair = (label: string, g: Gauge | null) => `<span class="mpi">${label} ${g ? `${mini(g.pct)}<b class="cfu-n">${pctTxt(g.pct)}</b>` : `<b class="cfu-n">–</b>`}</span>`;
  const bars = limitedNow ? `<b class="cfu-n" style="color:var(--red)">Limited</b>` : `${pair("App", app)}${pair("IG", ig)}`;
  const row = (label: string, g: Gauge | null, clock: string) =>
    `<tr><td>${label}<br><span>${clock}</span></td><td class="r">${g ? `${mini(g.pct)}${pctTxt(g.pct)}` : "–"}<br><span>${g ? `updated ${ago(now - g.at)}` : "no reading yet"}</span></td></tr>`;
  const last = u.limited
    ? `<p class="cfu-f">${limitedNow ? "Meta is refusing calls right now" : "Last time Meta refused calls"}: ${ago(now - u.limited.at)} (${esc(u.limited.error)}).${
        limitedNow ? " Background checks are paused; DMs Meta refuses are retried automatically." : ""
      }</p>`
    : "";
  const pop = `<h3>Meta API allowance</h3>
<p class="cfu-s">The same two limits as Meta's dashboard (your app → Application rate limit / Instagram rate limit). Over 100%, Meta refuses calls for a while.</p>
<table>${row("Application rate limit", app, "Every call your Meta app makes · per rolling hour")}${row("Instagram rate limit", ig, "Your Instagram account · per rolling 24 hours")}</table>
<h4>What AliChat does about it</h4>
<ul><li><span>Either at ${BUSY_PCT}%+</span><b>background checks pause</b></li><li><span>A refused automation DM</span><b>retried, inside 24 h</b></li><li><span>A refused comment DM</span><b>retried, inside 7 days</b></li></ul>
${last}<p class="cfu-f">The hourly number is checked every 15 minutes. Incoming DMs and comments never count: Meta pushes those.</p>`;
  return `<div class="cfu" tabindex="0" aria-describedby="meta-pop"><span class="cfu-l">Meta API</span>${bars}<div class="cfu-pop" id="meta-pop" role="tooltip">${pop}</div></div>`;
}
