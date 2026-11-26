-- Lead names normalized (fancy Unicode letters, accents, punctuation folded) for name lookups.
ALTER TABLE leads ADD COLUMN name_key TEXT;
CREATE INDEX IF NOT EXISTS leads_by_name_key ON leads (name_key);
