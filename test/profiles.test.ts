import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeD1 } from "./d1shim";
import * as db from "../src/db";
import { PER_TICK, refreshProfiles } from "../src/profiles";
import type { Env } from "../src/setter";

const T = 1_800_000_000_000;
let calls = 0;
let budget = Infinity; // outside requests left in this "cron run"

beforeEach(() => {
  calls = 0;
  budget = Infinity;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      calls++;
      if (budget-- <= 0) throw new Error("Too many subrequests by single Worker invocation.");
      const id = new URL(url).pathname.split("/").pop();
      return Response.json({ username: `user_${id}`, name: `Name ${id}` });
    }),
  );
});
afterEach(() => vi.unstubAllGlobals());

async function seed(n: number): Promise<Env> {
  const env = { DB: makeD1() } as unknown as Env;
  await db.setSetting(env.DB, "ig_token", "tok");
  for (let i = 0; i < n; i++) {
    await env.DB.prepare(`INSERT INTO leads (subscriber_id, created_at) VALUES (?1, ?2)`).bind(`L${i}`, T - i * 1000).run();
  }
  return env;
}
const refreshed = async (env: Env) =>
  (await env.DB.prepare(`SELECT COUNT(*) n FROM leads WHERE profile_at IS NOT NULL`).first<{ n: number }>())?.n ?? 0;

describe("profile refresh", () => {
  it("does a small batch per run, so the rest of the cron run keeps outside requests to spare", async () => {
    const env = await seed(PER_TICK + 15);
    await refreshProfiles(env, T);
    expect(calls).toBe(PER_TICK);
    expect(PER_TICK).toBeLessThanOrEqual(25); // the free plan allows 50 outside requests for the whole run
    expect(await refreshed(env)).toBe(PER_TICK);
  });

  it("stops at Cloudflare's request cap without marking the rest as refreshed", async () => {
    const env = await seed(10);
    budget = 4;
    await refreshProfiles(env, T); // no throw: a full run is not an error
    expect(await refreshed(env)).toBe(4);
    // The next run picks up the other six.
    budget = Infinity;
    await refreshProfiles(env, T + 60_000);
    expect(await refreshed(env)).toBe(10);
  });
});
