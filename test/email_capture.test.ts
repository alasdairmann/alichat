import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeD1 } from "./d1shim";

import * as db from "../src/db";
import { runDueFlows, runDueWaits } from "../src/flows";
import { publish, sanitize } from "../src/graph";
import worker from "../src/index";
import { hmacHex } from "../src/meta";
import type { Env } from "../src/setter";
import { DEBOUNCE_MS, findEmail, pushToGrokbot } from "../src/substack";
import { SYNC_FLOWS_PER_RUN, syncRecent } from "../src/sync";

const ME = "17840000000000001";
const LEAD = "990011";
const HOOK = "https://grokbot.test/automations/webhook/r1";
const ORIGIN = "https://dm.test";
const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;

function makeEnv(grokbot = true): Env {
  return {
    DB: makeD1(),
    ANTHROPIC_API_KEY: "",
    MANYCHAT_API_KEY: "",
    INBOUND_SECRET: "s",
    ADMIN_PASSWORD: "pw",
    REVIEW_PASSWORD: "rv",
    AI: {} as Ai,
    LINK: "https://example.com",
    AUTOPILOT: "false",
    REPLY_DELAY_MIN_S: "60",
    REPLY_DELAY_MAX_S: "240",
    TRANSPORT: "meta",
    META_IG_APP_ID: "1",
    META_APP_SECRET: "appsecret",
    META_VERIFY_TOKEN: "vt",
    ...(grokbot ? { GROKBOT_WEBHOOK_URL: HOOK, GROKBOT_KEY: "crsr_test" } : {}),
  };
}

let at = Date.now();
const dm = (text: string) => ({
  object: "instagram",
  entry: [{ id: ME, time: 1, messaging: [{ sender: { id: LEAD }, recipient: { id: ME }, timestamp: ++at, message: { mid: `m${at}`, text } }] }],
});
async function send(env: Env, text: string) {
  const body = JSON.stringify(dm(text));
  return worker.fetch(new Request("https://x/meta", { method: "POST", body, headers: { "X-Hub-Signature-256": `sha256=${await hmacHex("appsecret", body)}` } }), env, ctx);
}

let calls: { url: string; body: any }[] = [];
let hookStatus = 200;
// What the conversations API lists for the missed-DM sync: one thread per lead, messages oldest first.
let convs: { lead: string; msgs: { id: string; at: number; from: string; text: string }[] }[] = [];
beforeEach(() => {
  calls = [];
  hookStatus = 200;
  convs = [];
  let mid = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      calls.push({ url, body });
      if (url.includes("/me/conversations"))
        return Response.json({
          data: convs.map((c) => ({
            id: `conv-${c.lead}`,
            updated_time: new Date(Math.max(...c.msgs.map((m) => m.at))).toISOString(),
            participants: { data: [{ id: ME, username: "me" }, { id: c.lead, username: "lead.handle" }] },
            messages: { data: [...c.msgs].reverse().map((m) => ({ id: m.id, created_time: new Date(m.at).toISOString(), from: { id: m.from }, message: m.text })) },
          })),
        });
      if (url === HOOK) return hookStatus === 200 ? Response.json({ success: true, runUuid: "r" }) : new Response("nope", { status: hookStatus });
      if (url.endsWith("/me/messages")) return Response.json({ recipient_id: LEAD, message_id: `out-${++mid}` });
      if (url.includes("fields=name,username")) return Response.json({ username: "lead.handle", name: "Sam Lee" });
      return Response.json({ success: true });
    }),
  );
});
afterEach(() => vi.unstubAllGlobals());

const sentTexts = () => calls.filter((c) => c.url.endsWith("/me/messages") && c.body?.message?.text).map((c) => c.body.message.text as string);

