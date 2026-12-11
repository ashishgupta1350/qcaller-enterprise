-- Daily Sales Sheet automation: B2BBricks outcome/visit ingestion + daily Google Sheet & WhatsApp run log.

CREATE TABLE b2b_daily_metrics (
  id TEXT PRIMARY KEY,
  company_id TEXT NOT NULL REFERENCES companies(id),
  day TEXT NOT NULL,                  -- YYYY-MM-DD (IST)
  agent_key TEXT NOT NULL,            -- lowercase normalized canonical agent name
  agent_name TEXT NOT NULL,
  site TEXT NOT NULL CHECK (site IN ('Mohali', 'Rohtak', 'Bahadurgarh', 'Gurugram')),
  qualified INTEGER NOT NULL DEFAULT 0,
  disqualified INTEGER NOT NULL DEFAULT 0,
  in_progress INTEGER NOT NULL DEFAULT 0,
  visits INTEGER NOT NULL DEFAULT 0,
  calls_out_b2b INTEGER NOT NULL DEFAULT 0,
  calls_in_b2b INTEGER NOT NULL DEFAULT 0,
  source TEXT NOT NULL DEFAULT 'upload_xlsx',
  updated_at INTEGER NOT NULL
);

CREATE UNIQUE INDEX b2b_daily_metrics_unique ON b2b_daily_metrics(company_id, day, agent_key, site);
CREATE INDEX b2b_daily_metrics_day ON b2b_daily_metrics(company_id, day);

CREATE TABLE sales_report_runs (
  id TEXT PRIMARY KEY,
  company_id TEXT NOT NULL REFERENCES companies(id),
  day TEXT NOT NULL,                  -- YYYY-MM-DD (IST)
  spreadsheet_id TEXT,
  sheet_tab TEXT,
  rows_json TEXT NOT NULL,            -- JSON SalesReportRow[]
  whatsapp_text TEXT NOT NULL,
  data_source TEXT NOT NULL DEFAULT 'computed', -- 'google_sheet' | 'computed'
  sheet_synced_at INTEGER,
  sheet_error TEXT,
  whatsapp_sent_at INTEGER,
  whatsapp_recipients TEXT,
  whatsapp_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE UNIQUE INDEX sales_report_runs_unique ON sales_report_runs(company_id, day);
