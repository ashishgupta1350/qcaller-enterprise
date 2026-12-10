-- AI-extracted follow-up actions from calls (brochure, location/roadmap, photos, pricing, callbacks, visits)
-- and cached per-agent AI performance overviews for the Agent Summary dashboard.

CREATE TABLE call_actions (
  id TEXT PRIMARY KEY,
  company_id TEXT NOT NULL REFERENCES companies(id),
  call_source TEXT NOT NULL CHECK (call_source IN ('mcube', 'qcaller')),
  call_id TEXT NOT NULL,
  lead_id TEXT REFERENCES leads(id),
  agent_name TEXT NOT NULL,
  agent_user_id TEXT REFERENCES users(id),
  client_name TEXT,
  client_phone TEXT,
  client_phone_raw TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN (
    'callback', 'site_visit', 'send_brochure', 'send_location', 'send_photos', 'send_pricing', 'follow_up', 'other'
  )),
  title TEXT NOT NULL,
  details TEXT,
  due_at INTEGER,
  due_label TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'done', 'dismissed')),
  source_quote TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX call_actions_company_status_due ON call_actions(company_id, status, due_at);
CREATE INDEX call_actions_company_agent ON call_actions(company_id, agent_name, status);
CREATE INDEX call_actions_company_call ON call_actions(company_id, call_source, call_id);

CREATE TABLE agent_overviews (
  id TEXT PRIMARY KEY,
  company_id TEXT NOT NULL REFERENCES companies(id),
  agent_key TEXT NOT NULL,
  agent_name TEXT NOT NULL,
  period TEXT NOT NULL CHECK (period IN ('day', 'week', 'month')),
  period_ref TEXT NOT NULL,
  call_count INTEGER NOT NULL DEFAULT 0,
  overview TEXT NOT NULL,               -- JSON AgentAiOverview
  model TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE UNIQUE INDEX agent_overviews_unique ON agent_overviews(company_id, agent_key, period, period_ref);
