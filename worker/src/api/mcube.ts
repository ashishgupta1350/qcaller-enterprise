import { maskPhone, parseIstDay, type CallAnalysis } from "../../../shared/domain";
import { groundedStage } from "../ai/interest";
import { isLeader, scope } from "../auth";
import type { Env, User } from "../env";
import { HttpError, parseJson } from "../http";
import { enqueue } from "../jobs";
import { downloadMcubeRecording, pollMcubeCalls } from "../mcube";
import { getRecordingBytes, putRecordingBytes, streamAudioBytes } from "../recordings";
import { createLead, getLead, leadView } from "./leads";

interface McubeRow {
  id: string;
  company_id: string;
  mcube_call_id: string;
  lead_id: string | null;
  direction: "in" | "out";
  dialstatus: string;
  agent_name: string | null;
  emp_phone: string | null;
  did: string | null;
  group_name: string | null;
  customer_phone: string | null;
  customer_phone_raw: string;
  disconnected_by: string | null;
  started_at: number;
  answered_at: number | null;
  ended_at: number | null;
  duration_sec: number;
  recording_url: string | null;
  recording_key: string | null;
  recording_mime: string | null;
  recording_bytes: number | null;
  ingest_source: "webhook" | "poll";
  status: string;
  error: string | null;
  learning: number;
  transcript: string | null;
  summary: string | null;
  analysis: string | null;
  score: number | null;
  created_at: number;
  updated_at: number;
  // Joined lead fields
  matched_lead_id: string | null;
  lead_name: string | null;
  lead_stage: string | null;
  lead_project_name: string | null;
  lead_rep_name: string | null;
  lead_assigned_to: string | null;
  lead_budget: string | null;
  lead_configuration: string | null;
  lead_purpose: string | null;
  lead_buyer_potential: number | null;
  lead_notes: string | null;
}

const MCUBE_SELECT = `
  SELECT m.*,
    l.id AS matched_lead_id,
    l.name AS lead_name,
    l.stage AS lead_stage,
    p.name AS lead_project_name,
    u.name AS lead_rep_name,
    l.assigned_to AS lead_assigned_to,
    l.budget AS lead_budget,
    l.configuration AS lead_configuration,
    l.purpose AS lead_purpose,
    l.buyer_potential AS lead_buyer_potential,
    l.notes AS lead_notes
  FROM mcube_calls m
  LEFT JOIN leads l ON l.id = COALESCE(
    m.lead_id,
    (SELECT l2.id FROM leads l2 WHERE l2.company_id = m.company_id AND l2.phone = m.customer_phone LIMIT 1)
  )
  LEFT JOIN projects p ON p.id = l.project_id
  LEFT JOIN users u ON u.id = l.assigned_to
`;

function maskDisplayPhone(e164: string | null, raw: string): string {
  if (e164) return maskPhone(e164);
  const digits = raw.replace(/\D/g, "");
  if (digits.length <= 5) return "X".repeat(Math.max(3, raw.length));
  return digits.slice(0, 2) + "X".repeat(digits.length - 5) + digits.slice(-3);
}

