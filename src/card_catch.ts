// Replies to a card another tool sent (Manychat's comment DM, say) once that tool has gone quiet. The thread opens
// with its card, the person answers ("Send it", or a typed "yes that'd be interesting"), and nothing follows: AliChat
// waits CATCH_WAIT_MIN in case the other tool is still running, then runs the automation in setting
// `card_catch_flow` as if they had tapped that card's button (startAsTapped). Off while that setting is empty.
// Every thread is judged once (card_catches); a refused start retries after RETRY_AFTER_MS; only inside 24 h.
// It turns itself off 21 days after the last card from another tool (retireIfDone).

import * as db from "./db";
import { logError } from "./health";
import { NOT_A_YES, startAsTapped } from "./flows";
import { claimThread, NOT_THREAD_OWNER } from "./meta";
import type { Env } from "./setter";

export const CATCH_WAIT_MIN = 3; // long enough for the other tool to answer first, if it's still on
const WINDOW_MS = 23 * 3600_000; // a bot may only send within 24 h of their last message; keep an hour spare
const PER_RUN = 5; // each start is a few outside requests; the cron minute shares 50
// The missed-DM sync (every 15 min) records a dropped DM at the time it was sent, so it can land behind the last scan.
const SCAN_OVERLAP_MS = 30 * 60_000;
const SAVE_SCAN_MS = 5 * 60_000; // move the saved scan point in steps, not a settings write every minute
const FREE_GRACE_MS = 60_000; // after the other app's hold on a thread runs out, wait this long before trying again
const MAX_TRIES = 5; // retries timed to a hold running out; the 24 h window bounds them anyway

interface Msg {
  role: string;
  text: string;
  mid: string | null;
}

// What to do with one thread, oldest message first. "start" = it opens with a card we didn't send, they answered
// it with a yes, and nobody has written to them since. "no" = they turned it down. null = not this kind of thread.
// The caller only passes threads with no AliChat send in them (our own cards are handleTypedTap's job).
export function judge(msgs: Msg[]): "start" | "no" | null {
  const firstLead = msgs.findIndex((m) => m.role === "lead");
  // A thread that opens with a button tap is a reply to a card we never saw (it went out before the history import,
  // or the import missed it): a tap can only come from the account's own card, and the caller has already ruled ours out.
  const tapFirst = firstLead === 0 && msgs[0].text.startsWith("[tapped]");
  if (firstLead < 1 && !tapFirst) return null; // the thread didn't open with a message from the account
  // Only another tool's card counts: a template echoes as a bare "[attachment]". A DM you opened by hand (a photo,
  // a shared reel, any typed text) has its own label, and catching it would push the automation into a friend chat.
  if (msgs.slice(0, firstLead).some((m) => m.text !== "[attachment]")) return null;
  if (msgs.slice(firstLead).some((m) => m.role !== "lead")) return null; // someone already answered them
  const reply = msgs[firstLead].text.replace(/^\[tapped\]\s*/, "").trim();
  if (!reply || reply.length > 300) return null;
  return NOT_A_YES.test(reply) ? "no" : "start";
}

// A start Instagram refused (most often "not the thread owner": the other tool still holds the thread) tries again
// this long after each failure, then gives up. Still only inside the 24 h window.
export const RETRY_AFTER_MS = [3600_000, 6 * 3600_000];

// Card catch only matters while another tool's cards are still being answered. A tap reopens Instagram's 24 h window,
// and people tap cards weeks late (Manychat's: up to 19 days), so it waits RETIRE_AFTER_MS after the last card (and
// at least that long since it was switched on) before it switches itself off by clearing `card_catch_flow`, and its every-minute scan stops costing reads. Checked
// once an hour. Set `card_catch_flow` again to turn it back on.
export const RETIRE_AFTER_MS = 21 * 24 * 3600_000;
const RETIRE_CHECK_MS = 3600_000;

