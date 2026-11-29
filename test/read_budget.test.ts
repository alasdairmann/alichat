// A read budget for the every-minute cron, measured in rows like D1 bills them.
//
// test/scale.test.ts only checks each hot query uses an index. That passed the card-catch scan, which used an index
// and still read ~8k rows a minute on the live install (every lead AliChat had messaged in the last 23 h, re-read each
// run): 8.5M rows on 29 Nov 2026, over the free 5M a day, and the database locked until midnight UTC.
//
// This fills a database with 3 days × 500 contacts, runs one minute of the cron's database work (network stubbed out),
// records every statement, replays them through the sqlite3 CLI with `.scanstats on` on a copy taken just before, and
// adds up the rows each step's queries walked (SCAN/SEARCH rows, roughly what D1 counts as rows read). Each step has a
// budget, and the minute as a whole has one: ×1,440 it has to fit the free plan's 5M a day with room for the webhook,
// the console and Home. Skipped where there's no sqlite3 CLI.

import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { makeD1 } from "./d1shim";
import { ORIGIN } from "../src/brand";
import { catchForeignCards } from "../src/card_catch";
import { drainComments } from "../src/comments";
import { runDueFlows, runDueWaits } from "../src/flows";
import { checkUsage, deployCheck, shedding } from "../src/guard";
import { checkHealth, cronStep } from "../src/health";
import { tick, type Env } from "../src/setter";
import { pushToGrokbot } from "../src/substack";

const MIN = 60_000;
const DAY = 1440 * MIN;
const NOW = 1_800_000_000_000;
const DAYS = 3;
const PER_DAY = 500;

// Rows per cron minute. Measured 29 Nov 2026 (after the fixes): card catch 25, comment queue 15, health 7-13, the rest
// 0. Before: card catch 9,589 (the live outage), and health 1,213 once the planner had statistics. A step that needs
// more must say why here. BUDGET_DEBUG=1 prints every statement over 50 rows.
const BUDGET: Record<string, number> = {
  setter: 100,
  "flow delays": 100,
  "email waits": 100,
  "card catch": 100,
  "grokbot push": 100,
  "comment queue": 100,
  health: 100,
  "usage guard": 20,
  "deploy check": 20,
  guard: 20,
};
const MINUTE_BUDGET = 500; // ×1,440 = 720k a day: 14% of the free plan, the rest for webhooks, the console and Home

const hasSqlite = spawnSync("sqlite3", ["--version"]).status === 0;

function literal(v: unknown): string {
  if (v === null || v === undefined) return "NULL";
  if (typeof v === "number" || typeof v === "bigint") return String(v);
  if (typeof v === "boolean") return v ? "1" : "0";
  return `'${String(v).replace(/'/g, "''")}'`;
}
const inline = (sql: string, params: unknown[]) => {
  let i = 0;
  return sql.replace(/'(?:[^']|'')*'|\?/g, (m) => (m === "?" ? literal(params[i++]) : m));
};

