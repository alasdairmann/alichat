-- AliChat: comment automations run once per person per post (the post of their latest run).
ALTER TABLE flow_starts ADD COLUMN media_id TEXT;
