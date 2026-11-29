import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeD1 } from "./d1shim";

import { catchForeignCards, judge, RETIRE_AFTER_MS, RETRY_AFTER_MS } from "../src/card_catch";
import * as db from "../src/db";
import { publish, sanitize } from "../src/graph";
import { findMissed, kind } from "../src/missed";
import type { Env } from "../src/setter";

const LEAD = "990011";
const T = 1_800_000_000_000;
const MIN = 60_000;

function makeEnv(): Env {
  return { DB: makeD1(), LINK: "https://example.com", AUTOPILOT: "false" } as unknown as Env;
}

let calls: { url: string; body: any }[] = [];
let owner = true; // false = Instagram says another app holds the thread
let takeAllowed = false; // true = Meta hands the thread over on take_thread_control
let holdUntil = 0; // ms the other app's hold runs out, as GET thread_owner reports it (0 = no expiry given)
beforeEach(() => {
  calls = [];
  owner = true;
  takeAllowed = false;
  holdUntil = 0;
  let mid = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      if (url.includes("/take_thread_control")) {
        calls.push({ url, body });
        if (!takeAllowed) return Response.json({ error: { message: "(#10) Conversation routing not enabled for IG account to use this feature", code: 10 } }, { status: 400 });
        owner = true;
        return Response.json({ success: true });
      }
      if (url.includes("/thread_owner")) return Response.json({ data: [{ thread_owner: holdUntil ? { expiration: holdUntil / 1000 } : {} }] });
      if (url.endsWith("/me/messages") && !owner)
        return Response.json({ error: { message: "(#100) The action is invalid as it's not the thread owner.", code: 100 } }, { status: 400 });
      calls.push({ url, body }); // only what went through
      if (url.endsWith("/me/messages")) return Response.json({ recipient_id: LEAD, message_id: `out-${++mid}` });
      return Response.json({ success: true });
    }),
  );
});
afterEach(() => vi.unstubAllGlobals());
const sentTexts = () => calls.filter((c) => c.url.endsWith("/me/messages") && c.body?.message?.text).map((c) => c.body.message.text as string);

// The comment automation: card with Send it -> ask for email.
async function automation(env: Env): Promise<number> {
  const row = await env.DB.prepare(`INSERT INTO triggers (source, keyword, name, dm, enabled, created_at) VALUES ('comment', 'portfolio', 'IG portfolio', '', 1, 0) RETURNING id`).first<{ id: number }>();
  const g = sanitize(
    {
      trigger: { source: "comment", keyword: "portfolio" },
      nodes: [
        { id: "trigger", kind: "trigger", x: 0, y: 0 },
        { id: "dm1", kind: "message", x: 1, y: 0, data: { bubbles: [{ text: "Want the breakdown?", buttons: [{ id: "send", title: "Send it" }] }], quick_replies: [] } },
        { id: "ask", kind: "ask_email", x: 2, y: 0, data: { text: "Where should I email it?", retry: "Need an email.", tries: 3, wait_s: 20 * 3600, tag: "ig-portfolio" } },
      ],
      edges: [
        { from: "trigger", port: "next", to: "dm1" },
        { from: "dm1", port: "send", to: "ask" },
      ],
    },
    { source: "comment", keyword: "portfolio", media_id: null, public_reply: null },
  );
  await publish(env.DB, row!.id, g, 0);
  await db.setSetting(env.DB, "ig_token", "tok");
  await db.setSetting(env.DB, "card_catch_flow", String(row!.id));
  return row!.id;
}

// A thread that opens with Manychat's card (an echo AliChat didn't send), then whatever follows.
async function thread(env: Env, lead: string, msgs: [string, string, number][]) {
  const last = msgs.filter((m) => m[0] === "lead").at(-1)?.[2] ?? null;
  await env.DB.prepare(`INSERT INTO leads (subscriber_id, last_inbound_at, created_at) VALUES (?1, ?2, ?3)`).bind(lead, last, T).run();
  let n = 0;
  for (const [role, text, at] of msgs) {
    await env.DB.prepare(`INSERT INTO messages (subscriber_id, role, text, created_at, mid) VALUES (?1, ?2, ?3, ?4, ?5)`).bind(lead, role, text, at, `${lead}-${n++}`).run();
  }
}

