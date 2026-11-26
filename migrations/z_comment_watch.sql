-- AliChat: the posts the missed-comment check watches, each with its own catch-up point (src/comment_sync.ts). New
-- posts are checked hourly, older ones once a day in rotation, so a post can go a day between checks and needs its
-- own watermark: a single global one would move past an old post's unchecked comments.
CREATE TABLE IF NOT EXISTS comment_watch (
  media_id TEXT PRIMARY KEY,
  published_at INTEGER NOT NULL,           -- ms; the post's own time when Instagram told us, else its automation's
  watermark INTEGER NOT NULL,              -- ms; newest comment seen on it (comments older than this - overlap are done)
  checked_at INTEGER NOT NULL DEFAULT 0,   -- ms; last check, for the daily rotation
  hot_until INTEGER NOT NULL DEFAULT 0,    -- ms; a check found missed comments: hourly until then
  created_at INTEGER NOT NULL
);
