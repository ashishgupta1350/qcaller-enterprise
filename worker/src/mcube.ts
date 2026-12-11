import { normalizePhone } from "../../shared/domain";
import { deleteFile, transcribe, uploadAudio } from "./ai/gemini";
import { saveCallActions } from "./ai/actions";
import { analyzeTranscript, loadCallContext } from "./ai/pipeline";
import { userForEmail } from "./auth";
import type { Env } from "./env";
import { HttpError, newId, sha256, str } from "./http";
import { enqueue } from "./jobs";
import { getRecording, MAX_RECORDING_BYTES, putRecordingBytes } from "./recordings";

export const DEFAULT_MCUBE_LIST_URL = "https://config.mcube.com/Restmcube-api/clicktoconnect-list";

export class McubeError extends Error {
  constructor(message: string, public retryable: boolean) {
    super(message);
  }
}

export interface NormalizedMcubeCall {
  mcubeCallId: string;
  direction: "in" | "out";
  dialstatus: string;
  agentName: string | null;
  empPhone: string | null;
  did: string | null;
  groupName: string | null;
  customerPhone: string | null;
  customerPhoneRaw: string;
  disconnectedBy: string | null;
  startedAt: number;
  answeredAt: number | null;
  endedAt: number | null;
  durationSec: number;
  recordingUrl: string | null;
  rawPayload: string;
}

const CANONICAL_AUDIO_MIME: Record<string, { mime: string; ext: string }> = {
  "audio/wav": { mime: "audio/wav", ext: "wav" },
  "audio/x-wav": { mime: "audio/wav", ext: "wav" },
  "audio/wave": { mime: "audio/wav", ext: "wav" },
  "audio/vnd.wave": { mime: "audio/wav", ext: "wav" },
  "audio/mpeg": { mime: "audio/mpeg", ext: "mp3" },
  "audio/mp3": { mime: "audio/mpeg", ext: "mp3" },
  "audio/ogg": { mime: "audio/ogg", ext: "ogg" },
  "audio/opus": { mime: "audio/opus", ext: "opus" },
  "audio/mp4": { mime: "audio/mp4", ext: "m4a" },
  "audio/m4a": { mime: "audio/mp4", ext: "m4a" },
  "audio/aac": { mime: "audio/aac", ext: "aac" },
  "audio/webm": { mime: "audio/webm", ext: "webm" },
  "audio/flac": { mime: "audio/flac", ext: "flac" },
};

const EXT_TO_MIME: Record<string, string> = {
  wav: "audio/wav",
  mp3: "audio/mpeg",
  ogg: "audio/ogg",
  opus: "audio/opus",
  m4a: "audio/mp4",
  aac: "audio/aac",
  webm: "audio/webm",
  flac: "audio/flac",
};

function field(raw: Record<string, unknown>, ...names: string[]): unknown {
  for (const name of names) {
    if (Object.hasOwn(raw, name) && raw[name] !== undefined && raw[name] !== null) return raw[name];
  }
  const lower = new Map<string, unknown>();
  for (const [k, v] of Object.entries(raw)) lower.set(k.toLowerCase(), v);
  for (const name of names) {
    const val = lower.get(name.toLowerCase());
    if (val !== undefined && val !== null) return val;
  }
  return undefined;
}

function cleanStr(value: unknown, max = 500): string | null {
  const s = str(value, max);
  if (!s) return null;
  const low = s.toLowerCase();
  if (low === "null" || low === "undefined" || low === "none" || low === "-" || low === "n/a") return null;
  return s;
}

