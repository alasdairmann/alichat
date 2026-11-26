import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeD1 } from "./d1shim";
import * as db from "../src/db";
import { graph, loadAccount, usageState } from "../src/meta";
import { flushMetaUsage, metaBusy, metaWidget, PROBE_EVERY_MS, probeIfDue, readMetaUsage } from "../src/metausage";
import { SYNC_CALM_MS, SYNC_HOT_MS, syncIfDue } from "../src/sync";
import type { Env } from "../src/setter";

const ME = "17840000000000001";
let headers: Record<string, string> = {};
let refuse = false;
let convCalls = 0;
let appProbes = 0;
let conversations: unknown[] = [];

beforeEach(() => {
  headers = {};
  refuse = false;
  convCalls = 0;
  appProbes = 0;
  conversations = [];
  usageState.app = null;
  usageState.ig = null;
  usageState.limited = null;
  usageState.dirty = false;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes("/conversations")) convCalls++;
      const auth = new Headers(init?.headers).get("Authorization") ?? "";
      if (auth.includes("|")) {
        appProbes++;
        return Response.json({ id: "app" }, { headers: { "X-App-Usage": JSON.stringify({ call_count: 35, total_time: 8, total_cputime: 4 }) } });
      }
      if (refuse) return Response.json({ error: { message: "(#4) Application request limit reached", code: 4 } }, { status: 403, headers });
      if (url.includes("/conversations")) return Response.json({ data: conversations }, { headers });
      return Response.json({ ok: true }, { headers });
    }),
  );
});
afterEach(() => vi.unstubAllGlobals());

async function env(): Promise<Env> {
  const e = { DB: makeD1(), META_IG_APP_ID: "2612", META_APP_SECRET: "sekret" } as unknown as Env;
  await db.setSetting(e.DB, "ig_token", "tok");
  await db.setSetting(e.DB, "ig_account_id", ME);
  await loadAccount(e.DB);
  return e;
}

describe("Meta's two allowances", () => {
  it("keeps the app's hourly number and Instagram's 24-hour number apart, and saves them once", async () => {
    const e = await env();
    headers = {
      "X-Business-Use-Case-Usage": JSON.stringify({
        "1": [{ type: "instagram", call_count: 3, total_time: 1, total_cputime: 1, estimated_time_to_regain_access: 0 }],
        "2": [{ type: "instagram", call_count: 3, total_time: 1, total_cputime: 1, estimated_time_to_regain_access: 0 }],
      }),
    };
    await graph("/me?fields=id"); // a normal call: only the Instagram number comes back
    expect(usageState.ig?.pct).toBe(3);
    expect(usageState.app).toBeNull();
    headers = { "X-App-Usage": JSON.stringify({ call_count: 41, total_time: 12, total_cputime: 9 }) };
    await graph("/me?fields=id");
    expect(usageState.app?.pct).toBe(41);
    expect(usageState.ig?.pct).toBe(3); // not wiped by a response without it
    await flushMetaUsage(e.DB);
    const saved = await readMetaUsage(e.DB);
    expect(saved.app?.pct).toBe(41);
    expect(saved.ig?.pct).toBe(3);
    await flushMetaUsage(e.DB); // nothing new: no write
    expect(usageState.dirty).toBe(false);
  });

  it("asks Meta for the app's hourly number every 15 minutes, with the app token", async () => {
    const e = await env();
    const t = Date.now();
    await probeIfDue(e, t);
    expect(appProbes).toBe(1);
    expect(usageState.app?.pct).toBe(35);
    await probeIfDue(e, t + 60_000);
    expect(appProbes).toBe(1);
    await probeIfDue(e, t + PROBE_EVERY_MS);
    expect(appProbes).toBe(2);
  });

  it("a refusal marks Meta as limited for a while, and the background checks stand down", async () => {
    const e = await env();
    const now = Date.now();
    expect(await metaBusy(e.DB, now)).toBe(false);
    refuse = true;
    await expect(graph("/me?fields=id")).rejects.toThrow(/code 4/);
    await flushMetaUsage(e.DB);
    usageState.limited = null; // a different isolate: only the saved state to go on
    expect(await metaBusy(e.DB, now + 60_000)).toBe(true);
    expect(await metaBusy(e.DB, now + 16 * 60_000)).toBe(false); // 15 minutes on, try again
  });

  it("either allowance at 75% is busy; an old hourly reading says nothing", async () => {
    const e = await env();
    const now = Date.now();
    const g = (pct: number, at: number) => ({ pct, call_count: pct, total_time: 0, total_cputime: 0, regain_min: 0, at });
    await db.setSetting(e.DB, "meta_usage", JSON.stringify({ app: g(76, now - 60_000), ig: null, limited: null }));
    expect(await metaBusy(e.DB, now)).toBe(true);
    expect(await metaBusy(e.DB, now + 30 * 60_000)).toBe(false);
    await db.setSetting(e.DB, "meta_usage", JSON.stringify({ app: g(10, now), ig: g(80, now - 60 * 60_000), limited: null }));
    expect(await metaBusy(e.DB, now)).toBe(true); // Instagram's 24-hour number moves slowly: an hour-old reading still counts
  });

  it("shows two bars on Home, like Meta's dashboard, and says when Meta is refusing", async () => {
    const now = Date.now();
    const g = (pct: number) => ({ pct, call_count: pct, total_time: 0, total_cputime: 0, regain_min: 0, at: now - 60_000 });
    const ok = metaWidget({ app: g(35), ig: g(0.4), limited: null }, now);
    expect(ok).toContain("App ");
    expect(ok).toContain("35%");
    expect(ok).toContain("IG ");
    expect(ok).toContain("&lt;1%");
    expect(ok).toContain("per rolling hour");
    expect(ok).toContain("per rolling 24 hours");
    const lim = metaWidget({ app: null, ig: null, limited: { at: now - 60_000, until: now + 600_000, error: "(#4) Application request limit reached" } }, now);
    expect(lim).toContain("Limited");
    expect(lim).toContain("retried automatically");
    expect(metaWidget({ app: null, ig: null, limited: null }, now)).toContain("no reading yet");
  });
});

