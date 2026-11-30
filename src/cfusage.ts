// How much of the Cloudflare plan this install is using: Worker requests, D1 reads, writes and storage, queue
// operations, Durable Object requests and Workers AI neurons, each against the plan's allowance, from Cloudflare's
// GraphQL analytics. Home shows the fullest one as a bar; hovering it lists them all and what Workers Paid would give.
//
// Needs CF_USAGE_TOKEN (a Worker secret): a custom token with Account → Account Analytics → Read. Add
// Account → Billing → Read and it also finds out whether the account is on Workers Free or Workers Paid; without it
// the plan is CF_USAGE_PLAN ("free" | "paid") or else assumed Free. One fetch every 10 minutes, kept in `settings`.

import { esc } from "./admin";
import type { Env } from "./setter";

const DAY = 24 * 60 * 60 * 1000;
const TTL = 10 * 60 * 1000;
const API = "https://api.cloudflare.com/client/v4";

export type Key = "requests" | "cpu" | "d1_read" | "d1_write" | "d1_storage" | "queue" | "do" | "ai";
type Unit = "count" | "bytes" | "ms";

// Allowances (developers.cloudflare.com, Nov 2026). Free resets daily at 00:00 UTC; Paid is per billing month,
// except Workers AI's 10,000 neurons, which are per day on both. Paid's price is what each unit over costs.
export const NAME: Record<Key, string> = {
  requests: "Worker requests",
  cpu: "CPU time",
  d1_read: "Database rows read",
  d1_write: "Database rows written",
  d1_storage: "Database storage",
  queue: "Queue operations",
  do: "Inbox live-update requests",
  ai: "Workers AI (voice notes)",
};
const UNIT: Partial<Record<Key, Unit>> = { cpu: "ms", d1_storage: "bytes" };
const GB = 1e9;
const FREE: Partial<Record<Key, number>> = { requests: 100_000, d1_read: 5_000_000, d1_write: 100_000, d1_storage: 5 * GB, queue: 10_000, do: 100_000, ai: 10_000 };
const PAID: Record<Key, number> = { requests: 10_000_000, cpu: 30_000_000, d1_read: 25e9, d1_write: 50_000_000, d1_storage: 5 * GB, queue: 1_000_000, do: 1_000_000, ai: 10_000 };
const OVER: Record<Key, string> = {
  requests: "$0.30 per extra million",
  cpu: "$0.02 per extra million ms",
  d1_read: "$0.001 per extra million",
  d1_write: "$1.00 per extra million",
  d1_storage: "$0.75 per extra GB a month",
  queue: "$0.40 per extra million",
  do: "$0.15 per extra million",
  ai: "$0.011 per extra 1,000",
};
const DAILY_ON_PAID = new Set<Key>(["ai"]);
const ORDER: Key[] = ["requests", "cpu", "d1_read", "d1_write", "d1_storage", "queue", "do", "ai"];

export interface CfMeter {
  key: Key;
  used: number;
}
export interface CfUsage {
  at: number; // when it was fetched
  plan: "free" | "paid";
  planKnown: boolean; // read from the account's subscriptions (or CF_USAGE_PLAN), not assumed
  since: number; // start of the period the numbers cover (free: today UTC; paid: the billing month)
  resets: number; // when they start again
  meters: CfMeter[];
  // Earlier readings from the last WINDOW_MS (oldest first): what the usage guard measures the recent pace over.
  history?: CfReading[];
}
export interface CfReading {
  at: number;
  since: number;
  meters: CfMeter[];
}
export const WINDOW_MS = 3 * 3600_000;

const iso = (ms: number) => new Date(ms).toISOString();
const day = (ms: number) => iso(ms).slice(0, 10);

