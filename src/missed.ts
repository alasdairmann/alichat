// Console page "Not answered" (/admin/missed): in threads an automation started, every time the person wrote
// something no automation or AI answered: either nobody did, or you stepped in by hand. Built from the message history, so it covers everything already
// recorded, not only what happens from now on. It's the list to read before deciding what the AI should handle next;
// "Download as text" gives it in a form to paste into Claude.

import { esc, page, type Role } from "./admin";
import { icon } from "./theme";
import type { Env } from "./setter";

const RANGES: Record<string, number | null> = { "7d": 7, "30d": 30, "90d": 90, all: null };
const SETTLE_MS = 5 * 60_000; // their newest message may still get its answer
const SHOWN = 300;

export type Outcome = "none" | "hand";
export interface Missed {
  lead: string;
  username: string | null;
  name: string | null;
  texts: string[]; // their messages, oldest first
  at: number; // their last message in the burst
  before: string | null; // the last message they got before writing
  outcome: Outcome;
  answeredAt: number | null;
}

interface Row {
  id: number;
  subscriber_id: string;
  role: string;
  text: string;
  created_at: number;
  mid: string | null;
}

// Only threads an automation started count: from AliChat's first send in the thread (`ours`, by mid), or a thread
// that opens with another tool's card (Manychat's comment DM echoes as "[attachment]", sent to many people; a thread
// you opened by hand doesn't count). Friends chatting
// never show. From there, each burst of their messages that nothing automatic answered is kept: an AliChat send, an
// AI draft sent for it (`drafted`, by message id) or another tool's automated echo (text that also went to 3+ other
// people, like the autonomy check) all count as answered. Your first hand reply ends the thread's list: past that
// point it's your conversation, not the automation's.
export function findMissed(rows: Row[], ours: Set<string>, drafted: Set<number>, now: number): Missed[] {
  const reach = new Map<string, Set<string>>();
  for (const r of rows) if (r.role === "bot") reach.set(r.text, (reach.get(r.text) ?? new Set()).add(r.subscriber_id));
  const automatic = (r: Row) => (r.mid !== null && ours.has(r.mid)) || (reach.get(r.text)?.size ?? 0) >= 3;
  const threads = new Map<string, Row[]>();
  for (const r of rows) (threads.get(r.subscriber_id) ?? threads.set(r.subscriber_id, []).get(r.subscriber_id)!).push(r);
  const out: Missed[] = [];
  for (const [lead, msgs] of threads) {
    const card = msgs[0]?.role === "bot" && msgs[0].text === "[attachment]" && automatic(msgs[0]); // Manychat's card, not a DM you opened by hand
    const start = card ? 0 : msgs.findIndex((m) => m.role === "bot" && m.mid !== null && ours.has(m.mid));
    if (start < 0) continue;
    let i = start;
    while (i < msgs.length) {
      if (msgs[i].role !== "lead") {
        i++;
        continue;
      }
      let j = i;
      while (j + 1 < msgs.length && msgs[j + 1].role === "lead") j++;
      const burst = msgs.slice(i, j + 1);
      const prev = msgs[i - 1];
      const next = msgs[j + 1] ?? null;
      const last = burst[burst.length - 1];
      i = j + 1;
      if (burst.some((m) => drafted.has(m.id))) continue;
      if (next && automatic(next)) continue;
      if (!next && now - last.created_at < SETTLE_MS) continue;
      out.push({ lead, username: null, name: null, texts: burst.map((m) => m.text), at: last.created_at, before: prev?.text ?? null, outcome: next ? "hand" : "none", answeredAt: next?.created_at ?? null });
      if (next) break; // you took over
    }
  }
  return out;
}