// DM "portfolio" -> Ask for email -> email: "you're in" / invalid: "no worries" / no reply: "here's the link anyway".
async function funnel(env: Env, tries = 3, opener = false): Promise<number> {
  const row = await env.DB.prepare(`INSERT INTO triggers (source, keyword, name, dm, enabled, created_at) VALUES ('dm', 'portfolio', 'IG portfolio', '', 1, 0) RETURNING id`).first<{ id: number }>();
  const msg = (text: string) => ({ bubbles: [{ text, buttons: [] }], quick_replies: [] });
  const g = sanitize(
    {
      trigger: { source: "dm", keyword: "portfolio" },
      nodes: [
        { id: "trigger", kind: "trigger", x: 0, y: 0 },
        ...(opener ? [{ id: "dm1", kind: "message", x: 1, y: -1, data: { bubbles: [{ text: "Want the breakdown?", buttons: [{ id: "send", title: "Send it" }] }], quick_replies: [] } }] : []),
        { id: "ask", kind: "ask_email", x: 1, y: 0, data: { text: "Where should I email it?", retry: "That doesn't look like an email.", tries, wait_s: 20 * 3600, tag: "ig-portfolio" } },
        { id: "in", kind: "message", x: 2, y: 0, data: msg("You're in.") },
        { id: "bad", kind: "message", x: 2, y: 1, data: msg("No worries, here's the post.") },
        { id: "late", kind: "message", x: 2, y: 2, data: msg("Here's the post anyway.") },
      ],
      edges: [
        ...(opener ? [{ from: "trigger", port: "next", to: "dm1" }, { from: "dm1", port: "send", to: "ask" }] : [{ from: "trigger", port: "next", to: "ask" }]),
        { from: "ask", port: "email", to: "in" },
        { from: "ask", port: "invalid", to: "bad" },
        { from: "ask", port: "no_reply", to: "late" },
      ],
    },
    { source: "dm", keyword: "portfolio", media_id: null, public_reply: null },
  );
  await publish(env.DB, row!.id, g, 0);
  await db.setSetting(env.DB, "ig_token", "tok"); // connected
  return row!.id;
}

describe("finding the email in a reply", () => {
  it("takes the first address, lower-cased, out of whatever they typed", () => {
    expect(findEmail("sure it's Jo.Smith+ig@Example.co.uk!")).toBe("jo.smith+ig@example.co.uk");
    expect(findEmail("jo@gmail.com.")).toBe("jo@gmail.com");
    expect(findEmail("jo at gmail dot com")).toBeNull();
    expect(findEmail("jo@gmail")).toBeNull();
    expect(findEmail(null)).toBeNull();
    // Spaces around the @, as phones sometimes type it.
    expect(findEmail("my email is jo @ gmail.com thanks")).toBe("jo@gmail.com");
    expect(findEmail("hi. Jo@ gmail.com")).toBe("jo@gmail.com");
    expect(findEmail("jo @ gmail.con")).toBe("jo@gmail.com");
    expect(findEmail("follow me @jo.smith")).toBeNull();
    expect(findEmail("see you @ 5pm")).toBeNull();
    // Typos that would bounce, fixed; real domains left alone.
    expect(findEmail("jo@gmail.con")).toBe("jo@gmail.com");
    expect(findEmail("jo@gmial.com")).toBe("jo@gmail.com");
    expect(findEmail("jo@hotmail.co.uk")).toBe("jo@hotmail.co.uk");
    expect(findEmail("jo@company.cm")).toBe("jo@company.cm");
    expect(findEmail("jo@mybusiness.con")).toBe("jo@mybusiness.com");
  });
});

