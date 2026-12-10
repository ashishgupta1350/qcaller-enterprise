// Extracts concrete, discrete follow-up actions from sales calls (brochure, location/roadmap,
// photos, pricing, callbacks, site visits) and persists them to `call_actions`.
import {
  isActionKind,
  istDay,
  startOfIstDay,
  type ActionKind,
  type CallActionDraft,
  type CallAnalysis,
} from "../../../shared/domain";
import type { Env } from "../env";
import { newId } from "../http";
import { generateJson, MODELS } from "./gemini";
import type { Line } from "./pipeline";

const IST_OFFSET_MS = 330 * 60_000;
const DAY_MS = 86_400_000;

export const ACTIONS_PROMPT = `- actions: array of EVERY concrete follow-up action the sales rep owes or agreed to do after this call (0 to 8 items).
  CRITICAL: Split compound requests or commitments into SEPARATE items. For example, if a buyer asks for a brochure AND the current site location AND the rep agrees to call back in 20 minutes to confirm, return THREE separate objects in actions:
  1) {"kind":"send_brochure","title":"Send project brochure on WhatsApp","details":"Share brochure for the discussed project","due_label":"Send ASAP","client_name":"...","quote":"..."}
  2) {"kind":"send_location","title":"Share site location / roadmap","details":"Send Google Maps pin and directions to the site","due_label":"Send ASAP","client_name":"...","quote":"..."}
  3) {"kind":"callback","title":"Call back in 20 min to confirm","details":"Confirm receipt of brochure/location and next step","due_at":"<ISO+05:30>","due_label":"In 20 minutes","client_name":"...","quote":"..."}
  Valid kinds: "callback" (scheduled call back), "send_brochure" (brochure/PDF/project details on WhatsApp or SMS), "send_location" (site location pin, office address, roadmap/route map), "send_photos" (site photos, floor plan, layout, video), "send_pricing" (price list, rate sheet, payment plan, quotation), "site_visit" (confirm/coordinate/host a site visit), "follow_up" (general follow-up or checking availability), "other".
  For each item include: kind, title (max 100 chars), details (specific project/size/channel/context), due_at (ISO 8601 with +05:30 resolved relative to Original call time whenever a time, day or offset like "in 20 minutes", "today evening", "tomorrow", "Sunday 10 am" is mentioned, or omit if unspecified), due_label (short schedule label like "In 20 min", "Today evening", "Sun 13 Dec, 10:00 am", "Next week", "Send ASAP"), client_name (customer's actual spoken name in English letters if mentioned, e.g. "Harpreet"; omit if unknown), quote (brief verbatim excerpt from the transcript).
  Return [] when sales_call is false (wrong number, voicemail, vendor pitch, no conversation) or when the buyer clearly declined with no follow-up requested.`;

const ACTION_SYSTEM = `You are QCaller Enterprise's sales follow-up extractor for an Indian real-estate developer.
Transcripts are in Hindi, English or Hinglish (English words may appear phonetically in Devanagari). Write every extracted action in clear, simple English.
Be thorough and never merge multiple deliverables (such as brochure + location + callback) into a single action — always split them into separate items.
Never invent commitments that were not requested or agreed in the call.`;

export function normalizeAgentKey(name: string | null | undefined): string {
  const cleaned = String(name || "").trim().toLowerCase().replace(/\s+/g, " ");
  return cleaned || "unassigned";
}

function coerceActionKind(raw: unknown, title = "", details = ""): ActionKind {
  const s = String(raw || "").trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (isActionKind(s)) return s;
  const hay = `${s} ${title} ${details}`.toLowerCase();
  if (/brochure|pdf|catalogue|catalog|project detail|details? on whatsapp|whatsapp detail|details? via whatsapp/.test(hay)) return "send_brochure";
  if (/location|roadmap|road map|route|map pin|google map|address|directions|office location/.test(hay)) return "send_location";
  if (/photo|image|pic|picture|video|layout|floor ?plan|walkthrough/.test(hay)) return "send_photos";
  if (/price|pricing|rate sheet|quotation|quote|cost sheet|payment plan/.test(hay)) return "send_pricing";
  if (/site visit|visit the site|site-visit|schedule.*visit|planned.*visit|office visit/.test(hay)) return "site_visit";
  if (/call ?back|callback|call.*back|ring back|call again|call later|arrange a call|call.*in \d+/.test(hay)) return "callback";
  if (/follow ?up|check in|check interest|revert/.test(hay)) return "follow_up";
  return "other";
}

