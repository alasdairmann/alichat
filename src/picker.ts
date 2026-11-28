// Reply picker: when someone answers an automation's message after the automation has finished ("I can't see the positions", "where's
// the Discord?", "thanks!"), Claude Sonnet reads the thread and picks one of the owner's ready-made replies, each an
// ordinary automation (so its wording and buttons are edited in the console like any other). It never writes text of
// its own: it can only start one of those automations, put a ❤️ on a thank-you, or leave the message for the owner
// (it stays on the Missed page). Off while setting `reply_picker` is empty or there's no ANTHROPIC_API_KEY.
//
// Setting `reply_picker` (JSON): {"replies": [{"automation": 7, "when": "they say they can't see the positions"}],
// "react_thanks": true}. `when` is what the reply is for, in plain words; that's all Claude sees of it.
//
// Also here: a check for long comments (setting `keyword_ai_check` = "true"). A comment over `keyword_max_words`
// that contains the keyword gets the automation only if Claude reads it as asking for it.

import Anthropic from "@anthropic-ai/sdk";
import * as db from "./db";
import { logError } from "./health";
import { react } from "./meta";
import { startFlow } from "./flows";
import type { Env } from "./setter";
import { meter } from "./usage";

export const PICKER_MODEL = "claude-sonnet-5-5";
const BURST_MS = 8_000; // let "no" + "I can't see it" land as one message before reading the thread
const RECENT_AUTOMATION_MS = 7 * 24 * 3600_000; // the automation message they're replying to is at most this old
const PER_DAY = 1; // ready-made replies per person per 24 h, so two bots never talk in circles
const HISTORY = 16;

export interface PickerConfig {
  replies: { automation: number; when: string }[];
  react_thanks?: boolean;
}

export async function pickerConfig(d1: D1Database): Promise<PickerConfig | null> {
  const raw = await db.getSetting(d1, "reply_picker");
  if (!raw) return null;
  try {
    const c = JSON.parse(raw) as PickerConfig;
    const replies = (c.replies ?? []).filter((r) => Number.isInteger(r.automation) && r.when?.trim());
    return replies.length || c.react_thanks ? { replies, react_thanks: Boolean(c.react_thanks) } : null;
  } catch {
    return null;
  }
}

interface Msg {
  role: "lead" | "bot";
  text: string;
  mid: string | null;
}

// Claude's answer: which reply, or none.
const PICK_SCHEMA = {
  type: "object",
  properties: {
    choice: { type: "string", description: 'the id of one reply ("r1", "r2", ...), "thanks", or "none"' },
    why: { type: "string", description: "one short line" },
  },
  required: ["choice", "why"],
  additionalProperties: false,
} as const;

export function pickerPrompt(c: PickerConfig): string {
  const options = c.replies.map((r, i) => `- r${i + 1}: ${r.when.trim()}`);
  if (c.react_thanks) options.push(`- thanks: they're only saying thanks or "ok" and nothing needs an answer`);
  return [
    "You sort Instagram DMs for a creator. An automation already sent this person a message. Read their newest message(s) in the thread and pick the ready-made reply that answers it.",
    "Pick a reply only when it clearly answers what they wrote. If it's a question, opinion, complaint or chat the replies don't cover, or you're unsure, pick none: the creator answers those by hand.",
    "",
    "Replies:",
    ...options,
    '- none: anything else',
  ].join("\n");
}

export function renderThread(msgs: Msg[]): string {
  return msgs.map((m) => `${m.role === "lead" ? "THEM" : "US"}: ${m.text}`).join("\n");
}

async function ask(env: Env, system: string, user: string, lead: string | null, kind: string): Promise<string | null> {
  const client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY });
  const response = await client.beta.messages.create({
    model: PICKER_MODEL,
    max_tokens: 1024,
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    output_config: { effort: "low", format: { type: "json_schema", schema: PICK_SCHEMA } },
    system,
    messages: [{ role: "user", content: user }],
  });
  await meter(env.DB, kind, lead)(response);
  if (response.stop_reason === "refusal") return null;
  const text = response.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");
  return (JSON.parse(text) as { choice: string }).choice;
}

