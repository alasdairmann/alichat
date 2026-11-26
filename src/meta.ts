// Official Instagram API (Unified Login, Meta's only option for new apps since late 2026) transport: webhooks in,
// Send API out, Facebook Login for Business OAuth with a configuration for the token. App: the Meta app id in
// META_IG_APP_ID, the login configuration in META_LOGIN_CONFIG_ID. Every call goes to graph.facebook.com, and the
// account is addressed by its Instagram id (17841...): "/me/..." paths are rewritten to it in graph().

import type { MessageUpdate, Part } from "./attachments";

export const GRAPH = "https://graph.facebook.com/v27.0";

// The connected account's Instagram id. Loaded once per isolate from D1 (loadAccount) or set at login (setAccount).
let account = "";
export const setAccount = (id: string | null | undefined) => {
  account = id ?? "";
};
export async function loadAccount(d1: D1Database): Promise<void> {
  if (account) return;
  account = (await d1.prepare(`SELECT value FROM settings WHERE key = 'ig_account_id'`).first<{ value: string }>().catch(() => null))?.value ?? "";
}
export const accountId = () => account;

export async function hmacHex(secret: string, body: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// X-Hub-Signature-256: "sha256=<hex>" over the raw body with the app secret.
export async function verifySignature(secret: string, body: string, header: string | null): Promise<boolean> {
  if (!secret || !header?.startsWith("sha256=")) return false;
  const expected = await hmacHex(secret, body);
  const got = header.slice(7);
  if (got.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < got.length; i++) diff |= got.charCodeAt(i) ^ expected.charCodeAt(i);
  return diff === 0;
}

const b64url = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

// signed_request on the deauthorize and data-deletion callbacks: "<sig>.<payload>", HMAC-SHA256 of the payload.
export async function parseSignedRequest(secret: string, sr: string | null): Promise<{ user_id: string } | null> {
  const [sig, payload] = (sr ?? "").split(".");
  if (!secret || !sig || !payload) return null;
  try {
    const expected = await hmacHex(secret, payload);
    const got = [...b64url(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
    if (got !== expected) return null;
    const data = JSON.parse(new TextDecoder().decode(b64url(payload))) as { user_id?: string | number };
    return data.user_id ? { user_id: String(data.user_id) } : null;
  } catch {
    return null; // not base64 / not JSON
  }
}

export interface MetaEvent {
  kind: "inbound" | "echo";
  lead_id: string; // IGSID of the other person
  mid: string;
  text: string;
  at: number;
  attachments: { type: string; url: string | null }[]; // media URLs (signed, short-lived): read them right away
  parts: Part[]; // the same, as structure (src/attachments.ts), for src/media.ts to read
  app_id: string | null; // set on echoes when an app sent the message (unverified on Instagram; see autonomy.ts)
}

interface RawMessaging {
  sender?: { id?: string };
  recipient?: { id?: string };
  timestamp?: number;
  message?: {
    mid?: string;
    text?: string;
    is_echo?: boolean;
    is_deleted?: boolean;
    is_unsupported?: boolean;
    app_id?: string | number;
    attachments?: { type?: string; payload?: { url?: string } }[];
    reply_to?: { story?: unknown; mid?: string };
  };
}

const TAGS: Record<string, string> = {
  audio: "[voice note]",
  image: "[image]",
  media: "[image]",
  video: "[video]",
  file: "[file]",
  share: "[shared a post]",
  ig_post: "[shared a post]",
  ig_reel: "[shared a reel]",
  reel: "[shared a reel]",
  story_mention: "[mentioned you in their story]",
  ig_story: "[shared a story]",
  story: "[shared a story]",
  like_heart: "[sent a heart]",
};

function describe(m: NonNullable<RawMessaging["message"]>): string {
  const parts: string[] = [];
  if (m.reply_to?.story) parts.push("[replying to your story]");
  for (const a of dedupeShares(m.attachments ?? [])) {
    const t = a.type ?? "attachment";
    parts.push(TAGS[t] ?? `[${t}]`);
  }
  if (m.text) parts.push(m.text);
  return parts.join(" ").trim();
}

type RawAttachment = { type?: string; payload?: { url?: string; title?: string; ig_post_media_id?: string; reel_video_id?: string; sticker_id?: string | number; name?: string } };

// Nov 2025 - Feb 2026 a shared post came as both "share" and "ig_post": one post, not two.
function dedupeShares<T extends RawAttachment>(atts: T[]): T[] {
  const posts = new Set(atts.filter((a) => a.type === "ig_post").map((a) => a.payload?.ig_post_media_id ?? ""));
  return atts.filter((a) => a.type !== "share" || !posts.has(a.payload?.ig_post_media_id ?? ""));
}

// What a webhook message is made of, as structure for messages.attachments (src/attachments.ts renders it).
export function webhookParts(m: { reply_to?: { story?: { url?: string; id?: string } }; attachments?: RawAttachment[]; is_unsupported?: boolean }): Part[] {
  const out: Part[] = [];
  if (m.reply_to?.story) out.push({ type: "story_reply", url: m.reply_to.story.url ?? null, id: m.reply_to.story.id ?? null });
  for (const a of dedupeShares(m.attachments ?? [])) {
    const p = a.payload ?? {};
    const url = p.url ?? null;
    switch (a.type) {
      case "image":
      case "media":
        out.push({ type: p.sticker_id ? "sticker" : "image", url });
        break;
      case "video":
      case "audio":
        out.push({ type: a.type, url });
        break;
      case "file":
        out.push({ type: "file", url, title: p.name ?? null });
        break;
      case "share":
      case "ig_post":
        out.push({ type: "post", url, id: p.ig_post_media_id ?? null, title: p.title ?? null });
        break;
      case "ig_reel":
      case "reel":
        out.push({ type: "reel", url, id: p.reel_video_id ?? null, title: p.title ?? null });
        break;
      case "story_mention":
        out.push({ type: "story_mention", url });
        break;
      case "ig_story":
      case "story":
        out.push({ type: "story_share", url });
        break;
      case "like_heart":
        out.push({ type: "like" });
        break;
      case "template":
      case "fallback":
        break; // our own buttons: the thread already has them as text
      default:
        out.push({ type: "unsupported", url });
    }
  }
  if (m.is_unsupported && !out.length) out.push({ type: "unsupported" });
  return out;
}

// mid -> parts for every message in a webhook payload that has any.
export function parseParts(payload: unknown): Map<string, Part[]> {
  const out = new Map<string, Part[]>();
  const p = payload as { object?: string; entry?: { messaging?: { message?: RawMessaging["message"] & { reply_to?: { story?: { url?: string; id?: string } } } }[] }[] };
  if (p?.object !== "instagram" || !Array.isArray(p.entry)) return out;
  for (const entry of p.entry) {
    for (const ev of entry.messaging ?? []) {
      const m = ev.message;
      if (!m?.mid || m.is_deleted) continue;
      const parts = webhookParts(m);
      if (parts.length) out.set(m.mid, parts);
    }
  }
  return out;
}

// mid -> the mid it replies to (swipe-to-reply), for theirs and for echoes of ours. Only the webhook says this: reading
// a message back through the API has no reply field, so it's saved now or never.
export function parseReplies(payload: unknown): Map<string, string> {
  const out = new Map<string, string>();
  const p = payload as { object?: string; entry?: { messaging?: RawMessaging[] }[] };
  if (p?.object !== "instagram" || !Array.isArray(p.entry)) return out;
  for (const entry of p.entry) {
    for (const ev of entry.messaging ?? []) {
      const m = ev.message;
      const to = m?.reply_to?.mid;
      if (m?.mid && !m.is_deleted && typeof to === "string" && to && to !== m.mid) out.set(m.mid, to);
    }
  }
  return out;
}

// Reactions, edits and unsends: small updates to a message we already have.
export function parseMessageUpdates(payload: unknown): MessageUpdate[] {
  const p = payload as {
    object?: string;
    entry?: {
      id?: string;
      messaging?: {
        sender?: { id?: string };
        message?: { mid?: string; is_deleted?: boolean };
        reaction?: { mid?: string; action?: string; emoji?: string };
        message_edit?: { mid?: string; text?: string };
      }[];
    }[];
  };
  if (p?.object !== "instagram" || !Array.isArray(p.entry)) return [];
  const out: MessageUpdate[] = [];
  for (const entry of p.entry) {
    for (const ev of entry.messaging ?? []) {
      if (ev.reaction?.mid) {
        const who = ev.sender?.id && ev.sender.id === entry.id ? "you" : "lead";
        out.push({ kind: "reaction", mid: ev.reaction.mid, who, emoji: ev.reaction.action === "unreact" ? null : asEmoji(ev.reaction.emoji ?? "\u2764") });
      }
      if (ev.message_edit?.mid && typeof ev.message_edit.text === "string") out.push({ kind: "edit", mid: ev.message_edit.mid, text: ev.message_edit.text });
      if (ev.message?.mid && ev.message.is_deleted) out.push({ kind: "unsend", mid: ev.message.mid });
    }
  }
  return out;
}

export function parseWebhook(payload: unknown): MetaEvent[] {
  const p = payload as { object?: string; entry?: { id?: string; messaging?: RawMessaging[] }[] };
  if (p?.object !== "instagram" || !Array.isArray(p.entry)) return [];
  const events: MetaEvent[] = [];
  for (const entry of p.entry) {
    for (const ev of entry.messaging ?? []) {
      const m = ev.message;
      if (!m?.mid || m.is_deleted || m.is_unsupported) continue;
      const text = describe(m);
      if (!text) continue;
      const echo = Boolean(m.is_echo);
      const lead_id = echo ? ev.recipient?.id : ev.sender?.id;
      if (!lead_id || lead_id === entry.id) continue;
      events.push({
        kind: echo ? "echo" : "inbound",
        lead_id,
        mid: m.mid,
        text,
        at: ev.timestamp ?? Date.now(),
        attachments: (m.attachments ?? []).map((a) => ({ type: a.type ?? "attachment", url: a.payload?.url ?? null })),
        parts: webhookParts(m as Parameters<typeof webhookParts>[0]),
        app_id: m.app_id ? String(m.app_id) : null,
      });
    }
  }
  return events;
}

export interface MetaComment {
  comment_id: string;
  lead_id: string; // commenter's IGSID
  username: string | null;
  media_id: string | null;
  text: string;
}

interface RawChange {
  field?: string;
  value?: { id?: string; text?: string; from?: { id?: string; username?: string }; media?: { id?: string } };
}

// "comments" and "live_comments" webhook changes. Skips the account's own comments (including our public replies).
export function parseComments(payload: unknown): MetaComment[] {
  const p = payload as { object?: string; entry?: { id?: string; changes?: RawChange[] }[] };
  if (p?.object !== "instagram" || !Array.isArray(p.entry)) return [];
  const out: MetaComment[] = [];
  for (const entry of p.entry) {
    for (const ch of entry.changes ?? []) {
      const v = ch.value;
      if ((ch.field !== "comments" && ch.field !== "live_comments") || !v?.id || !v.from?.id || !v.text) continue;
      if (v.from.id === entry.id) continue;
      out.push({ comment_id: v.id, lead_id: v.from.id, username: v.from.username ?? null, media_id: v.media?.id ?? null, text: v.text });
    }
  }
  return out;
}

export async function graph<T>(path: string, init?: RequestInit): Promise<T> {
  // Unified Login tokens belong to a system user, so "/me" isn't the Instagram account: address it by id instead.
  const p = path.replace(/^\/me(?=[/?]|$)/, () => {
    if (!account) throw new Error("instagram: no connected account id (log in with Instagram first)");
    return `/${account}`;
  });
  const res = await fetch(`${GRAPH}${p}`, init);
  noteUsage(res.headers, Date.now());
  const body = (await res.json().catch(() => ({}))) as T & { error?: { message?: string; code?: number } };
  if (!res.ok || body.error) {
    const err = new Error(`instagram ${res.status}${body.error?.code ? ` code ${body.error.code}` : ""}: ${body.error?.message ?? "request failed"}`);
    if (META_RATE_LIMIT.test(err.message)) noteLimited(err.message, Date.now());
    // A send in a conversation another app holds (Manychat's, or Instagram's own inbox after you reply by hand): ask
    // for it once and send again. Works once Conversation routing has this app as default + "Take control" (claimThread).
    const lead = NOT_THREAD_OWNER.test(err.message) && /\/messages$/.test(p) ? recipientOf(init) : null;
    if (lead && !retried.has(init!)) {
      retried.add(init!);
      if ((await claimThread(lead.token, lead.id).catch(() => null))?.taken) return graph<T>(path, init);
    }
    throw err;
  }
  return body;
}

// The person a /messages call is for, and its token: what a takeover needs. Comment private replies (recipient
// comment_id) have no thread to take yet.
const retried = new WeakSet<RequestInit>();
function recipientOf(init?: RequestInit): { id: string; token: string } | null {
  try {
    const id = (JSON.parse(String(init?.body ?? "")) as { recipient?: { id?: string } }).recipient?.id;
    const token = new Headers(init?.headers).get("Authorization")?.replace(/^Bearer\s+/i, "");
    return id && token ? { id, token } : null;
  } catch {
    return null;
  }
}

// ---------- Meta's allowances ----------
// Two separate limits, on two clocks (Meta's dashboard shows both):
// - Application rate limit: every call the Meta app makes, per rolling HOUR (~200 × the app's daily users). Error code
//   4, "Application request limit reached". Meta only reports it (X-App-Usage) on calls made with an app or user
//   token, never on our Instagram login token, so probeAppUsage asks with the app token now and then.
// - Instagram rate limit: this Instagram account's calls, per rolling 24 HOURS (4800 × its impressions). Reported as
//   type "instagram" in X-Business-Use-Case-Usage on our normal calls; errors 80002 and friends.
// This isolate keeps the latest of each; src/metausage.ts saves them, shows them on Home and throttles the
// background checks when either runs high.

export const META_RATE_LIMIT = /code (4|17|32|613|80001|80002|80006)\b|request limit reached|rate limit/i;

export interface Gauge {
  pct: number; // the fullest of call_count / total_time / total_cputime
  call_count: number;
  total_time: number;
  total_cputime: number;
  regain_min: number; // minutes until Meta lets calls through again (0 = not limited)
  at: number;
}
export interface UsageState {
  app: Gauge | null; // Application rate limit (hourly)
  ig: Gauge | null; // Instagram rate limit (24 hours)
  limited: { at: number; until: number; error: string } | null;
  dirty: boolean;
}
export const usageState: UsageState = { app: null, ig: null, limited: null, dirty: false };

const n = (v: unknown) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const gauge = (x: Record<string, unknown>, now: number): Gauge => {
  const g = { call_count: n(x.call_count), total_time: n(x.total_time), total_cputime: n(x.total_cputime), regain_min: n(x.estimated_time_to_regain_access) };
  return { ...g, pct: Math.max(g.call_count, g.total_time, g.total_cputime), at: now };
};
export function noteUsage(h: Headers, now: number): void {
  const app = h.get("x-app-usage");
  const biz = h.get("x-business-use-case-usage");
  try {
    if (app) {
      usageState.app = gauge(JSON.parse(app) as Record<string, unknown>, now);
      usageState.dirty = true;
    }
    if (biz) {
      // One entry per business the token touches (often the same numbers twice): keep the fullest Instagram one.
      const ig = Object.values(JSON.parse(biz) as Record<string, Record<string, unknown>[]>)
        .flat()
        .filter((x) => String(x.type ?? "") === "instagram")
        .map((x) => gauge(x, now))
        .sort((x, y) => y.pct - x.pct || y.regain_min - x.regain_min)[0];
      if (ig) {
        usageState.ig = ig;
        usageState.dirty = true;
        if (ig.regain_min > 0) noteLimited(`Meta says Instagram calls are back in ${ig.regain_min} min`, now, ig.regain_min * 60_000);
      }
    }
  } catch {
    // a header we can't read is not worth failing the call over
  }
}

// The app's hourly number: one tiny call made with the app token (app id + app secret), whose response carries
// X-App-Usage. It counts as a call itself, so the cron makes it every 15 minutes at most.
export async function probeAppUsage(appId: string, appSecret: string): Promise<boolean> {
  if (!appId || !appSecret) return false;
  await graph(`/${appId}?fields=id`, { headers: { Authorization: `Bearer ${appId}|${appSecret}` } });
  return Boolean(usageState.app);
}

// Meta refused a call for going over. With no "time to regain access", assume 15 minutes.
export function noteLimited(error: string, now: number, forMs = 15 * 60_000): void {
  usageState.limited = { at: now, until: Math.max(usageState.limited?.until ?? 0, now + forMs), error: error.slice(0, 200) };
  usageState.dirty = true;
}

// `replyTo` quotes one of the thread's messages above the text, like swiping to reply in the app.
export async function sendText(token: string, leadId: string, text: string, replyTo?: string): Promise<string> {
  const body = await graph<{ message_id: string }>("/me/messages", {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ recipient: { id: leadId }, message: { text }, ...(replyTo ? { reply_to: { mid: replyTo } } : {}) }),
  });
  return body.message_id;
}

// "Seen" and the typing dots on the lead's side. Typing turns itself off when the message lands.
export async function senderAction(token: string, leadId: string, action: "mark_seen" | "typing_on" | "typing_off"): Promise<void> {
  await graph("/me/messages", {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ recipient: { id: leadId }, sender_action: action }),
  });
}

