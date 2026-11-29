import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeD1 } from "./d1shim";
import * as db from "../src/db";
import { checkUsage, deployCheck, judgeDeploy, paces, resume, shedding, usageBanner, verdict } from "../src/guard";
import type { CfUsage } from "../src/cfusage";
import type { Env } from "../src/setter";

const DAY = 24 * 3600_000;
const H = 3600_000;
const MIN = 60_000;
const MIDNIGHT = 1_800_000_000_000 - (1_800_000_000_000 % DAY);

// A reading `hours` into the UTC day with `reads` rows read, and optionally the one 10 min before.
function reading(hours: number, reads: number, prevReads?: number, plan: "free" | "paid" = "free"): CfUsage {
  const at = MIDNIGHT + hours * H;
  return {
    at,
    plan,
    planKnown: true,
    since: MIDNIGHT,
    resets: MIDNIGHT + DAY,
    meters: [{ key: "d1_read", used: reads }],
    prev: prevReads === undefined ? undefined : { at: at - 10 * MIN, meters: [{ key: "d1_read", used: prevReads }] },
  };
}

describe("pace", () => {
  it("projects from the pace since the last reading, not the day's average", () => {
    // 29 Nov 2026: ~6k rows a minute. Two hours in, 720k used; the last 10 min added 60k.
    const p = paces(reading(2, 720_000, 660_000))[0];
    expect(Math.round(p.projected / 1e6)).toBe(Math.round((720_000 + 6_000 * 22 * 60) / 1e6)); // ~8.6M
    expect(p.projectedPct).toBeGreaterThan(170);
    // After a fix the pace drops, and so does the projection, even though the day's average is still high.
    expect(paces(reading(3, 800_000, 799_000))[0].projectedPct).toBeLessThan(20);
  });

  it("averages over at least 30 min early in the day", () => {
    expect(paces(reading(0.05, 50_000))[0].projected).toBeLessThan(5_000_000 * 5);
  });
});

describe("verdict", () => {
  it("warns on a bad pace early, trips once 30% is gone, and always at 90%", () => {
    expect(verdict(reading(2, 720_000, 660_000))).toMatchObject({ trip: null, warn: { key: "d1_read" } });
    expect(verdict(reading(6, 1_600_000, 1_540_000)).trip?.key).toBe("d1_read");
    expect(verdict(reading(23, 4_600_000, 4_599_000)).trip?.key).toBe("d1_read"); // 92% used, slow pace
    expect(verdict(reading(12, 1_000_000, 995_000))).toEqual({ trip: null, warn: null });
  });
  it("never trips on Workers Paid: going over is billed there, not stopped", () => {
    const u = reading(12, 24e9, 23.9e9, "paid");
    expect(verdict(u).trip).toBeNull();
    expect(verdict(u).warn).not.toBeNull();
  });
});