// A rough first sort, to make the list easier to scan. Not used to decide anything.
export function kind(m: Pick<Missed, "texts" | "before">): string {
  const all = m.texts.join(" ");
  if (m.before === "[attachment]") return "Reply to a card";
  if (/\[(attachment|video|voice note|image|shared a (post|reel))\]/.test(all)) return "Media";
  if (/^\[replying to your story\]/.test(m.texts[0])) return "Story reply";
  if (/^\[tapped\]/.test(m.texts[0])) return "Button tap";
  if (all.includes("?") || m.texts.some((t) => /^(how|what|why|when|where|who|which|is|are|can|could|do|does|will)\b/i.test(t.trim()))) return "Question";
  return "Chat";
}

export async function loadMissed(env: Env, since: number | null, now: number): Promise<Missed[]> {
  // Whole threads of anyone who wrote in the range: whether an automation started a thread is decided at its top.
  const from = since ?? 0;
  const { results: rows } = await env.DB.prepare(
    `SELECT m.id, m.subscriber_id, m.role, m.text, m.created_at, m.mid FROM messages m JOIN leads l ON l.subscriber_id = m.subscriber_id
     WHERE m.subscriber_id IN (SELECT subscriber_id FROM messages WHERE role = 'lead' AND created_at >= ?1)
       AND l.test = 0 AND m.subscriber_id NOT LIKE 'g:%' AND m.unsent_at IS NULL
     ORDER BY m.subscriber_id, m.id LIMIT 50000`,
  )
    .bind(from)
    .all<Row>();
  const { results: sends } = await env.DB.prepare(`SELECT mid FROM flow_sends WHERE mid IS NOT NULL`).all<{ mid: string }>();
  const { results: drafts } = await env.DB.prepare(`SELECT after_message_id FROM drafts WHERE status = 'sent'`).all<{ after_message_id: number }>();
  const found = findMissed(rows, new Set(sends.map((s) => s.mid)), new Set(drafts.map((d) => d.after_message_id)), now).filter((m) => since === null || m.at >= since);
  const ids = [...new Set(found.map((m) => m.lead))];
  const who = new Map<string, { username: string | null; first_name: string | null }>();
  for (let k = 0; k < ids.length; k += 90) {
    const chunk = ids.slice(k, k + 90);
    const { results } = await env.DB.prepare(`SELECT subscriber_id, username, first_name FROM leads WHERE subscriber_id IN (${chunk.map((_, n) => `?${n + 1}`).join(",")})`)
      .bind(...chunk)
      .all<{ subscriber_id: string; username: string | null; first_name: string | null }>();
    for (const l of results) who.set(l.subscriber_id, l);
  }
  return found.map((m) => ({ ...m, username: who.get(m.lead)?.username ?? null, name: who.get(m.lead)?.first_name ?? null })).sort((a, b) => b.at - a.at);
}

const ago = (t: number, now: number) => {
  const m = Math.round((now - t) / 60_000);
  return m < 60 ? `${Math.max(1, m)} min ago` : m < 48 * 60 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} days ago`;
};
const OUTCOME: Record<Outcome, string> = { none: "Nobody answered", hand: "You answered by hand" };
const handle = (m: Missed) => (m.username ? `@${m.username}` : m.name || m.lead);

export function asText(list: Missed[]): string {
  return list
    .map((m) =>
      [
        `${handle(m)} · ${new Date(m.at).toISOString().slice(0, 16).replace("T", " ")} UTC · ${kind(m)} · ${OUTCOME[m.outcome]}`,
        m.before ? `  YOU (before): ${m.before}` : "  (first message in the thread)",
        ...m.texts.map((t) => `  THEM: ${t}`),
      ].join("\n"),
    )
    .join("\n\n");
}

export async function missedPage(env: Env, req: Request, who: Role): Promise<Response> {
  if (who !== "admin") return page("Missed", `<div class="card"><p>Only the owner can see this page.</p></div>`, who, env);
  const url = new URL(req.url);
  const asked = url.searchParams.get("range") ?? "";
  const range = asked in RANGES ? asked : "30d";
  const show = (["none", "hand"] as const).find((o) => o === url.searchParams.get("show")) ?? "all";
  const now = Date.now();
  const days = RANGES[range];
  const all = await loadMissed(env, days === null ? null : now - days * 86_400_000, now);
  const list = show === "all" ? all : all.filter((m) => m.outcome === show);
  if (url.searchParams.get("format") === "txt") {
    return new Response(asText(list), {
      headers: { "Content-Type": "text/plain; charset=utf-8", "Content-Disposition": `attachment; filename="not-answered-${range}.txt"`, "Cache-Control": "no-store" },
    });
  }
  const q = (p: Record<string, string>) => `/admin/missed?${new URLSearchParams({ range, show, ...p })}`;
  const chip = (on: boolean, href: string, label: string) => `<a class="chip"${on ? ' style="background:var(--ink);color:var(--bg)"' : ""} href="${href}">${label}</a>`;
  const count = (o: Outcome) => all.filter((m) => m.outcome === o).length;
  const kinds = [...list.reduce((acc, m) => acc.set(kind(m), (acc.get(kind(m)) ?? 0) + 1), new Map<string, number>())].sort((a, b) => b[1] - a[1]);
  const tiles = [
    ["Nobody answered", count("none")],
    ["You answered by hand", count("hand")],
    ["People", new Set(all.map((m) => m.lead)).size],
  ]
    .map(([l, n]) => `<div class="card" style="flex:1;min-width:140px"><small>${l}</small><h2>${n}</h2></div>`)
    .join("");
  const rows = list
    .slice(0, SHOWN)
    .map(
      (m) => `<div class="card" style="margin-bottom:10px">
