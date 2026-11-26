import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeD1 } from "./d1shim";
import * as db from "../src/db";
import { drainComments, handleComment, HOURLY_BUDGET } from "../src/comments";
import { commentPlan, syncComments } from "../src/comment_sync";
import type { Env } from "../src/setter";

const ME = "17840000000000001";
const MIN = 60_000;
const T = 1_800_000_000_000;

type Call = { url: string; body: any };
let calls: Call[] = [];
let failNext: string | null = null;
let feed: { id: string; text: string; timestamp: string; from: { id: string; username: string } }[] = [];

beforeEach(() => {
  calls = [];
  failNext = null;
  feed = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      calls.push({ url, body });
      if (url.endsWith("/me/messages")) {
        if (failNext) {
          const msg = failNext;
          failNext = null;
          return Response.json({ error: { message: msg, code: /rate/i.test(msg) ? 613 : 100 } }, { status: 400 });
        }
        return Response.json({ recipient_id: body.recipient.comment_id ? "lead-1" : body.recipient.id, message_id: `m${calls.length}` });
      }
      if (url.includes("/comments?")) return Response.json({ data: feed });
      return Response.json({ data: [] });
    }),
  );
});
afterEach(() => vi.unstubAllGlobals());

async function setup() {
  const env = { DB: makeD1(), LINK: "https://example.com/your-offer" } as unknown as Env;
  await db.setSetting(env.DB, "ig_token", "tok");
  await db.setSetting(env.DB, "ig_account_id", ME);
  const t = await env.DB.prepare(
    `INSERT INTO triggers (source, keyword, dm, media_id, enabled, created_at) VALUES ('comment', 'AGENT', 'here you go', 'reel1', 1, 1) RETURNING id`,
  ).first<{ id: number }>();
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO flow_nodes (trigger_id, id, kind, data, x, y) VALUES (?1, 'trigger', 'trigger', '{}', 0, 0)`).bind(t!.id),
    env.DB.prepare(`INSERT INTO flow_nodes (trigger_id, id, kind, data, x, y) VALUES (?1, 'm1', 'message', ?2, 1, 0)`).bind(
      t!.id,
      JSON.stringify({ bubbles: [{ text: "here you go", buttons: [] }], quick_replies: [] }),
    ),
    env.DB.prepare(`INSERT INTO flow_edges (trigger_id, from_id, port, to_id) VALUES (?1, 'trigger', 'next', 'm1')`).bind(t!.id),
  ]);
  return env;
}
const privateReplies = () => calls.filter((c) => c.url.endsWith("/me/messages") && c.body?.recipient?.comment_id);
const comment = (id: string, text = "AGENT", lead = `lead-${id}`) => ({ comment_id: id, lead_id: lead, username: "u", media_id: "reel1", text });
const status = async (env: Env, id: string) => (await env.DB.prepare(`SELECT status, attempts FROM comments WHERE comment_id = ?1`).bind(id).first<{ status: string; attempts: number }>())!;

describe("private reply queue", () => {
  it("past the hourly budget, keyword comments wait and go out as the budget frees up, oldest first", async () => {
    const env = await setup();
    // An hour's worth already sent.
    await env.DB.batch(
      Array.from({ length: HOURLY_BUDGET }, (_, i) =>
        env.DB.prepare(`INSERT INTO comments (comment_id, subscriber_id, text, status, created_at, sent_at) VALUES (?1, ?2, 'x', 'sent', ?3, ?3)`).bind(`old${i}`, `o${i}`, T - 30 * MIN),
      ),
    );
    await handleComment(env.DB, "tok", env.LINK, comment("c1"), T);
    await handleComment(env.DB, "tok", env.LINK, comment("c2"), T + 1000);
    expect(privateReplies()).toHaveLength(0);
    expect((await status(env, "c1")).status).toBe("queued");
    expect(await drainComments(env.DB, "tok", env.LINK, T + 10 * MIN)).toBe(0); // still no room
    expect(await drainComments(env.DB, "tok", env.LINK, T + 31 * MIN)).toBe(2); // the old hour rolled off
    expect(privateReplies().map((c) => c.body.recipient.comment_id)).toEqual(["c1", "c2"]);
    expect((await status(env, "c2")).status).toBe("sent");
  });

  it("a rate-limit refusal retries with backoff; a permanent error fails; past 7 days it expires", async () => {
    const env = await setup();
    failNext = "Calls to this api have exceeded the rate limit.";
    await handleComment(env.DB, "tok", env.LINK, comment("c1"), T);
    expect(await status(env, "c1")).toEqual({ status: "queued", attempts: 1 });
    expect(await drainComments(env.DB, "tok", env.LINK, T + MIN)).toBe(0); // backoff: 2 minutes
    expect(await drainComments(env.DB, "tok", env.LINK, T + 3 * MIN)).toBe(1);
    expect((await status(env, "c1")).status).toBe("sent");

    failNext = "The comment was deleted";
    await handleComment(env.DB, "tok", env.LINK, comment("c2"), T);
    expect((await status(env, "c2")).status).toBe("failed");

    failNext = "rate limit";
    await handleComment(env.DB, "tok", env.LINK, comment("c3"), T);
    await drainComments(env.DB, "tok", env.LINK, T + 8 * 24 * 60 * MIN);
    expect((await status(env, "c3")).status).toBe("expired");
  });
});

describe("missed-comment backfill", () => {
  const iso = (t: number) => new Date(t).toISOString().replace(".000Z", "+0000");

  it("DMs keyword comments the webhook never delivered, skipping ours and ones already seen, and never ones from before", async () => {
    const env = await setup();
    feed = [{ id: "before", text: "AGENT", timestamp: iso(T - 60 * MIN), from: { id: "x", username: "x" } }];
    expect(await syncComments(env, T)).toBe(0); // the post starts from now: older comments were never meant to get a DM
    expect(privateReplies()).toHaveLength(0);

    await handleComment(env.DB, "tok", env.LINK, comment("hooked"), T + MIN); // the webhook got this one
    feed = [
      { id: "ours", text: "gotchu fam, sent", timestamp: iso(T + 3 * MIN), from: { id: ME, username: "yourhandle" } },
      { id: "lost", text: "Agent 🔥", timestamp: iso(T + 2 * MIN), from: { id: "lead-lost", username: "l" } },
      { id: "hooked", text: "AGENT", timestamp: iso(T + MIN), from: { id: "lead-hooked", username: "h" } },
      { id: "before", text: "AGENT", timestamp: iso(T - 60 * MIN), from: { id: "x", username: "x" } },
    ];
    expect(await syncComments(env, T + 30 * MIN)).toBe(0); // one run an hour
    expect(await syncComments(env, T + 60 * MIN)).toBe(1);
    expect(privateReplies().map((c) => c.body.recipient.comment_id)).toEqual(["hooked", "lost"]);
    expect(await syncComments(env, T + 120 * MIN)).toBe(0); // nothing new
  });

  it("new posts hourly, older ones once a day spread over the hours, at most 100, each with its own catch-up point", async () => {
    const env = await setup();
    await env.DB.prepare(`DELETE FROM triggers`).run();
    const DAY = 24 * 60 * MIN;
    // 12 posts from the last 3 days and 48 older ones, each with its own automation.
    const posts = [...Array.from({ length: 12 }, (_, i) => ({ id: `new${i}`, at: T - i * 5 * 60 * MIN })), ...Array.from({ length: 48 }, (_, i) => ({ id: `old${i}`, at: T - 4 * DAY - i * DAY }))];
    for (const p of posts) {
      await env.DB.prepare(`INSERT INTO triggers (source, keyword, dm, media_id, enabled, created_at, published_at) VALUES ('comment', 'AGENT', 'hi', ?1, 1, ?2, ?2)`).bind(p.id, p.at).run();
    }
    const checked = () => new Set(calls.filter((c) => c.url.includes("/comments?")).map((c) => c.url.match(/\/(\w+)\/comments/)![1]));
    const run = async (t: number) => {
      calls.length = 0;
      await syncComments(env, t);
      return checked();
    };
    const first = await run(T);
    expect([...first].filter((id) => id.startsWith("new"))).toHaveLength(12); // every new post, every run
    expect([...first].filter((id) => id.startsWith("old"))).toHaveLength(2); // 48 older / 24 runs a day
    expect(first.size).toBe(14);
    // Over a day, every older post comes round exactly once: no once-a-day spike.
    const seenOld = new Map<string, number>();
    for (let h = 0; h < 24; h++) for (const id of await run(T + h * 60 * MIN)) if (id.startsWith("old")) seenOld.set(id, (seenOld.get(id) ?? 0) + 1);
    expect(seenOld.size).toBe(48);
    // An older post unchecked for a day still gets a comment made right after its last check.
    const target = [...seenOld.keys()][0];
    const last = await env.DB.prepare(`SELECT checked_at, watermark FROM comment_watch WHERE media_id = ?1`).bind(target).first<{ checked_at: number; watermark: number }>();
    feed = [{ id: "late", text: "AGENT", timestamp: iso(last!.checked_at + MIN), from: { id: "lead-late", username: "z" } }];
    let got = 0;
    for (let h = 24; h < 50 && !got; h++) {
      calls.length = 0;
      got = await syncComments(env, T + h * 60 * MIN);
    }
    expect(got).toBeGreaterThan(0);

    // Capped at the newest 100 posts.
    for (let i = 0; i < 80; i++) {
      await env.DB.prepare(`INSERT INTO triggers (source, keyword, dm, media_id, enabled, created_at, published_at) VALUES ('comment', 'AGENT', 'hi', ?1, 1, ?2, ?2)`).bind(`older${i}`, T - 60 * DAY - i * DAY).run();
    }
    const plan = await commentPlan(env.DB, T + 60 * 60 * MIN);
    expect(plan.recent + plan.older).toBeLessThanOrEqual(100);
  });

  it("sits out while Meta's allowance is high", async () => {
    const env = await setup();
    await syncComments(env, T);
    const passes = () => calls.filter((c) => c.url.includes("/comments?")).length;
    const before = passes();
    await db.setSetting(env.DB, "meta_usage", JSON.stringify({ app: { pct: 80, call_count: 80, total_time: 0, total_cputime: 0, regain_min: 0, at: T + 59 * MIN }, ig: null, limited: null }));
    await syncComments(env, T + 60 * MIN);
    expect(passes()).toBe(before); // 80% of the hour used: skipped
    await db.setSetting(env.DB, "meta_usage", JSON.stringify({ app: { pct: 20, call_count: 20, total_time: 0, total_cputime: 0, regain_min: 0, at: T + 61 * MIN }, ig: null, limited: null }));
    await syncComments(env, T + 61 * MIN);
    expect(passes()).toBe(before + 1);
  });
});
