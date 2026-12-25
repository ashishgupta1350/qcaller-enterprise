export interface Env {
  DB: D1Database;
  /** Call recordings (see recordings.ts). */
  RECORDINGS: KVNamespace;
  ASSETS: Fetcher;
  /** Optional Cloudflare Email Routing binding for the daily report email. */
  EMAIL?: SendEmail;
  GEMINI_API_KEY?: string;
  GOOGLE_CLIENT_ID?: string;
  OWNER_EMAIL?: string;
  COMPANY_NAME?: string;
  /** "agency" for a marketing agency; anything else is a real-estate company. */
  BUSINESS_TYPE?: string;
  /** Runs the background work instead of cron (timer.ts), for a copy that has no cron slot. */
  TIMER?: DurableObjectNamespace<import("./timer").Timer>;
  /** Lets the Google Sheet script add Meta ad leads (api/lead-intake.ts). */
  LEAD_INTAKE_SECRET?: string;
  /** Meta leads without the sheet (api/meta-leads.ts): the Page, its access token, and the Meta app's secret. */
  META_PAGE_ID?: string;
  META_PAGE_TOKEN?: string;
  META_APP_SECRET?: string;
  /** Instant phone alerts (push.ts): Firebase's service account key and google-services.json, each as JSON text. */
  FIREBASE_SERVICE_ACCOUNT_JSON?: string;
  FIREBASE_ANDROID_CONFIG?: string;
  DEV_LOGIN?: string;
  REPORT_FROM_EMAIL?: string;
  /** Model overrides, so a better or cheaper model can be swapped without a code change. */
  TRANSCRIBE_MODEL?: string;
  /** Comma-separated BCP-47 language codes for gemini-3.5-transcribe (default "hi-IN"; set "auto" for auto-detect). */
  TRANSCRIBE_LANGUAGES?: string;
  ANALYSIS_MODEL?: string;
  PLAYBOOK_MODEL?: string;
  /** MCube telephony integration (all optional; stored in .dev.vars locally and Wrangler secrets in production). */
  MCUBE_API_TOKEN?: string;
  MCUBE_API_URL?: string;
  MCUBE_AEID?: string;
  MCUBE_WEBHOOK_SECRET?: string;
  MCUBE_FORWARD_WEBHOOK_URL?: string;
  MCUBE_COMPANY_ID?: string;
  /** Daily Sales Sheet automation: B2BBricks report ingestion, Google Sheets (Service Account or Apps Script Web App), Official Meta WhatsApp Cloud API. */
  B2B_INGEST_SECRET?: string;
  GOOGLE_SHEETS_SPREADSHEET_ID?: string;
  GOOGLE_SERVICE_ACCOUNT_JSON?: string;
  GOOGLE_SA_EMAIL?: string;
  GOOGLE_SA_PRIVATE_KEY?: string;
  GOOGLE_SHEETS_WEBAPP_URL?: string;
  GOOGLE_SHEETS_WEBAPP_SECRET?: string;
  WA_ACCESS_TOKEN?: string;
  WA_PHONE_NUMBER_ID?: string;
  WA_REPORT_RECIPIENTS?: string;
  WA_TEMPLATE_NAME?: string;
  WA_TEMPLATE_LANG?: string;
}

export interface User {
  id: string;
  company_id: string;
  email: string | null;
  name: string;
  role: "owner" | "manager" | "rep";
  manager_id: string | null;
  active: number;
}
