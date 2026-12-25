// Pure rules shared by the Worker and the web app. No I/O here, so it is easy to test.

export type Role = "owner" | "manager" | "rep";
export type UploadPolicy = "all" | "leads" | "choose";
export type Criterion = "facts" | "discovery" | "objections" | "next_step";

export const STAGES = [
  { id: "new", label: "New" },
  { id: "contacted", label: "Contacted" },
  { id: "interested", label: "Interested" },
  { id: "visit_booked", label: "Site visit booked" },
  { id: "visit_done", label: "Site visit done" },
  { id: "negotiation", label: "Negotiation" },
  { id: "booked", label: "Booked" },
  { id: "lost", label: "Lost" },
] as const;
/** Starting stage names for a marketing agency; the owner can rename them in Settings. */
export const AGENCY_STAGE_LABELS: Record<string, string> = {
  visit_booked: "Meeting booked", visit_done: "Meeting done", negotiation: "Proposal sent", booked: "Won",
};
export type StageId = (typeof STAGES)[number]["id"];
export const STAGE_IDS: readonly StageId[] = STAGES.map((s) => s.id);
export const CLOSED_STAGES: readonly StageId[] = ["booked", "lost"];
export const isStage = (value: unknown): value is StageId => STAGE_IDS.includes(value as StageId);

export function stageLabel(id: string, custom: Record<string, string> = {}): string {
  return custom[id]?.trim() || STAGES.find((s) => s.id === id)?.label || id;
}

export const CRITERIA: { id: Criterion; label: string; hint: string }[] = [
  { id: "facts", label: "Project facts correct", hint: "Prices, payment plan, location and features match the playbook; no wrong promises." },
  { id: "discovery", label: "Needs discovered", hint: "Budget, configuration, timeline, own use or investment, financing." },
  { id: "objections", label: "Objections handled", hint: "Price, location, builder trust and possession worries answered well." },
  { id: "next_step", label: "Next step fixed", hint: "Site visit or a clear callback time agreed; polite, confident tone." },
];

/** Overall 0-100 from per-criterion 1-10 scores (missing criteria ignored). */
export function overallScore(scores: Partial<Record<Criterion, number>>): number | null {
  const values = CRITERIA.map((c) => scores[c.id]).filter((v): v is number => typeof v === "number" && v >= 0);
  if (!values.length) return null;
  return Math.round((values.reduce((a, b) => a + b, 0) / values.length) * 10);
}

// ---------- Phone numbers ----------

/** Indian-first normaliser: returns E.164 (+91XXXXXXXXXX or other +CC...) or null when it can't be a phone. */
export function normalizePhone(input: string | null | undefined): string | null {
  if (!input) return null;
  const raw = String(input).trim();
  let digits = raw.replace(/[^\d+]/g, "");
  if (digits.startsWith("00")) digits = "+" + digits.slice(2);
  if (digits.startsWith("+")) {
    const rest = digits.slice(1).replace(/\D/g, "");
    if (rest.startsWith("91")) return rest.length === 12 && /^[6-9]/.test(rest.slice(2)) ? "+" + rest : null;
    return rest.length >= 8 && rest.length <= 15 ? "+" + rest : null;
  }
  digits = digits.replace(/\D/g, "");
  if (digits.length === 11 && digits.startsWith("0")) digits = digits.slice(1);
  if (digits.length === 12 && digits.startsWith("91")) digits = digits.slice(2);
  return digits.length === 10 && /^[6-9]/.test(digits) ? "+91" + digits : null;
}

/** Short tag for a Meta lead form: "Invert | App Development" becomes "App Development". */
export function formTag(formName: string | null | undefined): string | null {
  const tag = formName?.split("|").map((part) => part.trim()).filter(Boolean).pop();
  return tag ? tag.slice(0, 40) : null;
}

