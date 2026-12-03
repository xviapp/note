ALTER TABLE books ADD COLUMN source_blob_id TEXT REFERENCES blobs(id) ON DELETE RESTRICT;
CREATE INDEX book_source_blob ON books(source_blob_id);

CREATE TRIGGER book_source_insert_guard BEFORE INSERT ON books WHEN NEW.source_blob_id IS NOT NULL BEGIN
  SELECT (CASE WHEN NOT EXISTS(SELECT 1 FROM blobs WHERE id=NEW.source_blob_id AND state='ready')
    THEN RAISE(ABORT,'FILE_UNAVAILABLE') END);
END;
CREATE TRIGGER book_source_update_guard BEFORE UPDATE OF source_blob_id ON books WHEN NEW.source_blob_id IS NOT NULL BEGIN
  SELECT (CASE WHEN NOT EXISTS(SELECT 1 FROM blobs WHERE id=NEW.source_blob_id AND state='ready')
    THEN RAISE(ABORT,'FILE_UNAVAILABLE') END);
END;
CREATE TRIGGER book_source_retained AFTER INSERT ON books BEGIN
  UPDATE blobs SET draft_until=NULL WHERE id=NEW.source_blob_id;
END;
CREATE TRIGGER book_source_updated AFTER UPDATE OF source_blob_id ON books BEGIN
  UPDATE blobs SET draft_until=NULL WHERE id=NEW.source_blob_id;
END;