describe("kill switch", () => {
  let sent: string[] = [];
  beforeEach(() => {
    sent = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url.startsWith("https://ntfy.sh/")) {
          sent.push(String((init?.headers as Record<string, string>).Title));
          return new Response("ok");
        }
        return Response.json({ data: { viewer: { accounts: [{ d1QueriesAdaptiveGroups: [] }] } } });
      }),
    );
  });
  afterEach(() => vi.unstubAllGlobals());

  async function envWith(u: CfUsage): Promise<Env> {
    const env = { DB: makeD1(), CF_USAGE_TOKEN: "t", ALERT_TOPIC: "topic" } as unknown as Env;
    await db.setSetting(env.DB, "cf_usage", JSON.stringify({ ...u, account: "acct" }));
    return env;
  }

  it("trips, texts the owner, shows a banner, and stays off until they turn it back on", async () => {
    const u = reading(6, 1_600_000, 1_540_000);
    const env = await envWith(u);
    await checkUsage(env, u.at + MIN);
    expect(await shedding(env.DB)).toBe(true);
    expect(sent.some((t) => t.includes("background checks paused"))).toBe(true);
    expect(await usageBanner(env.DB)).toContain("Turn back on");

    await resume(env, u.at + 2 * MIN);
    expect(await shedding(env.DB)).toBe(false);
    expect(await usageBanner(env.DB)).toBe("");

    // The same day, worse: the owner said carry on, so no second trip until the reset.
    const later = reading(8, 2_500_000, 2_400_000);
    await db.setSetting(env.DB, "cf_usage", JSON.stringify({ ...later, account: "acct" }));
    await checkUsage(env, later.at + MIN);
    expect(await shedding(env.DB)).toBe(false);

    // Next day: it can trip again.
    const next = { ...reading(6, 1_600_000, 1_540_000), at: MIDNIGHT + DAY + 6 * H, since: MIDNIGHT + DAY, resets: MIDNIGHT + 2 * DAY };
    next.prev = { at: next.at - 10 * MIN, meters: [{ key: "d1_read", used: 1_540_000 }] };
    await db.setSetting(env.DB, "cf_usage", JSON.stringify({ ...next, account: "acct" }));
    await checkUsage(env, next.at + MIN);
    expect(await shedding(env.DB)).toBe(true);
  });

  it("a healthy day changes nothing and sends nothing", async () => {
    const u = reading(12, 1_000_000, 995_000);
    const env = await envWith(u);
    await checkUsage(env, u.at + MIN);
    expect(await shedding(env.DB)).toBe(false);
    expect(sent).toEqual([]);
  });
});

describe("after a deploy", () => {
  const q = (query: string, rowsRead: number) => ({ query, db: "d", runs: 1, rowsRead, rowsWritten: 0 });
  const at = MIDNIGHT + 10 * H;

  it("flags a query that now reads far more, and leaves steady ones alone", () => {
    const before = [q("SELECT steady", 240_000), q("SELECT scan", 100_000)]; // per 24 h
    const after = [q("SELECT steady", 5_000), q("SELECT scan", 180_000)]; // per 30 min: scan now 8.6M/day
    const r = judgeDeploy(before, after, at, at + 30 * MIN, 5_000_000);
    expect(r.flagged!.map((f) => f.query)).toEqual(["SELECT scan"]);
    expect(r.projectedPct).toBeGreaterThan(170);
  });

  it("a new query only counts once it's big", () => {
    expect(judgeDeploy([], [q("SELECT new small", 1_000)], at, at + 30 * MIN, 5_000_000).flagged).toEqual([]);
  });

  it("records the version, waits 30 min, then checks once", async () => {
    const env = { DB: makeD1(), CF_USAGE_TOKEN: "t", ALERT_TOPIC: "topic", CF_VERSION: { id: "v2" } } as unknown as Env;
    const fetches = vi.fn(async (url: string) =>
      url.startsWith("https://ntfy.sh/")
        ? new Response("ok")
        : Response.json({ data: { viewer: { accounts: [{ d1QueriesAdaptiveGroups: [{ count: 30, sum: { rowsRead: 180_000, rowsWritten: 0 }, dimensions: { query: "SELECT scan", databaseId: "d" } }] }] } } }),
    );
    vi.stubGlobal("fetch", fetches);
    await db.setSetting(env.DB, "cf_usage", JSON.stringify({ ...reading(10, 1_000_000), at: at + 30 * MIN, account: "acct" }));
    await deployCheck(env, at);
    expect(JSON.parse((await db.getSetting(env.DB, "deploy_check"))!)).toEqual({ version: "v2", at });
    await deployCheck(env, at + 10 * MIN);
    expect(fetches).not.toHaveBeenCalled();
    await deployCheck(env, at + 31 * MIN);
    const st = JSON.parse((await db.getSetting(env.DB, "deploy_check"))!);
    expect(st.done).toBe(true);
    expect(fetches.mock.calls.some(([u]) => String(u).startsWith("https://ntfy.sh/"))).toBe(true);
    vi.unstubAllGlobals();
  });
});