// React to a message with any emoji, or take our reaction off (emoji null).
export async function react(token: string, leadId: string, mid: string, emoji: string | null): Promise<void> {
  await graph("/me/messages", {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      recipient: { id: leadId },
      sender_action: emoji ? "react" : "unreact",
      payload: emoji ? { message_id: mid, reaction: emoji } : { message_id: mid },
    }),
  });
}

// Private reply: a DM to whoever left the comment. One per comment, within 7 days of it.
export async function privateReply(token: string, commentId: string, text: string): Promise<{ lead_id: string; mid: string }> {
  const body = await graph<{ recipient_id: string; message_id: string }>("/me/messages", {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ recipient: { comment_id: commentId }, message: { text } }),
  });
  return { lead_id: body.recipient_id, mid: body.message_id };
}

export async function replyToComment(token: string, commentId: string, text: string): Promise<void> {
  await graph(`/${commentId}/replies?${new URLSearchParams({ message: text })}`, { method: "POST", headers: { Authorization: `Bearer ${token}` } });
}

export interface Media {
  id: string;
  caption?: string;
  permalink?: string;
  timestamp?: string;
  media_product_type?: string; // FEED | REELS | AD
}

export async function recentMedia(token: string, limit = 25): Promise<Media[]> {
  const q = new URLSearchParams({ fields: "id,caption,permalink,timestamp,media_product_type", limit: String(limit) });
  return (await graph<{ data: Media[] }>(`/me/media?${q}`, { headers: { Authorization: `Bearer ${token}` } })).data;
}