describe.skipIf(!hasSqlite)("read budget of one cron minute", () => {
  const dir = mkdtempSync(join(tmpdir(), "alichat-budget-"));
  const log: { fn: ((sql: string, params: unknown[]) => void) | null } = { fn: null };
  const d1 = makeD1({ log });
  const env = { DB: d1, LINK: "https://example.com", AUTOPILOT: "false" } as unknown as Env;

  beforeAll(async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: { message: "offline in tests", code: 1 } }, { status: 400 })));
    const s = d1.sqlite;
    s.exec("BEGIN");
    s.prepare(`INSERT INTO triggers (id, keyword, dm, created_at, source, enabled, published_at) VALUES (1, 'portfolio', 'hi', ?, 'comment', 1, ?)`).run(NOW - 30 * DAY, NOW - 30 * DAY);
    const lead = s.prepare(`INSERT INTO leads (subscriber_id, username, last_inbound_at, last_at, created_at) VALUES (?, ?, ?, ?, ?)`);
    const msg = s.prepare(`INSERT INTO messages (subscriber_id, role, text, created_at, mid) VALUES (?, ?, ?, ?, ?)`);
    const comment = s.prepare(`INSERT INTO comments (comment_id, subscriber_id, media_id, text, trigger_id, status, created_at, sent_at) VALUES (?, ?, 'm1', 'portfolio', 1, 'sent', ?, ?)`);
    const send = s.prepare(`INSERT INTO flow_sends (trigger_id, subscriber_id, status, mid, created_at, node_id) VALUES (1, ?, 'sent', ?, ?, 'dm1')`);
    const caught = s.prepare(`INSERT INTO card_catches (subscriber_id, trigger_id, status, created_at) VALUES (?, 1, 'skipped', ?)`);
    for (let i = 0; i < DAYS * PER_DAY; i++) {
      const id = `L${i}`;
      const t = NOW - 2 * MIN - Math.floor((i * DAY) / PER_DAY); // newest first, two minutes before the run
      lead.run(id, `user${i}`, t, t, t - MIN);
      if (i % 5 === 0) {
        // Another tool's card, answered: card catch's kind of thread, judged long ago (except the newest few).
        msg.run(id, "bot", "[attachment]", t - MIN, `x${i}`);
        msg.run(id, "lead", "yes", t, `y${i}`);
        if (i > 10) caught.run(id, t);
      } else {
        comment.run(`c${i}`, id, t - MIN, t - MIN + 5_000);
        send.run(id, `s${i}`, t - MIN + 5_000);
        msg.run(id, "bot", "here's the portfolio", t - MIN + 5_000, `s${i}`);
        msg.run(id, "lead", "Send it", t, `y${i}`);
      }
    }
    s.prepare(`INSERT INTO settings (key, value) VALUES ('ig_token', 'tok'), ('card_catch_flow', '1')`).run();
    s.exec("COMMIT");
  });
  afterAll(() => {
    vi.unstubAllGlobals();
    rmSync(dir, { recursive: true, force: true });
  });

  async function minute(now: number, record: (label: string, sql: string, params: unknown[]) => void) {
    // Sequential, so every statement belongs to one step (the real cron runs them side by side).
    const step = async (label: string, run: () => Promise<unknown>) => {
      log.fn = (sql, params) => record(label, sql, params);
      await cronStep(env, label, now, run);
    };
    log.fn = (sql, params) => record("guard", sql, params);
    const bg = !(await shedding(env.DB));
    await step("setter", () => tick(env, now, bg));
    await step("flow delays", () => runDueFlows(env, now));
    await step("email waits", () => runDueWaits(env, now));
    await step("card catch", () => catchForeignCards(env, now));
    await step("grokbot push", () => pushToGrokbot(env, ORIGIN, now));
    await step("comment queue", () => drainComments(env.DB, "tok", env.LINK, now));
    await step("health", () => checkHealth(env, now));
    await step("usage guard", () => checkUsage(env, now));
    await step("deploy check", () => deployCheck(env, now));
    log.fn = null;
  }

  // Twice: without the planner's statistics (a new database) and with them, as a live D1 database collects them
  // (PRAGMA optimize). They change which index a query uses: the health check's whole-table read only showed with them.
  it.each([
    ["without planner statistics", 0],
    ["with planner statistics", 10],
  ])("each step and the whole minute stay inside their budgets, %s", async (label, start) => {
    if (start) d1.sqlite.exec("ANALYZE");
    const base = NOW + Number(start) * MIN;
    const rows: Record<string, number> = {};
    // Warm-up minutes: first runs set their scan points and do one-off catch-up, as on a live install.
    for (let m = 0; m < 3; m++) await minute(base + m * MIN, () => {});
    const snap = join(dir, `before-${start}.db`);
    d1.sqlite.exec(`VACUUM INTO '${snap}'`);

    const ran: { label: string; sql: string }[] = [];
    await minute(base + 3 * MIN, (step, sql, params) => ran.push({ label: step, sql: inline(sql, params) }));

    const script = [".scanstats on", ...ran.flatMap((r, i) => [`.print @@${i}`, `${r.sql.trim().replace(/;\s*$/, "")};`])].join("\n");
    const out = spawnSync("sqlite3", [snap], { input: script, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    expect(out.status, out.stderr).toBe(0);
    let cur = -1;
    for (const line of out.stdout.split("\n")) {
      const at = line.match(/^@@(\d+)$/);
      if (at) {
        cur = Number(at[1]);
        continue;
      }
      const m = line.match(/\b(?:SCAN|SEARCH)\b.*?\s(\d+)\s+(\d+)\s*$/);
      if (!m || cur < 0) continue;
      rows[ran[cur].label] = (rows[ran[cur].label] ?? 0) + Number(m[2]);
      if (process.env.BUDGET_DEBUG && Number(m[2]) > 50) console.log(ran[cur].label, m[2], line.trim(), "::", ran[cur].sql.replace(/\s+/g, " ").slice(0, 300));
    }
    const total = Object.values(rows).reduce((a, b) => a + b, 0);
    console.log(`${label}: rows read in one cron minute (${DAYS * PER_DAY} contacts): ${JSON.stringify(rows)}, total ${total} ≈ ${Math.round((total * 1440) / 1e3)}k a day`);
    for (const [label, n] of Object.entries(rows)) expect(n, `${label} read ${n} rows in one minute (budget ${BUDGET[label] ?? 0})`).toBeLessThanOrEqual(BUDGET[label] ?? 0);
    expect(total, `one minute read ${total} rows (budget ${MINUTE_BUDGET})`).toBeLessThanOrEqual(MINUTE_BUDGET);
  });
});
