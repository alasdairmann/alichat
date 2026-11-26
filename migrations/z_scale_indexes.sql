-- AliChat: indexes so the database's daily reads stop growing with the size of the tables (2026-11-27).
-- Measured on a copy filled with 90 days at 500 new contacts a day: without these, the every-minute checks below read
-- about 375 million rows a day (the free plan allows 5 million); with them, about 1 million.
--
-- "Comment DMs sent in the last hour" (src/comments.ts, every comment and every cron minute) read every comment.
CREATE INDEX IF NOT EXISTS comments_by_sent ON comments (sent_at);
-- The Grokbot hand-off's three checks a minute (src/substack.ts) read every batch ever sent.
CREATE INDEX IF NOT EXISTS grokbot_batches_sent ON grokbot_batches (status, sent_at);
CREATE INDEX IF NOT EXISTS grokbot_batches_due ON grokbot_batches (status, created_at);
-- Stuck-send check (every minute) and Home's reach numbers: flow_sends by status and time, not the whole table.
CREATE INDEX IF NOT EXISTS flow_sends_by_status ON flow_sends (status, created_at);
-- "Their last message" / "our reply after it" (src/db.ts leadSpokeLast, the AI and the Inbox): one row, not the thread.
CREATE INDEX IF NOT EXISTS messages_by_lead_role ON messages (subscriber_id, role, id);
-- The Inbox's order and the hourly profile refresh sort on this exact expression: walk the newest, don't sort them all.
CREATE INDEX IF NOT EXISTS leads_by_activity ON leads (COALESCE(last_at, created_at));
-- With the AI off, the per-minute "who needs a reply / a follow-up" checks only look at threads switched on one by one.
CREATE INDEX IF NOT EXISTS leads_ai_inbound ON leads (last_inbound_at) WHERE status = 'active' AND ai_on = 1;
CREATE INDEX IF NOT EXISTS leads_ai_followup ON leads (followup_due_at) WHERE status = 'active' AND ai_on = 1;
