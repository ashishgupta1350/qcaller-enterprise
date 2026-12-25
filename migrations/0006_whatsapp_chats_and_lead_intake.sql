-- One growing WhatsApp chat per lead, pasted as text from the phone and analysed like a call.
CREATE TABLE chats (
  id TEXT PRIMARY KEY,
  company_id TEXT NOT NULL REFERENCES companies(id),
  lead_id TEXT NOT NULL REFERENCES leads(id),
  user_id TEXT NOT NULL REFERENCES users(id),  -- who pasted last
  messages TEXT NOT NULL,                      -- JSON [{at, from, text}]
  message_count INTEGER NOT NULL,
  last_message_at INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('queued', 'ready', 'failed')),
  summary TEXT,
  analysis TEXT,                               -- JSON CallAnalysis
  error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX chats_lead ON chats(lead_id);

-- Leads received from outside (Meta ads through Google Sheets), so a row sent twice is added once.
CREATE TABLE lead_intake (
  company_id TEXT NOT NULL REFERENCES companies(id),
  external_id TEXT NOT NULL,
  lead_id TEXT NOT NULL REFERENCES leads(id),
  created_at INTEGER NOT NULL,
  PRIMARY KEY (company_id, external_id)
);