export function mcubeCallView(row: McubeRow, viewer: User, repsSeeScores: boolean, full = false) {
  const analysis = parseJson<CallAnalysis | null>(row.analysis, null);
  if (analysis) analysis.suggested_stage = groundedStage(analysis.suggested_stage, analysis.interest);
  const hideScores = !isLeader(viewer) && !repsSeeScores;
  const leader = isLeader(viewer);

  return {
    id: row.id,
    mcube_call_id: row.mcube_call_id,
    lead_id: row.matched_lead_id,
    lead_name: row.lead_name,
    lead_stage: row.lead_stage,
    lead_project_name: row.lead_project_name,
    lead_rep_name: row.lead_rep_name,
    ...(full ? {
      lead_budget: row.lead_budget,
      lead_configuration: row.lead_configuration,
      lead_purpose: row.lead_purpose,
      lead_buyer_potential: row.lead_buyer_potential,
      lead_notes: row.lead_notes,
    } : {}),
    direction: row.direction,
    dialstatus: row.dialstatus,
    agent_name: row.agent_name,
    emp_phone: leader ? row.emp_phone : null,
    emp_phone_masked: row.emp_phone ? maskDisplayPhone(row.emp_phone.startsWith("+") ? row.emp_phone : null, row.emp_phone) : null,
    did: row.did,
    group_name: row.group_name,
    customer_phone: leader ? (row.customer_phone || row.customer_phone_raw) : null,
    customer_phone_masked: maskDisplayPhone(row.customer_phone, row.customer_phone_raw),
    disconnected_by: row.disconnected_by,
    started_at: row.started_at,
    answered_at: row.answered_at,
    ended_at: row.ended_at,
    duration_sec: row.duration_sec,
    ingest_source: row.ingest_source,
    status: row.status,
    error: row.error,
    learning: row.learning,
    has_recording: !!row.recording_key || (row.status !== "no_recording" && !!row.recording_url),
    has_recording_url: !!row.recording_url,
    summary: row.summary,
    score: hideScores ? null : row.score,
    analysis: analysis && hideScores ? { ...analysis, scores: undefined, evidence: undefined, tips: undefined, wrong_facts: undefined } : analysis,
    ...(full ? { transcript: parseJson(row.transcript, []) } : {}),
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export async function getSyncStatus(env: Env, user: User) {
  const row = await env.DB.prepare(
    "SELECT last_poll_at, last_success_at, last_error, last_synced_count, last_webhook_at FROM mcube_sync_state WHERE company_id = ?",
  ).bind(user.company_id).first<{
    last_poll_at: number | null;
    last_success_at: number | null;
    last_error: string | null;
    last_synced_count: number;
    last_webhook_at: number | null;
  }>();
  return {
    api_configured: !!env.MCUBE_API_TOKEN,
    webhook_configured: !!env.MCUBE_WEBHOOK_SECRET,
    forward_configured: !!env.MCUBE_FORWARD_WEBHOOK_URL,
    last_poll_at: row?.last_poll_at ?? null,
    last_success_at: row?.last_success_at ?? null,
    last_error: row?.last_error ?? null,
    last_synced_count: row?.last_synced_count ?? 0,
    last_webhook_at: row?.last_webhook_at ?? null,
  };
}

export async function listMcubeCalls(env: Env, user: User, url: URL, repsSeeScores: boolean) {
  const leadScope = scope(user, "l.assigned_to");
  const where = ["m.company_id = ?"];
  const args: unknown[] = [user.company_id];

  if (!isLeader(user)) {
    where.push(`l.id IS NOT NULL AND ${leadScope.sql}`);
    args.push(...leadScope.args);
  }

  const direction = url.searchParams.get("direction");
  if (direction === "in" || direction === "out") {
    where.push("m.direction = ?");
    args.push(direction);
  }

  const status = url.searchParams.get("status");
  const includeUnanswered = url.searchParams.get("include_unanswered") === "1";
  if (status === "unanswered") {
    where.push("UPPER(m.dialstatus) NOT IN ('ANSWER', 'ANSWERED', 'CONNECTED')");
  } else {
    if (!includeUnanswered && status !== "no_recording") {
      where.push("UPPER(m.dialstatus) IN ('ANSWER', 'ANSWERED', 'CONNECTED')");
    }
    if (status === "processing") {
      where.push("m.status IN ('queued', 'downloading', 'transcribing', 'analysing')");
    } else if (status) {
      where.push("m.status = ?");
      args.push(status);
    }
  }

  const day = url.searchParams.get("day");
  if (day) {
    const start = parseIstDay(day);
    if (start === null) throw new HttpError(400, "Choose a valid call date.");
    where.push("m.started_at >= ? AND m.started_at < ?");
    args.push(start, start + 86_400_000);
  }

  const q = url.searchParams.get("q")?.trim();
  if (q) {
    const digits = q.replace(/\D/g, "");
    const clauses = ["l.name LIKE ?", "m.agent_name LIKE ?", "m.group_name LIKE ?", "m.mcube_call_id LIKE ?"];
    args.push(`%${q}%`, `%${q}%`, `%${q}%`, `%${q}%`);
    if (isLeader(user)) {
      clauses.push("m.customer_phone_raw LIKE ?");
      args.push(`%${q}%`);
      if (digits.length >= 4) {
        clauses.push("m.customer_phone LIKE ?");
        args.push(`%${digits}%`);
      }
    }
    where.push(`(${clauses.join(" OR ")})`);
  }

  const rows = await env.DB.prepare(
    `${MCUBE_SELECT} WHERE ${where.join(" AND ")} ORDER BY m.started_at DESC, m.created_at DESC LIMIT 300`,
  ).bind(...args).all<McubeRow>();

  return {
    items: rows.results.map((r) => mcubeCallView(r, user, repsSeeScores)),
    sync: await getSyncStatus(env, user),
  };
}

export async function getMcubeCallRow(env: Env, user: User, id: string): Promise<McubeRow> {
  const leadScope = scope(user, "l.assigned_to");
  const where = isLeader(user)
    ? "m.id = ? AND m.company_id = ?"
    : `m.id = ? AND m.company_id = ? AND l.id IS NOT NULL AND ${leadScope.sql}`;
  const args = isLeader(user) ? [id, user.company_id] : [id, user.company_id, ...leadScope.args];
  const row = await env.DB.prepare(`${MCUBE_SELECT} WHERE ${where}`).bind(...args).first<McubeRow>();
  if (!row) throw new HttpError(404, "MCube call not found.");
  return row;
}

export async function streamMcubeRecording(env: Env, user: User, id: string, request: Request): Promise<Response> {
  const row = await getMcubeCallRow(env, user, id);
  if (row.recording_key) {
    const cached = await getRecordingBytes(env, row.recording_key);
    if (cached) return streamAudioBytes(cached.bytes, cached.type, request);
  }
  if (!row.recording_url) throw new HttpError(404, "This call has no recording.");
  const downloaded = await downloadMcubeRecording(row.recording_url);
  const key = row.recording_key || `mcube/${row.company_id}/${row.id}.${downloaded.ext}`;
  await putRecordingBytes(env, key, downloaded.bytes, downloaded.mime);
  await env.DB.prepare(
    "UPDATE mcube_calls SET recording_key = ?, recording_mime = ?, recording_bytes = ?, updated_at = ? WHERE id = ?",
  ).bind(key, downloaded.mime, downloaded.bytes.byteLength, Date.now(), row.id).run();
  return streamAudioBytes(downloaded.bytes, downloaded.mime, request);
}

export async function retryMcubeCall(env: Env, user: User, id: string) {
  if (!isLeader(user)) throw new HttpError(403, "Only owners and managers can retry MCube calls.");
  const row = await getMcubeCallRow(env, user, id);
  if (!row.recording_url && !row.recording_key) {
    throw new HttpError(400, "This MCube call has no recording URL.");
  }
  await env.DB.prepare("UPDATE mcube_calls SET status = 'queued', error = NULL, updated_at = ? WHERE id = ?")
    .bind(Date.now(), row.id).run();
  await enqueue(env, user.company_id, "process_mcube_call", row.id, true);
  return { ok: true };
}

export async function createLeadFromMcubeCall(env: Env, user: User, id: string, input: Record<string, unknown>, repsSeeScores: boolean) {
  if (!isLeader(user)) throw new HttpError(403, "Only owners and managers can create leads from MCube calls.");
  const row = await getMcubeCallRow(env, user, id);
  const phone = row.customer_phone || row.customer_phone_raw;
  const analysis = parseJson<CallAnalysis | null>(row.analysis, null);
  let leadId = row.matched_lead_id;
  if (!leadId) {
    const created = await createLead(env, user, {
      name: input.name || "MCube caller",
      phone,
      project_id: input.project_id,
      assigned_to: input.assigned_to,
      budget: analysis?.needs?.budget,
      configuration: analysis?.needs?.configuration,
      purpose: analysis?.needs?.purpose,
      notes: analysis?.summary,
      source: row.group_name ? `MCube (${row.group_name})` : "MCube",
    }, "mcube");
    leadId = created.id;
  }
  await env.DB.prepare("UPDATE mcube_calls SET lead_id = ?, updated_at = ? WHERE id = ?")
    .bind(leadId, Date.now(), row.id).run();
  const [updated, lead] = await Promise.all([getMcubeCallRow(env, user, row.id), getLead(env, user, leadId)]);
  return {
    lead: leadView(lead, user),
    call: mcubeCallView(updated, user, repsSeeScores, true),
  };
}

export async function syncMcubeNow(env: Env, user: User) {
  if (!isLeader(user)) throw new HttpError(403, "Only owners and managers can sync MCube calls.");
  const result = await pollMcubeCalls(env);
  if (!result.polled) throw new HttpError(400, result.skippedReason || "MCube API token is not set.");
  if (result.error) throw new HttpError(502, result.error);
  return { ...result, sync: await getSyncStatus(env, user) };
}
