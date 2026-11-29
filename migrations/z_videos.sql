-- AliChat: which video each captured email came from, so Grokbot can say "2 from <video>" (src/videos.ts).
ALTER TABLE substack_handoffs ADD COLUMN media_id TEXT;
-- Emails captured before this column: the video of their latest comment.
UPDATE substack_handoffs SET media_id = (SELECT c.media_id FROM comments c WHERE c.subscriber_id = substack_handoffs.subscriber_id AND c.media_id IS NOT NULL ORDER BY c.created_at DESC LIMIT 1) WHERE media_id IS NULL;
-- One row per video, looked up once: the caption line that names it, and its link.
CREATE TABLE IF NOT EXISTS videos (
  media_id TEXT PRIMARY KEY,
  label TEXT,                               -- '' = Instagram had nothing (deleted, or not ours): looked up again after a day
  permalink TEXT,
  fetched_at INTEGER NOT NULL
);
