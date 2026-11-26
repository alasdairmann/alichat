-- AliChat: replies to a card another tool sent (src/card_catch.ts). One row per thread looked at, so the every-minute
-- cron judges each thread once. status: skipped (not that kind of thread) | no (they turned it down) | starting |
-- started | failed.
CREATE TABLE IF NOT EXISTS card_catches (
  subscriber_id TEXT PRIMARY KEY,
  trigger_id INTEGER NOT NULL,
  status TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