describe("Ask for email", () => {
  it("asks, saves the email on the contact, queues it for Substack and continues from Gave an email", async () => {
    const env = makeEnv();
    await funnel(env);
    await send(env, "portfolio");
    expect(sentTexts()).toEqual(["Where should I email it?"]);
    await send(env, "sure, Jo@Example.com");
    expect(sentTexts()).toEqual(["Where should I email it?", "You're in."]);
    const lead = await env.DB.prepare(`SELECT email FROM leads WHERE subscriber_id = ?1`).bind(LEAD).first<{ email: string }>();
    expect(lead?.email).toBe("jo@example.com");
    // Nothing went to Grokbot in the last 5 minutes, so it's handed over right away.
    const row = await env.DB.prepare(`SELECT email, tag, status FROM substack_handoffs`).first();
    expect(row).toEqual({ email: "jo@example.com", tag: "ig-portfolio", status: "sent" });
    expect(calls.filter((c) => c.url === HOOK).map((c) => c.body.emails)).toEqual([["jo@example.com"]]);
    // The question is answered: a later message is just a message.
    await send(env, "thanks!");
    expect(sentTexts()).toHaveLength(2);
  });

  it("sends the retry line for a reply that isn't an email, and gives up after the set number of tries", async () => {
    const env = makeEnv();
    await funnel(env, 3);
    await send(env, "portfolio");
    await send(env, "what?");
    await send(env, "jo at gmail");
    expect(sentTexts()).toEqual(["Where should I email it?", "That doesn't look like an email.", "That doesn't look like an email."]);
    await send(env, "nah");
    expect(sentTexts().at(-1)).toBe("No worries, here's the post.");
    expect(await env.DB.prepare(`SELECT COUNT(*) AS n FROM substack_handoffs`).first<{ n: number }>()).toEqual({ n: 0 });
  });

  it("an email on a later try still counts", async () => {
    const env = makeEnv();
    await funnel(env);
    await send(env, "portfolio");
    await send(env, "hm?");
    await send(env, "jo@gmail.com");
    expect(sentTexts().at(-1)).toBe("You're in.");
  });

  it("no reply before the timeout continues from No reply, once", async () => {
    const env = makeEnv();
    await funnel(env);
    await send(env, "portfolio");
    const T = Date.now();
    await runDueWaits(env, T + 19 * 3600_000);
    expect(sentTexts()).toHaveLength(1);
    await runDueWaits(env, T + 20 * 3600_000 + 1000);
    await runDueWaits(env, T + 21 * 3600_000);
    expect(sentTexts()).toEqual(["Where should I email it?", "Here's the post anyway."]);
  });
});

describe("typing instead of tapping", () => {
  it("a typed yes under the Send it button counts as the tap, once; a no never does", async () => {
    const env = makeEnv();
    await funnel(env, 3, true);
    await send(env, "portfolio");
    expect(sentTexts()).toEqual([]); // DM 1 is a button card, not plain text
    await send(env, "no thanks");
    expect(sentTexts()).toEqual([]);
    await send(env, "Yes please!");
    expect(sentTexts()).toEqual(["Where should I email it?"]);
    await send(env, "jo@gmail.com");
    expect(sentTexts().at(-1)).toBe("You're in.");
    // The tap is used up: another "yes" now is just a message.
    await send(env, "yes");
    expect(sentTexts()).toHaveLength(2);
  });

  it("the typed reply matching the button title works too", async () => {
    const env = makeEnv();
    await funnel(env, 3, true);
    await send(env, "portfolio");
    await send(env, "send it");
    expect(sentTexts()).toEqual(["Where should I email it?"]);
  });
});

