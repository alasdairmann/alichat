// Missed-comment backfill: the comments webhook sometimes drops events (the 2026-10-28 outage lost half an hour), and a
// lost keyword comment is a lost DM. Once an hour this reads the newest comments on the posts our comment automations
// listen to (new posts every hour, older ones once a day in rotation) and sends any it hasn't seen through the same
// handler as the webhook. Comments are stored by id, so one already handled (by the webhook or an earlier pass) is skipped.

import { handleComment, NEXT_POST } from "./comments";
import * as db from "./db";
import { alert } from "./health";
import { graph } from "./meta";
import { metaBusy } from "./metausage";
import { commentAsks } from "./picker";
import type { Env } from "./setter";

// When: one run an hour. Watched = posts with a live comment automation, plus the newest 10 when an "any post"
// automation exists, capped at the newest 100 (the webhook still covers older ones live). Posts from the last 3 days
// (or one where a check just found missed comments) are checked every run; older ones once a day each, a 24th of them
// per run in rotation (oldest check first), so there's never a once-a-day spike. About 14 calls an hour at ~100 posts.
export const COMMENTS_EVERY_MS = 60 * 60_000;
export const RECENT_MS = 3 * 24 * 60 * 60_000;
export const MAX_WATCHED = 100;
const HOT_MS = 3 * 60 * 60_000;
const JITTER_MS = 5_000;
const OVERLAP_MS = 10 * 60_000; // re-read a little behind each post's watermark: Instagram's timestamps and our clock differ.
// It's measured from the newest comment already seen on that post, not from the last run, and each post is paged back
// to it, so a day between checks only means more pages, never a skipped comment.
const RECENT_POSTS = 10; // account-wide automations listen everywhere; the newest posts are where comments land

interface RawComment {
  id: string;
  text?: string;
  timestamp?: string;
  from?: { id?: string; username?: string };
}
interface Watch {
  media_id: string;
  published_at: number;
  watermark: number;
  checked_at: number;
  hot_until: number;
}

// Which posts are due this run. Pure, so the Automation page can show the same plan without calling Instagram.
export function plan(watched: Watch[], now: number): { recent: Watch[]; older: Watch[]; due: Watch[] } {
  const top = [...watched].sort((a, b) => b.published_at - a.published_at).slice(0, MAX_WATCHED);
  const isRecent = (w: Watch) => w.published_at > now - RECENT_MS || w.hot_until > now;
  const recent = top.filter(isRecent);
  const older = top.filter((w) => !isRecent(w));
  const turn = [...older].sort((a, b) => a.checked_at - b.checked_at).slice(0, Math.ceil(older.length / 24));
  return { recent, older, due: [...recent, ...turn] };
}

// For the Automation page: what the check costs, from what's stored (no Instagram call).
export async function commentPlan(d1: D1Database, now: number): Promise<{ recent: number; older: number; perHour: number; anyPost: boolean }> {
  const { results } = await d1.prepare(`SELECT * FROM comment_watch`).all<Watch>();
  const anyPost = Boolean(await d1.prepare(`SELECT 1 FROM triggers WHERE source = 'comment' AND enabled = 1 AND deleted_at IS NULL AND media_id IS NULL LIMIT 1`).first());
  const p = plan(results, now);
  return { recent: p.recent.length, older: p.older.length, perHour: p.recent.length + Math.ceil(p.older.length / 24) + (anyPost ? 1 : 0), anyPost };
}