/** Parses MCube timestamps (which are typically IST without offset, e.g. "2026-12-10 14:30:15") into Unix ms. */
export function parseMcubeTimestamp(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return value < 10_000_000_000 ? Math.round(value * 1000) : Math.round(value);
  }
  const s = cleanStr(value, 64);
  if (!s || /^0{4}-0{2}-0{2}/.test(s)) return null;
  if (/^\d{10,13}$/.test(s)) {
    const n = Number(s);
    return s.length <= 10 ? n * 1000 : n;
  }
  // Explicit timezone offset present -> parse directly.
  if (/(?:Z|[+-]\d{2}:?\d{2})$/i.test(s)) {
    const ms = Date.parse(s.includes(" ") ? s.replace(" ", "T") : s);
    return Number.isFinite(ms) ? ms : null;
  }
  // YYYY-MM-DD HH:mm(:ss)? or YYYY/MM/DD HH:mm(:ss)?
  let m = s.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?(?:\.\d+)?$/);
  if (m) {
    const iso = `${m[1]}-${m[2].padStart(2, "0")}-${m[3].padStart(2, "0")}T${(m[4] || "00").padStart(2, "0")}:${(m[5] || "00").padStart(2, "0")}:${(m[6] || "00").padStart(2, "0")}+05:30`;
    const ms = Date.parse(iso);
    return Number.isFinite(ms) ? ms : null;
  }
  // DD-MM-YYYY HH:mm(:ss)? or DD/MM/YYYY HH:mm(:ss)?
  m = s.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/);
  if (m) {
    const iso = `${m[3]}-${m[2].padStart(2, "0")}-${m[1].padStart(2, "0")}T${(m[4] || "00").padStart(2, "0")}:${(m[5] || "00").padStart(2, "0")}:${(m[6] || "00").padStart(2, "0")}+05:30`;
    const ms = Date.parse(iso);
    return Number.isFinite(ms) ? ms : null;
  }
  const fallback = Date.parse(s);
  return Number.isFinite(fallback) ? fallback : null;
}

export function parseMcubeDirection(value: unknown): "in" | "out" {
  const s = cleanStr(value, 32)?.toLowerCase() || "";
  return s.includes("out") ? "out" : "in";
}

export function isMcubeAnswered(dialstatus: unknown): boolean {
  const s = cleanStr(dialstatus, 64)?.toUpperCase() || "";
  return s === "ANSWER" || s === "ANSWERED" || s === "CONNECTED";
}

export function isValidRecordingUrl(value: unknown): string | null {
  const s = cleanStr(value, 1500);
  if (!s) return null;
  try {
    const url = new URL(s);
    return url.protocol === "https:" || url.protocol === "http:" ? url.toString() : null;
  } catch {
    return null;
  }
}

function parseDurationField(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) return Math.round(value);
  const s = cleanStr(value, 32);
  if (!s) return null;
  if (/^\d+$/.test(s)) return Number(s);
  const hms = s.match(/^(\d{1,2}):([0-5]\d):([0-5]\d)$/);
  if (hms) return Number(hms[1]) * 3600 + Number(hms[2]) * 60 + Number(hms[3]);
  const ms = s.match(/^(\d{1,2}):([0-5]\d)$/);
  if (ms) return Number(ms[1]) * 60 + Number(ms[2]);
  return null;
}

export function computeMcubeDuration(raw: Record<string, unknown>, startedAt: number, answeredAt: number | null, endedAt: number | null, answered: boolean): number {
  if (!answered) return 0;
  // Real MCube `clicktoconnect-list` returns "duration": "0" while `answeredtime` holds "HH:MM:SS" (or seconds in webhooks).
  const answeredAsDur = parseDurationField(field(raw, "answeredtime", "answered_time"));
  if (answeredAsDur !== null) return answeredAsDur;
  const explicit = parseDurationField(field(raw, "duration_sec", "talktime", "callduration", "duration"));
  if (explicit !== null && explicit > 0) return explicit;
  if (answeredAt != null && endedAt != null && endedAt >= answeredAt) {
    return Math.round((endedAt - answeredAt) / 1000);
  }
  if (endedAt != null && endedAt >= startedAt) {
    return Math.round((endedAt - startedAt) / 1000);
  }
  return 0;
}

function sanitizeRawPayload(raw: Record<string, unknown>): string {
  const cleaned: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (v === null || v === undefined || v === "") continue;
    if (/^on(call|hangup|answer|agent|sales)(request|response)$/i.test(k)) continue;
    cleaned[k] = v;
  }
  return JSON.stringify(cleaned).slice(0, 8000);
}

