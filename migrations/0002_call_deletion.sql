-- Keep only a call ID after deletion, so a phone retry cannot restore the call.
CREATE TABLE deleted_calls (
  id TEXT PRIMARY KEY,
  company_id TEXT NOT NULL,
  recording_key TEXT,
  cleanup_after INTEGER NOT NULL
);

CREATE INDEX deleted_calls_cleanup ON deleted_calls(cleanup_after) WHERE recording_key IS NOT NULL;

CREATE TRIGGER calls_ignore_deleted_id BEFORE INSERT ON calls
WHEN EXISTS (SELECT 1 FROM deleted_calls WHERE id = NEW.id)
BEGIN
  SELECT RAISE(IGNORE);
END;

CREATE TRIGGER calls_delete_data AFTER DELETE ON calls
BEGIN
  -- Recheck KV after in-flight uploads have had time to finish.
  INSERT INTO deleted_calls (id, company_id, recording_key, cleanup_after)
  VALUES (OLD.id, OLD.company_id, OLD.recording_key, (unixepoch() + 300) * 1000);

  DELETE FROM jobs WHERE company_id = OLD.company_id AND kind IN ('process_call', 'classify_interest') AND ref = OLD.id;
  DELETE FROM learning_items WHERE company_id = OLD.company_id AND call_id = OLD.id;
  DELETE FROM notifications WHERE company_id = OLD.company_id AND call_id = OLD.id;
  DELETE FROM lead_events WHERE company_id = OLD.company_id AND lead_id = OLD.lead_id
    AND CASE WHEN json_valid(data) THEN json_extract(data, '$.call_id') = OLD.id ELSE 0 END;

  UPDATE leads SET
    last_call_at = (SELECT MAX(started_at) FROM calls WHERE lead_id = OLD.lead_id),
    attempts = (SELECT COUNT(*) FROM calls WHERE lead_id = OLD.lead_id AND answered = 0
      AND started_at > COALESCE((SELECT MAX(started_at) FROM calls WHERE lead_id = OLD.lead_id AND answered = 1), 0))
  WHERE company_id = OLD.company_id AND id = OLD.lead_id;
END;
