import { beforeEach, describe, expect, it, vi } from "vitest";
import { makeD1 } from "./d1shim";
import * as db from "../src/db";
import type { Env } from "../src/setter";

let choice = "none";
const created: any[] = [];
vi.mock("@anthropic-ai/sdk", () => ({
  default: class {
    beta = {
      messages: {
        create: async (req: any) => {
          created.push(req);
          return { model: req.model, stop_reason: "end_turn", usage: { input_tokens: 10, output_tokens: 5 }, content: [{ type: "text", text: JSON.stringify({ choice, why: "test" }) }] };
        },
      },
    };
  },
}));
const started: { trigger: number; lead: string }[] = [];
vi.mock("../src/flows", async (orig) => ({
  ...(await orig<typeof import("../src/flows")>()),
  startFlow: vi.fn(async (_env: unknown, _token: string, trigger: number, lead: string) => (started.push({ trigger, lead }), true)),
}));
const reacted: string[] = [];
vi.mock("../src/meta", async (orig) => ({
  ...(await orig<typeof import("../src/meta")>()),
  react: vi.fn(async (_t: string, _lead: string, mid: string) => void reacted.push(mid)),
}));

const { pickReply, pickerConfig, eligible, pickerPrompt } = await import("../src/picker");
const { findTrigger } = await import("../src/comments");

const LEAD = "4455";
const NOW = 1_800_000_000_000;
const noSleep = async () => {};

function makeEnv(): Env {
  return { DB: makeD1(), LINK: "https://example.com", AUTOPILOT: "false", ANTHROPIC_API_KEY: "test" } as unknown as Env;
}

async function setup(env: Env, opts: { flowSend?: boolean } = {}) {
  await db.setSetting(env.DB, "ig_token", "tok");
  await db.setSetting(env.DB, "reply_picker", JSON.stringify({ replies: [{ automation: 7, when: "they can't see the positions" }, { automation: 8, when: "they ask where the Discord is" }], react_thanks: true }));
  await db.recordInbound(env.DB, { subscriber_id: LEAD, username: "someone", first_name: null, text: "portfolio", mid: "m0" }, NOW - 3600_000);
  if (opts.flowSend !== false)
    await env.DB.prepare(`INSERT INTO flow_sends (trigger_id, step_id, subscriber_id, status, mid, created_at) VALUES (1, 'dm3', ?1, 'sent', 'b1', ?2)`).bind(LEAD, NOW - 3000_000).run();
  await env.DB.prepare(`INSERT INTO messages (subscriber_id, role, text, created_at, mid) VALUES (?1, 'bot', 'here''s the link', ?2, 'b1')`).bind(LEAD, NOW - 3000_000).run();
  await db.recordInbound(env.DB, { subscriber_id: LEAD, username: "someone", first_name: null, text: "I can't see the stocks", mid: "m1" }, NOW);
}

beforeEach(() => {
  choice = "none";
  created.length = 0;
  started.length = 0;
  reacted.length = 0;
});