describe("judging a thread", () => {
  const m = (role: string, text: string) => ({ role, text, mid: null });
  it("a yes or a tap under someone else's card, with nothing after, is a start", () => {
    expect(judge([m("bot", "[attachment]"), m("lead", "Hey! Yes would be interesting!")])).toBe("start");
    expect(judge([m("bot", "[attachment]"), m("lead", "[tapped] Send it")])).toBe("start");
    expect(judge([m("bot", "[attachment]"), m("lead", "Send it")])).toBe("start");
  });
  it("a no is a no; a thread they started, or one already answered, is neither", () => {
    expect(judge([m("bot", "[attachment]"), m("lead", "no thanks")])).toBe("no");
    expect(judge([m("lead", "hey"), m("bot", "hi")])).toBeNull();
    expect(judge([m("bot", "[attachment]"), m("lead", "yes"), m("bot", "here you go")])).toBeNull();
    expect(judge([m("bot", "[attachment]")])).toBeNull();
    expect(judge([m("lead", "[tapped] Send it")])).toBe("start"); // card sent before the history import
    expect(judge([m("lead", "[tapped] No thanks")])).toBe("no");
    expect(judge([m("lead", "Send it")])).toBeNull(); // typed, no card in sight: could be anything
    // A thread you opened by hand is a conversation, not a card (a photo and a typed line, then a casual reply).
    expect(judge([m("bot", "[image]"), m("bot", "saw this, thought of you"), m("lead", "haha"), m("lead", "nice one")])).toBeNull();
    expect(judge([m("bot", "hey man"), m("lead", "yes")])).toBeNull();
    expect(judge([m("bot", "[shared a reel]"), m("lead", "haha yes")])).toBeNull();
  });
});

describe("catching replies to another tool's card", () => {
  it("waits a few minutes, then runs the automation as if they'd tapped Send it, once", async () => {
    const env = makeEnv();
    await automation(env);
    await thread(env, LEAD, [
      ["bot", "[attachment]", T],
      ["lead", "Hey! Yes would be interesting!", T + 10 * MIN],
    ]);
    await catchForeignCards(env, T + 11 * MIN); // the other tool may still answer
    expect(sentTexts()).toEqual([]);
    await catchForeignCards(env, T + 14 * MIN);
    expect(sentTexts()).toEqual(["Where should I email it?"]); // straight to the step after the button, no second card
    await catchForeignCards(env, T + 20 * MIN);
    expect(sentTexts()).toHaveLength(1);
    expect((await env.DB.prepare(`SELECT status FROM card_catches WHERE subscriber_id = ?1`).bind(LEAD).first<{ status: string }>())?.status).toBe("started");
  });

  it("leaves alone a no, an answered thread, one older than the 24 h window, and everything while switched off", async () => {
    const env = makeEnv();
    const id = await automation(env);
    await thread(env, "a", [["bot", "[attachment]", T], ["lead", "nah not for me", T + MIN]]);
    await thread(env, "b", [["bot", "[attachment]", T], ["lead", "yes", T + MIN], ["bot", "sent!", T + 2 * MIN]]);
    await thread(env, "c", [["bot", "[attachment]", T - 30 * 3600_000], ["lead", "yes", T - 25 * 3600_000]]);
    await db.setSetting(env.DB, "card_catch_flow", "");
    await thread(env, "d", [["bot", "[attachment]", T], ["lead", "yes please", T + MIN]]);
    await catchForeignCards(env, T + 10 * MIN);
    expect(sentTexts()).toEqual([]);
    await db.setSetting(env.DB, "card_catch_flow", String(id));
    await catchForeignCards(env, T + 10 * MIN);
    expect(sentTexts()).toEqual(["Where should I email it?"]); // only d
    expect(calls.filter((c) => c.url.endsWith("/me/messages")).every((c) => c.body.recipient.id === "d")).toBe(true);
  });
});

describe("scanning only new inbound threads", () => {
  it("moves its scan point forward, yet still catches a DM the missed-DM sync records late", async () => {
    const env = makeEnv();
    await automation(env);
    await catchForeignCards(env, T + 60 * MIN); // nothing yet: the scan point moves to (now - wait)
    const point = Number(await db.getSetting(env.DB, "card_catch_scanned_to"));
    expect(point).toBe(T + 57 * MIN);
    // The sync finds a dropped DM 20 min after it was sent: behind the scan point, inside the overlap.
    await thread(env, LEAD, [["bot", "[attachment]", T + 30 * MIN], ["lead", "Send it", T + 50 * MIN]]);
    await catchForeignCards(env, T + 70 * MIN);
    expect(sentTexts()).toEqual(["Where should I email it?"]);
  });

  it("doesn't look again at a lead it scanned long ago", async () => {
    const env = makeEnv();
    await automation(env);
    await catchForeignCards(env, T + 5 * 3600_000); // scan point now 5 h in
    // Recorded 2 h behind the scan point (well past the overlap): a full 23 h rescan would have caught it, this doesn't.
    await thread(env, LEAD, [["bot", "[attachment]", T + 2 * 3600_000], ["lead", "Send it", T + 3 * 3600_000]]);
    await catchForeignCards(env, T + 5 * 3600_000 + MIN);
    expect(sentTexts()).toEqual([]);
  });
});

