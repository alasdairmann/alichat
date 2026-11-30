// Console page "Substack sync": where every captured email is on its way into Substack, Resend for failed ones, "Send to
// Grokbot now" (after Grokbot was signed out: no waiting for the next timed resend), and a CSV of what still needs adding (for adding by hand if Grokbot is down). Reviewers don't see emails.

import { esc, page, type Role } from "./admin";
import { ORIGIN } from "./brand";
import type { Env } from "./setter";
import { pendingCsv, pushToGrokbot, resendFailed, summary } from "./substack";

const LABEL: Record<string, string> = {
  waiting: "Waiting for Grokbot",
  sent: "With Grokbot",
  added: "In Substack",
  refused: "Refused by Substack",
  failed: "Failed",
};

const ago = (t: number, now: number) => {
  const m = Math.round((now - t) / 60_000);
  return m < 1 ? "just now" : m < 60 ? `${m} min ago` : m < 48 * 60 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} days ago`;
};

export async function substackPage(env: Env, who: Role): Promise<Response> {
  if (who !== "admin") return page("Substack", `<div class="card"><p>Only the owner can see captured emails.</p></div>`, who, env);
  const now = Date.now();
  const s = await summary(env.DB);
  const pushOn = Boolean(env.GROKBOT_WEBHOOK_URL && env.GROKBOT_KEY);
  const tiles = ["waiting", "sent", "added", "refused", "failed"]
    .map((k) => `<div class="card" style="flex:1;min-width:140px"><small>${LABEL[k]}</small><h2>${s.counts[k] ?? 0}</h2></div>`)
    .join("");
  const b = s.lastBatch;
  const batch = b
    ? `Last batch ${esc(b.id)}: ${esc(b.status)}${b.sent_at ? `, handed over ${ago(b.sent_at, now)}` : ""}${b.reported_at ? `, reported ${ago(b.reported_at, now)}` : ""}${b.last_error ? `. Last error: ${esc(b.last_error)}` : ""}`
    : "No batch handed to Grokbot yet.";
  // A batch with no report yet: when it's handed over again by itself.
  const due = b?.status === "sent" && b.next_try_at > (b.sent_at ?? 0) ? b.next_try_at : null;
  const mins = due ? Math.max(1, Math.round((due - now) / 60_000)) : 0;
  const resendAt = due ? ` · No report yet: handed over again in ${mins < 60 ? `${mins} min` : `${Math.round(mins / 60)} h`}` : "";
  const outstanding = (s.counts.waiting ?? 0) + (s.counts.sent ?? 0);
  const rows = s.rows
    .map(
      (r) =>
        `<tr><td>${esc(r.email)}</td><td>${r.video ? (r.link ? `<a href="${esc(r.link)}" target="_blank" rel="noopener">${esc(r.video)}</a>` : esc(r.video)) : "<small>-</small>"}</td><td>${esc(r.tag)}</td><td>${LABEL[r.status] ?? esc(r.status)}${r.detail ? `<br><small>${esc(r.detail)}</small>` : ""}</td><td><small>${ago(r.captured_at, now)}</small></td></tr>`,
    )
    .join("");
  const body = `<div class="card"><div class="ph"><div><h2>Emails on their way into Substack</h2><p>${
    pushOn
      ? "Each email captured in a DM is handed to Grokbot a few minutes later, and Grokbot reports back what Substack took."
      : "<b>Grokbot isn't set up yet</b>: add GROKBOT_WEBHOOK_URL and GROKBOT_KEY to .env and run npm run setup. Emails wait here until then."
  }</p></div></div>
<p><small>${batch}${resendAt}${s.oldestWaiting ? ` · Oldest waiting: ${ago(s.oldestWaiting, now)}` : ""}</small></p>
<div style="display:flex;gap:12px;flex-wrap:wrap">${tiles}</div>
<div style="display:flex;gap:12px;margin:12px 0">
${s.counts.failed ? `<form method="post" action="/admin/substack"><input type="hidden" name="do" value="resend"><button>Resend ${s.counts.failed} failed</button></form>` : ""}
${pushOn && outstanding ? `<form method="post" action="/admin/substack"><input type="hidden" name="do" value="push"><button title="Use once Grokbot is signed in to Substack again">Send ${outstanding} to Grokbot now</button></form>` : ""}
<a class="btn" href="/admin/substack.csv">Download waiting + failed (CSV)</a></div>
${rows ? `<table style="width:100%"><thead><tr><th align="left">Email</th><th align="left">Video</th><th align="left">Tag</th><th align="left">Status</th><th align="left">Captured</th></tr></thead><tbody>${rows}</tbody></table>` : "<p>No emails captured yet.</p>"}</div>`;
  return page("Substack", body, who, env);
}

export async function substackPost(env: Env, req: Request, who: Role): Promise<Response> {
  if (who !== "admin") return new Response("owner only", { status: 403 });
  const form = await req.formData().catch(() => null);
  if (form?.get("do") === "resend") await resendFailed(env.DB, Date.now());
  if (form?.get("do") === "push") await pushToGrokbot(env, ORIGIN, Date.now(), true);
  return Response.redirect(new URL("/admin/substack", req.url).toString(), 303);
}

export async function substackCsv(env: Env, who: Role): Promise<Response> {
  if (who !== "admin") return new Response("owner only", { status: 403 });
  return new Response(await pendingCsv(env.DB), {
    headers: { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="substack-pending.csv"`, "Cache-Control": "no-store" },
  });
}