// Who the picker may answer right now: they're replying to an automation's message from this week, nothing has answered their newest
// message yet (no bot line after it), no automation is waiting on them, the AI setter isn't on for them, they're not a
// friend, and they haven't had a ready-made reply in the last 24 h.
export async function eligible(env: Env, leadId: string, mid: string, now: number): Promise<Msg[] | null> {
  const lead = await db.getLead(env.DB, leadId);
  if (!lead || lead.status !== "active" || leadId.startsWith("g:") || (await db.isFriend(env.DB, lead))) return null;
  if (env.AUTOPILOT === "true" || (lead as { ai_on?: number }).ai_on === 1) return null;
  const d = env.DB;
  if (await d.prepare(`SELECT 1 FROM flow_waits WHERE subscriber_id = ?1 AND status = 'waiting' LIMIT 1`).bind(leadId).first()) return null;
  const today = await d.prepare(`SELECT COUNT(*) n FROM reply_picks WHERE subscriber_id = ?1 AND choice != 'none' AND created_at > ?2`).bind(leadId, now - 24 * 3600_000).first<{ n: number }>();
  if ((today?.n ?? 0) >= PER_DAY) return null;
  const { results } = await d.prepare(`SELECT role, text, mid FROM messages WHERE subscriber_id = ?1 ORDER BY id DESC LIMIT ?2`).bind(leadId, HISTORY).all<Msg>();
  const msgs = results.reverse();
  const last = msgs[msgs.length - 1];
  if (!last || last.role !== "lead" || last.mid !== mid) return null; // answered already, or they wrote again since
  // What they're replying to must be an automation's message: the last line from the account before their newest
  // message(s). A DM you typed by hand (or one from another tool) means this is a normal chat, and it's left alone.
  const before = [...msgs].reverse().find((m) => m.role === "bot");
  if (!before?.mid) return null;
  const fromAutomation = await d.prepare(`SELECT 1 FROM flow_sends WHERE mid = ?1 AND subscriber_id = ?2 AND status = 'sent' AND created_at > ?3`).bind(before.mid, leadId, now - RECENT_AUTOMATION_MS).first();
  return fromAutomation ? msgs : null;
}

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function pickReply(env: Env, leadId: string, mid: string, sleep = pause, now = () => Date.now()): Promise<void> {
  try {
    if (!env.ANTHROPIC_API_KEY) return;
    const cfg = await pickerConfig(env.DB);
    if (!cfg) return;
    await sleep(BURST_MS);
    const msgs = await eligible(env, leadId, mid, now());
    if (!msgs) return;
    const choice = await ask(env, pickerPrompt(cfg), renderThread(msgs), leadId, "pick");
    const t = now();
    // Claimed before acting: a second webhook for the same message finds the row and stops.
    const claimed = await env.DB.prepare(`INSERT OR IGNORE INTO reply_picks (subscriber_id, mid, choice, created_at) VALUES (?1, ?2, ?3, ?4)`)
      .bind(leadId, mid, choice ?? "none", t)
      .run();
    if (!claimed.meta.changes || !choice || choice === "none") return;
    const token = await db.getSetting(env.DB, "ig_token");
    if (!token) return;
    if (choice === "thanks") {
      if (cfg.react_thanks) await react(token, leadId, mid, "❤️");
      return;
    }
    const reply = cfg.replies[Number(choice.replace(/^r/, "")) - 1];
    if (!reply) return;
    const started = await startFlow(env, token, reply.automation, leadId, t, msgs[msgs.length - 1].text);
    if (!started) await env.DB.prepare(`UPDATE reply_picks SET choice = 'none', note = 'already had it' WHERE subscriber_id = ?1 AND mid = ?2`).bind(leadId, mid).run();
  } catch (e) {
    await logError(env.DB, "reply picker", `${leadId} ${mid}`, e);
  }
}

// For a long comment that contains the keyword: is it asking for what the automation sends?
export async function commentAsks(env: Env, text: string, automationName: string, keyword: string): Promise<boolean> {
  if (!env.ANTHROPIC_API_KEY || (await db.getSetting(env.DB, "keyword_ai_check")) !== "true") return false;
  const system = [
    `An Instagram creator sends an automated DM to people who comment "${keyword.split(",")[0].trim()}" on a post (the automation: "${automationName}").`,
    "Decide if this comment is asking to receive it. Negative, mocking or critical comments that just mention the word are not asking.",
    'Answer choice "yes" or "no".',
  ].join("\n");
  try {
    return (await ask(env, system, `Comment: ${text}`, null, "comment_check")) === "yes";
  } catch (e) {
    await logError(env.DB, "comment check", text.slice(0, 80), e);
    return false;
  }
}