// 29 Nov 2026: D1 refused reads for 15 h, the webhook's DMs were lost, and the missed-DM sync recorded them afterwards
// without running anything, so typed "Send it"s and an email sat unanswered.
describe("DMs the webhook dropped (missed-DM sync)", () => {
  const later = () => (at = Math.max(at + 1, Date.now() + 1)); // after the sends just stored (they're stamped with the real clock)
  // The thread as Instagram has it: everything stored so far, plus messages the webhook never brought.
  async function instagramThread(env: Env, dropped: { text: string; at: number; from?: string }[]) {
    const { results } = await env.DB.prepare(`SELECT mid, role, text, created_at FROM messages WHERE subscriber_id = ?1 ORDER BY id`).bind(LEAD).all<{ mid: string; role: string; text: string; created_at: number }>();
    const stored = results.map((m) => ({ id: m.mid, at: m.created_at, from: m.role === "lead" ? LEAD : ME, text: m.text }));
    convs = [{ lead: LEAD, msgs: [...stored, ...dropped.map((d, i) => ({ id: `dropped-${d.at}-${i}`, at: d.at, from: d.from ?? LEAD, text: d.text }))] }];
  }
  async function connectedFunnel() {
    const env = makeEnv();
    await funnel(env, 3, true);
    await db.setSetting(env.DB, "ig_account_id", ME);
    await send(env, "portfolio"); // the Send it card goes out
    return env;
  }

  it("a dropped typed Send it gets the email question, once", async () => {
    const env = await connectedFunnel();
    await instagramThread(env, [{ text: "Send it", at: later() }]);
    expect(await syncRecent(env, Date.now())).toBe(1);
    expect(sentTexts()).toEqual(["Where should I email it?"]);
    await syncRecent(env, Date.now()); // the next pass finds nothing new and sends nothing
    expect(sentTexts()).toEqual(["Where should I email it?"]);
  });

  it("a dropped email is captured, queued for Substack and answered", async () => {
    const env = await connectedFunnel();
    await send(env, "send it");
    await instagramThread(env, [{ text: "Jo@Gmail.com", at: later() }]);
    await syncRecent(env, Date.now());
    expect(sentTexts()).toEqual(["Where should I email it?", "You're in."]);
    expect(await env.DB.prepare(`SELECT email FROM leads WHERE subscriber_id = ?1`).bind(LEAD).first()).toEqual({ email: "jo@gmail.com" });
    expect(await env.DB.prepare(`SELECT tag FROM substack_handoffs WHERE email = 'jo@gmail.com'`).first()).toEqual({ tag: "ig-portfolio" });
  });

  it("only the newest dropped message counts, as the webhook would have seen the thread", async () => {
    const env = await connectedFunnel();
    await instagramThread(env, [
      { text: "Send it", at: later() },
      { text: "Send it", at: later() },
    ]);
    await syncRecent(env, Date.now());
    expect(sentTexts()).toEqual(["Where should I email it?"]); // not the retry line for a second "Send it"
  });

  it("leaves a dropped message alone once we've answered after it, or once its 24 h window has closed", async () => {
    const env = await connectedFunnel();
    await instagramThread(env, [
      { text: "Send it", at: later() },
      { text: "on it, one sec", at: later(), from: ME }, // answered by hand from the phone
    ]);
    await syncRecent(env, Date.now());
    expect(sentTexts()).toEqual([]);

    const old = await connectedFunnel();
    await instagramThread(old, [{ text: "Send it", at: later() }]);
    await syncRecent(old, Date.now() + 25 * 3600_000); // the sync only gets to it a day later
    expect(sentTexts()).toEqual([]);
  });

  it("runs at most SYNC_FLOWS_PER_RUN automations a pass; the rest stay recorded for you", async () => {
    const env = makeEnv();
    await funnel(env, 3, false); // DM "portfolio" asks for the email straight away
    await db.setSetting(env.DB, "ig_account_id", ME);
    convs = Array.from({ length: SYNC_FLOWS_PER_RUN + 2 }, (_, i) => ({ lead: `77${i}`, msgs: [{ id: `p${i}`, at: later(), from: `77${i}`, text: "portfolio" }] }));
    await syncRecent(env, Date.now());
    expect(sentTexts().filter((t) => t === "Where should I email it?")).toHaveLength(SYNC_FLOWS_PER_RUN);
    expect((await env.DB.prepare(`SELECT COUNT(*) AS n FROM messages WHERE role = 'lead'`).first<{ n: number }>())?.n).toBe(SYNC_FLOWS_PER_RUN + 2);
  });
});

