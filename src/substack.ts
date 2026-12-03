// Captured emails on their way into Substack. Substack has no add-subscriber API, so Grokbot (a Grok Bot routine with
// computer use, logged into the Substack dashboard) adds them. We push to it: the first email after a quiet spell goes
// straight away (one webhook call with a one-time report token); emails within 5 minutes of the last batch collect and
// go together when those 5 minutes are up. Grokbot POSTs the result back to /grokbot/report. Nothing polls. The ledger (substack_handoffs) is ours; Grokbot only ever sees its own batch.
//
// Statuses: waiting (captured) -> sent (in a batch Grokbot accepted) -> added | refused | failed (its report).
// A batch with no report in time is expired and its emails go back to waiting. "In time" is 30 min, then 1 h, 2 h, 4 h
// while Grokbot keeps not reporting (usually: signed out of Substack), so a dead Grokbot isn't woken every 30 min.

import { getSetting, setSetting } from "./db";
import { alert } from "./health";
import { hmacHex } from "./meta";
import type { Env } from "./setter";
import { videoNames } from "./videos";

export const DEBOUNCE_MS = 5 * 60_000; // at most one new batch per this long: emails in between collect into the next one
export const BATCH_NOW = 20; // ...unless this many are already waiting
const MAX_BATCH = 50;
const RETRY_MS = [5 * 60_000, 15 * 60_000, 60 * 60_000]; // after a webhook call fails; the third failure alerts
const ONE_AT_A_TIME_MS = 30 * 60_000; // a sent batch with no report holds the next one back this long, then is resent
const MAX_WAIT_MS = 4 * 60 * 60_000; // ...doubling per unreported batch in a row, up to this
const CLAIM_MS = 60_000; // a batch being sent is held this long (the webhook call times out at 20 s)
const UNREPORTED = "grokbot_unreported"; // setting: batches in a row Grokbot accepted but never reported on
// How long a batch gets to be reported on, after `streak` unreported batches in a row: 30 min, 1 h, 2 h, 4 h, 4 h...
export const reportWindow = (streak: number) => Math.min(ONE_AT_A_TIME_MS * 2 ** Math.max(0, streak), MAX_WAIT_MS);
const unreported = async (d: D1Database) => Number((await getSetting(d, UNREPORTED)) ?? 0) || 0;