export function normalizeMcubeRecord(raw: Record<string, unknown>, now = Date.now()): NormalizedMcubeCall | null {
  const mcubeCallId = cleanStr(field(raw, "callid", "call_id"), 120);
  if (!mcubeCallId) return null;

  const direction = parseMcubeDirection(field(raw, "direction", "calltype", "call_type"));
  const dialstatus = cleanStr(field(raw, "dialstatus", "dial_status", "callstatus", "status"), 64) || "UNKNOWN";
  const answered = isMcubeAnswered(dialstatus);

  const customerRaw = cleanStr(field(raw, "callto", "custnumber", "customer_phone", "callfrom", "caller", "caller_number"), 64) || "";
  const customerPhone = normalizePhone(customerRaw);
  const empRaw = cleanStr(field(raw, "emp_phone", "agent_phone", "exenumber", "executive"), 64);
  const empPhone = (empRaw && normalizePhone(empRaw)) || empRaw;

  const startedAt = parseMcubeTimestamp(field(raw, "starttime", "start_time", "created_at")) ?? now;
  const answeredAt = parseMcubeTimestamp(field(raw, "answeredtime", "answered_time"));
  const endedAt = parseMcubeTimestamp(field(raw, "endtime", "end_time"));
  const durationSec = computeMcubeDuration(raw, startedAt, answeredAt, endedAt, answered);

  const did = direction === "in"
    ? cleanStr(field(raw, "landingnumber", "clicktocalldid", "displaynumber", "did"), 64)
    : cleanStr(field(raw, "clicktocalldid", "displaynumber", "did", "landingnumber"), 64);

  let disconnectedBy = cleanStr(field(raw, "disconnectedby", "disconnected_by"), 64);
  if (!disconnectedBy) {
    if (String(field(raw, "agi_cust_disconnect") ?? "") === "1") disconnectedBy = "Customer";
    else if (String(field(raw, "agi_exe_disconnect") ?? "") === "1") disconnectedBy = "Executive";
  }

  return {
    mcubeCallId,
    direction,
    dialstatus,
    agentName: cleanStr(field(raw, "agentname", "agent_name", "executivename", "executive_name"), 120),
    empPhone,
    did,
    groupName: cleanStr(field(raw, "groupname", "group_name", "department"), 120),
    customerPhone,
    customerPhoneRaw: customerRaw || "Unknown",
    disconnectedBy,
    startedAt,
    answeredAt,
    endedAt,
    durationSec,
    recordingUrl: answered ? isValidRecordingUrl(field(raw, "filename", "recording_url", "recording", "audio_url")) : null,
    rawPayload: sanitizeRawPayload(raw),
  };
}

/** Parses JSON, form-urlencoded, or multipart webhook payloads, unwrapping an optional `data` wrapper. */
export async function parseMcubeWebhookBody(rawBytes: ArrayBuffer, contentType: string): Promise<Record<string, unknown>> {
  const ct = contentType.toLowerCase();
  let parsed: Record<string, unknown> | null = null;

  if (ct.includes("multipart/form-data")) {
    const form = await new Response(rawBytes, { headers: { "content-type": contentType } }).formData();
    const out: Record<string, unknown> = {};
    for (const [k, v] of form.entries()) {
      if (typeof v === "string") out[k] = v;
    }
    parsed = out;
  } else {
    const text = new TextDecoder().decode(rawBytes).trim();
    if (!text) throw new HttpError(400, "Empty MCube payload.");
    if (text.startsWith("{") || ct.includes("application/json")) {
      try {
        const obj = JSON.parse(text) as unknown;
        if (obj && typeof obj === "object" && !Array.isArray(obj)) parsed = obj as Record<string, unknown>;
      } catch {
        // Fall through to form-urlencoded if content-type lied.
      }
    }
    if (!parsed) {
      const params = new URLSearchParams(text);
      const out: Record<string, unknown> = {};
      for (const [k, v] of params.entries()) out[k] = v;
      if (Object.keys(out).length) parsed = out;
    }
  }

  if (!parsed) throw new HttpError(400, "Could not parse MCube webhook payload.");
  if (typeof parsed.data === "string" && parsed.data.trim().startsWith("{")) {
    try {
      const inner = JSON.parse(parsed.data) as unknown;
      if (inner && typeof inner === "object" && !Array.isArray(inner)) return inner as Record<string, unknown>;
    } catch {
      // Keep outer object if inner data isn't JSON.
    }
  }
  if (parsed.data && typeof parsed.data === "object" && !Array.isArray(parsed.data)) {
    return parsed.data as Record<string, unknown>;
  }
  return parsed;
}