describe("retrying a start Instagram refused", () => {
  const status = async (env: Env) =>
    env.DB.prepare(`SELECT status, attempts, retry_at FROM card_catches WHERE subscriber_id = ?1`).bind(LEAD).first<{ status: string; attempts: number; retry_at: number | null }>();

  it("tries again 1 h later, then 6 h after that, then gives up", async () => {
    const env = makeEnv();
    await automation(env);
    await thread(env, LEAD, [["bot", "[attachment]", T], ["lead", "yes!", T + MIN]]);
    owner = false;
    const t0 = T + 5 * MIN;
    await catchForeignCards(env, t0);
    expect(await status(env)).toEqual({ status: "failed", attempts: 1, retry_at: t0 + RETRY_AFTER_MS[0] });
    await catchForeignCards(env, t0 + 30 * MIN); // not due yet
    expect((await status(env))?.attempts).toBe(1);
    const t1 = t0 + RETRY_AFTER_MS[0];
    await catchForeignCards(env, t1);
    expect(await status(env)).toEqual({ status: "failed", attempts: 2, retry_at: t1 + RETRY_AFTER_MS[1] });
    await catchForeignCards(env, t1 + RETRY_AFTER_MS[1]);
    expect(await status(env)).toEqual({ status: "gave_up", attempts: 3, retry_at: null });
    expect(sentTexts()).toEqual([]);
  });

  it("a retry that Instagram now allows goes through; one you answered by hand meanwhile is dropped", async () => {
    const env = makeEnv();
    await automation(env);
    await thread(env, LEAD, [["bot", "[attachment]", T], ["lead", "yes!", T + MIN]]);
    await thread(env, "h", [["bot", "[attachment]", T], ["lead", "yes!", T + MIN]]);
    owner = false;
    await catchForeignCards(env, T + 5 * MIN);
    await env.DB.prepare(`INSERT INTO messages (subscriber_id, role, text, created_at, mid) VALUES ('h', 'bot', 'sent you the link!', ?1, 'h-hand')`).bind(T + 10 * MIN).run();
    owner = true;
    await catchForeignCards(env, T + 5 * MIN + RETRY_AFTER_MS[0]);
    expect(sentTexts()).toEqual(["Where should I email it?"]);
    expect((await status(env))?.status).toBe("started");
    expect((await env.DB.prepare(`SELECT status FROM card_catches WHERE subscriber_id = 'h'`).first<{ status: string }>())?.status).toBe("skipped");
  });
});

describe("taking the thread from the app that holds it", () => {
  const status = async (env: Env) =>
    env.DB.prepare(`SELECT status, attempts, retry_at FROM card_catches WHERE subscriber_id = ?1`).bind(LEAD).first<{ status: string; attempts: number; retry_at: number | null }>();

  it("asks Meta for the thread and sends straight away when it's handed over", async () => {
    const env = makeEnv();
    await automation(env);
    await thread(env, LEAD, [["bot", "[attachment]", T], ["lead", "yes!", T + MIN]]);
    owner = false;
    takeAllowed = true;
    await catchForeignCards(env, T + 5 * MIN);
    expect(calls.some((c) => c.url.includes("/take_thread_control") && c.body?.recipient?.id === LEAD)).toBe(true);
    expect(sentTexts()).toEqual(["Where should I email it?"]);
    expect((await status(env))?.status).toBe("started");
  });

  it("when Meta won't hand it over, comes back a minute after the other app's hold runs out", async () => {
    const env = makeEnv();
    await automation(env);
    await thread(env, LEAD, [["bot", "[attachment]", T], ["lead", "yes!", T + MIN]]);
    owner = false;
    holdUntil = T + 30 * MIN; // the other app's hold (24 h after its last send) runs out sooner than the 1 h retry
    await catchForeignCards(env, T + 5 * MIN);
    expect(await status(env)).toEqual({ status: "failed", attempts: 1, retry_at: holdUntil + 60_000 });
    owner = true; // the hold ran out
    await catchForeignCards(env, holdUntil + 60_000);
    expect(sentTexts()).toEqual(["Where should I email it?"]);
    expect((await status(env))?.status).toBe("started");
  });
});

