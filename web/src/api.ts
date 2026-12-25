import type { ActionKind, ActionStatus, AgentAiOverview, CallAnalysis, Criterion, LeadInterest, Playbook, RepDayStats } from "../../shared/domain";

export class ApiError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

export async function api<T = unknown>(path: string, init: { method?: string; body?: unknown; form?: FormData } = {}): Promise<T> {
  const response = await fetch(path, {
    method: init.method || (init.body !== undefined || init.form ? "POST" : "GET"),
    credentials: "same-origin",
    headers: init.body !== undefined ? { "content-type": "application/json" } : undefined,
    body: init.form ?? (init.body !== undefined ? JSON.stringify(init.body) : undefined),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new ApiError(response.status, (data as { error?: string }).error || `Request failed (${response.status}).`);
  return data as T;
}

export type Role = "owner" | "manager" | "rep";
export interface Me { user: { id: string; name: string; email: string | null; role: Role }; company: { id: string; name: string }; settings: SettingsView }
export interface SettingsView {
  upload_policy: "all" | "leads" | "choose"; reps_see_scores: boolean; report_email: string | null;
  stages: { id: string; label: string; default_label: string }[];
  criteria: { id: Criterion; label: string; hint: string }[];
}
export interface Lead {
  id: string; project_id: string | null; project_name: string | null; name: string; phone: string | null; phone_masked: string; email: string | null;
  source: string; stage: string; lost_reason: string | null; assigned_to: string | null; rep_name: string | null; budget: string | null;
  configuration: string | null; purpose: string | null; notes: string | null; next_call_at: number | null; next_call_reason: string | null;
  attempts: number; last_call_at: number | null; buyer_potential: number | null; created_at: number; updated_at: number;
  form_name?: string | null;
  interest?: LeadInterest;
  reason?: "new" | "followup" | "retry"; priority?: number;
}
export interface Call {
  id: string; lead_id: string | null; lead_name: string | null; user_id: string; rep_name: string | null; project_name: string | null;
  direction: "in" | "out"; started_at: number; duration_sec: number; answered: number; status: string; error: string | null; learning: number;
  summary: string | null; score: number | null; analysis: CallAnalysis | null; phone: string | null; phone_masked: string; has_recording: boolean;
  rep_note: string | null; transcript?: { sec: number; speaker: string; text: string }[];
}
export type McubeStatus = "queued" | "downloading" | "transcribing" | "analysing" | "done" | "failed" | "no_recording";
export interface McubeCall {
  id: string; mcube_call_id: string;
  lead_id: string | null; lead_name: string | null; lead_stage: string | null; lead_project_name: string | null; lead_rep_name: string | null;
  lead_budget?: string | null; lead_configuration?: string | null; lead_purpose?: string | null; lead_buyer_potential?: number | null; lead_notes?: string | null;
  direction: "in" | "out"; dialstatus: string; agent_name: string | null; emp_phone: string | null; emp_phone_masked: string | null;
  did: string | null; group_name: string | null; customer_phone: string | null; customer_phone_masked: string; disconnected_by: string | null;
  started_at: number; answered_at: number | null; ended_at: number | null; duration_sec: number;
  ingest_source: "webhook" | "poll"; status: McubeStatus; error: string | null; learning: number;
  has_recording: boolean; has_recording_url: boolean; summary: string | null; score: number | null; analysis: CallAnalysis | null;
  transcript?: { sec: number; speaker: string; text: string }[];
  created_at: number; updated_at: number;
}
export interface McubeSyncState {
  api_configured: boolean; webhook_configured: boolean; forward_configured: boolean;
  last_poll_at: number | null; last_success_at: number | null; last_error: string | null; last_synced_count: number; last_webhook_at: number | null;
}
export interface McubeCallsResponse { items: McubeCall[]; sync: McubeSyncState }
export interface LeadChat { status: "queued" | "ready" | "failed"; message_count: number; last_message_at: number; updated_at: number; summary: string | null; analysis: CallAnalysis | null; error: string | null }
export interface LeadDetail { lead: Lead; chat: LeadChat | null; events: { id: string; kind: string; data: Record<string, unknown>; created_at: number; user_name: string | null }[]; calls: Call[] }
export interface Member { id: string; email: string | null; name: string; role: Role; active: number; phones: number; phone_last_seen: number | null; open_leads: number; created_at: number }
export interface Device { id: string; user_id: string; user_name: string; label: string | null; app_version: string | null; created_at: number; last_seen_at: number }
export interface Project { id: string; name: string; city: string | null; status: string; learning: number; active_playbook_id: string | null; leads: number; learning_items: number; learning_calls: number; playbook_version: number | null }
export interface Knowledge {
  project: { id: string; name: string; city: string | null; learning: number; active_playbook_id: string | null };
  sources: { id: string; kind: string; title: string; body: string; created_at: number }[];
  learning: { calls: number; counts: { kind: string; quality: string | null; n: number }[]; recent: { id: string; kind: string; text: string; answer: string | null; quality: string | null; call_id: string; created_at: number }[] };
  playbooks: { id: string; version: number; status: "draft" | "active" | "retired"; content: Playbook | null; created_at: number; activated_at: number | null }[];
  building: { status: string; error: string | null } | null;
}
export interface CallerActivity { id: string; name: string; role: Role; stats: RepDayStats }
export interface Charts {
  arrivals: { at: number; source: string; ad: string | null; stage: string; called: boolean; archived: boolean }[];
  calls: { day: number; made: number; connected: number }[];
  not_called: number; open: number; first_call_minutes: number | null;
}
export interface Dashboard { day: string; reps: CallerActivity[]; pipeline: { stage: string; n: number }[]; new_leads: number; unassigned: number; charts: Charts }
export interface Report { id: string; user_id: string; user_name: string; day: string; stats: RepDayStats; ai: { headline: string; good: string[]; bad: string[]; improve: string[] } | null; created_at: number }

export type SummaryPeriod = "day" | "week" | "month";
export interface WindowMetric { day: number; week: number; month: number }
export interface WindowRate { day: number | null; week: number | null; month: number | null }

export interface AgentRosterItem {
  agent_key: string;
  agent_name: string;
  emp_phone: string | null;
  sources: ("mcube" | "qcaller")[];
  completed: WindowMetric;
  attempts: WindowMetric;
  connect_rate: WindowRate;
  talk_sec: WindowMetric;
  avg_talk_sec: WindowMetric;
  sales_calls: number;
  hot_leads: number;
  visits: number;
  avg_potential: number | null;
  pending_actions: number;
  overdue_actions: number;
  last_call_at: number | null;
}

export interface AgentRecentCall {
  id: string;
  source: "mcube" | "qcaller";
  started_at: number;
  direction: "in" | "out";
  duration_sec: number;
  lead_id: string | null;
  client_name: string | null;
  phone: string;
  phone_masked: string;
  group_name: string | null;
  status: string;
  sales_call: boolean | null;
  buyer_potential: number | null;
  suggested_stage: string | null;
  summary: string | null;
  next_step: string | null;
  pending_actions: number;
}

export interface AgentCachedOverview {
  overview: AgentAiOverview;
  call_count: number;
  model: string | null;
  updated_at: number;
  stale: boolean;
  fallback?: boolean;
}

export interface AgentSelectedDetail {
  agent_key: string;
  agent_name: string;
  emp_phone: string | null;
  sources: ("mcube" | "qcaller")[];
  completed: WindowMetric;
  attempts: WindowMetric;
  connect_rate: WindowRate;
  talk_sec: WindowMetric;
  avg_talk_sec: WindowMetric;
  properties: {
    total_attempts: number;
    completed_calls: number;
    missed_calls: number;
    connect_rate: number | null;
    inbound_completed: number;
    outbound_completed: number;
    inbound_attempts: number;
    outbound_attempts: number;
    total_talk_sec: number;
    avg_talk_sec: number;
    longest_call_sec: number;
    median_talk_sec: number;
    duration_buckets: { short_under_30s: number; medium_30s_to_2m: number; deep_over_2m: number };
    analysed_calls: number;
    sales_calls: number;
    non_sales_calls: number;
    sales_yield_pct: number | null;
    avg_potential: number | null;
    hot_prospects: number;
    warm_prospects: number;
    low_prospects: number;
    avg_score: number | null;
    visits_planned_or_agreed: number;
    buying_intent: number;
    evaluating_intent: number;
    declined_intent: number;
    disconnected_by: { customer: number; executive: number; other: number };
    active_span: { first_call_at: number | null; last_call_at: number | null; peak_hour_label: string | null };
    stages: { stage: string; count: number }[];
    groups: { name: string; calls: number; completed: number; talk_sec: number }[];
    daily_trend: { day: string; label: string; completed: number; attempts: number; talk_sec: number }[];
    actions_summary: { pending: number; overdue: number; callbacks: number; materials: number; done: number };
  };
  general_summary: string;
  ai_overview: AgentCachedOverview | null;
  recent_calls: AgentRecentCall[];
}

export interface AgentSummaryResponse {
  period: SummaryPeriod;
  period_ref: string;
  team: {
    completed: WindowMetric;
    attempts: WindowMetric;
    pending_actions: number;
    hot_leads: number;
    visits: number;
  };
  agents: AgentRosterItem[];
  selected: AgentSelectedDetail | null;
}

export interface CallActionItem {
  id: string;
  call_source: "mcube" | "qcaller";
  call_id: string;
  lead_id: string | null;
  lead_name: string | null;
  lead_stage: string | null;
  agent_name: string;
  agent_key: string;
  agent_user_id: string | null;
  client_name: string | null;
  client_phone: string | null;
  client_phone_masked: string;
  kind: ActionKind;
  title: string;
  details: string | null;
  due_at: number | null;
  due_label: string | null;
  status: ActionStatus;
  source_quote: string | null;
  call_started_at: number | null;
  call_direction: string | null;
  call_duration_sec: number | null;
  created_at: number;
  updated_at: number;
}

export interface ActionsResponse {
  items: CallActionItem[];
  counts: {
    pending: number;
    done: number;
    dismissed: number;
    overdue: number;
    due_today: number;
    callbacks: number;
    materials: number;
    site_visits: number;
  };
  agents: { agent_key: string; agent_name: string; pending: number; callbacks: number; overdue: number }[];
  unscanned_calls: number;
}

export type SiteName = "Mohali" | "Rohtak" | "Bahadurgarh" | "Gurugram";
export interface SalesReportRow {
  day: string;
  dateDisplay: string;
  site: SiteName;
  salesperson: string;
  shortName: string;
  agentKey: string;
  callsOutgoing: number;
  callsIncoming: number;
  qualified: number;
  disqualified: number;
  inProgress: number;
  visits: number;
}
export interface SalesSheetResponse {
  day: string;
  tab_name: string;
  banner_title: string;
  site_configs: { site: SiteName; headerTitle: string; fillHex: string }[];
  rows: SalesReportRow[];
  totals: { callsOutgoing: number; callsIncoming: number; qualified: number; disqualified: number; inProgress: number; visits: number };
  whatsapp_text: string;
  data_source: "google_sheet" | "computed";
  b2b_synced: boolean;
  b2b_updated_at: number | null;
  last_run: {
    spreadsheet_id: string | null;
    sheet_tab: string | null;
    data_source: string;
    sheet_synced_at: number | null;
    sheet_error: string | null;
    whatsapp_sent_at: number | null;
    whatsapp_recipients: string | null;
    whatsapp_error: string | null;
    updated_at: number;
  } | null;
  config: {
    mcube_webhook: boolean;
    mcube_api: boolean;
    b2b_ingest: boolean;
    google_sheets: boolean;
    spreadsheet_id: string | null;
    whatsapp: boolean;
    whatsapp_recipients_count: number;
    whatsapp_template: string | null;
  };
}

// ---------- formatting ----------
const IST: Intl.DateTimeFormatOptions = { timeZone: "Asia/Kolkata" };
export const fmtTime = (ms: number) => new Date(ms).toLocaleTimeString("en-IN", { ...IST, hour: "numeric", minute: "2-digit" });
export const fmtDate = (ms: number) => new Date(ms).toLocaleDateString("en-IN", { ...IST, day: "numeric", month: "short" });
export const fmtDateTime = (ms: number) => `${fmtDate(ms)}, ${fmtTime(ms)}`;
export function fmtAgo(ms: number | null): string {
  if (!ms) return "Never";
  const min = Math.round((Date.now() - ms) / 60_000);
  if (min < 1) return "Just now";
  if (min < 60) return `${min} min ago`;
  if (min < 24 * 60) return `${Math.round(min / 60)} h ago`;
  return fmtDate(ms);
}
export const fmtDuration = (sec: number) => (sec < 60 ? `${sec}s` : `${Math.floor(sec / 60)}m ${String(sec % 60).padStart(2, "0")}s`);
export const fmtMinutes = (sec: number) => (sec < 3600 ? `${Math.round(sec / 60)} min` : `${(sec / 3600).toFixed(1)} h`);
export const todayIst = () => new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
/** <input type="datetime-local"> value (IST) <-> ms */
export const toLocalInput = (ms: number | null) => (ms ? new Date(ms + 330 * 60_000).toISOString().slice(0, 16) : "");
export const fromLocalInput = (value: string) => (value ? Date.parse(`${value}:00+05:30`) : null);
