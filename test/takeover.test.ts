// Taking over conversations another app still holds after a switch (src/takeover.ts).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeD1 } from "./d1shim";
import * as db from "../src/db";
import { heldThreads, resultText, takeOver, takeoverBanner } from "../src/takeover";
import { clearReadCache } from "../src/readcache";
import { sendText } from "../src/meta";

const T = 1_800_000_000_000;
const H = 3600_000;
let allow = true;
let takes: string[] = [];

beforeEach(() => {
  allow = true;
  takes = [];
  clearReadCache();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes("/take_thread_control")) {
        takes.push(JSON.parse(String(init?.body)).recipient.id);
        return allow
          ? Response.json({ success: true })
          : Response.json({ error: { message: "(#10) Conversation routing not enabled for IG account to use this feature", code: 10 } }, { status: 400 });
      }
      if (url.includes("/thread_owner")) return Response.json({ data: [{ thread_owner: { expiration: (T + 5 * H) / 1000 } }] });
      return Response.json({});
    }),
  );
});
afterEach(() => vi.unstubAllGlobals());

async function setup() {
  const d1 = makeD1();
  await db.setSetting(d1, "ig_token", "tok");
  const msg = (lead: string, role: string, text: string, at: number, mid: string) =>
    d1.prepare(`INSERT INTO messages (subscriber_id, role, text, created_at, mid) VALUES (?1, ?2, ?3, ?4, ?5)`).bind(lead, role, text, at, mid).run();
  for (const l of ["held", "answered", "old", "ours"]) await d1.prepare(`INSERT INTO leads (subscriber_id, username, created_at) VALUES (?1, ?1, ?2)`).bind(l, T - 30 * H).run();
  await msg("held", "bot", "[attachment]", T - 2 * H, "m1"); // another tool's card, 2 h ago
  await msg("held", "lead", "Send it", T - H, "m2");
  await msg("answered", "bot", "[attachment]", T - 2 * H, "m3"); // AliChat got through afterwards
  await d1.prepare(`INSERT INTO flow_sends (trigger_id, subscriber_id, status, created_at) VALUES (1, 'answered', 'sent', ?1)`).bind(T - H).run();
  await msg("old", "bot", "[attachment]", T - 30 * H, "m4"); // the hold has run out anyway
  await msg("ours", "bot", "[attachment]", T - H, "m5"); // AliChat's own card
  await d1.prepare(`INSERT INTO flow_sends (trigger_id, subscriber_id, status, created_at, mid) VALUES (1, 'ours', 'sent', ?1, 'm5')`).bind(T - H).run();
  await d1.prepare(`INSERT INTO card_catches (subscriber_id, trigger_id, status, created_at, attempts, retry_at) VALUES ('held', 1, 'failed', ?1, 1, ?2)`).bind(T - H, T + 10 * H).run();
  return d1;
}

describe("conversations another app holds", () => {
  it("finds only another tool's card from the last 24 h that AliChat hasn't answered", async () => {
    const d1 = await setup();
    expect((await heldThreads(d1, T)).map((h) => h.subscriber_id)).toEqual(["held"]);
  });

  it("takes them over, stops listing them, and retries the waiting reply at once", async () => {
    const d1 = await setup();
    const r = await takeOver(d1, T);
    expect(takes).toEqual(["held"]);
    expect(r).toMatchObject({ taken: 1, refused: 0, left: 0, routingOff: false });
    expect(await heldThreads(d1, T + 1)).toEqual([]);
    expect((await d1.prepare(`SELECT retry_at FROM card_catches WHERE subscriber_id = 'held'`).first<{ retry_at: number }>())?.retry_at).toBe(T);
  });

  it("explains how to allow it when Instagram's routing isn't set up", async () => {
    const d1 = await setup();
    allow = false;
    const r = await takeOver(d1, T);
    expect(r).toMatchObject({ taken: 0, refused: 1, routingOff: true });
    expect(resultText(r)).toContain("Take control of conversations");
    expect(await heldThreads(d1, T + 1)).toHaveLength(1);
  });

  it("the banner shows while any are waiting, until dismissed", async () => {
    const d1 = await setup();
    expect(await takeoverBanner(d1, T)).toContain("1 conversation still held by another app");
    await db.setSetting(d1, "takeover_reminder", "off");
    expect(await takeoverBanner(d1, T)).toBe("");
  });
});

describe("any send in a conversation another app holds", () => {
  it("asks for the conversation once and sends again", async () => {
    let owned = false;
    let sends = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.includes("/take_thread_control")) {
          owned = allow;
          return allow ? Response.json({ success: true }) : Response.json({ error: { message: "(#10) Conversation routing not enabled", code: 10 } }, { status: 400 });
        }
        if (url.includes("/thread_owner")) return Response.json({ data: [{ thread_owner: {} }] });
        sends++;
        return owned
          ? Response.json({ message_id: "mid-1" })
          : Response.json({ error: { message: "(#100) The action is invalid as it's not the thread owner.", code: 100 } }, { status: 400 });
      }),
    );
    expect(await sendText("tok", "lead-1", "hi")).toBe("mid-1");
    expect(sends).toBe(2);
    owned = false;
    allow = false;
    await expect(sendText("tok", "lead-1", "hi")).rejects.toThrow(/not the thread owner/);
  });
});
