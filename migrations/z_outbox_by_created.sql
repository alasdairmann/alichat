-- The cron's "DELETE FROM outbox WHERE created_at < ?" read the whole table every minute (~260k rows a day).
CREATE INDEX IF NOT EXISTS outbox_by_created ON outbox (created_at);
