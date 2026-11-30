// Which video an email came from, in words: the caption line that only that video has (the rest of a caption is
// usually the same template every time), else its first line. Looked up from Instagram once per video and kept in
// `videos`, so a batch for a video we've seen costs no Meta call. One call to /me/media fetches 50 captions at once,
// which is also what the "only this video has it" comparison needs. Skipped while Meta's allowance runs high: the
// batch then just goes without names, and the next one fills them in.

import { getSetting } from "./db";
import { graph, loadAccount, recentMedia, type Media } from "./meta";
import { metaBusy } from "./metausage";

const RECENT = 50;
const MAX_SINGLE = 3; // videos older than the newest 50: looked up one call each, at most this many per batch
const RETRY_EMPTY_MS = 24 * 60 * 60_000;
const MAX_LABEL = 120;

// Numbers don't make a line unique: the template's "Comment “portfolio” ... up +70% this year" changes its figure now
// and then, and "+200%" once won over the reel's real title line ("Leopold's biggest mistake. 255.") as its name.
const norm = (s: string) => s.replace(/\d+(?:[.,]\d+)*/g, "#").replace(/\s+/g, " ").trim().toLowerCase();
// Lines worth naming a video by: not blank, not only hashtags / mentions / emoji / punctuation.
const meaningful = (line: string) => /[\p{L}\p{N}]/u.test(line.replace(/[#@][\p{L}\p{N}_.]+/gu, ""));
const clip = (s: string) => {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > MAX_LABEL ? `${t.slice(0, MAX_LABEL - 1).trimEnd()}…` : t;
};

// The line of this caption that none of the others have (the first one, top to bottom), else its first real line.
export function videoLabel(caption: string | null | undefined, others: (string | null | undefined)[]): string {
  const lines = (caption ?? "").split(/\r?\n/).filter(meaningful);
  if (!lines.length) return "";
  const seen = new Set<string>();
  for (const o of others) for (const l of (o ?? "").split(/\r?\n/)) if (meaningful(l)) seen.add(norm(l));
  // With fewer than 3 other captions to compare, "unique" means nothing: every line would be.
  const unique = others.filter((o) => o?.trim()).length >= 3 ? lines.find((l) => !seen.has(norm(l))) : undefined;
  return clip(unique ?? lines[0]);
}

export interface Video {
  label: string;
  permalink: string | null;
}

// Names for these videos, looking up (at most once each) the ones we don't have yet. Never throws.
export async function videoNames(d1: D1Database, ids: string[], now: number): Promise<Map<string, Video>> {
  const want = [...new Set(ids.filter(Boolean))];
  const out = new Map<string, Video>();
  if (!want.length) return out;
  const known = async () => {
    const { results } = await d1
      .prepare(`SELECT media_id, label, permalink, fetched_at FROM videos WHERE media_id IN (${want.map((_, i) => `?${i + 1}`).join(",")})`)
      .bind(...want)
      .all<{ media_id: string; label: string | null; permalink: string | null; fetched_at: number }>();
    return results;
  };
  try {
    let have = await known();
    const fresh = (r: (typeof have)[number]) => Boolean(r.label) || now - r.fetched_at < RETRY_EMPTY_MS;
    const missing = want.filter((id) => !have.some((r) => r.media_id === id && fresh(r)));
    const token = missing.length ? await getSetting(d1, "ig_token") : null;
    if (missing.length && token && !(await metaBusy(d1, now))) {
      await loadAccount(d1);
      const recent = await recentMedia(token, RECENT);
      const captions = recent.map((m) => m.caption ?? "");
      const found: Media[] = [...recent];
      for (const id of missing.filter((id) => !recent.some((m) => m.id === id)).slice(0, MAX_SINGLE)) {
        const m = await graph<Media>(`/${encodeURIComponent(id)}?fields=id,caption,permalink`, { headers: { Authorization: `Bearer ${token}` } }).catch(() => null);
        found.push(m?.id ? m : { id }); // nothing back: remembered as unnamed, asked again tomorrow
      }
      const stmts = found
        .filter((m) => missing.includes(m.id) || !have.some((r) => r.media_id === m.id))
        .map((m) =>
          d1
            .prepare(`INSERT INTO videos (media_id, label, permalink, fetched_at) VALUES (?1, ?2, ?3, ?4) ON CONFLICT (media_id) DO UPDATE SET label = ?2, permalink = ?3, fetched_at = ?4`)
            .bind(m.id, videoLabel(m.caption, captions.filter((c) => c !== (m.caption ?? ""))), m.permalink ?? null, now),
        );
      for (let i = 0; i < stmts.length; i += 50) await d1.batch(stmts.slice(i, i + 50));
      have = await known();
    }
    for (const r of have) if (r.label || r.permalink) out.set(r.media_id, { label: r.label ?? "", permalink: r.permalink });
  } catch (e) {
    console.log("video names:", String(e).slice(0, 200));
  }
  return out;
}