async function retireIfDone(env: Env, now: number): Promise<boolean> {
  const checked = Number((await db.getSetting(env.DB, "card_catch_checked_at")) ?? 0);
  if (now - checked < RETIRE_CHECK_MS) return false;
  await db.setSetting(env.DB, "card_catch_checked_at", String(now));
  const since = Number((await db.getSetting(env.DB, "card_catch_since")) ?? 0);
  if (!since) {
    await db.setSetting(env.DB, "card_catch_since", String(now)); // first look since it was switched on
    return false;
  }
  if (now - since < RETIRE_AFTER_MS) return false;
  // Another tool's card: an [attachment] from the account that AliChat didn't send (no flow_sends row with its mid).
  const recent = await env.DB.prepare(
    `SELECT 1 FROM messages m WHERE m.created_at > ?1 AND m.role = 'bot' AND m.text = '[attachment]'
       AND (m.mid IS NULL OR NOT EXISTS (SELECT 1 FROM flow_sends s WHERE s.mid = m.mid)) LIMIT 1`,
  )
    .bind(now - RETIRE_AFTER_MS)
    .first();
  if (recent) return false;
  await env.DB.batch([
    env.DB.prepare(`UPDATE settings SET value = '' WHERE key = 'card_catch_flow'`),
    env.DB.prepare(`DELETE FROM settings WHERE key IN ('card_catch_since', 'card_catch_checked_at')`),
    env.DB.prepare(`INSERT INTO settings (key, value) VALUES ('card_catch_retired_at', ?1) ON CONFLICT (key) DO UPDATE SET value = excluded.value`).bind(String(now)),
  ]);
  console.log("card catch: no other tool's card for 21 days, switched off");
  return true;
}

