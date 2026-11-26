-- Where a tracked link was opened (Cloudflare's geo on the click), shown with the click.
ALTER TABLE clicks ADD COLUMN country TEXT;
ALTER TABLE clicks ADD COLUMN city TEXT;