export async function syncComments(env: Env, now: number): Promise<number> {
  const last = Number((await db.getSetting(env.DB, "comments_sync_at")) ?? 0);
  if (now - last < COMMENTS_EVERY_MS - JITTER_MS) return 0;
  if (await metaBusy(env.DB, now)) return 0; // Meta's allowance is running high: comment DMs come first
  await db.setSetting(env.DB, "comments_sync_at", String(now));
  const token = await db.getSetting(env.DB, "ig_token");
  if (!token) return 0;

  const { results: triggers } = await env.DB.prepare(
    `SELECT media_id, COALESCE(published_at, created_at) AS at FROM triggers WHERE source = 'comment' AND enabled = 1 AND deleted_at IS NULL`,
  ).all<{ media_id: string | null; at: number }>();
  // The posts to watch, with the best publish time we know: Instagram's own when the listing has it, else the time
  // the automation went live (most are made when the post goes up).
  const when = new Map<string, number>();
  for (const t of triggers) if (t.media_id && t.media_id !== NEXT_POST) when.set(t.media_id, Math.min(when.get(t.media_id) ?? Infinity, t.at || now));
  if (triggers.some((t) => !t.media_id)) {
    const recent = await graph<{ data: { id: string; timestamp?: string }[] }>(`/me/media?fields=id,timestamp&limit=${RECENT_POSTS}`, { headers: { Authorization: `Bearer ${token}` } });
    for (const m of recent.data) when.set(m.id, Date.parse(m.timestamp ?? "") || when.get(m.id) || now);
  }
  if (!when.size) {
    await env.DB.prepare(`DELETE FROM comment_watch`).run();
    return 0;
  }

  // New posts start from now (comments from before their automation were never meant to get a DM). The first run
  // after this table existed carries on from the old single watermark, so nothing in between is skipped.
  const { results: had } = await env.DB.prepare(`SELECT * FROM comment_watch`).all<Watch>();
  const known = new Map(had.map((w) => [w.media_id, w]));
  const legacy = had.length ? 0 : Number((await db.getSetting(env.DB, "comments_watermark")) ?? 0);
  const stmts: D1PreparedStatement[] = [];
  for (const [id, at] of when) {
    const w = known.get(id);
    if (!w) {
      const row = { media_id: id, published_at: at, watermark: legacy || now, checked_at: 0, hot_until: 0 };
      known.set(id, row);
      stmts.push(env.DB.prepare(`INSERT OR IGNORE INTO comment_watch (media_id, published_at, watermark, created_at) VALUES (?1, ?2, ?3, ?4)`).bind(id, at, row.watermark, now));
    } else if (w.published_at !== at) {
      w.published_at = at;
      stmts.push(env.DB.prepare(`UPDATE comment_watch SET published_at = ?2 WHERE media_id = ?1`).bind(id, at));
    }
  }
  for (const id of known.keys()) {
    if (when.has(id)) continue;
    known.delete(id); // its automation was turned off or deleted
    stmts.push(env.DB.prepare(`DELETE FROM comment_watch WHERE media_id = ?1`).bind(id));
  }
  // The old single watermark is used once, then dropped, so it can never start a later new post from long ago.
  if (legacy) stmts.push(env.DB.prepare(`DELETE FROM settings WHERE key = 'comments_watermark'`));
  if (stmts.length) await env.DB.batch(stmts);

  const me = await db.getSetting(env.DB, "ig_account_id");
  let handled = 0;
  for (const w of plan([...known.values()], now).due) {
    // Newest first: page until the comments are older than this post's watermark (a viral post can have hundreds).
    const from = w.watermark - OVERLAP_MS;
    let newest = w.watermark;
    let found = 0;
    let url: string | null = `/${w.media_id}/comments?fields=id,text,timestamp,from&limit=50`;
    for (let page = 0; url && page < 10; page++) {
      const res: { data: RawComment[]; paging?: { next?: string } } = await graph(url, { headers: { Authorization: `Bearer ${token}` } });
      let older = false;
      for (const c of res.data) {
        const at = Date.parse(c.timestamp ?? "");
        if (!Number.isFinite(at) || at < from) {
          older = true;
          continue;
        }
        newest = Math.max(newest, at);
        if (!c.from?.id || !c.text || c.from.id === me) continue; // our own public replies
        const seen = await env.DB.prepare(`SELECT 1 FROM comments WHERE comment_id = ?1`).bind(c.id).first();
        if (seen) continue;
        await handleComment(env.DB, token, env.LINK, { comment_id: c.id, lead_id: c.from.id, username: c.from.username ?? null, media_id: w.media_id, text: c.text }, now, (text, t) => commentAsks(env, text, t.name ?? "", t.keyword));
        found++;
      }
      url = !older && res.paging?.next ? res.paging.next.replace(/^https:\/\/graph\.facebook\.com\/v[\d.]+/, "") : null;
    }
    await env.DB.prepare(`UPDATE comment_watch SET watermark = ?2, checked_at = ?3, hot_until = CASE WHEN ?4 > 0 THEN ?5 ELSE hot_until END WHERE media_id = ?1`)
      .bind(w.media_id, newest, now, found, now + HOT_MS)
      .run();
    handled += found;
  }
  if (handled) console.log(`comment sync: ${handled} comments the webhook missed`);
  if (handled >= 3) await alert(env, "missed-comments", `webhook missed ${handled} comments`, "The backfill caught and answered them, but Instagram's comment webhook is dropping events. Check the Meta app's webhook.", now);
  return handled;
}
