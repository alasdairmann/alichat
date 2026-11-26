-- AliChat: the "Ask for email" step, the Substack hand-off ledger and the Grokbot batches.
ALTER TABLE leads ADD COLUMN email TEXT;
ALTER TABLE leads ADD COLUMN email_at INTEGER;

-- An "Ask for email" step waiting for the person's next DM (or for its timeout, on the cron).
CREATE TABLE IF NOT EXISTS flow_waits (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  trigger_id INTEGER NOT NULL,
  subscriber_id TEXT NOT NULL,
  node_id TEXT NOT NULL,
  tries INTEGER NOT NULL DEFAULT 0,       -- replies that weren't an email so far
  expires_at INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'waiting', -- waiting | done | expired
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS flow_waits_lead ON flow_waits (subscriber_id, status);
CREATE INDEX IF NOT EXISTS flow_waits_due ON flow_waits (status, expires_at);

-- Every captured email on its way into Substack. One row per email and tag.
CREATE TABLE IF NOT EXISTS substack_handoffs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL,
  tag TEXT NOT NULL,
  subscriber_id TEXT,
  trigger_id INTEGER,
  captured_at INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'waiting', -- waiting | sent | added | refused | failed
  batch_id TEXT,
  detail TEXT,
  updated_at INTEGER NOT NULL,
  UNIQUE (email, tag)
);
CREATE INDEX IF NOT EXISTS substack_handoffs_status ON substack_handoffs (status, captured_at);

-- One Grokbot run: the emails it was handed, and whether it reported back.
CREATE TABLE IF NOT EXISTS grokbot_batches (
  id TEXT PRIMARY KEY,
  tag TEXT NOT NULL,
  token_hash TEXT NOT NULL,              -- the one-time report token, hashed
  status TEXT NOT NULL DEFAULT 'pending', -- pending (not accepted yet) | sent | reported | given_up
  attempts INTEGER NOT NULL DEFAULT 0,
  next_try_at INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  alerted INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  sent_at INTEGER,
  reported_at INTEGER
);