export async function resolveMcubeCompanyId(env: Env): Promise<string | null> {
  if (env.MCUBE_COMPANY_ID) {
    const row = await env.DB.prepare("SELECT id FROM companies WHERE id = ?").bind(env.MCUBE_COMPANY_ID).first<{ id: string }>();
    return row?.id ?? null;
  }
  const row = await env.DB.prepare("SELECT id FROM companies ORDER BY created_at LIMIT 1").first<{ id: string }>();
  if (row?.id) return row.id;
  const firstOwner = (env.OWNER_EMAIL || "").split(",").map((e) => e.trim()).find(Boolean);
  if (!firstOwner) return null;
  const owner = await userForEmail(env, firstOwner, undefined);
  return owner.company_id;
}

export async function ingestMcubeCall(
  env: Env,
  companyId: string,
  raw: Record<string, unknown>,
  source: "webhook" | "poll",
  now = Date.now(),
): Promise<{ id: string; action: "inserted" | "queued" | "updated"; queued: boolean }> {
  const rec = normalizeMcubeRecord(raw, now);
  if (!rec) throw new HttpError(400, "Missing MCube callid.");

  const lead = rec.customerPhone
    ? await env.DB.prepare("SELECT id FROM leads WHERE company_id = ? AND phone = ?").bind(companyId, rec.customerPhone).first<{ id: string }>()
    : null;
  const answeredAndRecordable = isMcubeAnswered(rec.dialstatus) && !!rec.recordingUrl;

  const existing = await env.DB.prepare(
    "SELECT id, status, recording_key FROM mcube_calls WHERE company_id = ? AND mcube_call_id = ?",
  ).bind(companyId, rec.mcubeCallId).first<{ id: string; status: string; recording_key: string | null }>();

  if (!existing) {
    const id = newId("mc");
    const status = answeredAndRecordable ? "queued" : "no_recording";
    await env.DB.prepare(
      `INSERT INTO mcube_calls (
         id, company_id, mcube_call_id, lead_id, direction, dialstatus, agent_name, emp_phone,
         did, group_name, customer_phone, customer_phone_raw, disconnected_by,
         started_at, answered_at, ended_at, duration_sec, recording_url,
         ingest_source, status, raw_payload, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      id, companyId, rec.mcubeCallId, lead?.id ?? null, rec.direction, rec.dialstatus, rec.agentName, rec.empPhone,
      rec.did, rec.groupName, rec.customerPhone, rec.customerPhoneRaw, rec.disconnectedBy,
      rec.startedAt, rec.answeredAt, rec.endedAt, rec.durationSec, rec.recordingUrl,
      source, status, rec.rawPayload, now, now,
    ).run();

    if (answeredAndRecordable) await enqueue(env, companyId, "process_mcube_call", id);
    return { id, action: "inserted", queued: answeredAndRecordable };
  }

  const shouldQueue = existing.status === "no_recording" && answeredAndRecordable && !existing.recording_key;
  const nextStatus = shouldQueue ? "queued" : existing.status;

  await env.DB.prepare(
    `UPDATE mcube_calls SET
       lead_id = COALESCE(lead_id, ?),
       dialstatus = ?,
       agent_name = COALESCE(?, agent_name),
       emp_phone = COALESCE(?, emp_phone),
       did = COALESCE(?, did),
       group_name = COALESCE(?, group_name),
       customer_phone = COALESCE(customer_phone, ?),
       disconnected_by = COALESCE(?, disconnected_by),
       answered_at = COALESCE(?, answered_at),
       ended_at = COALESCE(?, ended_at),
       duration_sec = CASE WHEN ? > duration_sec THEN ? ELSE duration_sec END,
       recording_url = COALESCE(?, recording_url),
       status = ?,
       raw_payload = ?,
       updated_at = ?
     WHERE id = ?`,
  ).bind(
    lead?.id ?? null, rec.dialstatus, rec.agentName, rec.empPhone,
    rec.did, rec.groupName, rec.customerPhone, rec.disconnectedBy,
    rec.answeredAt, rec.endedAt, rec.durationSec, rec.durationSec,
    rec.recordingUrl, nextStatus, rec.rawPayload, now, existing.id,
  ).run();

  if (shouldQueue) await enqueue(env, companyId, "process_mcube_call", existing.id);
  return { id: existing.id, action: shouldQueue ? "queued" : "updated", queued: shouldQueue };
}

function inferMime(contentType: string | null, url: string): { mime: string; ext: string } {
  const clean = (contentType || "").split(";")[0].trim().toLowerCase();
  if (clean && CANONICAL_AUDIO_MIME[clean]) return CANONICAL_AUDIO_MIME[clean];
  const extMatch = new URL(url).pathname.toLowerCase().match(/\.([a-z0-9]{2,5})$/);
  const ext = extMatch && EXT_TO_MIME[extMatch[1]] ? extMatch[1] : "wav";
  return { mime: clean.startsWith("audio/") ? clean : EXT_TO_MIME[ext] || "audio/wav", ext };
}

export async function downloadMcubeRecording(url: string): Promise<{ bytes: ArrayBuffer; mime: string; ext: string }> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new McubeError("Invalid MCube recording URL.", false);
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new McubeError("Unsupported recording URL protocol.", false);
  }
  let res: Response;
  try {
    res = await fetch(parsed.toString(), { signal: AbortSignal.timeout(60_000) });
  } catch (error) {
    throw new McubeError(`MCube recording download failed: ${(error as Error).message}`, true);
  }
  if (!res.ok) {
    const retryable = res.status === 404 || res.status === 408 || res.status === 429 || res.status >= 500;
    throw new McubeError(`MCube recording HTTP ${res.status}`, retryable);
  }
  const declared = Number(res.headers.get("content-length"));
  if (declared > MAX_RECORDING_BYTES) throw new McubeError("MCube recording exceeds 25 MB limit.", false);
  const contentType = res.headers.get("content-type");
  if (contentType && /^(text\/html|application\/json)/i.test(contentType)) {
    throw new McubeError(`MCube recording returned ${contentType} instead of audio.`, true);
  }
  const bytes = await res.arrayBuffer();
  if (!bytes.byteLength) throw new McubeError("MCube recording file is empty.", true);
  if (bytes.byteLength > MAX_RECORDING_BYTES) throw new McubeError("MCube recording exceeds 25 MB limit.", false);
  const { mime, ext } = inferMime(contentType, parsed.toString());
  return { bytes, mime, ext };
}

interface McubeCallRow {
  id: string;
  company_id: string;
  mcube_call_id: string;
  lead_id: string | null;
  direction: "in" | "out";
  dialstatus: string;
  agent_name: string | null;
  group_name: string | null;
  customer_phone: string | null;
  customer_phone_raw: string;
  started_at: number;
  duration_sec: number;
  recording_url: string | null;
  recording_key: string | null;
  recording_mime: string | null;
  status: string;
}

/** Downloads (if needed), transcribes, and analyses one MCube call using QCaller's Gemini pipeline. */
export async function processMcubeCall(env: Env, id: string): Promise<void> {
  const call = await env.DB.prepare("SELECT * FROM mcube_calls WHERE id = ?").bind(id).first<McubeCallRow>();
  if (!call) return;

  const set = (fields: Record<string, unknown>) => {
    const keys = Object.keys(fields);
    return env.DB.prepare(`UPDATE mcube_calls SET ${keys.map((k) => `${k} = ?`).join(", ")}, updated_at = ? WHERE id = ?`)
      .bind(...keys.map((k) => fields[k]), Date.now(), id).run();
  };

  let recordingKey = call.recording_key;
  let object = recordingKey ? await getRecording(env, recordingKey) : null;

  if (!object) {
    if (!call.recording_url) {
      await set({ status: "no_recording", error: null });
      return;
    }
    if (!(await set({ status: "downloading", error: null })).meta.changes) return;
    const downloaded = await downloadMcubeRecording(call.recording_url);
    recordingKey = `mcube/${call.company_id}/${call.id}.${downloaded.ext}`;
    await putRecordingBytes(env, recordingKey, downloaded.bytes, downloaded.mime);
    await set({ recording_key: recordingKey, recording_mime: downloaded.mime, recording_bytes: downloaded.bytes.byteLength });
    object = await getRecording(env, recordingKey);
    if (!object) throw new McubeError("Recording could not be read back from storage.", true);
  }

  if (!(await set({ status: "transcribing", error: null })).meta.changes) return;
  const mime = call.recording_mime || object.type || "audio/wav";
  const file = await uploadAudio(env, object.body, object.size, mime);
  let raw;
  try {
    raw = (await transcribe(env, file, call.duration_sec)).lines;
  } finally {
    await deleteFile(env, file.name);
  }

  if (!raw.length) {
    await set({ status: "done", transcript: "[]", summary: "No speech was heard in this recording.", error: null });
    return;
  }

  if (!(await set({ status: "analysing" })).meta.changes) return;

  // Re-match lead in case one was added to the CRM after this call arrived.
  let leadId = call.lead_id;
  if (!leadId && call.customer_phone) {
    const matched = await env.DB.prepare("SELECT id FROM leads WHERE company_id = ? AND phone = ?").bind(call.company_id, call.customer_phone).first<{ id: string }>();
    leadId = matched?.id ?? null;
  }

  const { lead, project, playbook } = await loadCallContext(env, leadId, null);
  const extraParts = [
    call.group_name ? `Calling group: ${call.group_name}` : "",
    call.agent_name ? `Agent: ${call.agent_name}` : "",
  ].filter(Boolean);

  const { lines, analysis, score, learning, salesCall } = await analyzeTranscript(env, {
    startedAt: call.started_at,
    direction: call.direction,
    durationSec: call.duration_sec,
    rawLines: raw,
    lead,
    project,
    playbook,
    extraContext: extraParts.length ? `MCube metadata: ${extraParts.join(" · ")}.` : undefined,
  });

  await set({
    lead_id: leadId,
    status: "done",
    transcript: JSON.stringify(lines),
    summary: analysis.summary,
    analysis: JSON.stringify(analysis),
    score,
    learning: learning && salesCall ? 1 : 0,
    error: null,
  });

  if (salesCall && analysis.actions?.length) {
    await saveCallActions(env, {
      companyId: call.company_id,
      callSource: "mcube",
      callId: call.id,
      leadId,
      agentName: call.agent_name || "Unassigned",
      leadName: lead?.name ?? null,
      clientPhone: call.customer_phone,
      clientPhoneRaw: call.customer_phone_raw,
      startedAt: call.started_at,
      actions: analysis.actions,
    }).catch((err) => console.warn("saveCallActions failed", call.id, (err as Error).message));
  }
}

async function verifyWebhookSecret(request: Request, url: URL, expectedSecret: string | undefined): Promise<void> {
  if (!expectedSecret) throw new HttpError(503, "MCube webhook secret is not configured.");
  const auth = request.headers.get("authorization") || "";
  const bearer = auth.toLowerCase().startsWith("bearer ") ? auth.slice(7).trim() : "";
  const supplied =
    url.searchParams.get("token") ||
    url.searchParams.get("secret") ||
    request.headers.get("x-mcube-secret") ||
    request.headers.get("x-webhook-secret") ||
    bearer;
  if (!supplied || (await sha256(supplied)) !== (await sha256(expectedSecret))) {
    throw new HttpError(401, "Invalid MCube webhook token.");
  }
}

export async function handleMcubeWebhook(env: Env, request: Request, url: URL, ctx: ExecutionContext) {
  if (request.method !== "POST") throw new HttpError(405, "Method not allowed.");
  await verifyWebhookSecret(request, url, env.MCUBE_WEBHOOK_SECRET);

  const companyId = await resolveMcubeCompanyId(env);
  if (!companyId) throw new HttpError(503, "No company is initialized yet. Sign in to QCaller first.");

  const rawBytes = await request.arrayBuffer();
  const contentType = request.headers.get("content-type") || "";
  const payload = await parseMcubeWebhookBody(rawBytes, contentType);
  const now = Date.now();
  const result = await ingestMcubeCall(env, companyId, payload, "webhook", now);

  await env.DB.prepare(
    `INSERT INTO mcube_sync_state (company_id, last_webhook_at, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(company_id) DO UPDATE SET last_webhook_at = excluded.last_webhook_at, updated_at = excluded.updated_at`,
  ).bind(companyId, now, now).run();

  if (env.MCUBE_FORWARD_WEBHOOK_URL) {
    const forwardUrl = env.MCUBE_FORWARD_WEBHOOK_URL;
    ctx.waitUntil(
      fetch(forwardUrl, {
        method: "POST",
        headers: contentType ? { "content-type": contentType } : undefined,
        body: rawBytes,
        signal: AbortSignal.timeout(15_000),
      }).catch((err) => console.warn("MCube forward webhook failed", (err as Error).message)),
    );
  }

  return { ok: true, ...result };
}

function extractClickToConnectList(json: unknown): { items: Record<string, unknown>[] | null; error: string | null } {
  if (Array.isArray(json)) return { items: json as Record<string, unknown>[], error: null };
  if (!json || typeof json !== "object") return { items: null, error: "Unexpected MCube response format." };
  const obj = json as Record<string, unknown>;
  if (Array.isArray(obj.clicktocall)) return { items: obj.clicktocall as Record<string, unknown>[], error: null };
  if (obj.data && typeof obj.data === "object") {
    const data = obj.data as Record<string, unknown>;
    if (Array.isArray(data.clicktocall)) return { items: data.clicktocall as Record<string, unknown>[], error: null };
    if (Array.isArray(obj.data)) return { items: obj.data as Record<string, unknown>[], error: null };
  }
  const msg = cleanStr(obj.msg ?? obj.message ?? obj.error ?? obj.status, 300);
  return { items: null, error: msg || "MCube call list did not return clicktocall." };
}

export interface McubePollResult {
  polled: boolean;
  fetched: number;
  inserted: number;
  queued: number;
  error: string | null;
  skippedReason?: string;
}

/** Polls MCube `clicktoconnect-list` (today's calls, newest first) and deduplicates by callid. */
export async function pollMcubeCalls(env: Env): Promise<McubePollResult> {
  if (!env.MCUBE_API_TOKEN) {
    return { polled: false, fetched: 0, inserted: 0, queued: 0, error: null, skippedReason: "MCUBE_API_TOKEN not set" };
  }
  const companyId = await resolveMcubeCompanyId(env);
  if (!companyId) {
    return { polled: false, fetched: 0, inserted: 0, queued: 0, error: null, skippedReason: "No company initialized yet" };
  }

  const endpoint = env.MCUBE_API_URL || DEFAULT_MCUBE_LIST_URL;
  const limit = 30;
  const maxPages = 5;
  const now = Date.now();
  let fetched = 0;
  let inserted = 0;
  let queued = 0;

  try {
    for (let page = 0; page < maxPages; page++) {
      // MCube `clicktoconnect-list` treats `offset` as a 0-based page index (0, 1, 2, ...).
      const offset = page;
      const res = await fetch(endpoint, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
        body: JSON.stringify({
          type: "today",
          filter: null,
          offset,
          limit,
          details: "",
          aeid: env.MCUBE_AEID ?? null,
          Authorization: env.MCUBE_API_TOKEN,
        }),
        signal: AbortSignal.timeout(20_000),
      });
      if (!res.ok) {
        const snippet = (await res.text()).slice(0, 200);
        throw new Error(`MCube HTTP ${res.status}${snippet ? `: ${snippet}` : ""}`);
      }
      const data = await res.json().catch(() => null);
      const extracted = extractClickToConnectList(data);
      if (!extracted.items) throw new Error(extracted.error || "MCube API returned no call list.");

      let pageChanges = 0;
      for (const raw of extracted.items) {
        if (!raw || typeof raw !== "object") continue;
        fetched++;
        if (!cleanStr(field(raw, "callid", "call_id"), 120)) continue;
        const outcome = await ingestMcubeCall(env, companyId, raw, "poll", Date.now());
        if (outcome.action === "inserted") {
          inserted++;
          pageChanges++;
        } else if (outcome.action === "queued") {
          pageChanges++;
        }
        if (outcome.queued) queued++;
      }

      if (extracted.items.length < limit) break;
      if (page > 0 && pageChanges === 0) break;
    }

    await env.DB.prepare(
      `INSERT INTO mcube_sync_state (company_id, last_poll_at, last_success_at, last_error, last_synced_count, updated_at)
       VALUES (?, ?, ?, NULL, ?, ?)
       ON CONFLICT(company_id) DO UPDATE SET
         last_poll_at = excluded.last_poll_at,
         last_success_at = excluded.last_success_at,
         last_error = NULL,
         last_synced_count = excluded.last_synced_count,
         updated_at = excluded.updated_at`,
    ).bind(companyId, now, now, fetched, now).run();

    return { polled: true, fetched, inserted, queued, error: null };
  } catch (error) {
    const message = (error as Error).message.slice(0, 500);
    await env.DB.prepare(
      `INSERT INTO mcube_sync_state (company_id, last_poll_at, last_error, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(company_id) DO UPDATE SET
         last_poll_at = excluded.last_poll_at,
         last_error = excluded.last_error,
         updated_at = excluded.updated_at`,
    ).bind(companyId, now, message, now).run();
    return { polled: true, fetched, inserted, queued, error: message };
  }
}