async function cf<T>(token: string, path: string, init?: RequestInit): Promise<T> {
  const r = await fetch(`${API}${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    signal: AbortSignal.timeout(6000),
  });
  const j = (await r.json()) as { success?: boolean; result?: T; data?: T; errors?: { message: string }[] | null };
  if (j.errors?.length) throw new Error(j.errors.map((e) => e.message).join("; "));
  if (j.success === false || !r.ok) throw new Error(`Cloudflare API ${r.status}`);
  return (j.result ?? j.data) as T;
}

// One dataset per query: a field Cloudflare renames only blanks that one line, not the whole bar.
async function sum(token: string, account: string, dataset: string, filter: string, field: string, vars: Record<string, string>): Promise<number> {
  const params = Object.keys(vars).map((k) => `$${k}: ${k.startsWith("d") ? "Date" : "Time"}!`);
  const q = `query (${["$a: String!", ...params].join(", ")}) { viewer { accounts(filter: {accountTag: $a}) { ${dataset}(limit: 10000, filter: {${filter}}) { sum { ${field} } } } } }`;
  const data = await cf<{ viewer: { accounts: Record<string, { sum: Record<string, number> }[]>[] } }>(token, "/graphql", {
    method: "POST",
    body: JSON.stringify({ query: q, variables: { a: account, ...vars } }),
  });
  return (data.viewer.accounts[0]?.[dataset] ?? []).reduce((n, g) => n + (g.sum[field] ?? 0), 0);
}

// All the account's D1 databases together, at their latest size.
async function storage(token: string, account: string, now: number): Promise<number> {
  const q = `query ($a: String!, $d: Date!) { viewer { accounts(filter: {accountTag: $a}) { d1StorageAdaptiveGroups(limit: 10000, filter: {date_geq: $d}, orderBy: [date_DESC]) { max { databaseSizeBytes } dimensions { date databaseId } } } } }`;
  const data = await cf<{ viewer: { accounts: { d1StorageAdaptiveGroups: { max: { databaseSizeBytes: number }; dimensions: { date: string; databaseId: string } }[] }[] } }>(token, "/graphql", {
    method: "POST",
    body: JSON.stringify({ query: q, variables: { a: account, d: day(now - 3 * DAY) } }),
  });
  const latest = new Map<string, number>();
  for (const g of data.viewer.accounts[0]?.d1StorageAdaptiveGroups ?? []) if (!latest.has(g.dimensions.databaseId)) latest.set(g.dimensions.databaseId, g.max.databaseSizeBytes);
  return [...latest.values()].reduce((a, b) => a + b, 0);
}

interface Plan {
  plan: "free" | "paid";
  known: boolean;
  start?: number;
  end?: number;
}

// Workers Paid shows up as a subscription whose rate plan names Workers. Reading it needs Billing → Read.
async function plan(env: Env, token: string, account: string): Promise<Plan> {
  if (env.CF_USAGE_PLAN === "free" || env.CF_USAGE_PLAN === "paid") return { plan: env.CF_USAGE_PLAN, known: true };
  try {
    const subs = await cf<{ rate_plan?: { id?: string; public_name?: string }; current_period_start?: string; current_period_end?: string; state?: string }[]>(token, `/accounts/${account}/subscriptions`);
    const w = subs.find((s) => /workers/i.test(`${s.rate_plan?.id} ${s.rate_plan?.public_name}`) && !/free/i.test(`${s.rate_plan?.id}`) && s.state !== "Cancelled");
    if (!w) return { plan: "free", known: true };
    const start = Date.parse(w.current_period_start ?? "");
    const end = Date.parse(w.current_period_end ?? "");
    return { plan: "paid", known: true, start: Number.isFinite(start) ? start : undefined, end: Number.isFinite(end) ? end : undefined };
  } catch {
    return { plan: "free", known: false };
  }
}

export async function fetchUsage(env: Env, now: number, account?: string): Promise<CfUsage & { account: string }> {
  const token = env.CF_USAGE_TOKEN!;
  const acct = account || env.CF_USAGE_ACCOUNT_ID || (await cf<{ id: string }[]>(token, "/accounts?per_page=5"))[0]?.id;
  if (!acct) throw new Error("the token can't see any Cloudflare account");
  const p = await plan(env, token, acct);

  const today = Math.floor(now / DAY) * DAY;
  let since = today;
  let resets = today + DAY;
  if (p.plan === "paid") {
    const d = new Date(now);
    since = p.start && p.start <= now ? p.start : Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
    resets = p.end && p.end > now ? p.end : Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
  }
  const t = { s: iso(since), e: iso(now) };
  const td = { s: iso(today), e: iso(now) };
  const dd = { ds: day(since), de: day(now) };
  const between = "datetime_geq: $s, datetime_lt: $e";

  const jobs: [Key, Promise<number>][] = [
    ["requests", sum(token, acct, "workersInvocationsAdaptive", between, "requests", t)],
    ["d1_read", sum(token, acct, "d1AnalyticsAdaptiveGroups", "date_geq: $ds, date_leq: $de", "rowsRead", dd)],
    ["d1_write", sum(token, acct, "d1AnalyticsAdaptiveGroups", "date_geq: $ds, date_leq: $de", "rowsWritten", dd)],
    ["d1_storage", storage(token, acct, now)],
    ["queue", sum(token, acct, "queueMessageOperationsAdaptiveGroups", between, "billableOperations", t)],
    ["do", sum(token, acct, "durableObjectsInvocationsAdaptiveGroups", between, "requests", t)],
    ["ai", sum(token, acct, "aiInferenceAdaptiveGroups", between, "totalNeurons", DAILY_ON_PAID.has("ai") ? td : t)],
  ];
  // Free has no CPU allowance to use up (only 10 ms per request); Paid includes 30 million ms a month.
  if (p.plan === "paid") jobs.push(["cpu", sum(token, acct, "workersInvocationsAdaptive", between, "cpuTimeUs", t).then((us) => us / 1000)]);

  const got = await Promise.allSettled(jobs.map(([, j]) => j));
  const meters = jobs.flatMap(([key], i) => {
    const r = got[i];
    if (r.status === "fulfilled") return [{ key, used: r.value }];
    console.error(`cf usage ${key}:`, r.reason);
    return [];
  });
  if (!meters.length) throw (got.find((r) => r.status === "rejected") as PromiseRejectedResult).reason;
  meters.sort((a, b) => ORDER.indexOf(a.key) - ORDER.indexOf(b.key));
  return { at: now, plan: p.plan, planKnown: p.known, since, resets, meters, account: acct };
}

// The account's heaviest D1 queries between two times (every database on the account: the free allowance is shared).
export interface QueryUse {
  query: string;
  db: string;
  runs: number;
  rowsRead: number;
  rowsWritten: number;
}
export async function topQueries(env: Env, account: string, from: number, to: number, by: "rowsRead" | "rowsWritten" = "rowsRead", limit = 50): Promise<QueryUse[]> {
  const q = `query ($a: String!, $s: Time!, $e: Time!) { viewer { accounts(filter: {accountTag: $a}) { d1QueriesAdaptiveGroups(limit: ${limit}, filter: {datetime_geq: $s, datetime_leq: $e}, orderBy: [sum_${by}_DESC]) { count sum { rowsRead rowsWritten } dimensions { query databaseId } } } } }`;
  const data = await cf<{ viewer: { accounts: { d1QueriesAdaptiveGroups: { count: number; sum: { rowsRead: number; rowsWritten: number }; dimensions: { query: string; databaseId: string } }[] }[] } }>(
    env.CF_USAGE_TOKEN!,
    "/graphql",
    { method: "POST", body: JSON.stringify({ query: q, variables: { a: account, s: iso(from), e: iso(to) } }) },
  );
  return (data.viewer.accounts[0]?.d1QueriesAdaptiveGroups ?? []).map((g) => ({
    query: g.dimensions.query,
    db: g.dimensions.databaseId,
    runs: g.count,
    rowsRead: g.sum.rowsRead,
    rowsWritten: g.sum.rowsWritten,
  }));
}

// The cached reading, refreshed when it's older than 10 minutes. A failed refresh keeps showing the last one.
export async function cloudflareUsage(env: Env, now: number): Promise<{ usage: (CfUsage & { account?: string }) | null; error: string | null }> {
  if (!env.CF_USAGE_TOKEN) return { usage: null, error: null };
  const row = await env.DB.prepare(`SELECT value FROM settings WHERE key = 'cf_usage'`).first<{ value: string }>();
  let cached: (CfUsage & { account?: string }) | null = null;
  try {
    cached = row ? JSON.parse(row.value) : null;
  } catch {}
  if (cached && now - cached.at < TTL) return { usage: cached, error: null };
  try {
    const fresh: CfUsage & { account: string } = await fetchUsage(env, now, cached?.account);
    if (cached)
      fresh.history = [...(cached.history ?? []), { at: cached.at, since: cached.since, meters: cached.meters }].filter((h) => h.at >= fresh.at - WINDOW_MS - TTL);
    await env.DB.prepare(`INSERT INTO settings (key, value) VALUES ('cf_usage', ?1) ON CONFLICT (key) DO UPDATE SET value = excluded.value`).bind(JSON.stringify(fresh)).run();
    return { usage: fresh, error: null };
  } catch (e) {
    console.error("cf usage:", e);
    return { usage: cached, error: e instanceof Error ? e.message : String(e) };
  }
}

// ---------- rendering ----------

export const fmt = (n: number, unit: Unit = "count"): string => {
  if (unit === "bytes") return n >= GB ? `${+(n / GB).toFixed(2)} GB` : n >= 1e6 ? `${+(n / 1e6).toFixed(1)} MB` : `${Math.round(n / 1e3)} KB`;
  const s = n >= 1e9 ? `${+(n / 1e9).toFixed(n >= 1e10 ? 0 : 1)}B` : n >= 1e6 ? `${+(n / 1e6).toFixed(n >= 1e7 ? 0 : 1)}M` : n >= 1e4 ? `${+(n / 1e3).toFixed(n >= 1e5 ? 0 : 1)}k` : Math.round(n).toLocaleString("en-US");
  return unit === "ms" ? `${s} ms` : s;
};
const pctOf = (used: number, limit: number) => (limit ? (100 * used) / limit : 0);
const pctTxt = (p: number) => (p > 0 && p < 1 ? "&lt;1%" : `${Math.round(p)}%`);
const level = (p: number) => (p >= 90 ? " hi" : p >= 75 ? " mid" : "");
const until = (ms: number) => {
  const h = Math.round(ms / 3_600_000);
  return h < 1 ? "under an hour" : h < 48 ? `${h} hour${h === 1 ? "" : "s"}` : `${Math.round(h / 24)} days`;
};
const ago = (ms: number) => {
  const m = Math.round(ms / 60_000);
  return m < 1 ? "just now" : m < 60 ? `${m} min ago` : `${Math.round(m / 60)} h ago`;
};

export const limitFor = (u: CfUsage, k: Key) => (u.plan === "paid" ? PAID[k] : FREE[k]);

// The fullest allowance: that's the one that runs out first.
export function headline(u: CfUsage): number {
  return Math.max(0, ...u.meters.map((m) => pctOf(m.used, limitFor(u, m.key) ?? 0)));
}

const shell = (bar: string, pop: string, label = "Cloudflare plan usage") =>
  `<div class="cfu" tabindex="0" aria-describedby="cfu-pop"><span class="cfu-l">${label}</span>${bar}<div class="cfu-pop" id="cfu-pop" role="tooltip">${pop}</div></div>`;

export function usageWidget(state: { usage: CfUsage | null; error: string | null }, hasToken: boolean, now: number, extra = ""): string {
  if (!hasToken)
    return shell(
      `<b class="cfu-n">Set up</b>`,
      `<h3>Cloudflare plan usage</h3><p>Add a Cloudflare API token and this shows how much of your plan AliChat is using.</p>
<ol><li>Cloudflare dashboard → My Profile → API Tokens → Create Token → Custom token.</li><li>Permissions: Account · Account Analytics · Read. Add Account · Billing · Read so it can tell Free from Paid.</li><li>Put it in <code>.env</code> as <code>CF_USAGE_TOKEN=</code> and run <code>npm run setup</code>.</li></ol>`,
    );
  const u = state.usage;
  if (!u) return shell(`<b class="cfu-n">–</b>`, `<h3>Cloudflare plan usage</h3><p>Couldn't read your usage from Cloudflare: ${esc(state.error ?? "no data yet")}.</p>`);

  const top = headline(u);
  const bar = `<span class="cfu-bar${level(top)}"><i style="width:${Math.min(100, Math.max(top, 2)).toFixed(1)}%"></i></span><b class="cfu-n">${pctTxt(top)}</b>`;
  const free = u.plan === "free";
  const planName = free ? "Workers Free" : "Workers Paid";
  const period = free ? "today (UTC)" : "this billing month";

  const rows = u.meters
    .map((m) => {
      const lim = limitFor(u, m.key);
      if (!lim) return "";
      const p = pctOf(m.used, lim);
      const per = !free && DAILY_ON_PAID.has(m.key) ? " a day" : "";
      return `<tr><td>${NAME[m.key]}</td><td class="r">${fmt(m.used, UNIT[m.key])} <span>of ${fmt(lim, UNIT[m.key])}${per}</span></td><td class="r"><span class="cfu-mini${level(p)}"><i style="width:${Math.min(100, p).toFixed(1)}%"></i></span>${pctTxt(p)}</td></tr>`;
    })
    .join("");

  // Free: what the $5 plan would give for the same things. Paid: there's no bigger plan, usage over the allowance is billed.
  const keys = u.meters.map((m) => m.key).filter((k) => k !== "cpu");
  const next = free
    ? `<h4>On Workers Paid ($5 a month)</h4><ul>${[...keys, "cpu" as Key]
        .map((k) => `<li><span>${NAME[k]}</span><b>${fmt(PAID[k], UNIT[k])}${k === "d1_storage" ? "" : DAILY_ON_PAID.has(k) ? " a day" : " a month"}</b></li>`)
        .join("")}</ul><p class="cfu-f">Free resets every day at midnight UTC; Paid allowances are per month, and going over is billed per use instead of stopping.</p>`
    : `<h4>Going over on Workers Paid</h4><p class="cfu-f">There's no bigger plan to move to: past an allowance Cloudflare bills the extra and nothing stops.</p><ul>${u.meters
        .map((m) => `<li><span>${NAME[m.key]}</span><b>${OVER[m.key]}</b></li>`)
        .join("")}</ul>`;

  const pop = `<h3>${planName}${u.planKnown ? "" : " <small>(assumed)</small>"}</h3>
<p class="cfu-s">Usage ${period} · resets in ${until(u.resets - now)}</p>
<table>${rows}</table>${next}
${extra}<p class="cfu-f">Updated ${ago(now - u.at)}${state.error ? " · last refresh failed" : ""}${u.planKnown ? "" : " · give the token Billing · Read, or set CF_USAGE_PLAN, to confirm the plan"}.</p>`;
  return shell(bar, pop);
}
