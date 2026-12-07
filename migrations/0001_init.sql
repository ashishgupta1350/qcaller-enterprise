-- QCaller Enterprise schema. Every business row carries company_id so more builders can be added later.
-- Times are Unix milliseconds. JSON columns hold TEXT.

CREATE TABLE companies (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE users (
  id TEXT PRIMARY KEY,
  company_id TEXT NOT NULL REFERENCES companies(id),
  email TEXT,                          -- Google sign-in email; optional for phone-only reps
  name TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('owner', 'manager', 'rep')),
  manager_id TEXT REFERENCES users(id), -- for v2 managers
  active INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX users_email ON users(email) WHERE email IS NOT NULL;
CREATE INDEX users_company ON users(company_id);

CREATE TABLE sessions (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  expires_at INTEGER NOT NULL
);

CREATE TABLE pair_codes (
  code_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  expires_at INTEGER NOT NULL
);

CREATE TABLE devices (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  user_id TEXT NOT NULL REFERENCES users(id),
  company_id TEXT NOT NULL,
  label TEXT,
  app_version TEXT,
  fcm_token TEXT,
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER
);
CREATE INDEX devices_user ON devices(user_id);

CREATE TABLE settings (
  company_id TEXT PRIMARY KEY,
  upload_policy TEXT NOT NULL DEFAULT 'choose' CHECK (upload_policy IN ('all', 'leads', 'choose')),
  reps_see_scores INTEGER NOT NULL DEFAULT 1,
  stage_labels TEXT NOT NULL DEFAULT '{}',  -- {stageId: label}
  report_email TEXT,
  report_hour_ist INTEGER NOT NULL DEFAULT 20
);

CREATE TABLE projects (
  id TEXT PRIMARY KEY,
  company_id TEXT NOT NULL,
  name TEXT NOT NULL,
  city TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  learning INTEGER NOT NULL DEFAULT 1,
  active_playbook_id TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX projects_company ON projects(company_id);

-- Seed research, uploaded brochures/price sheets (as text), notes.
CREATE TABLE project_sources (
  id TEXT PRIMARY KEY,
  company_id TEXT NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(id),
  kind TEXT NOT NULL CHECK (kind IN ('research', 'document', 'note')),
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  created_by TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX sources_project ON project_sources(project_id);

-- What learning-mode calls taught us: questions buyers asked, objections, answers, facts reps stated.
CREATE TABLE learning_items (
  id TEXT PRIMARY KEY,
  company_id TEXT NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(id),
  call_id TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('question', 'objection', 'fact', 'pitch')),
  text TEXT NOT NULL,
  answer TEXT,
  quality TEXT,                       -- good | weak | wrong, as judged when extracted
  created_at INTEGER NOT NULL
);
CREATE INDEX learning_project ON learning_items(project_id);

CREATE TABLE playbooks (
  id TEXT PRIMARY KEY,
  company_id TEXT NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(id),
  version INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('draft', 'active', 'retired')),
  content TEXT NOT NULL,              -- JSON Playbook
  created_at INTEGER NOT NULL,
  activated_at INTEGER
);
CREATE INDEX playbooks_project ON playbooks(project_id);

CREATE TABLE leads (
  id TEXT PRIMARY KEY,
  company_id TEXT NOT NULL,
  project_id TEXT REFERENCES projects(id),
  name TEXT NOT NULL,
  phone TEXT NOT NULL,                -- E.164
  email TEXT,
  source TEXT NOT NULL DEFAULT 'manual',
  stage TEXT NOT NULL DEFAULT 'new',
  lost_reason TEXT,
  assigned_to TEXT REFERENCES users(id),
  budget TEXT,
  configuration TEXT,
  purpose TEXT,
  notes TEXT,
  next_call_at INTEGER,
  next_call_reason TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,    -- unanswered attempts since last connect
  last_call_at INTEGER,
  buyer_potential INTEGER,                -- 1-10 from the latest analysed call
  created_by TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX leads_phone ON leads(company_id, phone);
CREATE INDEX leads_assigned ON leads(assigned_to, stage);

CREATE TABLE lead_events (
  id TEXT PRIMARY KEY,
  company_id TEXT NOT NULL,
  lead_id TEXT NOT NULL REFERENCES leads(id),
  user_id TEXT,
  kind TEXT NOT NULL,                 -- created | assigned | stage | note | call | followup | import
  data TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL
);
CREATE INDEX events_lead ON lead_events(lead_id, created_at);

CREATE TABLE calls (
  id TEXT PRIMARY KEY,                -- from the phone: c-<callLogId>-<startMillis>, so retries are safe
  company_id TEXT NOT NULL,
  lead_id TEXT REFERENCES leads(id),
  user_id TEXT NOT NULL REFERENCES users(id),
  project_id TEXT,
  phone TEXT NOT NULL,
  direction TEXT NOT NULL CHECK (direction IN ('in', 'out')),
  started_at INTEGER NOT NULL,
  duration_sec INTEGER NOT NULL DEFAULT 0,
  answered INTEGER NOT NULL DEFAULT 1,
  recording_key TEXT,
  recording_mime TEXT,
  recording_bytes INTEGER,
  status TEXT NOT NULL DEFAULT 'uploaded'
    CHECK (status IN ('metadata', 'uploaded', 'transcribing', 'analysing', 'ready', 'failed', 'no_recording')),
  error TEXT,
  learning INTEGER NOT NULL DEFAULT 0,
  transcript TEXT,                    -- JSON [{sec, speaker: 'Rep'|'Customer', text}]
  summary TEXT,
  analysis TEXT,                      -- JSON CallAnalysis
  score INTEGER,                      -- 0-100 overall
  rep_note TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX calls_lead ON calls(lead_id, started_at);
CREATE INDEX calls_user ON calls(user_id, started_at);
CREATE INDEX calls_status ON calls(status);

CREATE TABLE jobs (
  id TEXT PRIMARY KEY,
  company_id TEXT NOT NULL,
  kind TEXT NOT NULL,                 -- process_call | build_playbook
  ref TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'done', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  run_after INTEGER NOT NULL,
  error TEXT,
  updated_at INTEGER NOT NULL
);
CREATE INDEX jobs_due ON jobs(status, run_after);

-- What each person's phone should show as a notification. Phones fetch these every ~15 minutes.
CREATE TABLE notifications (
  id TEXT PRIMARY KEY,
  company_id TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id),
  kind TEXT NOT NULL,                 -- lead_assigned | call_scored | daily_report | followup
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  lead_id TEXT,
  call_id TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX notifications_user ON notifications(user_id, created_at);

CREATE TABLE daily_reports (
  id TEXT PRIMARY KEY,
  company_id TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id),
  day TEXT NOT NULL,                  -- YYYY-MM-DD in IST
  stats TEXT NOT NULL,                -- JSON RepDayStats
  ai TEXT,                            -- JSON {good[], bad[], improve[], headline}
  created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX reports_user_day ON daily_reports(user_id, day);