export interface Story {
  id: string; // the same id a story reply's webhook carries in reply_to.story.id
  media_type?: string;
  media_url?: string;
  thumbnail_url?: string; // videos only
  timestamp?: string;
}

// Stories that are up right now (the last 24h), newest first: what a story-reply automation can be pinned to.
export async function recentStories(token: string): Promise<Story[]> {
  const q = new URLSearchParams({ fields: "id,media_type,media_url,thumbnail_url,timestamp" });
  return (await graph<{ data: Story[] }>(`/me/stories?${q}`, { headers: { Authorization: `Bearer ${token}` } })).data;
}

// ---------- Thread control ----------
// Instagram gives each conversation to one app at a time. A thread another tool started (Manychat's comment card, say)
// stays that app's for 24 hours after its last send, and our sends in it fail "(#100) ... not the thread owner".
// claimThread asks Meta to hand it over (allowed once the account's Conversation routing has a default app and gives
// this app "Take control of conversations": Business Suite → Settings → Integrations → Conversation routing). If Meta
// says no, it reads when the other app's hold runs out, so the caller can try again then instead of guessing.
// Checked 26 Nov 2026: GET /<ig id>/thread_owner works with our token and returns the expiry; take_thread_control
// answers "(#10) Conversation routing not enabled" (subcode 2534090) until a default routing app is set.
export const NOT_THREAD_OWNER = /not the thread owner/i;