const EMAIL = /[A-Za-z0-9._%+'-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,24}/;

// Typos of the big providers, fixed so the address doesn't bounce in Substack. Only whole domains, never a guess at
// a domain we don't know.
const DOMAIN_FIX: Record<string, string> = {
  "gmial.com": "gmail.com", "gmai.com": "gmail.com", "gamil.com": "gmail.com", "gnail.com": "gmail.com",
  "gmaill.com": "gmail.com", "gmal.com": "gmail.com", "gmail.co": "gmail.com", "gmail.cm": "gmail.com", "gmail.om": "gmail.com",
  "hotmial.com": "hotmail.com", "hotmal.com": "hotmail.com", "hotnail.com": "hotmail.com", "hotmai.com": "hotmail.com",
  "yaho.com": "yahoo.com", "yahooo.com": "yahoo.com", "yhoo.com": "yahoo.com",
  "outlok.com": "outlook.com", "outloo.com": "outlook.com", "outlook.co": "outlook.com",
  "iclod.com": "icloud.com", "icoud.com": "icloud.com", "icloud.co": "icloud.com",
};
// Endings that are never real (.con isn't a domain ending), so always meant .com.
const COM_TYPO = /\.(?:con|cmo|ocm|comm|vom|xom|cpm)$/;

// The first email address in what they typed ("sure, it's Jo@Example.com!" -> "jo@example.com"), or null.
// Phones sometimes put spaces around the @ ("jo @ gmail.com"), so those are closed up first, but only when what
// follows ends like an email domain: "follow me @jo.smith" is a handle, not me@jo.smith.
const SPACED_AT = /(\S)\s*@\s*([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.(?:com|net|org|edu|gov|io|me|co|uk|us|ca|au|nz|ie|de|fr|nl|es|it|in|con))\b/gi;
export function findEmail(text: string | null | undefined): string | null {
  const m = (text ?? "").replace(SPACED_AT, "$1@$2").match(EMAIL);
  if (!m) return null;
  let e = m[0].replace(/^[.'-]+|[.'-]+$/g, "").toLowerCase();
  if (e.length > 254 || e.includes("..")) return null;
  e = e.replace(COM_TYPO, ".com");
  const at = e.lastIndexOf("@");
  const fixed = DOMAIN_FIX[e.slice(at + 1)];
  return fixed ? `${e.slice(0, at)}@${fixed}` : e;
}

// Saves the email on the contact and queues it for Substack. A second capture of the same email and tag is a no-op.
export async function captureEmail(d: D1Database, lead: string, email: string, tag: string, triggerId: number | null, now: number): Promise<void> {
  await d.prepare(`UPDATE leads SET email = ?2, email_at = ?3 WHERE subscriber_id = ?1`).bind(lead, email, now).run();
  await d
    // The video they came from: the post this automation's run started on, else their latest comment's.
    .prepare(
      `INSERT OR IGNORE INTO substack_handoffs (email, tag, subscriber_id, trigger_id, captured_at, status, updated_at, media_id) VALUES (?1, ?2, ?3, ?4, ?5, 'waiting', ?5,
        COALESCE((SELECT media_id FROM flow_starts WHERE trigger_id = ?4 AND subscriber_id = ?3),
                 (SELECT media_id FROM comments WHERE subscriber_id = ?3 AND media_id IS NOT NULL ORDER BY created_at DESC LIMIT 1)))`,
    )
    .bind(email, tag, lead, triggerId, now)
    .run();
}

interface Batch {
  id: string;
  tag: string;
  token_hash: string;
  status: string;
  attempts: number;
  next_try_at: number;
  last_error: string | null;
  alerted: number;
  created_at: number;
  sent_at: number | null;
  reported_at: number | null;
}

const hashToken = (env: Env, token: string) => hmacHex(env.INBOUND_SECRET || "grokbot", `grokbot:${token}`);
const randomHex = (bytes: number) => [...crypto.getRandomValues(new Uint8Array(bytes))].map((b) => b.toString(16).padStart(2, "0")).join("");

// The batch's emails counted by the video they came from, for Grokbot's message ("2 from <video>"). No emails in it.
export async function batchVideos(d: D1Database, id: string, now: number): Promise<{ video: string; link: string | null; emails: number }[]> {
  const { results } = await d.prepare(`SELECT media_id FROM substack_handoffs WHERE batch_id = ?1 ORDER BY id`).bind(id).all<{ media_id: string | null }>();
  const names = await videoNames(d, results.map((r) => r.media_id ?? ""), now);
  const out = new Map<string, { video: string; link: string | null; emails: number }>();
  for (const r of results) {
    const v = r.media_id ? names.get(r.media_id) : undefined;
    const video = v?.label || (r.media_id ? "a video (name not looked up yet)" : "no video (came in by DM)");
    const key = r.media_id ?? "";
    const row = out.get(key) ?? { video, link: v?.permalink ?? null, emails: 0 };
    row.emails++;
    out.set(key, row);
  }
  return [...out.values()];
}

async function batchEmails(d: D1Database, id: string): Promise<string[]> {
  const { results } = await d.prepare(`SELECT email FROM substack_handoffs WHERE batch_id = ?1 ORDER BY id`).bind(id).all<{ email: string }>();
  return results.map((r) => r.email);
}

// One webhook call. The report token is only ever in this request's body; we keep its hash. A retry gets a new token.
async function send(env: Env, b: Batch, origin: string, now: number): Promise<void> {
  // Claim it first: the capture push and the cron can reach the same pending batch together, and two sends meant two
  // Grokbot runs, the second token voiding the first run's report (four times by 3 Dec 2026). Only one claim wins. The
  // claim holds it for CLAIM_MS, so if this invocation dies mid-send, the cron picks the batch up again after that.
  const claim = await env.DB.prepare(
    `UPDATE grokbot_batches SET next_try_at = ?3, last_error = NULL WHERE id = ?1 AND status = 'pending' AND next_try_at <= ?2`,
  )
    .bind(b.id, now, now + CLAIM_MS)
    .run();
  if (!claim.meta.changes) return;
  const token = randomHex(24);
  await env.DB.prepare(`UPDATE grokbot_batches SET token_hash = ?2 WHERE id = ?1`).bind(b.id, await hashToken(env, token)).run();
  const emails = await batchEmails(env.DB, b.id);
  if (!emails.length) {
    // Two invocations made a batch at the same moment and the other took every email: nothing to hand over.
    await env.DB.prepare(`DELETE FROM grokbot_batches WHERE id = ?1`).bind(b.id).run();
    return;
  }
  const videos = await batchVideos(env.DB, b.id, now).catch(() => []);
  // After unreported batches, say so: Grokbot keeps nothing between runs and otherwise reads each resend as new leads
  // (or the earlier ones as lost). The emails are all in this body; AliChat holds them until a report comes back.
  const streak = await unreported(env.DB);
  const window = reportWindow(streak);
  const resend = streak
    ? {
        attempt: streak + 1,
        note: `Resend: the last ${streak === 1 ? "batch" : `${streak} batches`} got no report (probably signed out of Substack). These emails include the same ones again, nothing was lost. Add them as normal and report back.`,
      }
    : {};
  let ok = false;
  let why = "";
  try {
    const res = await fetch(env.GROKBOT_WEBHOOK_URL!, {
      method: "POST",
      headers: { Authorization: `Bearer ${env.GROKBOT_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({ batch_id: b.id, tag: b.tag, emails, videos, ...resend, report_to: `${origin}/grokbot/report`, report_token: token }),
      signal: AbortSignal.timeout(20_000),
    });
    ok = res.ok;
    if (!ok) why = `HTTP ${res.status}: ${(await res.text().catch(() => "")).slice(0, 200)}`;
  } catch (e) {
    why = String(e).slice(0, 200);
  }
  if (ok) {
    await env.DB.batch([
      // next_try_at on a sent batch: when it expires unreported.
      env.DB.prepare(`UPDATE grokbot_batches SET status = 'sent', sent_at = ?2, next_try_at = ?3, attempts = attempts + 1, last_error = NULL WHERE id = ?1`).bind(b.id, now, now + window),
      env.DB.prepare(`UPDATE substack_handoffs SET status = 'sent', updated_at = ?2 WHERE batch_id = ?1 AND status = 'waiting'`).bind(b.id, now),
    ]);
    return;
  }
  const attempts = b.attempts + 1;
  const giveUp = attempts >= RETRY_MS.length;
  await env.DB.prepare(`UPDATE grokbot_batches SET attempts = ?2, next_try_at = ?3, last_error = ?4, status = ?5 WHERE id = ?1`)
    .bind(b.id, attempts, now + RETRY_MS[Math.min(attempts, RETRY_MS.length) - 1], why, giveUp ? "given_up" : "pending")
    .run();
  if (giveUp) {
    // Back in the queue for the next batch, and the owner hears about it.
    await env.DB.prepare(`UPDATE substack_handoffs SET batch_id = NULL, updated_at = ?2 WHERE batch_id = ?1 AND status = 'waiting'`).bind(b.id, now).run();
    await alert(env, "grokbot push", "Grokbot isn't taking emails", `${emails.length} email(s) couldn't be handed to Grokbot after ${attempts} tries (${why}). They stay queued; see Substack sync in the console.`, now);
  }
}

// When a sent batch expires unreported. Batches sent before 30 Nov 2026 have no deadline stored (next_try_at is from
// before they were sent): those get 30 min.
const deadline = (b: Batch) => (b.next_try_at > (b.sent_at ?? 0) ? b.next_try_at : (b.sent_at ?? 0) + ONE_AT_A_TIME_MS);

const hours = (ms: number) => (ms < 60 * 60_000 ? `${Math.round(ms / 60_000)} min` : `${Math.round(ms / 3_600_000)} h`);

// Cron, every minute. At most one batch is in Grokbot's hands at a time. `force` (the console's "Send to Grokbot now",
// once Grokbot is signed back in): drop the unreported batch and any webhook backoff, and send everything waiting now.
export async function pushToGrokbot(env: Env, origin: string, now: number, force = false): Promise<void> {
  if (!env.GROKBOT_WEBHOOK_URL || !env.GROKBOT_KEY) return;
  const d = env.DB;
  // A batch Grokbot accepted but hasn't reported on.
  const open = await d.prepare(`SELECT * FROM grokbot_batches WHERE status = 'sent' ORDER BY sent_at LIMIT 1`).first<Batch>();
  if (open) {
    if (!force && now < deadline(open)) return;
    // No report in time: Grokbot's run stopped (signed out of Substack, an approval, a browser hiccup). It keeps
    // nothing, so the emails go back in the queue and the next batch hands them over again. Substack doesn't duplicate
    // a subscriber.
    await d.batch([
      d.prepare(`UPDATE grokbot_batches SET status = 'expired', token_hash = '' WHERE id = ?1`).bind(open.id),
      d.prepare(`UPDATE substack_handoffs SET status = 'waiting', batch_id = NULL, updated_at = ?2 WHERE batch_id = ?1 AND status = 'sent'`).bind(open.id, now),
    ]);
    if (!force) {
      const streak = (await unreported(d)) + 1;
      await setSetting(d, UNREPORTED, String(streak));
      const n = (await d.prepare(`SELECT COUNT(*) AS n FROM substack_handoffs WHERE status = 'waiting'`).first<{ n: number }>())?.n ?? 0;
      await alert(
        env,
        "grokbot stale",
        "Grokbot didn't report back",
        `${streak === 1 ? "Its last run" : `${streak} runs in a row`} got no report: probably signed out of Substack. ${n} email(s) waiting, none lost. Resending now, then waiting ${hours(reportWindow(streak))} for a report. Once Grokbot is signed in, press "Send to Grokbot now" on the Substack page.`,
        now,
        0,
      );
    }
  }
  if (force) {
    await setSetting(d, UNREPORTED, "0");
    // Only batches waiting out a failed call (last_error set): one mid-send (claimed, last_error cleared) is left alone.
    await d.prepare(`UPDATE grokbot_batches SET next_try_at = ?1 WHERE status = 'pending' AND last_error IS NOT NULL`).bind(now).run();
  }
  // A batch whose webhook call failed, due for another try.
  const retry = await d.prepare(`SELECT * FROM grokbot_batches WHERE status = 'pending' AND next_try_at <= ?1 ORDER BY created_at LIMIT 1`).bind(now).first<Batch>();
  if (retry) return send(env, retry, origin, now);
  if (await d.prepare(`SELECT 1 FROM grokbot_batches WHERE status = 'pending'`).first()) return; // waiting out its backoff
  // New emails: the tag with the oldest waiting email goes first.
  const oldest = await d
    .prepare(`SELECT tag, MIN(captured_at) AS first, COUNT(*) AS n FROM substack_handoffs WHERE status = 'waiting' AND batch_id IS NULL GROUP BY tag ORDER BY first LIMIT 1`)
    .first<{ tag: string; first: number; n: number }>();
  if (!oldest) return;
  // Straight away after a quiet spell; within 5 minutes of the last batch they collect (unless 20 are already waiting).
  const last = await d.prepare(`SELECT MAX(created_at) AS t FROM grokbot_batches`).first<{ t: number | null }>();
  if (!force && last?.t && now - last.t < DEBOUNCE_MS && oldest.n < BATCH_NOW) return;
  const id = `b_${randomHex(8)}`;
  await d.batch([
    d.prepare(`INSERT INTO grokbot_batches (id, tag, token_hash, status, created_at) VALUES (?1, ?2, '', 'pending', ?3)`).bind(id, oldest.tag, now),
    d
      .prepare(
        `UPDATE substack_handoffs SET batch_id = ?1, updated_at = ?3 WHERE id IN (SELECT id FROM substack_handoffs WHERE status = 'waiting' AND batch_id IS NULL AND tag = ?2 ORDER BY captured_at LIMIT ${MAX_BATCH})`,
      )
      .bind(id, oldest.tag, now),
  ]);
  const b = await d.prepare(`SELECT * FROM grokbot_batches WHERE id = ?1`).bind(id).first<Batch>();
  if (b) await send(env, b, origin, now);
}

interface Report {
  batch_id?: unknown;
  report_token?: unknown;
  added?: unknown;
  refused?: unknown;
  failed?: unknown; // [{email, reason}] or a reason string for the whole batch
  done?: unknown; // true = "added them all", with no addresses sent back (what Grokbot sends by default)
}

const emailList = (v: unknown): string[] => (Array.isArray(v) ? v.map((x) => findEmail(typeof x === "string" ? x : (x as { email?: string })?.email)).filter((x): x is string => Boolean(x)) : []);

// POST /grokbot/report from Grokbot's terminal. The token is single-use and only names its own batch.
export async function handleReport(req: Request, env: Env, now: number): Promise<Response> {
  const body = (await req.json().catch(() => null)) as Report | null;
  const id = typeof body?.batch_id === "string" ? body.batch_id : "";
  const token = typeof body?.report_token === "string" ? body.report_token : "";
  const b = id && token ? await env.DB.prepare(`SELECT * FROM grokbot_batches WHERE id = ?1`).bind(id).first<Batch>() : null;
  if (!b || !b.token_hash || (await hashToken(env, token)) !== b.token_hash) return Response.json({ ok: false, error: "unknown batch or token" }, { status: 403 });
  if (b.reported_at) return Response.json({ ok: false, error: "this batch was already reported" }, { status: 409 });
  const inBatch = new Set(await batchEmails(env.DB, b.id));
  const added = body?.done === true ? [...inBatch] : emailList(body?.added).filter((e) => inBatch.has(e));
  const refused = emailList(body?.refused).filter((e) => inBatch.has(e));
  const failedAll = typeof body?.failed === "string" ? body.failed.slice(0, 300) : null;
  const failed = Array.isArray(body?.failed)
    ? (body.failed as unknown[])
        .map((x) => ({ email: findEmail(typeof x === "string" ? x : (x as { email?: string })?.email), reason: String((x as { reason?: string })?.reason ?? "").slice(0, 300) }))
        .filter((x): x is { email: string; reason: string } => Boolean(x.email && inBatch.has(x.email)))
    : [];
  const set = (status: string, email: string, detail: string | null) =>
    env.DB.prepare(`UPDATE substack_handoffs SET status = ?3, detail = ?4, updated_at = ?5 WHERE batch_id = ?1 AND email = ?2`).bind(b.id, email, status, detail, now);
  const stmts = [
    ...added.map((e) => set("added", e, null)),
    ...refused.map((e) => set("refused", e, "Substack wouldn't add it (unsubscribed before)")),
    ...failed.map((f) => set("failed", f.email, f.reason || "Grokbot couldn't add it")),
  ];
  // Anything in the batch the report didn't mention: failed, with the batch-wide reason if there was one.
  const told = new Set([...added, ...refused, ...failed.map((f) => f.email)]);
  for (const e of inBatch) if (!told.has(e)) stmts.push(set("failed", e, failedAll ?? "Not in Grokbot's report"));
  stmts.push(env.DB.prepare(`UPDATE grokbot_batches SET status = 'reported', reported_at = ?2, token_hash = '' WHERE id = ?1`).bind(b.id, now));
  stmts.push(env.DB.prepare(`INSERT INTO settings (key, value) VALUES (?1, '0') ON CONFLICT(key) DO UPDATE SET value = '0'`).bind(UNREPORTED)); // Grokbot is back
  await env.DB.batch(stmts);
  const failures = inBatch.size - added.length - refused.length;
  if (failures) await alert(env, "grokbot failed", "Grokbot couldn't add some emails", `${failures} of ${inBatch.size} in batch ${b.id}${failedAll ? `: ${failedAll}` : ""}. Resend them from Substack sync in the console.`, now);
  return Response.json({ ok: true, added: added.length, refused: refused.length, failed: failures });
}

// Console: failed emails go back in the queue for the next batch.
export async function resendFailed(d: D1Database, now: number): Promise<number> {
  const r = await d.prepare(`UPDATE substack_handoffs SET status = 'waiting', batch_id = NULL, detail = NULL, updated_at = ?1 WHERE status = 'failed'`).bind(now).run();
  return r.meta.changes;
}

export interface SyncSummary {
  counts: Record<string, number>;
  oldestWaiting: number | null;
  rows: { email: string; tag: string; status: string; detail: string | null; captured_at: number; updated_at: number; video: string | null; link: string | null }[];
  lastBatch: Batch | null;
}

export async function summary(d: D1Database): Promise<SyncSummary> {
  const { results: c } = await d.prepare(`SELECT status, COUNT(*) AS n FROM substack_handoffs GROUP BY status`).all<{ status: string; n: number }>();
  const counts: Record<string, number> = { waiting: 0, sent: 0, added: 0, refused: 0, failed: 0 };
  for (const r of c) counts[r.status] = r.n;
  const old = await d.prepare(`SELECT MIN(captured_at) AS t FROM substack_handoffs WHERE status = 'waiting'`).first<{ t: number | null }>();
  const { results: rows } = await d
    .prepare(`SELECT h.email, h.tag, h.status, h.detail, h.captured_at, h.updated_at, v.label AS video, v.permalink AS link FROM substack_handoffs h LEFT JOIN videos v ON v.media_id = h.media_id ORDER BY CASE h.status WHEN 'failed' THEN 0 WHEN 'waiting' THEN 1 WHEN 'sent' THEN 2 ELSE 3 END, h.captured_at DESC LIMIT 200`)
    .all<SyncSummary["rows"][number]>();
  const lastBatch = await d.prepare(`SELECT * FROM grokbot_batches ORDER BY created_at DESC LIMIT 1`).first<Batch>();
  return { counts, oldestWaiting: old?.t ?? null, rows, lastBatch };
}

// CSV of what still needs adding (waiting + failed), for adding by hand when Grokbot is down.
export async function pendingCsv(d: D1Database): Promise<string> {
  const { results } = await d
    .prepare(`SELECT email, tag, status, captured_at FROM substack_handoffs WHERE status IN ('waiting', 'failed') ORDER BY captured_at`)
    .all<{ email: string; tag: string; status: string; captured_at: number }>();
  const q = (s: string) => (/[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);
  return ["email,tag,status,captured_at", ...results.map((r) => [q(r.email), q(r.tag), r.status, new Date(r.captured_at).toISOString()].join(","))].join("\n") + "\n";
}
