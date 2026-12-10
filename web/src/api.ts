import type { CallAnalysis, Criterion, LeadInterest, Playbook, RepDayStats } from "../../shared/domain";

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
export interface LeadDetail { lead: Lead; events: { id: string; kind: string; data: Record<string, unknown>; created_at: number; user_name: string | null }[]; calls: Call[] }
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
export interface Dashboard { day: string; reps: CallerActivity[]; pipeline: { stage: string; n: number }[]; new_leads: number; unassigned: number }
export interface Report { id: string; user_id: string; user_name: string; day: string; stats: RepDayStats; ai: { headline: string; good: string[]; bad: string[]; improve: string[] } | null; created_at: number }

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
