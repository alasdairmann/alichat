-- AliChat: what the reply picker (src/picker.ts) chose for each message it read, one row per message.
CREATE TABLE IF NOT EXISTS reply_picks (
  subscriber_id TEXT NOT NULL,
  mid TEXT NOT NULL,
  choice TEXT NOT NULL,
  note TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (subscriber_id, mid)
);
CREATE INDEX IF NOT EXISTS reply_picks_by_time ON reply_picks (created_at);