/** What a rep sees instead of the number: 98XXXXX210. */
export function maskPhone(e164: string): string {
  const national = e164.startsWith("+91") ? e164.slice(3) : e164.replace(/^\+/, "");
  if (national.length <= 5) return "X".repeat(national.length);
  return national.slice(0, 2) + "X".repeat(national.length - 5) + national.slice(-3);
}

// ---------- Call upload policy ----------

/**
 * What the phone does after a call.
 * all: upload every call. leads: upload calls with CRM leads, keep the rest private.
 * choose (the default): calls with CRM leads upload automatically; the rep is asked about every other call.
 */
export function uploadDecision(policy: UploadPolicy, isCrmLead: boolean): "upload" | "ask" | "skip" {
  if (policy === "all") return "upload";
  if (policy === "leads") return isCrmLead ? "upload" : "skip";
  return isCrmLead ? "upload" : "ask";
}

// ---------- Time (IST) ----------

const IST_OFFSET_MS = 330 * 60_000;
export function istDay(ms: number): string {
  return new Date(ms + IST_OFFSET_MS).toISOString().slice(0, 10);
}
export function endOfIstDay(ms: number): number {
  const day = istDay(ms);
  return Date.parse(`${day}T23:59:59.999Z`) - IST_OFFSET_MS;
}
export function startOfIstDay(ms: number): number {
  return Date.parse(`${istDay(ms)}T00:00:00.000Z`) - IST_OFFSET_MS;
}

/** Middle value, or null for an empty list. */
export function median(values: number[]): number | null {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length >> 1;
  return sorted.length === 0 ? null : sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

// ---------- Today's calls ----------

export interface PriorityLead {
  stage: string;
  created_at: number;
  next_call_at: number | null;
  attempts: number;
  last_call_at: number | null;
  buyer_potential: number | null;
}

export type TodayReason = "new" | "followup" | "retry";
export const MAX_RETRIES = 6;

/** Minimum gap before retrying an unanswered lead: 2 h for the first three tries, then next day. */
export function retryGapMs(attempts: number): number {
  return attempts < 3 ? 2 * 3_600_000 : 20 * 3_600_000;
}

/** Reason saved with the follow-up set by itself after an unanswered call. */
export const NO_ANSWER_REASON = "No answer, try again";

/**
 * When to call again after an unanswered call, set by itself: 1 hour later for the first three tries, then 10 AM IST the
 * next morning, and no more after MAX_RETRIES. [attempts] counts this call.
 */
export function noAnswerFollowUp(attempts: number, endedAt: number): number | null {
  if (attempts >= MAX_RETRIES) return null;
  if (attempts <= 3) return endedAt + 3_600_000;
  const tenToday = startOfIstDay(endedAt) + 10 * 3_600_000;
  return tenToday + 86_400_000;
}

/** Why a lead belongs on today's list, or null. */
export function todayReason(lead: PriorityLead, now: number): TodayReason | null {
  if (CLOSED_STAGES.includes(lead.stage as StageId)) return null;
  const endToday = endOfIstDay(now);
  if (lead.next_call_at != null) {
    if (lead.next_call_at <= endToday) return "followup";
    return null; // scheduled for a later day
  }
  if (lead.last_call_at == null && lead.attempts === 0) return "new";
  if (lead.attempts > 0 && lead.attempts < MAX_RETRIES && lead.last_call_at != null) {
    return now - lead.last_call_at >= retryGapMs(lead.attempts) ? "retry" : null;
  }
  return null;
}

const STAGE_WEIGHT: Record<string, number> = {
  new: 0, contacted: 10, interested: 25, visit_booked: 35, visit_done: 40, negotiation: 45,
};

/** Higher = call first. Explainable on purpose: reason base + overdue + buyer potential + stage. */
export function priorityScore(lead: PriorityLead, now: number): number {
  const reason = todayReason(lead, now);
  if (!reason) return 0;
  let score = { new: 300, followup: 220, retry: 120 }[reason];
  if (reason === "new") {
    const ageMin = (now - lead.created_at) / 60_000;
    score += ageMin <= 30 ? 60 : Math.max(0, 40 - ageMin / 60); // first-response window
  }
  if (reason === "followup" && lead.next_call_at != null && lead.next_call_at < now) {
    score += Math.min(100, ((now - lead.next_call_at) / 3_600_000) * 5); // overdue hours
  }
  score += (lead.buyer_potential ?? 5) * 8;
  score += STAGE_WEIGHT[lead.stage] ?? 0;
  score -= lead.attempts * 10;
  return Math.round(score);
}

// ---------- CSV / Excel import ----------

/** RFC 4180-ish CSV parser (quotes, escaped quotes, CRLF). */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  const src = text.replace(/^﻿/, "");
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quoted) {
      if (ch === '"') {
        if (src[i + 1] === '"') { field += '"'; i++; } else quoted = false;
      } else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") { row.push(field); field = ""; }
    else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && src[i + 1] === "\n") i++;
      row.push(field); field = "";
      if (row.some((v) => v.trim() !== "")) rows.push(row);
      row = [];
    } else field += ch;
  }
  row.push(field);
  if (row.some((v) => v.trim() !== "")) rows.push(row);
  return rows;
}