export async function catchForeignCards(env: Env, now: number): Promise<void> {
  const flow = Number(await db.getSetting(env.DB, "card_catch_flow"));
  if (!flow) return;
  if (await retireIfDone(env, now)) return;
  const wait = Number((await db.getSetting(env.DB, "card_catch_wait_min")) ?? CATCH_WAIT_MIN) * 60_000;
  const { results: due } = await env.DB.prepare(
    `SELECT c.subscriber_id, c.attempts FROM card_catches c JOIN leads l ON l.subscriber_id = c.subscriber_id
     WHERE c.status = 'failed' AND c.retry_at <= ?1 AND l.last_inbound_at >= ?2 ORDER BY c.retry_at LIMIT ?3`,
  )
    .bind(now, now - WINDOW_MS, PER_RUN)
    .all<{ subscriber_id: string; attempts: number }>();
  // `+s.status`: without the +, SQLite looks sends up by status, walking every sent row in the table for each lead
  // (the real cause of 29 Nov 2026's 8k rows a run); with it, by lead (flow_sends_by_lead). test/read_budget.test.ts.
  // Only leads that wrote since the last scan (less SCAN_OVERLAP_MS, for DMs the missed-DM sync fills in late).
  // Rescanning the whole 23 h every minute re-read every lead AliChat had messaged, ~8k rows a minute, and used up
  // D1's free daily reads by itself.
  const scannedTo = Number((await db.getSetting(env.DB, "card_catch_scanned_to")) ?? 0);
  const upTo = now - wait;
  const limit = PER_RUN * 4;
  const { results: fresh } = await env.DB.prepare(
    `SELECT l.subscriber_id, l.last_inbound_at FROM leads l
     WHERE l.last_inbound_at BETWEEN ?1 AND ?2 AND l.test = 0 AND l.subscriber_id NOT LIKE 'g:%'
       AND NOT EXISTS (SELECT 1 FROM card_catches c WHERE c.subscriber_id = l.subscriber_id)
       AND NOT EXISTS (SELECT 1 FROM flow_sends s WHERE s.subscriber_id = l.subscriber_id AND +s.status = 'sent')
     ORDER BY l.last_inbound_at LIMIT ?3`,
  )
    .bind(Math.max(now - WINDOW_MS, scannedTo - SCAN_OVERLAP_MS), upTo, limit)
    .all<{ subscriber_id: string; last_inbound_at: number }>();
  // Where the next scan starts: `upTo` once every lead up to it is judged, else the last lead judged (ties at that
  // time are scanned again; judged ones drop out through card_catches).
  let judgedTo: number | null = null;
  const saveScan = async (done: boolean) => {
    const reached = done && fresh.length < limit ? upTo : (judgedTo ?? scannedTo);
    if (reached >= scannedTo + SAVE_SCAN_MS) await db.setSetting(env.DB, "card_catch_scanned_to", String(reached));
  };
  if (!fresh.length && !due.length) return saveScan(true);
  const token = await db.getSetting(env.DB, "ig_token");
  if (!token) return;
  const thread = async (lead: string) =>
    judge((await env.DB.prepare(`SELECT role, text, mid FROM messages WHERE subscriber_id = ?1 ORDER BY id LIMIT 40`).bind(lead).all<Msg>()).results);
  const start = async (lead: string, attempts: number) => {
    // Another app still holds the thread: ask Meta for it and go again at once, or else note when its hold runs out
    // (24 h after its last send) and come back a minute after that, rather than at a guessed 1 h / 6 h.
    let freeAt: number | null = null;
    const run = () => startAsTapped(env, token, flow, lead, now);
    const fail = async (e: unknown) => {
      await logError(env.DB, "card catch", `${lead} (try ${attempts})`, e, now);
      return false;
    };
    const ok = await run().catch(async (e) => {
      if (!NOT_THREAD_OWNER.test(String(e))) return fail(e);
      const claim = await claimThread(token, lead).catch(() => null);
      if (claim?.taken) return run().catch(fail);
      freeAt = claim?.freeAt ?? null;
      return fail(e);
    });
    const next = RETRY_AFTER_MS[attempts - 1];
    const retryAt = ok ? null : freeAt !== null && freeAt > now && attempts <= MAX_TRIES ? freeAt + FREE_GRACE_MS : next ? now + next : null;
    await env.DB.prepare(`UPDATE card_catches SET status = ?2, attempts = ?3, retry_at = ?4 WHERE subscriber_id = ?1`)
      .bind(lead, ok ? "started" : retryAt ? "failed" : "gave_up", attempts, retryAt)
      .run();
  };
  let started = 0;
  // Retries first: they've waited longest. One that someone has answered since (you, by hand) is done.
  for (const { subscriber_id: lead, attempts } of due) {
    if (started >= PER_RUN) break;
    if ((await thread(lead)) !== "start") {
      await env.DB.prepare(`UPDATE card_catches SET status = 'skipped', retry_at = NULL WHERE subscriber_id = ?1`).bind(lead).run();
      continue;
    }
    started++;
    await start(lead, attempts + 1);
  }
  let done = true;
  for (const { subscriber_id: lead, last_inbound_at: at } of fresh) {
    if (started >= PER_RUN) {
      done = false;
      break;
    }
    judgedTo = at;
    const verdict = await thread(lead);
    // Every verdict is final: how a thread opened never changes, and a thread someone answered stays answered.
    if (!verdict) {
      await env.DB.prepare(`INSERT OR IGNORE INTO card_catches (subscriber_id, trigger_id, status, created_at) VALUES (?1, ?2, 'skipped', ?3)`).bind(lead, flow, now).run();
      continue;
    }
    const claimed = await env.DB.prepare(`INSERT OR IGNORE INTO card_catches (subscriber_id, trigger_id, status, created_at) VALUES (?1, ?2, ?3, ?4)`)
      .bind(lead, flow, verdict === "no" ? "no" : "starting", now)
      .run();
    if (!claimed.meta.changes || verdict === "no") continue;
    started++;
    await start(lead, 1);
  }
  await saveScan(done);
}