export async function threadOwnerExpiry(token: string, leadId: string): Promise<number | null> {
  const q = new URLSearchParams({ recipient: leadId });
  const r = await graph<{ data?: { thread_owner?: { app_id?: string; expiration?: number } }[] }>(`/me/thread_owner?${q}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const exp = r.data?.[0]?.thread_owner?.expiration;
  return exp ? exp * 1000 : null;
}

export async function claimThread(token: string, leadId: string): Promise<{ taken: boolean; freeAt: number | null; error?: string }> {
  try {
    await graph("/me/take_thread_control", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ recipient: { id: leadId }, metadata: "alichat" }),
    });
    return { taken: true, freeAt: null };
  } catch (e) {
    if (SUBREQUEST_LIMIT.test(String(e))) throw e;
    const freeAt = await threadOwnerExpiry(token, leadId).catch(() => null);
    return { taken: false, freeAt, error: String(e) };
  }
}

// Cloudflare's per-run cap on outside requests (50 a run on the free plan, 1,000 on Workers Paid).
export const SUBREQUEST_LIMIT = /too many subrequests/i;

// Calls that only make things look nicer (a new contact's name and picture) wait while Meta's allowance runs high: going
// by this isolate's own readings (the Instagram figure arrives on every call's headers), at the same 75% line the
// background checks use. Sending DMs is never held back: Meta counts messaging separately, per second, not against
// these allowances. A skipped profile is picked up by the hourly refresh (src/profiles.ts) once things settle.
export const OPTIONAL_PAUSE_PCT = 75;
export function optionalCallsPaused(now: number): boolean {
  const { app, ig, limited } = usageState;
  if (limited && limited.until > now) return true;
  if (app && now - app.at < 20 * 60_000 && app.pct >= OPTIONAL_PAUSE_PCT) return true;
  return Boolean(ig && now - ig.at < 2 * 60 * 60_000 && ig.pct >= OPTIONAL_PAUSE_PCT);
}

export async function fetchProfile(token: string, leadId: string): Promise<{ username: string | null; name: string | null; pic: string | null }> {
  if (optionalCallsPaused(Date.now())) return { username: null, name: null, pic: null };
  try {
    const p = await graph<{ username?: string; name?: string; profile_pic?: string }>(`/${leadId}?fields=name,username,profile_pic`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    return { username: p.username ?? null, name: p.name ?? null, pic: p.profile_pic ?? null };
  } catch (e) {
    // Out of outside requests for this run: say so, rather than pass it off as a profile with nothing in it.
    if (SUBREQUEST_LIMIT.test(String(e))) throw e;
    return { username: null, name: null, pic: null };
  }
}

export interface Account {
  username?: string;
  name?: string;
  profile_picture_url?: string;
}

export async function fetchAccount(token: string): Promise<Account> {
  return graph<Account>(`/me?fields=username,name,profile_picture_url`, { headers: { Authorization: `Bearer ${token}` } });
}

export function authorizeUrl(appId: string, configId: string, redirectUri: string, state: string): string {
  const q = new URLSearchParams({ client_id: appId, config_id: configId, redirect_uri: redirectUri, response_type: "code", state });
  return `https://www.facebook.com/v27.0/dialog/oauth?${q}`;
}

export interface IgAccount {
  id: string;
  username?: string;
}

// code -> Business Integration System User token (doesn't expire with the default configuration), plus the Instagram
// accounts the person chose to share with the app.
export async function exchangeCode(appId: string, secret: string, redirectUri: string, code: string): Promise<{ token: string; accounts: IgAccount[] }> {
  const res = await fetch(`${GRAPH}/oauth/access_token?${new URLSearchParams({ client_id: appId, client_secret: secret, redirect_uri: redirectUri, code })}`);
  const t = (await res.json()) as { access_token?: string; error?: { message?: string } };
  if (!t.access_token) throw new Error(`oauth: ${t.error?.message ?? res.status}`);
  const r = await fetch(`${GRAPH}/me/assigned_instagram_accounts?fields=id,username`, { headers: { Authorization: `Bearer ${t.access_token}` } });
  const a = (await r.json()) as { data?: IgAccount[]; error?: { message?: string } };
  if (!a.data) throw new Error(`instagram accounts: ${a.error?.message ?? r.status}`);
  return { token: t.access_token, accounts: a.data };
}

// Unified Login tokens don't expire with the default configuration: nothing to refresh. Kept so the weekly check is harmless.
export async function refreshToken(token: string): Promise<string> {
  return token;
}

export async function subscribe(token: string): Promise<void> {
  await graph(`/me/subscribed_apps?${new URLSearchParams({ subscribed_fields: "messages,messaging_postbacks,messaging_seen,comments,live_comments", access_token: token })}`, { method: "POST" });
}

// Instagram sends a heart as a bare "❤" (U+2764), which browsers draw as a white text glyph. One pictograph without the
// emoji variation selector that defaults to text gets it (U+FE0F), so it shows as the red emoji like in the app.
export const asEmoji = (e: string) => (/^(?!\p{Emoji_Presentation})\p{Extended_Pictographic}$/u.test(e) ? `${e}\uFE0F` : e);