describe("reply picker", () => {
  it("reads its setting and only offers what's configured", async () => {
    const env = makeEnv();
    expect(await pickerConfig(env.DB)).toBeNull();
    await db.setSetting(env.DB, "reply_picker", "not json");
    expect(await pickerConfig(env.DB)).toBeNull();
    await db.setSetting(env.DB, "reply_picker", JSON.stringify({ replies: [{ automation: 7, when: "can't see it" }] }));
    const cfg = (await pickerConfig(env.DB))!;
    expect(pickerPrompt(cfg)).toContain("- r1: can't see it");
    expect(pickerPrompt(cfg)).not.toContain("thanks:");
  });

  it("starts the reply automation Claude picks, on Sonnet", async () => {
    const env = makeEnv();
    await setup(env);
    choice = "r1";
    await pickReply(env, LEAD, "m1", noSleep, () => NOW);
    expect(started).toEqual([{ trigger: 7, lead: LEAD }]);
    expect(created[0].model).toBe("claude-sonnet-5-5");
    expect(created[0].messages[0].content).toContain("THEM: I can't see the stocks");
    // once a day per person: the next message is left for the owner
    await db.recordInbound(env.DB, { subscriber_id: LEAD, username: "someone", first_name: null, text: "still nothing", mid: "m2" }, NOW + 60_000);
    await pickReply(env, LEAD, "m2", noSleep, () => NOW + 60_000);
    expect(started).toHaveLength(1);
  });

  it("hearts a thank-you and leaves anything else alone", async () => {
    const env = makeEnv();
    await setup(env);
    choice = "thanks";
    await pickReply(env, LEAD, "m1", noSleep, () => NOW);
    expect(reacted).toEqual(["m1"]);
    expect(started).toEqual([]);
    const env2 = makeEnv();
    await setup(env2);
    choice = "none";
    await pickReply(env2, LEAD, "m1", noSleep, () => NOW);
    expect(started).toEqual([]);
    expect((await env2.DB.prepare(`SELECT choice FROM reply_picks`).first<{ choice: string }>())?.choice).toBe("none");
  });

  it("stays out of threads it shouldn't touch", async () => {
    const noAutomation = makeEnv();
    await setup(noAutomation, { flowSend: false });
    expect(await eligible(noAutomation, LEAD, "m1", NOW)).toBeNull();

    const answered = makeEnv();
    await setup(answered);
    await answered.DB.prepare(`INSERT INTO messages (subscriber_id, role, text, created_at, mid) VALUES (?1, 'bot', 'hey!', ?2, 'b2')`).bind(LEAD, NOW + 1).run();
    expect(await eligible(answered, LEAD, "m1", NOW)).toBeNull();

    // you typed a DM by hand after the automation, and they answered that: a normal chat
    const handChat = makeEnv();
    await setup(handChat);
    await handChat.DB.prepare(`DELETE FROM messages WHERE mid = 'm1'`).run();
    await handChat.DB.prepare(`INSERT INTO messages (subscriber_id, role, text, created_at, mid) VALUES (?1, 'bot', 'haha how have you been', ?2, 'h1')`).bind(LEAD, NOW - 60_000).run();
    await db.recordInbound(handChat.DB, { subscriber_id: LEAD, username: "someone", first_name: null, text: "good thanks!", mid: "m1" }, NOW);
    expect(await eligible(handChat, LEAD, "m1", NOW)).toBeNull();

    const friend = makeEnv();
    await setup(friend);
    await friend.DB.prepare(`INSERT INTO lead_tags (subscriber_id, tag, created_at) VALUES (?1, 'friend', 0)`).bind(LEAD).run();
    expect(await eligible(friend, LEAD, "m1", NOW)).toBeNull();

    const ok = makeEnv();
    await setup(ok);
    expect((await eligible(ok, LEAD, "m1", NOW))?.at(-1)?.text).toBe("I can't see the stocks");
  });

  it("does nothing without an API key", async () => {
    const env = { ...makeEnv(), ANTHROPIC_API_KEY: "" } as Env;
    await setup(env);
    choice = "r1";
    await pickReply(env, LEAD, "m1", noSleep, () => NOW);
    expect(created).toEqual([]);
  });
});

describe("long comments", () => {
  it("only gets the DM when Claude reads it as asking", async () => {
    const env = makeEnv();
    await db.setSetting(env.DB, "keyword_max_words", "4");
    await env.DB.prepare(`INSERT INTO triggers (id, keyword, dm, enabled, created_at, source, name) VALUES (1, 'portfolio', 'hi', 1, 0, 'comment', 'Portfolio')`).run();
    const c = (text: string) => ({ comment_id: text, lead_id: LEAD, username: null, media_id: "p1", text });
    const asks = vi.fn(async (text: string) => text.includes("where"));
    expect((await findTrigger(env.DB, c("Portfolio 🔥"), asks))?.id).toBe(1);
    expect(asks).not.toHaveBeenCalled();
    expect((await findTrigger(env.DB, c("Portfolio - where is the library ?"), asks))?.id).toBe(1);
    expect(await findTrigger(env.DB, c("gonna keep following to watch his portfolio crash"), asks)).toBeNull();
    expect(await findTrigger(env.DB, c("gonna keep following to watch his portfolio crash"))).toBeNull();
    expect(await findTrigger(env.DB, c("a long comment with no keyword at all here"), asks)).toBeNull();
    expect(asks).toHaveBeenCalledTimes(2);
  });
});