export type ImportField = "name" | "phone" | "email" | "project" | "budget" | "configuration" | "source" | "notes" | "rep";
const FIELD_GUESSES: Record<ImportField, RegExp> = {
  name: /^(full\s*)?name|customer|client|lead\s*name/i,
  phone: /phone|mobile|contact\s*(no|number)?|cell|whatsapp|number/i,
  email: /e-?mail/i,
  project: /project|property|site/i,
  budget: /budget|price/i,
  configuration: /config|bhk|unit|type/i,
  source: /source|campaign|channel/i,
  notes: /note|remark|comment|message/i,
  rep: /rep|agent|assign|owner|executive/i,
};

/** Guess which column holds which field from the header row. */
export function guessColumns(headers: string[]): Partial<Record<ImportField, number>> {
  const map: Partial<Record<ImportField, number>> = {};
  (Object.keys(FIELD_GUESSES) as ImportField[]).forEach((field) => {
    const index = headers.findIndex((h, i) => FIELD_GUESSES[field].test(h) && !Object.values(map).includes(i));
    if (index >= 0) map[field] = index;
  });
  return map;
}

export interface ImportRow { name: string; phone: string; email?: string; project?: string; budget?: string; configuration?: string; source?: string; notes?: string; rep?: string }
export interface ImportCheck { row: number; ok: boolean; reason?: string; value?: ImportRow }

/** Validate rows against a column map; duplicates inside the file are rejected after the first. */
export function checkImport(rows: string[][], map: Partial<Record<ImportField, number>>): ImportCheck[] {
  const seen = new Set<string>();
  return rows.map((cells, row) => {
    const get = (f: ImportField) => (map[f] == null ? "" : (cells[map[f]!] ?? "").trim());
    const phone = normalizePhone(get("phone"));
    if (!phone) return { row, ok: false, reason: "No valid phone number" };
    if (seen.has(phone)) return { row, ok: false, reason: "Duplicate in this file" };
    seen.add(phone);
    const value: ImportRow = { name: get("name") || "Unknown", phone };
    (["email", "project", "budget", "configuration", "source", "notes", "rep"] as const).forEach((f) => {
      const v = get(f);
      if (v) value[f] = v;
    });
    return { row, ok: true, value };
  });
}

// ---------- AI shapes ----------

export interface Playbook {
  overview: string;
  facts: { topic: string; fact: string; source?: string }[];
  pricing: { item: string; detail: string; asOf?: string }[];
  pitch: string[];                                  // recommended call flow
  faqs: { q: string; a: string }[];
  objections: { objection: string; answer: string }[];
  dont_say: string[];                               // wrong claims seen in calls / risky promises
  rubric: Record<Criterion, string>;                // what "good" means for this project
}