describe("mechanics", () => {
  const msg = (text: string) => ({ bubbles: [{ text, buttons: [] }], quick_replies: [] });
  async function simple(env: Env, source: string, nodes: unknown[], edges: unknown[]): Promise<number> {
    const row = await env.DB.prepare(`INSERT INTO triggers (source, keyword, name, dm, enabled, created_at) VALUES (?1, 'portfolio', 'x', '', 1, 0) RETURNING id`).bind(source).first<{ id: number }>();
    const g = sanitize({ trigger: { source, keyword: "portfolio" }, nodes: [{ id: "trigger", kind: "trigger", x: 0, y: 0 }, ...nodes], edges }, { source: source as never, keyword: "portfolio", media_id: null, public_reply: null });
    await publish(env.DB, row!.id, g, 0);
    await db.setSetting(env.DB, "ig_token", "tok");
    return row!.id;
  }
  const commentOn = (media: string, id: string) => ({
    object: "instagram",
    entry: [{ id: ME, time: 1, changes: [{ field: "comments", value: { id, text: "portfolio", from: { id: LEAD, username: "lead.handle" }, media: { id: media } } }] }],
  });
  const privateReplies = () => calls.filter((c) => c.url.endsWith("/me/messages") && c.body?.recipient?.comment_id);

  it("a comment automation runs once per person per post", async () => {
    const env = makeEnv();
    await simple(env, "comment", [{ id: "m", kind: "message", x: 1, y: 0, data: msg("Here you go") }], [{ from: "trigger", port: "next", to: "m" }]);
    const sendRaw = async (payload: unknown) => {
      const body = JSON.stringify(payload);
      return worker.fetch(new Request("https://x/meta", { method: "POST", body, headers: { "X-Hub-Signature-256": `sha256=${await hmacHex("appsecret", body)}` } }), env, ctx);
    };
    await sendRaw(commentOn("reelA", "c1"));
    await sendRaw(commentOn("reelA", "c2")); // same post again: nothing
    expect(privateReplies()).toHaveLength(1);
    await sendRaw(commentOn("reelB", "c3")); // next month's reel: they get it again
    expect(privateReplies()).toHaveLength(2);
  });

  it("a wait set to carry on still sends after they write back; a normal one is cancelled", async () => {
    for (const carry of [true, false]) {
      calls = [];
      const env = makeEnv();
      await simple(
        env,
        "dm",
        [
          { id: "a", kind: "message", x: 1, y: 0, data: msg("First") },
          { id: "w", kind: "delay", x: 2, y: 0, data: { seconds: 3600, continue_on_reply: carry } },
          { id: "b", kind: "message", x: 3, y: 0, data: msg("Later") },
        ],
        [{ from: "trigger", port: "next", to: "a" }, { from: "a", port: "next", to: "w" }, { from: "w", port: "next", to: "b" }],
      );
      await send(env, "portfolio");
      await send(env, "thanks!");
      await runDueFlows(env, Date.now() + 2 * 3600_000);
      expect(sentTexts()).toEqual(carry ? ["First", "Later"] : ["First"]);
    }
  });

  it("a tap after the no-reply follow-up already asked for the email doesn't ask twice", async () => {
    const env = makeEnv();
    await simple(
      env,
      "dm",
      [
        { id: "dm1", kind: "message", x: 1, y: 0, data: { bubbles: [{ text: "Want it?", buttons: [{ id: "send", title: "Send it" }] }], quick_replies: [] } },
        { id: "w", kind: "delay", x: 2, y: 1, data: { seconds: 7200 } },
        { id: "ask", kind: "ask_email", x: 2, y: 0, data: { text: "Email?", retry: "Again?", tries: 3, wait_s: 72000, tag: "ig-portfolio" } },
      ],
      [{ from: "trigger", port: "next", to: "dm1" }, { from: "dm1", port: "send", to: "ask" }, { from: "dm1", port: "next", to: "w" }, { from: "w", port: "next", to: "ask" }],
    );
    await send(env, "portfolio");
    await runDueFlows(env, Date.now() + 3 * 3600_000); // no reply in 2 h: the question goes out
    expect(sentTexts()).toEqual(["Email?"]);
    const sendRow = await env.DB.prepare(`SELECT id FROM flow_sends WHERE node_id = 'dm1'`).first<{ id: number }>();
    const body = JSON.stringify({ object: "instagram", entry: [{ id: ME, time: 1, messaging: [{ sender: { id: LEAD }, recipient: { id: ME }, timestamp: ++at, postback: { mid: `pb${at}`, title: "Send it", payload: `b:${sendRow!.id}:send` } }] }] });
    await worker.fetch(new Request("https://x/meta", { method: "POST", body, headers: { "X-Hub-Signature-256": `sha256=${await hmacHex("appsecret", body)}` } }), env, ctx);
    expect(sentTexts()).toEqual(["Email?"]);
  });
});