describe("missed-DM sync timing", () => {
  it("every 5 minutes while it finds nothing, every minute while it's catching dropped DMs", async () => {
    const e = await env();
    const t = Date.now();
    await syncIfDue(e, t);
    expect(convCalls).toBe(1);
    await syncIfDue(e, t + SYNC_HOT_MS);
    expect(convCalls).toBe(1); // calm: not yet
    await syncIfDue(e, t + SYNC_CALM_MS);
    expect(convCalls).toBe(2);
    // An outage: the next pass finds a message the webhook never brought, so it checks every minute.
    const iso = (ms: number) => new Date(ms).toISOString().replace("Z", "+0000");
    conversations = [
      {
        id: "c1",
        updated_time: iso(t + SYNC_CALM_MS * 2 - 1000),
        participants: { data: [{ id: ME }, { id: "lead1", username: "l" }] },
        messages: { data: [{ id: "mid1", created_time: iso(t + SYNC_CALM_MS * 2 - 1000), from: { id: "lead1" }, message: "hi?" }] },
      },
    ];
    expect(await syncIfDue(e, t + SYNC_CALM_MS * 2)).toBe(1);
    conversations = [];
    await syncIfDue(e, t + SYNC_CALM_MS * 2 + SYNC_HOT_MS);
    expect(convCalls).toBe(4); // hot: a minute later
    await syncIfDue(e, t + SYNC_CALM_MS * 2 + 2 * SYNC_HOT_MS);
    expect(convCalls).toBe(4); // that pass was empty: calm again
  });
});

describe("the Automation page's usage panel", () => {
  it("adds up what each background check costs, from what's stored", async () => {
    const { usageLines, usagePanel } = await import("../src/usage_panel");
    const e = await env();
    const now = Date.now();
    const DAY = 24 * 60 * 60_000;
    for (let i = 0; i < 12; i++) await e.DB.prepare(`INSERT INTO comment_watch (media_id, published_at, watermark, created_at) VALUES (?1, ?2, ?2, ?2)`).bind(`n${i}`, now - i * 3_600_000).run();
    for (let i = 0; i < 88; i++) await e.DB.prepare(`INSERT INTO comment_watch (media_id, published_at, watermark, created_at) VALUES (?1, ?2, ?2, ?2)`).bind(`o${i}`, now - 5 * DAY - i * DAY).run();
    const lines = await usageLines(e.DB, now);
    const comments = lines.find((l) => l.label === "Missed-comment checks")!;
    expect(comments.detail).toBe("12 new posts hourly, 88 older once a day");
    expect(comments.perHour).toBe(12 + Math.ceil(88 / 24)); // ≈ 16
    expect(lines.find((l) => l.label === "Missed-DM check")!.perHour).toBe(4);
    expect(lines.some((l) => l.label === "Next Post finder")).toBe(false); // none waiting
    const html = await usagePanel(e.DB, now);
    expect(html).toContain("of ~200");
    expect(html).toContain("Missed-comment checks");
  });
});
