-- AliChat: indexes for the every-minute cron. Without them, "who needs an AI reply / follow-up" (src/db.ts
-- leadsNeedingDraft, src/autonomy.ts leadsNeedingFollowUp), the auto-resume of paused threads and Home's new-contact
-- counts each read every row of `leads`, which was most of the database's daily reads.
CREATE INDEX IF NOT EXISTS leads_by_inbound ON leads (last_inbound_at);
CREATE INDEX IF NOT EXISTS leads_by_paused_at ON leads (paused_at);
CREATE INDEX IF NOT EXISTS leads_by_created ON leads (created_at);