const WEEKDAYS: Record<string, number> = {
  sunday: 0, sun: 0,
  monday: 1, mon: 1,
  tuesday: 2, tue: 2, tues: 2,
  wednesday: 3, wed: 3,
  thursday: 4, thu: 4, thur: 4, thurs: 4,
  friday: 5, fri: 5,
  saturday: 6, sat: 6,
};

function istDayAtHour(dayStartMs: number, hour: number, minute = 0): number {
  return dayStartMs + (hour * 60 + minute) * 60_000;
}

/** Parses an explicit ISO `due_at` or resolves natural schedule labels relative to `startedAt` in IST. */
export function parseActionDueMs(dueAt: string | undefined, dueLabel: string | undefined, startedAt: number): number | null {
  const label = (dueLabel || "").trim().toLowerCase();
  const timeMatch = label.match(/\b(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b/);
  const parsedHour = timeMatch
    ? ((Number(timeMatch[1]) % 12) + (timeMatch[3] === "pm" ? 12 : 0))
    : null;
  const parsedMin = timeMatch && timeMatch[2] ? Number(timeMatch[2]) : 0;

  // If due_label contains an explicit YYYY-MM-DD date (e.g. "Sunday (2026-12-13) 10:00 AM"), prefer that exact calendar day.
  const explicitDay = label.match(/\b(20\d{2}-\d{2}-\d{2})\b/);
  if (explicitDay) {
    const h = String(parsedHour ?? 10).padStart(2, "0");
    const m = String(parsedMin).padStart(2, "0");
    const ms = Date.parse(`${explicitDay[1]}T${h}:${m}:00+05:30`);
    if (Number.isFinite(ms)) return ms;
  }

  if (dueAt) {
    const cleaned = dueAt.trim();
    const hasZone = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(cleaned);
    const ms = Date.parse(hasZone ? cleaned : `${cleaned.replace(" ", "T")}+05:30`);
    if (Number.isFinite(ms) && ms > startedAt - DAY_MS && ms < startedAt + 365 * DAY_MS) {
      return ms;
    }
  }
  if (!label) return null;

  // "in 20 min", "within 30 minutes", "after 15 mins", "in 2 hours"
  const relMin = label.match(/(?:in|within|after)\s+(\d{1,3})\s*(?:min|mins|minute|minutes)\b/);
  if (relMin) return startedAt + Number(relMin[1]) * 60_000;
  const relHr = label.match(/(?:in|within|after)\s+(\d{1,2})\s*(?:h|hr|hrs|hour|hours)\b/);
  if (relHr) return startedAt + Number(relHr[1]) * 3_600_000;
  if (/half an hour|30 min/.test(label)) return startedAt + 30 * 60_000;
  if (/asap|immediately|right now|send now|now\b/.test(label)) return startedAt + 15 * 60_000;

  const baseDayStart = startOfIstDay(startedAt);

  if (/\btomorrow\b/.test(label)) {
    return istDayAtHour(baseDayStart + DAY_MS, parsedHour ?? 11, parsedMin);
  }
  if (/\btoday\b|later today|this evening/.test(label)) {
    if (parsedHour != null) return istDayAtHour(baseDayStart, parsedHour, parsedMin);
    if (/evening/.test(label)) return Math.max(startedAt + 60 * 60_000, istDayAtHour(baseDayStart, 17, 30));
    return startedAt + 2 * 3_600_000;
  }
  if (/next week|early next week/.test(label)) {
    const istNow = new Date(startedAt + IST_OFFSET_MS);
    const dow = istNow.getUTCDay();
    const daysToMon = ((8 - dow) % 7) || 7;
    return istDayAtHour(baseDayStart + daysToMon * DAY_MS, parsedHour ?? 11, parsedMin);
  }
  for (const [word, targetDow] of Object.entries(WEEKDAYS)) {
    if (new RegExp(`\\b${word}\\b`).test(label)) {
      const istNow = new Date(startedAt + IST_OFFSET_MS);
      const currentDow = istNow.getUTCDay();
      let delta = (targetDow - currentDow + 7) % 7;
      if (delta === 0) delta = 7;
      return istDayAtHour(baseDayStart + delta * DAY_MS, parsedHour ?? 10, parsedMin);
    }
  }
  if (parsedHour != null) {
    const candidate = istDayAtHour(baseDayStart, parsedHour, parsedMin);
    return candidate > startedAt ? candidate : candidate + DAY_MS;
  }
  return null;
}

function cleanText(value: unknown, max: number): string | undefined {
  const s = typeof value === "string" ? value.trim().replace(/\s+/g, " ") : "";
  return s ? s.slice(0, max) : undefined;
}

const PLACEHOLDER_CLIENT_RE = /^(not specified|unspecified|unknown|none|n\/a|na|null|customer|client|buyer|caller|prospect|lead|mcube caller|-)$/i;

export function sanitizeClientName(value: unknown): string | undefined {
  const s = cleanText(value, 80);
  if (!s || PLACEHOLDER_CLIENT_RE.test(s)) return undefined;
  return s;
}

function formatDueLabelFallback(kind: ActionKind, dueMs: number | null, startedAt: number): string {
  if (dueMs != null) {
    const diffMin = Math.round((dueMs - startedAt) / 60_000);
    if (diffMin > 0 && diffMin <= 90) return `In ${diffMin} min`;
    const dueDay = istDay(dueMs);
    const callDay = istDay(startedAt);
    const time = new Date(dueMs).toLocaleTimeString("en-IN", { timeZone: "Asia/Kolkata", hour: "numeric", minute: "2-digit" });
    if (dueDay === callDay) return `Today, ${time}`;
    const date = new Date(dueMs).toLocaleDateString("en-IN", { timeZone: "Asia/Kolkata", weekday: "short", day: "numeric", month: "short" });
    return `${date}, ${time}`;
  }
  if (kind === "send_brochure" || kind === "send_location" || kind === "send_photos" || kind === "send_pricing") {
    return "Send ASAP";
  }
  return "Follow up";
}

/** Validates and normalizes AI-produced actions, deduplicating by kind + title. */
export function parseCallActions(raw: unknown, startedAt: number): CallActionDraft[] {
  if (!Array.isArray(raw)) return [];
  const out: CallActionDraft[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const obj = entry as Record<string, unknown>;
    const title = cleanText(obj.title, 140);
    if (!title) continue;
    if (/^(none|no action|no further action|n\/a|nothing)$/i.test(title)) continue;
    const details = cleanText(obj.details, 400);
    const kind = coerceActionKind(obj.kind, title, details || "");
    const dedupeKey = `${kind}:${title.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim()}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    const rawDueAt = cleanText(obj.due_at, 64);
    const rawDueLabel = cleanText(obj.due_label, 80);
    const dueMs = parseActionDueMs(rawDueAt, rawDueLabel, startedAt);
    const due_at = dueMs != null ? new Date(dueMs).toISOString() : undefined;
    const due_label = rawDueLabel || formatDueLabelFallback(kind, dueMs, startedAt);

    out.push({
      kind,
      title,
      details,
      due_at,
      due_label,
      client_name: sanitizeClientName(obj.client_name),
      quote: cleanText(obj.quote, 220),
    });
    if (out.length >= 8) break;
  }
  return out;
}

const NO_ACTION_RE = /^(none|no further action|no action|close lead|wrong number|n\/a|not applicable|no follow[- ]?up)/i;

function guessClientName(summary?: string | null, leadName?: string | null): string | undefined {
  if (leadName && !/^unknown$|^mcube caller$/i.test(leadName.trim())) return leadName.trim();
  const text = summary || "";
  const m = text.match(/\b(?:[Cc]ustomer|[Bb]uyer|[Cc]lient|[Cc]aller)\s+([A-Z][a-z]{2,20}(?:\s+[A-Z][a-z]{2,20})?)/);
  if (m && !/^(Called|Inquired|Asked|Said|Explained|Requested|Mentioned|Confirmed|Declined|Rejected|Looking|From|For|Who|Is|Was)$/i.test(m[1])) {
    return m[1];
  }
  return undefined;
}

function findMatchingQuote(transcript: Line[], pattern: RegExp): string | undefined {
  const hit = transcript.find((l) => pattern.test(l.text));
  return hit ? `${hit.speaker}: ${hit.text}`.slice(0, 200) : undefined;
}

/** Deterministic fallback extractor when Gemini is unavailable or rate-limited. Splits compound tasks cleanly. */
export function fallbackExtractActions(input: {
  startedAt: number;
  summary?: string | null;
  analysis?: CallAnalysis | null;
  transcript?: Line[];
  leadName?: string | null;
}): CallActionDraft[] {
  const { startedAt, summary, analysis, transcript = [], leadName } = input;
  if (analysis?.sales_call === false) return [];
  if (analysis?.interest?.purchase?.bucket === "declined") return [];
  const nextStep = (analysis?.next_step || "").trim();
  if (nextStep && NO_ACTION_RE.test(nextStep)) return [];

  const transcriptText = transcript.map((l) => l.text).join(" ");
  const keyText = (analysis?.key_points || []).join(" ");
  const combined = `${nextStep}\n${summary || ""}\n${keyText}\n${transcriptText}`;
  const clientName = guessClientName(summary, leadName);
  const drafts: CallActionDraft[] = [];

  const push = (kind: ActionKind, title: string, details: string | undefined, dueLabel: string | undefined, dueIso: string | undefined, quote?: string) => {
    const dueMs = parseActionDueMs(dueIso, dueLabel, startedAt);
    drafts.push({
      kind,
      title: title.slice(0, 140),
      details: details?.slice(0, 400),
      due_at: dueMs != null ? new Date(dueMs).toISOString() : undefined,
      due_label: dueLabel || formatDueLabelFallback(kind, dueMs, startedAt),
      client_name: clientName,
      quote,
    });
  };

  // 1. Brochure / WhatsApp project details
  if (/\bbrochure\b|\bpdf\b|\bproject details?\b|\bdetails? (?:via|on) whatsapp|\bwhatsapp.*detail|\bbhej\b.*(?:detail|brochure|pdf)|ब्रोशर|डिटेल/i.test(combined)) {
    const via = /whatsapp/i.test(combined) ? " on WhatsApp" : "";
    push(
      "send_brochure",
      `Send project brochure & details${via}`,
      nextStep || summary || undefined,
      "Send ASAP",
      undefined,
      findMatchingQuote(transcript, /brochure|pdf|whatsapp|detail|ब्रोशर|डिटेल|व्हाट्सऐप/i),
    );
  }

  // 2. Site / office location / roadmap
  if (/\b(?:site|office|project)\s+location\b|\blocation\s+(?:pin|details?|bhej|send|share)|\broadmap\b|\broad\s*map\b|\bgoogle\s*map|\broute\s*map\b|लोकेशन|रोडमैप/i.test(combined)) {
    const isOffice = /\boffice location\b/i.test(combined);
    push(
      "send_location",
      isOffice ? "Share office location details" : "Share site location / roadmap",
      nextStep || summary || undefined,
      "Send ASAP",
      undefined,
      findMatchingQuote(transcript, /location|map|roadmap|address|लोकेशन|नक्शा|पता/i),
    );
  }

  // 3. Photos / layout / video
  if (/\bphotos?\b|\bpictures?\b|\bimages?\b|\bvideo\b|\bfloor ?plan\b|\blayout\b|फोटो|वीडियो|लेआउट/i.test(combined)) {
    push(
      "send_photos",
      "Share site photos / layout",
      nextStep || undefined,
      "Send ASAP",
      undefined,
      findMatchingQuote(transcript, /photo|pic|video|layout|plan|फोटो|वीडियो/i),
    );
  }

  // 4. Pricing / payment plan / cost sheet
  if (/\b(?:send|share)\b.{0,25}\b(?:price|pricing|rate|quote|quotation|cost sheet|payment plan)\b|रेट\s*लिस्ट|प्राइस\s*लिस्ट/i.test(combined)) {
    push(
      "send_pricing",
      "Share pricing & payment plan",
      nextStep || undefined,
      "Send ASAP",
      undefined,
      findMatchingQuote(transcript, /price|rate|payment|quote|रेट|प्राइस/i),
    );
  }

  // 5. Scheduled callback (check explicit relative time or callback phrasing)
  const relCb = combined.match(/(?:call\s*back|callback|call\s+(?:him|her|them|the customer|me|you)\s+back|confirm).{0,35}?\b(?:in|within|after)\s+(\d{1,3})\s*(min|mins|minute|minutes|hour|hours|hr|hrs)\b/i)
    || combined.match(/\b(?:in|within|after)\s+(\d{1,3})\s*(min|mins|minute|minutes|hour|hours|hr|hrs)\b.{0,35}?(?:call\s*back|callback|confirm)/i);
  const hasCallback = !!relCb || /\bcall\s*back\b|\bcallback\b|\bcall the customer\b|\barrange a callback\b|\bcall.*later today\b/i.test(nextStep || combined);
  if (hasCallback) {
    const relLabel = relCb ? `In ${relCb[1]} ${relCb[2].toLowerCase().startsWith("h") ? "hr" : "min"}` : undefined;
    const dueLabel = relLabel || extractSchedulePhrase(nextStep) || extractSchedulePhrase(combined) || "Today";
    push(
      "callback",
      relLabel ? `Call back (${relLabel.toLowerCase()})` : (nextStep && /call/i.test(nextStep) ? nextStep : "Scheduled callback with customer"),
      nextStep || summary || undefined,
      dueLabel,
      analysis?.next_call_at,
      findMatchingQuote(transcript, /call|मिनट|बाद|शाम|कल|रविवार|शनिवार|sunday|saturday|tomorrow|court/i),
    );
  }

  // 6. Site visit
  const visitBucket = analysis?.interest?.visit?.bucket;
  const hasVisit = (visitBucket && visitBucket !== "cancelled") || /\bsite visit\b|\bvisit the site\b/i.test(nextStep);
  if (hasVisit) {
    const dueLabel = extractSchedulePhrase(nextStep) || extractSchedulePhrase(analysis?.interest?.visit?.reason || "") || "Upcoming";
    push(
      "site_visit",
      nextStep && /visit/i.test(nextStep) ? nextStep : "Coordinate site visit",
      analysis?.interest?.visit?.reason || nextStep || undefined,
      dueLabel,
      analysis?.next_call_at,
      findMatchingQuote(transcript, /visit|विजिट|आऊंगा|आएंगे|sunday|saturday|रविवार|शनिवार|tomorrow|कल/i),
    );
  }

  // 7. Generic follow-up fallback when nothing specific matched yet
  if (drafts.length === 0 && nextStep && !NO_ACTION_RE.test(nextStep)) {
    const dueLabel = extractSchedulePhrase(nextStep) || "Follow up";
    push(
      "follow_up",
      nextStep,
      summary || undefined,
      dueLabel,
      analysis?.next_call_at,
    );
  }

  return parseCallActions(drafts, startedAt);
}

function extractSchedulePhrase(text: string): string | undefined {
  if (!text) return undefined;
  const patterns = [
    /\b(?:in|within|after)\s+\d{1,3}\s*(?:minutes?|mins?|hours?|hrs?)\b/i,
    /\b(?:this\s+)?(?:sunday|monday|tuesday|wednesday|thursday|friday|saturday)(?:\s*\([^)]+\))?(?:\s+(?:at|between)\s+\d{1,2}(?::\d{2})?\s*(?:am|pm)(?:\s*(?:and|to|-)\s*\d{1,2}(?::\d{2})?\s*(?:am|pm))?)?/i,
    /\btomorrow(?:\s+(?:morning|afternoon|evening|at\s+\d{1,2}(?::\d{2})?\s*(?:am|pm)))?/i,
    /\blater today\b|\btoday evening\b|\btoday\s+at\s+\d{1,2}(?::\d{2})?\s*(?:am|pm)/i,
    /\bearly next week\b|\bnext week\b/i,
  ];
  for (const p of patterns) {
    const m = text.match(p);
    if (m) return m[0].trim();
  }
  return undefined;
}

/** Runs Gemini to extract multi-item actions from an already-transcribed call, with deterministic fallback. */
export async function extractActionsFromStoredCall(
  env: Env,
  input: {
    startedAt: number;
    direction: "in" | "out";
    durationSec: number;
    agentName?: string | null;
    leadName?: string | null;
    summary?: string | null;
    analysis?: CallAnalysis | null;
    transcript: Line[];
  },
): Promise<{ actions: CallActionDraft[]; source: "ai" | "fallback" }> {
  if (input.analysis?.sales_call === false) return { actions: [], source: "fallback" };
  if (input.analysis?.actions && input.analysis.actions.length > 0) {
    return { actions: parseCallActions(input.analysis.actions, input.startedAt), source: "ai" };
  }

  const transcriptText = input.transcript.length
    ? input.transcript.map((l) => `${l.speaker || "?"}: ${l.text}`).join("\n").slice(0, 12_000)
    : "";

  if (env.GEMINI_API_KEY && (transcriptText || input.summary)) {
    try {
      const prompt = [
        `Original call time (IST): ${new Date(input.startedAt + IST_OFFSET_MS).toISOString().slice(0, 16).replace("T", " ")}. Resolve "in 20 minutes", "today", "tomorrow", and weekdays relative to this timestamp.`,
        `Call: ${input.direction === "out" ? "outbound" : "inbound"}, ${Math.round(input.durationSec / 60)} min${input.agentName ? `, agent: ${input.agentName}` : ""}${input.leadName ? `, lead: ${input.leadName}` : ""}.`,
        input.summary ? `Call summary: ${input.summary}` : "",
        input.analysis?.next_step ? `Previously noted next step: ${input.analysis.next_step}` : "",
        transcriptText ? `TRANSCRIPT:\n${transcriptText}` : "",
        `Return one JSON object with key "actions":\n${ACTIONS_PROMPT}`,
      ].filter(Boolean).join("\n\n");

      const reply = await generateJson<{ actions?: unknown }>(
        env,
        env.ANALYSIS_MODEL ? [env.ANALYSIS_MODEL] : MODELS.analysis,
        ACTION_SYSTEM,
        prompt,
        60_000,
      );
      const parsed = parseCallActions(reply.actions, input.startedAt);
      return { actions: parsed, source: "ai" };
    } catch (error) {
      console.warn("action extraction AI fallback", (error as Error).message);
    }
  }

  return {
    actions: fallbackExtractActions({
      startedAt: input.startedAt,
      summary: input.summary,
      analysis: input.analysis,
      transcript: input.transcript,
      leadName: input.leadName,
    }),
    source: "fallback",
  };
}

export interface SaveCallActionsInput {
  companyId: string;
  callSource: "mcube" | "qcaller";
  callId: string;
  leadId: string | null;
  agentName: string;
  agentUserId?: string | null;
  leadName?: string | null;
  clientPhone: string | null;
  clientPhoneRaw: string;
  startedAt: number;
  actions: CallActionDraft[];
  now?: number;
}

/** Replaces pending actions for a call and inserts the newly extracted discrete reminders. */
export async function saveCallActions(env: Env, input: SaveCallActionsInput): Promise<number> {
  const now = input.now ?? Date.now();
  const agentName = (input.agentName || "Unassigned").trim() || "Unassigned";

  let agentUserId = input.agentUserId ?? null;
  if (!agentUserId && agentName !== "Unassigned") {
    const matchedUser = await env.DB.prepare(
      "SELECT id FROM users WHERE company_id = ? AND LOWER(TRIM(name)) = LOWER(TRIM(?)) LIMIT 1",
    ).bind(input.companyId, agentName).first<{ id: string }>();
    agentUserId = matchedUser?.id ?? null;
  }

  const statements: D1PreparedStatement[] = [
    env.DB.prepare(
      "DELETE FROM call_actions WHERE company_id = ? AND call_source = ? AND call_id = ? AND status = 'pending'",
    ).bind(input.companyId, input.callSource, input.callId),
  ];

  const normalized = parseCallActions(input.actions, input.startedAt);
  for (const a of normalized) {
    const dueMs = parseActionDueMs(a.due_at, a.due_label, input.startedAt);
    const clientName = a.client_name || input.leadName || null;
    statements.push(
      env.DB.prepare(
        `INSERT INTO call_actions (
           id, company_id, call_source, call_id, lead_id, agent_name, agent_user_id,
           client_name, client_phone, client_phone_raw, kind, title, details,
           due_at, due_label, status, source_quote, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`,
      ).bind(
        newId("act"),
        input.companyId,
        input.callSource,
        input.callId,
        input.leadId,
        agentName,
        agentUserId,
        clientName,
        input.clientPhone,
        input.clientPhoneRaw || input.clientPhone || "Unknown",
        a.kind,
        a.title,
        a.details || null,
        dueMs,
        a.due_label || null,
        a.quote || null,
        now,
        now,
      ),
    );
  }

  await env.DB.batch(statements);
  return normalized.length;
}