<div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap"><b>${esc(handle(m))}</b><small>${ago(m.at, now)}</small><span class="pill">${esc(kind(m))}</span>
<span class="tag${m.outcome === "none" ? " flag" : ""}">${OUTCOME[m.outcome]}${m.answeredAt ? `, ${ago(m.answeredAt, now)}` : ""}</span>
<a style="margin-left:auto" href="/admin/inbox/${encodeURIComponent(m.lead)}">Open thread ${icon("chevron", 14)}</a></div>
${m.before ? `<p style="margin:8px 0 4px;color:var(--mut)"><small>They were answering:</small> ${esc(m.before.slice(0, 200))}${m.before.length > 200 ? "…" : ""}</p>` : `<p style="margin:8px 0 4px;color:var(--mut)"><small>First message in the thread</small></p>`}
${m.texts.map((t) => `<div style="margin:4px 0;padding:6px 10px;border-radius:12px;background:var(--soft);display:inline-block;max-width:100%">${esc(t)}</div>`).join("<br>")}
</div>`,
    )
    .join("");
  const body = `<div class="card"><div class="ph"><div><h2>Where automations got stuck</h2><p>Only conversations an automation started (AliChat's, or a Manychat card): each time the person said something the automation didn't handle, so either nobody answered or you stepped in by hand. Chats with friends aren't here, and neither is anything after you took over. Read these to decide what the AI should handle next.</p></div></div>
<div class="chips" style="margin:8px 0">${Object.keys(RANGES).map((r) => chip(r === range, q({ range: r }), r === "all" ? "All time" : `Last ${r.replace("d", " days")}`)).join("")}</div>
<div class="chips" style="margin:8px 0">${chip(show === "all", q({ show: "all" }), "Both")}${chip(show === "none", q({ show: "none" }), "Nobody answered")}${chip(show === "hand", q({ show: "hand" }), "Answered by hand")}
<a class="chip" style="margin-left:auto" href="${q({ format: "txt" })}">Download as text</a></div></div>
<div style="display:flex;gap:12px;flex-wrap:wrap;margin:12px 0">${tiles}</div>
${kinds.length ? `<div class="chips" style="margin:0 0 12px">${kinds.map(([k, n]) => `<span class="chip">${esc(k)} · ${n}</span>`).join("")}</div>` : ""}
${rows || `<div class="card"><p>Nothing here for this range.</p></div>`}
${list.length > SHOWN ? `<p><small>Showing the newest ${SHOWN} of ${list.length}. Download as text for all of them.</small></p>` : ""}`;
  return page("Missed", body, who, env);
}
