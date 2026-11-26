// The queries that run every minute (×1,440 a day) or on every new contact must not read whole tables: on Workers Free
// that was the 5M-rows-a-day limit gone after a couple of thousand contacts. migrations/z_scale_indexes.sql.
import { describe, expect, it } from "vitest";
import { makeD1 } from "./d1shim";
import { cachedReads, slot, READ_CACHE_MS } from "../src/readcache";
import { optionalCallsPaused, usageState } from "../src/meta";

const HOT: [string, string][] = [
  ["comment DMs sent in the last hour", `SELECT COUNT(*) n FROM comments WHERE sent_at > ?1`],
  ["Grokbot open batch", `SELECT * FROM grokbot_batches WHERE status = 'sent' ORDER BY sent_at LIMIT 1`],
  ["Grokbot retry", `SELECT * FROM grokbot_batches WHERE status = 'pending' AND next_try_at <= ?1 ORDER BY created_at LIMIT 1`],
  ["Grokbot pending", `SELECT 1 FROM grokbot_batches WHERE status = 'pending'`],
  ["stuck sends", `SELECT (SELECT COUNT(*) FROM flow_runs WHERE status = 'scheduled' AND run_at < ?1) overdue, (SELECT COUNT(*) FROM flow_sends WHERE status = 'sending' AND created_at < ?1) sending`],
  ["profile refresh", `SELECT subscriber_id FROM leads WHERE (profile_at IS NULL OR profile_at < ?1) AND members IS NULL AND COALESCE(last_at, created_at) > ?3 ORDER BY COALESCE(last_at, created_at) DESC LIMIT ?2`],
  ["AI threads (AI off)", `SELECT l.subscriber_id FROM leads l WHERE l.status = 'active' AND l.ai_on = 1 AND l.last_inbound_at <= ?1 AND l.last_inbound_at > ?2`],
  ["AI follow-ups (AI off)", `SELECT l.subscriber_id FROM leads l WHERE l.status = 'active' AND l.ai_on = 1 AND l.followup_due_at <= ?1 AND l.last_inbound_at > ?2`],
  ["their last message", `SELECT MAX(id) FROM messages WHERE subscriber_id = ?1 AND role = 'lead'`],
  ["Inbox order", `SELECT l.subscriber_id FROM leads l ORDER BY COALESCE(l.last_at, l.created_at) DESC LIMIT 51`],
];

describe("database reads at scale", () => {
  const d1 = makeD1();
  for (const [name, sql] of HOT)
    it(`${name}: no whole-table read`, async () => {
      const n = Math.max(0, ...[...sql.matchAll(/\?(\d)/g)].map((m) => Number(m[1])));
      const { results } = await d1.prepare(`EXPLAIN QUERY PLAN ${sql}`).bind(...Array.from({ length: n }, (_, i) => i + 1)).all<{ detail: string }>();
      const plan = results.map((r) => r.detail);
      expect(plan.filter((d) => /^SCAN (?!.*USING|CONSTANT ROW)/.test(d) || /TEMP B-TREE/.test(d)), plan.join(" | ")).toEqual([]);
    });
});

describe("read cache", () => {
  it("answers the same question from memory for the cache period, then asks again", async () => {
    const d1 = makeD1();
    const t = 1_800_000_000_000;
    const ask = (now: number) => cachedReads(d1, now).prepare(`SELECT COUNT(*) n FROM leads`).first<{ n: number }>();
    expect((await ask(t))?.n).toBe(0);
    await d1.prepare(`INSERT INTO leads (subscriber_id, created_at) VALUES ('a', 1)`).run();
    expect((await ask(t + 1000))?.n).toBe(0); // a few seconds later: from memory
    expect((await ask(t + READ_CACHE_MS))?.n).toBe(1); // next period: read again
    expect(slot(t + 1) - slot(t + 1) % READ_CACHE_MS).toBe(slot(t + 1));
  });

  it("never shares answers between two databases", async () => {
    const a = makeD1();
    const b = makeD1();
    await b.prepare(`INSERT INTO leads (subscriber_id, created_at) VALUES ('x', 1)`).run();
    const q = `SELECT COUNT(*) n FROM leads`;
    expect((await cachedReads(a, 5).prepare(q).first<{ n: number }>())?.n).toBe(0);
    expect((await cachedReads(b, 5).prepare(q).first<{ n: number }>())?.n).toBe(1);
  });
});

describe("optional Meta calls while busy", () => {
  it("pause at 75% of either allowance or after a refusal, and resume once it settles", () => {
    const now = 1_800_000_000_000;
    const g = (pct: number, at = now) => ({ pct, call_count: pct, total_time: 0, total_cputime: 0, regain_min: 0, at });
    Object.assign(usageState, { app: g(40), ig: g(10), limited: null });
    expect(optionalCallsPaused(now)).toBe(false);
    usageState.ig = g(80);
    expect(optionalCallsPaused(now)).toBe(true);
    usageState.ig = g(80, now - 3 * 60 * 60_000); // an old reading says nothing about now
    expect(optionalCallsPaused(now)).toBe(false);
    usageState.app = g(90);
    expect(optionalCallsPaused(now)).toBe(true);
    usageState.app = g(30);
    usageState.limited = { at: now, until: now + 60_000, error: "code 4" };
    expect(optionalCallsPaused(now)).toBe(true);
    expect(optionalCallsPaused(now + 120_000)).toBe(false);
    Object.assign(usageState, { app: null, ig: null, limited: null, dirty: false });
  });
});
