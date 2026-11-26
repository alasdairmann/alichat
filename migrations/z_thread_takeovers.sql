-- AliChat: conversations taken over from another app (src/takeover.ts), so they stop showing as held.
CREATE TABLE IF NOT EXISTS thread_takeovers (
  subscriber_id TEXT PRIMARY KEY,
  taken_at INTEGER NOT NULL
);
