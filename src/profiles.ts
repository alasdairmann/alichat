// Usernames, names and profile pictures for the inbox. Instagram's CDN picture URLs expire, so they're linked (never
// stored as images) and looked up again every few days, newest threads first, a batch per cron tick.

import * as db from "./db";
import { fetchProfile, optionalCallsPaused, SUBREQUEST_LIMIT } from "./meta";
import type { Env } from "./setter";

const STALE_MS = 3 * 24 * 60 * 60 * 1000;
// Only people active in the last 30 days: the Inbox is where pictures show, and refreshing 2,000 imported contacts
// every 3 days was ~30 of Meta's hourly calls forever. Anyone older gets refreshed when they message again.
const ACTIVE_MS = 30 * 24 * 60 * 60 * 1000;
// Each one is an outside request, and the whole cron run shares 50 of those on the free plan: leave room for the rest.
export const PER_TICK = 20;

export async function saveProfile(d1: D1Database, leadId: string, p: { username: string | null; name: string | null; pic: string | null }, now: number): Promise<void> {
  await d1
    .prepare(
      `UPDATE leads SET username = COALESCE(?2, username), first_name = COALESCE(first_name, ?3), profile_pic = COALESCE(?4, profile_pic), profile_at = ?5
       WHERE subscriber_id = ?1`,
    )
    .bind(leadId, p.username, p.name, p.pic, now)
    .run();
}

export async function refreshProfiles(env: Env, now: number): Promise<void> {
  const token = await db.getSetting(env.DB, "ig_token");
  // fetchProfile would hand back blanks while optional calls are paused: don't mark anyone refreshed with nothing.
  if (!token || optionalCallsPaused(now)) return;
  const { results } = await env.DB.prepare(
    `SELECT subscriber_id FROM leads WHERE (profile_at IS NULL OR profile_at < ?1) AND members IS NULL AND COALESCE(last_at, created_at) > ?3
     ORDER BY COALESCE(last_at, created_at) DESC LIMIT ?2`,
  )
    .bind(now - STALE_MS, PER_TICK, now - ACTIVE_MS)
    .all<{ subscriber_id: string }>();
  for (const { subscriber_id } of results) {
    let p;
    try {
      p = await fetchProfile(token, subscriber_id);
    } catch (e) {
      // Out of requests for this run: stop here, and the rest stay due for the next run (not marked as refreshed).
      if (SUBREQUEST_LIMIT.test(String(e))) return;
      throw e;
    }
    await saveProfile(env.DB, subscriber_id, p, now);
  }
}
