// Taking over conversations another app still holds, after moving from Manychat (or any other DM tool).
//
// Instagram gives each conversation to one app, for 24 hours after that app's last message. Right after a switch, the
// old tool's comment cards are still out there: someone taps "Send it" or types "yes" under one, and AliChat's reply
// fails "not the thread owner" until the old tool's hold runs out, up to a day later. Meta lets an app take a thread
// over (claimThread in src/meta.ts) once the Instagram account's Conversation routing has a default app and gives this
// app "Take control of conversations" (both in Meta Business Suite; docs/TROUBLESHOOTING.md and SETUP.md say where).
//
// - heldThreads: conversations opened in the last 24 h by another app's card ([attachment] from the account with no
//   AliChat send behind it) that AliChat hasn't sent in since, and hasn't taken over yet. Database only, no Meta call.
// - The console shows a banner on every page while there are any (takeoverBanner), until the owner takes them over or
//   says "don't remind me again" (setting `takeover_reminder` = off).
// - takeOver: asks Meta for up to BATCH of them per click (each is up to 2 outside requests and ~4 s; a request gets
//   50 outside requests on Workers Free and ~100 s before Cloudflare gives up on it) and records the ones handed over. A refusal because routing isn't set up stops the batch and says how.
//   A taken thread whose card catch was waiting is retried at once.

import { claimThread } from "./meta";
import { cachedReads, slot } from "./readcache";
import * as db from "./db";

const DAY = 24 * 3600_000;
export const BATCH = 10; // each takeover takes Meta ~4 s, and Cloudflare cuts a page request off at ~100 s
const ROUTING_OFF = /routing not enabled|2534090/i;

export interface Held {
  subscriber_id: string;
  username: string | null;
  card_at: number;
}

const HELD_SQL = `SELECT m.subscriber_id, l.username, MAX(m.created_at) AS card_at
  FROM messages m JOIN leads l ON l.subscriber_id = m.subscriber_id
  WHERE m.created_at > ?1 AND m.role = 'bot' AND m.text = '[attachment]' AND l.test = 0
    AND (m.mid IS NULL OR NOT EXISTS (SELECT 1 FROM flow_sends s WHERE s.mid = m.mid))
    AND NOT EXISTS (SELECT 1 FROM flow_sends s WHERE s.subscriber_id = m.subscriber_id AND +s.status = 'sent' AND s.created_at > m.created_at)
    AND NOT EXISTS (SELECT 1 FROM thread_takeovers t WHERE t.subscriber_id = m.subscriber_id AND t.taken_at > m.created_at)
  GROUP BY m.subscriber_id ORDER BY card_at`;

export async function heldThreads(d1: D1Database, now: number): Promise<Held[]> {
  return (await d1.prepare(HELD_SQL).bind(now - DAY).all<Held>()).results;
}

// The banner's count: the same question, kept 5 minutes (src/readcache.ts) since it's asked on every console page.
async function heldCount(d1: D1Database, now: number): Promise<number> {
  const rows = (await cachedReads(d1, now).prepare(HELD_SQL).bind(slot(now) - DAY).all<Held>()).results;
  return rows.length;
}

export interface TakeoverResult {
  at: number;
  taken: number;
  refused: number;
  left: number;
  routingOff: boolean;
  error: string | null;
}

export async function takeOver(d1: D1Database, now: number): Promise<TakeoverResult> {
  const token = await db.getSetting(d1, "ig_token");
  const held = await heldThreads(d1, now);
  const out: TakeoverResult = { at: now, taken: 0, refused: 0, left: held.length, routingOff: false, error: null };
  if (!token) return { ...out, error: "Instagram isn't connected." };
  for (const h of held.slice(0, BATCH)) {
    const r = await claimThread(token, h.subscriber_id).catch((e) => ({ taken: false, freeAt: null, error: String(e) }));
    if (r.taken) {
      out.taken++;
      await d1.batch([
        d1.prepare(`INSERT INTO thread_takeovers (subscriber_id, taken_at) VALUES (?1, ?2) ON CONFLICT (subscriber_id) DO UPDATE SET taken_at = excluded.taken_at`).bind(h.subscriber_id, now),
        // A reply to the old tool's card that AliChat couldn't answer goes out on the next cron run.
        d1.prepare(`UPDATE card_catches SET retry_at = ?2 WHERE subscriber_id = ?1 AND status = 'failed'`).bind(h.subscriber_id, now),
      ]);
      continue;
    }
    out.refused++;
    out.error = r.error ?? out.error;
    if (r.error && ROUTING_OFF.test(r.error)) {
      out.routingOff = true;
      break; // every other thread would get the same answer
    }
  }
  out.left = held.length - out.taken;
  await db.setSetting(d1, "takeover_last", JSON.stringify(out));
  return out;
}

export async function lastTakeover(d1: D1Database): Promise<TakeoverResult | null> {
  try {
    return JSON.parse((await db.getSetting(d1, "takeover_last")) ?? "null") as TakeoverResult | null;
  } catch {
    return null;
  }
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export const ROUTING_HELP = `In Meta Business Suite: <b>Settings → Integrations → Conversation routing</b> → your Instagram account. On <b>Partner apps</b>, click <b>Manage</b> next to your AliChat app and turn on <b>Take control of conversations</b>. On <b>Routing</b>, click <b>Set up</b> and pick your AliChat app as the default.`;

export function resultText(r: TakeoverResult): string {
  if (r.error && !r.taken && !r.routingOff && !r.refused) return r.error;
  const parts = [r.taken ? `Took over ${plural(r.taken, "conversation")}.` : ""];
  if (r.routingOff)
    parts.push(`Instagram won't hand conversations over yet: the account's conversation routing isn't set up. ${ROUTING_HELP} Until then, AliChat answers each one when the other app's hold runs out (up to 24 hours).`);
  else if (r.refused) parts.push(`${plural(r.refused, "conversation")} couldn't be taken over; AliChat will answer them when the other app's hold runs out.`);
  if (r.left > r.refused) parts.push(`${r.left - r.refused} more to go: click again.`);
  return parts.filter(Boolean).join(" ") || "Nothing to take over.";
}

// Shown at the top of every console page (owner only) while another app's conversations are waiting.
export async function takeoverBanner(d1: D1Database, now: number): Promise<string> {
  if ((await db.getSetting(d1, "takeover_reminder")) === "off") return "";
  const n = await heldCount(d1, now).catch(() => 0);
  if (!n) return "";
  return `<div class="card takeover"><div><b>${plural(n, "conversation")} still held by another app</b>
<p class="note">Another tool (Manychat, say) messaged these people in the last 24 hours, so Instagram keeps their conversations with it for up to a day. If they reply, AliChat can't answer until it takes the conversation over.</p></div>
<div class="takeover-b"><form method="post" action="/admin/takeover"><button>Take over chats</button></form>
<form method="post" action="/admin/takeover/dismiss"><button class="ghost">Don't remind me again</button></form></div></div>`;
}
