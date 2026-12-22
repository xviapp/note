-- Operational totals stay with the site, outside portable library snapshots.
ALTER TABLE site ADD COLUMN ai_input_tokens INTEGER NOT NULL DEFAULT 0;
ALTER TABLE site ADD COLUMN ai_output_tokens INTEGER NOT NULL DEFAULT 0;
ALTER TABLE site ADD COLUMN cloud_usage TEXT;
-- Each logical upload keeps its own unique key and quota. A shared object
-- survives any single reference being removed or re-encrypted.
ALTER TABLE blobs ADD COLUMN shared_key TEXT;
ALTER TABLE blobs ADD COLUMN sha256 TEXT;
CREATE INDEX blobs_hash ON blobs(sha256,size) WHERE sha256 IS NOT NULL;
CREATE INDEX blobs_shared ON blobs(shared_key) WHERE shared_key IS NOT NULL;
CREATE TRIGGER shared_blob_delete AFTER DELETE ON blobs
WHEN OLD.shared_key IS NOT NULL AND NOT EXISTS(SELECT 1 FROM blobs WHERE shared_key=OLD.shared_key)
BEGIN
  INSERT OR IGNORE INTO retired_objects(object_key,retired_at) VALUES(OLD.shared_key,unixepoch()*1000);
END;
CREATE TRIGGER shared_blob_replace AFTER UPDATE OF shared_key ON blobs
WHEN OLD.shared_key IS NOT NULL AND NEW.shared_key IS NULL
 AND NOT EXISTS(SELECT 1 FROM blobs WHERE shared_key=OLD.shared_key)
BEGIN
  INSERT OR IGNORE INTO retired_objects(object_key,retired_at) VALUES(OLD.shared_key,unixepoch()*1000);
END;
-- The duplicate's verified staging object was never published.
CREATE TRIGGER shared_blob_staging AFTER UPDATE OF state ON blobs
WHEN OLD.state='pending' AND NEW.state='ready' AND NEW.shared_key<>NEW.object_key
BEGIN
  INSERT OR IGNORE INTO retired_objects(object_key,retired_at) VALUES(NEW.object_key,unixepoch()*1000);
END;
