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

// A reading `hours` into the UTC day, as the guard sees it: readings every 10 min over the 3 h before (some from the
// day before), with rows read at `perMin(minutesIntoTheDay)` a minute.
function reading(hours: number, perMin: (m: number) => number, plan: "free" | "paid" = "free"): CfUsage {
  const usedAt = (m: number) => {
    const from = Math.floor(m / 1440) * 1440;
    let n = 0;
    for (let i = from; i < m; i++) n += perMin(i);
    return n;
  };
  const point = (m: number) => {
    const since = MIDNIGHT + Math.floor(m / 1440) * DAY;
    return { at: MIDNIGHT + m * MIN, since, meters: [{ key: "d1_read" as const, used: usedAt(m) }] };
  };
  const now = Math.round(hours * 60);
  const history = [];
  for (let m = now - 180; m < now; m += 10) history.push(point(m));
  const cur = point(now);
  return { ...cur, plan, planKnown: true, resets: cur.since + DAY, history };
}
const steady = (n: number) => () => n;
// Quiet (50 rows a minute) until `from` minutes into the day, then n a minute.
const leakFrom = (from: number, n: number) => (m: number) => (m >= from ? n : 50);

describe("pace", () => {
  it("measures the last 3 h against their share of the day", () => {
    // 29 Nov 2026: ~6k rows a minute. 6k × 1,440 = 8.6M a day: 173% of the free 5M.
    const p = paces(reading(5, steady(6_000)))[0];
    expect(p.recent).toBe(6_000 * 180);
    expect(Math.round(p.pacePct)).toBe(173);
    // After a fix the pace drops at once, though most of the day's reads are already used.
    const fixed = paces(reading(10, leakFrom(0, 6_000)))[0]; // sanity: still leaking
    expect(fixed.pacePct).toBeGreaterThan(170);
    const after = paces(reading(10, (m) => (m < 6 * 60 ? 6_000 : 50)))[0];
    expect(after.usedPct).toBeGreaterThan(40);
    expect(after.pacePct).toBeLessThan(5);
  });

  it("carries the window across midnight", () => {
    const p = paces(reading(1, steady(6_000)))[0]; // 1 h into the day, 2 h of yesterday in the window
    // Less up to 10 min: the rows between the last reading before midnight and midnight itself aren't seen.
    expect(p.recent).toBeGreaterThanOrEqual(6_000 * 170);
    expect(p.usedPct).toBeLessThan(10);
    expect(verdict(reading(1, steady(6_000))).trip?.key).toBe("d1_read");
  });

  it("a new install with no history averages the day so far, over at least 30 min", () => {
    const u = { ...reading(0.05, steady(1_000)), history: [] };
    expect(paces(u)[0].pacePct).toBeLessThan(100);
  });
});

describe("verdict", () => {
  it("trips once the last 3 h read more than an eighth of the day", () => {
    // A leak from 08:00 at 6k a minute: 625k (5M ÷ 8) is reached about 1¾ h in.
    expect(verdict(reading(9.5, leakFrom(480, 6_000)))).toMatchObject({ trip: null, warn: { key: "d1_read" } });
    expect(verdict(reading(9.85, leakFrom(480, 6_000))).trip?.key).toBe("d1_read");
  });
  it("a short burst inside a quiet 3 h doesn't trip", () => {
    // 200k in 10 min (a backfill), otherwise 50 a minute: 3% of the day.
    const burst = (m: number) => (m >= 600 && m < 610 ? 20_000 : 50);
    expect(verdict(reading(11, burst)).trip).toBeNull();
  });
  it("always trips at 90% used, however slow it's going now", () => {
    expect(verdict(reading(23, (m) => (m < 600 ? 7_500 : 10))).trip?.key).toBe("d1_read");
  });
  it("a normal day changes nothing", () => {
    expect(verdict(reading(12, steady(50)))).toEqual({ trip: null, warn: null });
  });
  it("never trips on Workers Paid: going over is billed there, not stopped", () => {
    const u = { ...reading(12, steady(1e6), "paid"), resets: MIDNIGHT + 30 * DAY };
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
    const u = reading(6, steady(6_000));
    const env = await envWith(u);
    await checkUsage(env, u.at + MIN);
    expect(await shedding(env.DB)).toBe(true);
    expect(sent.some((t) => t.includes("background checks paused"))).toBe(true);
    expect(await usageBanner(env.DB)).toContain("Turn back on");

    await resume(env, u.at + 2 * MIN);
    expect(await shedding(env.DB)).toBe(false);
    expect(await usageBanner(env.DB)).toBe("");

    // The same day, worse: the owner said carry on, so no second trip until the reset.
    const later = reading(8, steady(6_000));
    await db.setSetting(env.DB, "cf_usage", JSON.stringify({ ...later, account: "acct" }));
    await checkUsage(env, later.at + MIN);
    expect(await shedding(env.DB)).toBe(false);

    // Next day: it can trip again.
    const next = reading(30, steady(6_000));
    await db.setSetting(env.DB, "cf_usage", JSON.stringify({ ...next, account: "acct" }));
    await checkUsage(env, next.at + MIN);
    expect(await shedding(env.DB)).toBe(true);
  });

  it("a healthy day changes nothing and sends nothing", async () => {
    const u = reading(12, steady(50));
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
    await db.setSetting(env.DB, "cf_usage", JSON.stringify({ ...reading(10.5, steady(50)), account: "acct" }));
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