export const PURCHASE_INTEREST = {
  evaluating: "Evaluating property",
  buying: "Interested in buying",
  declined: "Purchase declined",
} as const;

export const VISIT_INTEREST = {
  requested: "Site visit requested",
  planned: "Site visit planned",
  agreed: "Site visit agreed",
  cancelled: "Site visit cancelled",
} as const;

export interface InterestSignal<Bucket extends string> {
  bucket: Bucket;
  reason: string;
}

export interface CallInterest {
  purchase?: InterestSignal<keyof typeof PURCHASE_INTEREST>;
  visit?: InterestSignal<keyof typeof VISIT_INTEREST>;
}

export interface LeadInterest {
  purchase?: NonNullable<CallInterest["purchase"]> & { call_at?: number; recorded_at?: number };
  visit?: NonNullable<CallInterest["visit"]> & { call_at?: number; recorded_at?: number };
}

export const ACTION_KINDS = [
  { id: "callback", label: "Scheduled callback" },
  { id: "send_brochure", label: "Brochure" },
  { id: "send_location", label: "Location / roadmap" },
  { id: "send_photos", label: "Photos / media" },
  { id: "send_pricing", label: "Pricing / quote" },
  { id: "site_visit", label: "Site visit" },
  { id: "follow_up", label: "Follow-up" },
  { id: "other", label: "Task" },
] as const;
export type ActionKind = (typeof ACTION_KINDS)[number]["id"];
export const ACTION_KIND_IDS: readonly ActionKind[] = ACTION_KINDS.map((k) => k.id);
export const isActionKind = (value: unknown): value is ActionKind => ACTION_KIND_IDS.includes(value as ActionKind);

export type ActionStatus = "pending" | "done" | "dismissed";

export interface CallActionDraft {
  kind: ActionKind;
  title: string;
  details?: string;
  due_at?: string;                                  // ISO 8601 timestamp with +05:30 when resolved
  due_label?: string;                               // e.g. "In 20 min", "Sun 13 Dec, 10:00 am", "Send ASAP"
  client_name?: string;
  quote?: string;
}

export interface AgentAiOverview {
  headline: string;
  summary: string;
  strengths: string[];
  gaps: string[];
  coaching: string[];
  themes: string[];
  hot_prospects?: string[];
  generated_by?: "ai" | "heuristic";
}

export interface CallAnalysis {
  summary: string;
  key_points?: string[];                            // concrete prices, sizes, locations, questions, objections and dates mentioned
  sales_call?: boolean;                             // false for colleagues, vendors, personal calls: not scored or learnt from
  needs: { budget?: string; configuration?: string; timeline?: string; purpose?: string; financing?: string };
  buyer_potential: number;                          // 1-10
  suggested_stage?: StageId;
  interest?: CallInterest;
  next_call_at?: string;                            // ISO time suggested from the conversation
  next_step?: string;
  actions?: CallActionDraft[];                      // concrete post-call reminders split into discrete items
  scores?: Partial<Record<Criterion, number>>;      // only when the project is out of learning mode
  evidence?: Partial<Record<Criterion, string>>;    // short quotes from the transcript
  wrong_facts?: { said: string; correct: string }[];
  tips?: string[];
}

export interface RepDayStats {
  calls: number;
  incoming: number;
  outgoing: number;
  connected: number;
  talk_sec: number;
  new_contacted: number;
  visits_booked: number;
  avg_score: number | null;
  criteria: Partial<Record<Criterion, number>>;
}

export function parseIstDay(day: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
  const time = Date.parse(`${day}T00:00:00+05:30`);
  return Number.isFinite(time) && istDay(time) === day ? time : null;
}

/** The phone's key for a number: SHA-256 hex of the E.164 number (EnterpriseRules.numberKey in QCaller). */
export async function numberKey(e164: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(e164));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
