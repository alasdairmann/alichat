-- AliChat: a catch Instagram refused retries later (src/card_catch.ts RETRY_AFTER_MS). status gains gave_up.
ALTER TABLE card_catches ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE card_catches ADD COLUMN retry_at INTEGER;
CREATE INDEX IF NOT EXISTS card_catches_due ON card_catches (status, retry_at);