describe("switching itself off", () => {
  const H = 3600_000;
  const on = async (env: Env) => db.getSetting(env.DB, "card_catch_flow");

  it("turns off once no other tool's card has arrived for RETIRE_AFTER_MS, and not before", async () => {
    const env = makeEnv();
    const id = await automation(env);
    await thread(env, "old", [["bot", "[attachment]", T], ["lead", "maybe", T + MIN]]);
    await catchForeignCards(env, T + H); // first look: starts the clock
    await catchForeignCards(env, T + 30 * H); // the card is only 30 h old
    expect(await on(env)).toBe(String(id));
    await catchForeignCards(env, T + H + RETIRE_AFTER_MS); // RETIRE_AFTER_MS on, card an hour older
    expect(await on(env)).toBe("");
    expect(await db.getSetting(env.DB, "card_catch_retired_at")).toBe(String(T + H + RETIRE_AFTER_MS));
  });

  it("stays on while another tool's cards keep coming; AliChat's own cards don't count", async () => {
    const env = makeEnv();
    const id = await automation(env);
    await catchForeignCards(env, T);
    const later = T + RETIRE_AFTER_MS + H;
    await thread(env, "f", [["bot", "[attachment]", later - 2 * H]]); // another tool, 2 h ago
    await catchForeignCards(env, later);
    expect(await on(env)).toBe(String(id));
    await env.DB.prepare(`DELETE FROM messages WHERE subscriber_id = 'f'`).run();
    await env.DB.prepare(`INSERT INTO messages (subscriber_id, role, text, created_at, mid) VALUES ('g', 'bot', '[attachment]', ?1, 'ours-1')`).bind(later).run();
    await env.DB.prepare(`INSERT INTO flow_sends (trigger_id, subscriber_id, status, created_at, mid) VALUES (?1, 'g', 'sent', ?2, 'ours-1')`).bind(id, later).run();
    await catchForeignCards(env, later + H);
    expect(await on(env)).toBe("");
  });
});

describe("the not-answered list", () => {
  let id = 0;
  const r = (lead: string, role: string, text: string, at: number, mid: string | null = null) => ({ id: ++id, subscriber_id: lead, role, text, created_at: at, mid: mid ?? `x${id}` });

  it("only in threads an automation started: keeps what nobody or you answered, up to your first hand reply", () => {
    const rows = [
      r("a", "bot", "[attachment]", T),
      r("a", "lead", "what is this exactly?", T + MIN),
      r("a", "lead", "like a newsletter?", T + 2 * MIN), // same burst
      r("b", "lead", "portfolio", T),
      r("b", "bot", "Want the breakdown?", T + MIN, "ours-1"), // an AliChat send
      r("b", "lead", "how much is it", T + 3 * MIN),
      r("b", "bot", "it's free mate", T + 9 * MIN), // by hand
      r("c", "lead", "hi", T),
      r("c", "bot", "[attachment]", T + MIN), // another tool's card
      r("d", "bot", "Want the breakdown?", T + 99 * MIN, "ours-2"),
      r("d", "lead", "still typing", T + 100 * MIN), // too fresh to call
      r("f", "lead", "yo you coming tonight?", T), // a friend: no automation in the thread
      r("f", "bot", "ya 8pm", T + MIN),
      r("f", "lead", "sick", T + 2 * MIN),
      r("g", "bot", "[attachment]", T), // after you take over, the rest is your chat
      r("g", "lead", "what's this?", T + MIN),
      r("g", "bot", "my portfolio, want it?", T + 2 * MIN),
      r("g", "lead", "how did you pick these", T + 3 * MIN),
    ];
    const out = findMissed(rows, new Set(["ours-1", "ours-2"]), new Set(), T + 102 * MIN);
    expect(out.map((m) => [m.lead, m.outcome, m.texts.length])).toEqual([
      ["a", "none", 2],
      ["b", "hand", 1],
      ["g", "hand", 1],
    ]);
    expect(out[0].before).toBe("[attachment]");
    expect(kind(out[0])).toBe("Reply to a card");
    expect(kind(out[1])).toBe("Question");
  });

  it("a burst the AI answered isn't missed", () => {
    const rows = [r("e", "bot", "[attachment]", T), r("e", "lead", "hey", T + MIN), r("e", "bot", "yo whats good", T + 2 * MIN)];
    expect(findMissed(rows, new Set(), new Set([rows[1].id]), T + 60 * MIN)).toEqual([]);
  });
});
