-- AliChat: an automation DM Meta refused for going over its hourly allowance waits in flow_runs and is sent again
-- (src/flows.ts parkRetry). retry_part = the bubble of the message card to start from; NULL = an ordinary smart delay.
ALTER TABLE flow_runs ADD COLUMN retry_part INTEGER;
ALTER TABLE flow_runs ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0;