describe("handing emails to Grokbot", () => {
  async function captured(env: Env, emails: string[], at: number) {
    for (const e of emails) {
      await db.recordInbound(env.DB, { subscriber_id: e, username: null, first_name: null, text: "x", mid: `in-${e}` }, at);
      await env.DB.prepare(`INSERT INTO substack_handoffs (email, tag, subscriber_id, captured_at, updated_at) VALUES (?1, 'ig-portfolio', ?1, ?2, ?2)`).bind(e, at).run();
    }
  }
  const hookCalls = () => calls.filter((c) => c.url === HOOK);
  const report = (env: Env, body: unknown) => worker.fetch(new Request("https://x/grokbot/report", { method: "POST", body: JSON.stringify(body) }), env, ctx);

  it("sends the first email straight away, collects the next ones for 5 minutes, and keeps one batch with Grokbot at a time", async () => {
    const env = makeEnv();
    const T = 1_800_000_000_000;
    await captured(env, ["a@x.com"], T);
    await pushToGrokbot(env, ORIGIN, T);
    expect(hookCalls()).toHaveLength(1);
    const body = hookCalls()[0].body;
    expect(body).toMatchObject({ tag: "ig-portfolio", emails: ["a@x.com"], report_to: `${ORIGIN}/grokbot/report` });
    expect(body.report_token).toMatch(/^[0-9a-f]{48}$/);
    // Two more inside the 5 minutes: they wait, even once Grokbot has reported on the first.
    await captured(env, ["b@x.com", "c@x.com"], T + 60_000);
    await pushToGrokbot(env, ORIGIN, T + 60_000);
    await report(env, { batch_id: body.batch_id, report_token: body.report_token, done: true });
    await pushToGrokbot(env, ORIGIN, T + DEBOUNCE_MS - 1000);
    expect(hookCalls()).toHaveLength(1);
    await pushToGrokbot(env, ORIGIN, T + DEBOUNCE_MS);
    expect(hookCalls()).toHaveLength(2);
    expect(hookCalls()[1].body.emails).toEqual(["b@x.com", "c@x.com"]);
    // While that batch is with Grokbot (no report yet), the next email waits even after 5 minutes.
    await captured(env, ["d@x.com"], T + DEBOUNCE_MS + 60_000);
    await pushToGrokbot(env, ORIGIN, T + 2 * DEBOUNCE_MS + 1000);
    expect(hookCalls()).toHaveLength(2);
  });

  it("takes Grokbot's report once, only with the right token, and only for that batch's emails", async () => {
    const env = makeEnv();
    const T = 1_800_000_000_000;
    await captured(env, ["a@x.com", "b@x.com", "c@x.com"], T);
    await pushToGrokbot(env, ORIGIN, T + DEBOUNCE_MS);
    const { batch_id, report_token } = hookCalls()[0].body;
    expect((await report(env, { batch_id, report_token: "0".repeat(48), added: ["a@x.com"] })).status).toBe(403);
    const ok = await report(env, { batch_id, report_token, added: ["a@x.com", "stranger@x.com"], refused: ["b@x.com"] });
    expect(await ok.json()).toEqual({ ok: true, added: 1, refused: 1, failed: 1 });
    const { results } = await env.DB.prepare(`SELECT email, status FROM substack_handoffs ORDER BY email`).all();
    expect(results).toEqual([
      { email: "a@x.com", status: "added" },
      { email: "b@x.com", status: "refused" },
      { email: "c@x.com", status: "failed" }, // not mentioned in the report
    ]);
    expect((await report(env, { batch_id, report_token, added: ["c@x.com"] })).status).toBe(403); // single use
  });

  it('a plain {"done": true} report marks the whole batch added, with no addresses sent back', async () => {
    const env = makeEnv();
    const T = 1_800_000_000_000;
    await captured(env, ["a@x.com", "b@x.com"], T);
    await pushToGrokbot(env, ORIGIN, T + DEBOUNCE_MS);
    const { batch_id, report_token } = hookCalls()[0].body;
    expect(await (await report(env, { batch_id, report_token, done: true })).json()).toEqual({ ok: true, added: 2, refused: 0, failed: 0 });
    const { results } = await env.DB.prepare(`SELECT status FROM substack_handoffs`).all<{ status: string }>();
    expect(results.map((r) => r.status)).toEqual(["added", "added"]);
  });

  it("hands a batch over once when the capture push and the cron reach it together (3 Dec 2026: two Grokbot runs, one report refused)", async () => {
    const env = makeEnv();
    const T = 1_800_000_000_000;
    await captured(env, ["a@x.com"], T);
    // Hold the first webhook call open, as Grok Bot's few seconds to answer do, and run the cron in that gap.
    const real = globalThis.fetch;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let held = false;
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (url === HOOK && !held) {
        held = true;
        const res = real(url, init);
        await gate;
        return res;
      }
      return real(url, init);
    });
    const first = pushToGrokbot(env, ORIGIN, T);
    while (!held) await new Promise((r) => setTimeout(r, 1));
    await pushToGrokbot(env, ORIGIN, T + 30_000); // the cron minute
    release();
    await first;
    expect(hookCalls()).toHaveLength(1);
    const { batch_id, report_token } = hookCalls()[0].body;
    expect((await report(env, { batch_id, report_token, done: true })).status).toBe(200);
    // A claim left by a send that died is picked up again once it runs out.
    await captured(env, ["b@x.com"], T + 10 * 60_000);
    const id = "b_dead";
    await env.DB.prepare(`INSERT INTO grokbot_batches (id, tag, token_hash, status, created_at, next_try_at) VALUES (?1, 'ig-portfolio', '', 'pending', ?2, ?3)`).bind(id, T + 10 * 60_000, T + 11 * 60_000).run();
    await env.DB.prepare(`UPDATE substack_handoffs SET batch_id = ?1 WHERE email = 'b@x.com'`).bind(id).run();
    await pushToGrokbot(env, ORIGIN, T + 10 * 60_000 + 30_000);
    expect(hookCalls()).toHaveLength(1);
    await pushToGrokbot(env, ORIGIN, T + 11 * 60_000);
    expect(hookCalls()).toHaveLength(2);
    expect(hookCalls()[1].body).toMatchObject({ batch_id: id, emails: ["b@x.com"] });
  });

  it("retries a webhook call that failed, then gives up and puts the emails back in the queue", async () => {
    const env = makeEnv();
    const T = 1_800_000_000_000;
    await captured(env, ["a@x.com"], T);
    hookStatus = 500;
    await pushToGrokbot(env, ORIGIN, T + DEBOUNCE_MS);
    await pushToGrokbot(env, ORIGIN, T + DEBOUNCE_MS + 60_000); // still backing off
    expect(hookCalls()).toHaveLength(1);
    await pushToGrokbot(env, ORIGIN, T + DEBOUNCE_MS + 5 * 60_000);
    await pushToGrokbot(env, ORIGIN, T + DEBOUNCE_MS + 20 * 60_000);
    expect(hookCalls()).toHaveLength(3);
    const row = await env.DB.prepare(`SELECT status, batch_id FROM substack_handoffs`).first();
    expect(row).toEqual({ status: "waiting", batch_id: null });
    hookStatus = 200;
    await pushToGrokbot(env, ORIGIN, T + DEBOUNCE_MS + 21 * 60_000);
    expect(hookCalls()).toHaveLength(4);
    expect((await env.DB.prepare(`SELECT status FROM substack_handoffs`).first<{ status: string }>())?.status).toBe("sent");
  });

  it("a batch Grokbot never reports on goes back in the queue after 30 minutes and is handed over again", async () => {
    const env = makeEnv();
    const T = 1_800_000_000_000;
    await captured(env, ["a@x.com"], T);
    await pushToGrokbot(env, ORIGIN, T + DEBOUNCE_MS);
    const first = hookCalls()[0].body;
    await pushToGrokbot(env, ORIGIN, T + DEBOUNCE_MS + 29 * 60_000);
    expect(hookCalls()).toHaveLength(1);
    await pushToGrokbot(env, ORIGIN, T + DEBOUNCE_MS + 31 * 60_000); // expires it, queues the email again
    await pushToGrokbot(env, ORIGIN, T + DEBOUNCE_MS + 32 * 60_000); // ...and a new batch takes it
    expect(hookCalls()).toHaveLength(2);
    expect(hookCalls()[1].body.emails).toEqual(["a@x.com"]);
    expect(hookCalls()[1].body.batch_id).not.toBe(first.batch_id);
    expect((await report(env, { batch_id: first.batch_id, report_token: first.report_token, done: true })).status).toBe(403); // the old token is dead
  });

  it("while Grokbot keeps not reporting (signed out), it waits 30 min, 1 h, 2 h, 4 h between resends and says it's a resend", async () => {
    const env = makeEnv();
    const T = 1_800_000_000_000;
    await captured(env, ["a@x.com"], T);
    let t = T + DEBOUNCE_MS;
    await pushToGrokbot(env, ORIGIN, t);
    expect(hookCalls()[0].body.note).toBeUndefined(); // a first send is just a batch
    for (const [i, wait] of [30, 60, 120, 240, 240].entries()) {
      await pushToGrokbot(env, ORIGIN, t + wait * 60_000 - 60_000);
      expect(hookCalls()).toHaveLength(i + 1); // not yet
      t += wait * 60_000;
      await pushToGrokbot(env, ORIGIN, t); // expires it and hands the same email over again
      expect(hookCalls()).toHaveLength(i + 2);
      const body = hookCalls()[i + 1].body;
      expect(body.emails).toEqual(["a@x.com"]);
      expect(body.attempt).toBe(i + 2);
      expect(body.note).toMatch(/nothing was lost/);
    }
    // A report puts it back to normal: the next batch gets no note and 30 min.
    const last = hookCalls().at(-1)!.body;
    await report(env, { batch_id: last.batch_id, report_token: last.report_token, done: true });
    await captured(env, ["b@x.com"], t);
    t += DEBOUNCE_MS;
    await pushToGrokbot(env, ORIGIN, t);
    expect(hookCalls().at(-1)!.body).toMatchObject({ emails: ["b@x.com"] });
    expect(hookCalls().at(-1)!.body.note).toBeUndefined();
    await pushToGrokbot(env, ORIGIN, t + 30 * 60_000);
    expect(hookCalls().at(-1)!.body.attempt).toBe(2);
  });

  it('"Send to Grokbot now" drops the unreported batch and sends everything waiting at once, with a fresh 30 min', async () => {
    const env = makeEnv();
    const T = 1_800_000_000_000;
    await captured(env, ["a@x.com"], T);
    await pushToGrokbot(env, ORIGIN, T);
    await pushToGrokbot(env, ORIGIN, T + 31 * 60_000); // unreported: resent, next wait 1 h
    await captured(env, ["b@x.com"], T + 32 * 60_000);
    await pushToGrokbot(env, ORIGIN, T + 33 * 60_000, true);
    expect(hookCalls()).toHaveLength(3);
    expect(hookCalls()[2].body.emails).toEqual(["a@x.com", "b@x.com"]);
    expect(hookCalls()[2].body.note).toBeUndefined();
    await pushToGrokbot(env, ORIGIN, T + 63 * 60_000 + 1000); // 30 min after, not 1 h
    expect(hookCalls()).toHaveLength(4);
  });

  it("does nothing until Grokbot is set up", async () => {
    const env = makeEnv(false);
    await captured(env, ["a@x.com"], 0);
    await pushToGrokbot(env, ORIGIN, DEBOUNCE_MS * 10);
    expect(hookCalls()).toHaveLength(0);
  });
});
