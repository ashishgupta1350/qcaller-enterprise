-- MCube live calls synced via webhook and Restmcube-api poller.
-- Deduped per company on mcube_call_id; recordings are stored in Workers KV (14-day TTL).

CREATE TABLE mcube_calls (
  id TEXT PRIMARY KEY,
  company_id TEXT NOT NULL REFERENCES companies(id),
  mcube_call_id TEXT NOT NULL,
  lead_id TEXT REFERENCES leads(id),
  direction TEXT NOT NULL CHECK (direction IN ('in', 'out')),
  dialstatus TEXT NOT NULL,
  agent_name TEXT,
  emp_phone TEXT,
  did TEXT,
  group_name TEXT,
  customer_phone TEXT,
  customer_phone_raw TEXT NOT NULL,
  disconnected_by TEXT,
  started_at INTEGER NOT NULL,
  answered_at INTEGER,
  ended_at INTEGER,
  duration_sec INTEGER NOT NULL DEFAULT 0,
  recording_url TEXT,
  recording_key TEXT,
  recording_mime TEXT,
  recording_bytes INTEGER,
  ingest_source TEXT NOT NULL CHECK (ingest_source IN ('webhook', 'poll')),
  status TEXT NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'downloading', 'transcribing', 'analysing', 'done', 'failed', 'no_recording')),
  error TEXT,
  learning INTEGER NOT NULL DEFAULT 0,
  transcript TEXT,                    -- JSON [{sec, speaker: 'Rep'|'Customer'|..., text}]
  summary TEXT,
  analysis TEXT,                      -- JSON CallAnalysis
  score INTEGER,                      -- 0-100 overall
  raw_payload TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE UNIQUE INDEX mcube_calls_company_callid ON mcube_calls(company_id, mcube_call_id);
CREATE INDEX mcube_calls_started ON mcube_calls(company_id, started_at DESC);
CREATE INDEX mcube_calls_status ON mcube_calls(company_id, status);
CREATE INDEX mcube_calls_phone ON mcube_calls(company_id, customer_phone);

CREATE TABLE mcube_sync_state (
  company_id TEXT PRIMARY KEY REFERENCES companies(id),
  last_poll_at INTEGER,
  last_success_at INTEGER,
  last_error TEXT,
  last_synced_count INTEGER NOT NULL DEFAULT 0,
  last_webhook_at INTEGER,
  updated_at INTEGER NOT NULL
);
