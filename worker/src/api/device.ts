// API for paired QCaller phones. Contract: docs/device-api.md.
import { CLOSED_STAGES, NO_ANSWER_REASON, normalizePhone, maskPhone, noAnswerFollowUp, numberKey, istDay, type StageId } from "../../../shared/domain";
import type { Env, User } from "../env";
import { HttpError, body, json, str } from "../http";
import { claimPairCode, deviceUser } from "../auth";
import { enqueue } from "../jobs";
import { pushConfig } from "../push";
import { saveChat } from "./chats";
import { dashboard, getSettings, listProjects, phoneActivity, settingsView } from "./admin";
import {
  addCallNote, addEvent, addNote, callView, createLead, getCall, getLead, leadDetail, listLeadPage, listLeads, streamRecording, todayList, updateLead,
} from "./leads";

import { MAX_RECORDING_BYTES, putRecording } from "../recordings";
const AUDIO_EXT: Record<string, string> = { "audio/ogg": "ogg", "audio/opus": "opus", "audio/mp4": "m4a", "audio/m4a": "m4a", "audio/aac": "aac", "audio/mpeg": "mp3", "audio/mp3": "mp3", "audio/wav": "wav", "audio/webm": "webm", "audio/flac": "flac" };

export async function handleDevice(env: Env, request: Request, path: string, url: URL): Promise<Response> {
  const method = request.method;

  if (method === "POST" && path === "/api/device/claim") {
    const input = await body(request);
    const { token, device_id, user } = await claimPairCode(env, String(input.code ?? ""), str(input.label, 80), str(input.app_version, 40));
    return json({ token, device_id, user: { id: user.id, name: user.name, role: user.role } });
  }

  const { user, deviceId } = await deviceUser(env, request);
  const settings = await getSettings(env, user.company_id);
  const seeScores = !!settings.reps_see_scores;
  let m: RegExpMatchArray | null;

  if (method === "GET" && path === "/api/device/me") {
    const company = await env.DB.prepare("SELECT id, name FROM companies WHERE id = ?").bind(user.company_id).first();
    return json({
      user: { id: user.id, name: user.name, role: user.role }, company, settings: await settingsView(env, user),
      projects: (await listProjects(env, user)).map((p) => ({ id: p.id, name: p.name, city: p.city, status: p.status })),
      push: pushConfig(env), server_time: Date.now(),
    });
  }
  if (method === "PUT" && path === "/api/device/push") {
    await env.DB.prepare("UPDATE devices SET fcm_token = ? WHERE id = ?").bind(str((await body(request)).token, 4096), deviceId).run();
    return json({ ok: true });
  }
  if (method === "POST" && path === "/api/device/unpair") {
    await env.DB.prepare("DELETE FROM devices WHERE id = ?").bind(deviceId).run();
    return json({ ok: true });
  }
  if (method === "GET" && path === "/api/device/today") return json({ items: await todayList(env, user), server_time: Date.now() });
  if (method === "GET" && path === "/api/device/activity") {
    return json(await phoneActivity(env, user, url.searchParams.get("day") || istDay(Date.now()), seeScores));
  }
  if (method === "GET" && path === "/api/device/dashboard") return json(await dashboard(env, user, istDay(Date.now())));
  if (method === "GET" && path === "/api/device/followups") {
    const now = Date.now();
    const due = await env.DB.prepare(
      `SELECT id, name, next_call_at FROM leads
       WHERE company_id = ? AND assigned_to = ? AND archived_at IS NULL AND stage NOT IN ('booked', 'lost') AND next_call_at > ? AND next_call_at <= ?
       ORDER BY next_call_at`,
    ).bind(user.company_id, user.id, now, now + 30 * 86_400_000).all();
    return json({ items: due.results, server_time: now });
  }
  if (method === "GET" && path === "/api/device/notifications") {
    const since = Number(url.searchParams.get("since")) || Date.now() - 86_400_000;
    const rows = await env.DB.prepare("SELECT id, kind, title, body, lead_id, call_id, created_at FROM notifications WHERE user_id = ? AND created_at > ? ORDER BY created_at LIMIT 50")
      .bind(user.id, since).all();
    return json({ items: rows.results, server_time: Date.now() });
  }
  if (method === "POST" && path === "/api/device/lookup") {
    const phone = normalizePhone(str((await body(request)).phone));
    if (!phone) return json({ lead: null, known: false });
    const lead = await env.DB.prepare("SELECT l.id, l.name, l.assigned_to, p.name AS project_name FROM leads l LEFT JOIN projects p ON p.id = l.project_id WHERE l.company_id = ? AND l.phone = ?")
      .bind(user.company_id, phone).first<{ id: string; name: string; assigned_to: string | null; project_name: string | null }>();
    if (!lead) return json({ lead: null, known: false });
    const mine = lead.assigned_to === user.id || user.role !== "rep";
    return json({ known: true, lead: mine ? { id: lead.id, name: lead.name, project_name: lead.project_name, phone, phone_masked: maskPhone(phone) } : null });
  }

  if (method === "GET" && path === "/api/device/lead-keys") return json({ items: await leadKeys(env, user), server_time: Date.now() });

  if (path === "/api/device/leads") {
    if (method === "GET") {
      return json(url.searchParams.get("page") === "1" ? await listLeadPage(env, user, url) : { items: await listLeads(env, user, url) });
    }
    if (method === "POST") return json(await leadDetail(env, user, (await createLead(env, user, await body(request), "phone")).id, seeScores), 201);
  }
  if ((m = path.match(/^\/api\/device\/leads\/([\w-]+)$/))) {
    if (method === "GET") return json(await leadDetail(env, user, m[1], seeScores));
    if (method === "PUT") {
      const { budget, configuration, purpose } = await body(request);
      return json(await updateLead(env, user, m[1], { budget, configuration, purpose }));
    }
  }
  if ((m = path.match(/^\/api\/device\/leads\/([\w-]+)\/dial$/)) && method === "GET") {
    const lead = await getLead(env, user, m[1]);
    await addEvent(env, lead, user.id, url.searchParams.get("for") === "whatsapp" ? "whatsapp" : "dial", {});
    return json({ phone: lead.phone });
  }
  if ((m = path.match(/^\/api\/device\/leads\/([\w-]+)\/stage$/)) && method === "POST") {
    const input = await body(request);
    return json(await updateLead(env, user, m[1], { stage: input.stage, lost_reason: input.lost_reason, stage_confirmed: true }));
  }
  if ((m = path.match(/^\/api\/device\/leads\/([\w-]+)\/archive$/)) && method === "POST") {
    return json(await updateLead(env, user, m[1], { archived: (await body(request)).archived === true }));
  }
  if ((m = path.match(/^\/api\/device\/leads\/([\w-]+)\/note$/)) && method === "POST") {
    const input = await body(request);
    await addNote(env, user, m[1], str(input.text, 4000), str(input.call_id, 90));
    return json({ ok: true });
  }
  if ((m = path.match(/^\/api\/device\/leads\/([\w-]+)\/chat$/)) && method === "PUT") {
    return json(await saveChat(env, user, m[1], await body(request)));
  }
  if ((m = path.match(/^\/api\/device\/leads\/([\w-]+)\/followup$/)) && method === "POST") {
    const input = await body(request);
    return json(await updateLead(env, user, m[1], { next_call_at: input.at ?? null, next_call_reason: input.reason }));
  }

  if (method === "POST" && path === "/api/device/calls") return json(await recordCall(env, user, await body(request)));
  if ((m = path.match(/^\/api\/device\/calls\/([\w-]+)\/details$/)) && method === "PUT") {
    const call = await getCall(env, user, m[1]);
    if (call.user_id !== user.id || !call.lead_id) throw new HttpError(404, "Call not found.");
    const input = await body(request);
    return json(await updateLead(env, user, call.lead_id, {
      stage: input.stage, lost_reason: input.lost_reason, stage_confirmed: input.stage !== undefined,
      budget: str(input.budget, 120) ?? undefined, configuration: str(input.configuration, 120) ?? undefined,
      next_call_at: input.next_call_at,
      next_call_reason: input.stage === "visit_booked" ? "Rep · Site visit scheduled" : "Rep · Follow-up scheduled",
    }, call.id));
  }
  if ((m = path.match(/^\/api\/device\/calls\/([\w-]+)\/recording$/)) && method === "PUT") return json(await storeRecording(env, user, m[1], request));
  if ((m = path.match(/^\/api\/device\/calls\/([\w-]+)$/)) && method === "GET") return json(callView(await getCall(env, user, m[1]), user, seeScores, true));
  if ((m = path.match(/^\/api\/device\/calls\/([\w-]+)\/audio$/)) && method === "GET") return streamRecording(env, await getCall(env, user, m[1]), request);

  throw new HttpError(404, "Unknown phone API.");
}

/**
 * The phone's leads as number keys (SHA-256 of the E.164 number, the same key QCaller computes), so QCaller knows a
 * call is with a CRM lead however it was dialled, incoming calls included. The number itself is sent too, for display.
 * Reps get their assigned leads; owners and managers get all of the company's.
 */
async function leadKeys(env: Env, user: User) {
  const rows = user.role === "rep"
    ? await env.DB.prepare("SELECT id, name, phone FROM leads WHERE company_id = ? AND assigned_to = ? LIMIT 5000").bind(user.company_id, user.id).all<{ id: string; name: string; phone: string }>()
    : await env.DB.prepare("SELECT id, name, phone FROM leads WHERE company_id = ? LIMIT 5000").bind(user.company_id).all<{ id: string; name: string; phone: string }>();
  return Promise.all(rows.results.map(async (lead) => ({
    key: await numberKey(lead.phone), lead_id: lead.id, name: lead.name, phone: lead.phone, phone_masked: maskPhone(lead.phone),
  })));
}

/** Call metadata from the phone. Idempotent on the phone's call id. Updates the lead's retry/follow-up state. */
async function recordCall(env: Env, user: User, input: Record<string, unknown>) {
  const id = String(input.id ?? "");
  if (!/^c-[\w-]{3,80}$/.test(id)) throw new HttpError(400, "Bad call id.");
  const existing = await env.DB.prepare("SELECT id, lead_id, status FROM calls WHERE id = ? AND company_id = ?").bind(id, user.company_id).first<{ id: string; lead_id: string | null; status: string }>();
  const note = str(input.note, 2000);
  // The first reply was lost: keep a note the rep added before this retry.
  if (existing && note && existing.lead_id) await addCallNote(env, { id: existing.lead_id, company_id: user.company_id }, user.id, id, note);
  if (existing) return { call_id: existing.id, lead_id: existing.lead_id, status: existing.status, upload: existing.status === "metadata" };
  const deleted = { call_id: id, lead_id: null, status: "deleted", upload: false };
  if (await env.DB.prepare("SELECT 1 FROM deleted_calls WHERE id = ? AND company_id = ?").bind(id, user.company_id).first()) return deleted;

  const phone = normalizePhone(str(input.phone));
  if (!phone) throw new HttpError(400, "Bad phone number.");
  const direction = input.direction === "in" ? "in" : "out";
  const startedAt = Number(input.started_at) || Date.now();
  const duration = Math.max(0, Math.round(Number(input.duration_sec) || 0));
  const answered = input.answered === false ? 0 : duration > 0 ? 1 : 0;
  const hasRecording = input.has_recording === true && answered === 1;

  let lead = input.lead_id
    ? await env.DB.prepare("SELECT id, company_id, project_id, stage, attempts, last_call_at, next_call_at FROM leads WHERE id = ? AND company_id = ?").bind(String(input.lead_id), user.company_id).first<LeadState>()
    : null;
  lead ??= await env.DB.prepare("SELECT id, company_id, project_id, stage, attempts, last_call_at, next_call_at FROM leads WHERE company_id = ? AND phone = ?").bind(user.company_id, phone).first<LeadState>();
  if (!lead) {
    // A call worth uploading with an unknown number becomes a new lead for this rep.
    const created = await createLead(env, user, { phone, name: str(input.contact_name, 120) || "Unknown caller", source: direction === "in" ? "incoming call" : "call" }, "call");
    lead = { id: created.id, company_id: user.company_id, project_id: created.project_id, stage: created.stage, attempts: 0, last_call_at: null, next_call_at: null };
  }

  const now = Date.now();
  const first = lead.last_call_at == null;
  // This call fulfils a follow-up that was due, but not one that was set during or after the call.
  const setSince = lead.next_call_at != null && await env.DB.prepare(
    "SELECT 1 FROM lead_events WHERE lead_id = ? AND kind = 'followup' AND created_at > ? LIMIT 1",
  ).bind(lead.id, startedAt).first();
  const dueCleared = lead.next_call_at != null && !setSince && lead.next_call_at <= startedAt + duration * 1000 + 3_600_000;
  // No answer: book the next try by itself, unless a later follow-up is already set or the lead is closed.
  const freeSlot = lead.next_call_at == null || dueCleared || (!setSince && lead.next_call_at <= now);
  const retryAt = !answered && freeSlot && !CLOSED_STAGES.includes(lead.stage as StageId)
    ? noAnswerFollowUp(lead.attempts + 1, startedAt + duration * 1000)
    : null;
  const [insert] = await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO calls (id, company_id, lead_id, user_id, project_id, phone, direction, started_at, duration_sec, answered, status, rep_note, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(id, user.company_id, lead.id, user.id, lead.project_id, phone, direction, startedAt, duration, answered, hasRecording ? "metadata" : "no_recording", note, now, now),
    env.DB.prepare(
      `UPDATE leads SET last_call_at = ?, attempts = ?, stage = CASE WHEN ? = 1 AND stage = 'new' THEN 'contacted' ELSE stage END,
         next_call_at = CASE WHEN ? IS NOT NULL THEN ? WHEN ? = 1 THEN NULL ELSE next_call_at END,
         next_call_reason = CASE WHEN ? IS NOT NULL THEN ? WHEN ? = 1 THEN NULL ELSE next_call_reason END, updated_at = ?
         WHERE id = ? AND EXISTS (SELECT 1 FROM calls WHERE id = ? AND company_id = ?)`,
    ).bind(startedAt, answered ? 0 : lead.attempts + 1, answered, retryAt, retryAt, dueCleared ? 1 : 0, retryAt, NO_ANSWER_REASON, dueCleared ? 1 : 0,
      now, lead.id, id, user.company_id),
  ]);
  if (!insert.meta.changes) return deleted;
  await addEvent(env, lead, user.id, "call", { call_id: id, direction, answered: !!answered, duration_sec: duration, first }, id);
  if (retryAt != null) await addEvent(env, lead, user.id, "followup", { at: retryAt, reason: NO_ANSWER_REASON, call_id: id, auto: true }, id);
  if (answered && lead.stage === "new") await addEvent(env, lead, user.id, "stage", { call_id: id, from: "new", to: "contacted", auto: true }, id);
  if (note) await addCallNote(env, lead, user.id, id, note);
  return { call_id: id, lead_id: lead.id, status: hasRecording ? "metadata" : "no_recording", upload: hasRecording };
}

interface LeadState { id: string; company_id: string; project_id: string | null; stage: string; attempts: number; last_call_at: number | null; next_call_at: number | null }

async function storeRecording(env: Env, user: User, callId: string, request: Request) {
  const call = await env.DB.prepare("SELECT id, status, recording_key FROM calls WHERE id = ? AND company_id = ? AND user_id = ?").bind(callId, user.company_id, user.id)
    .first<{ id: string; status: string; recording_key: string | null }>();
  if (!call) {
    if (await env.DB.prepare("SELECT 1 FROM deleted_calls WHERE id = ? AND company_id = ?").bind(callId, user.company_id).first()) {
      return { ok: true, status: "deleted" };
    }
    throw new HttpError(404, "Send the call details first.");
  }
  if (call.recording_key && call.status !== "metadata") return { ok: true, status: call.status };
  const mime = (request.headers.get("content-type") || "audio/ogg").split(";")[0].trim().toLowerCase();
  if (!AUDIO_EXT[mime]) throw new HttpError(415, "Unsupported audio type.");
  const length = Number(request.headers.get("content-length"));
  if (!length || length > MAX_RECORDING_BYTES) throw new HttpError(413, "Recording is empty or larger than 25 MB.");
  if (!request.body) throw new HttpError(400, "No audio received.");
  const key = `${user.company_id}/${user.id}/${callId}.${AUDIO_EXT[mime]}`;
  // Reserve the KV key first so deletion can clean it up even if the upload races it.
  const reserved = await env.DB.prepare(`UPDATE calls SET recording_key = ? WHERE id = ? AND status = 'metadata'
    AND (recording_key IS NULL OR recording_key = ?)`)
    .bind(key, callId, key).run();
  if (!reserved.meta.changes) {
    const current = await env.DB.prepare("SELECT status FROM calls WHERE id = ?").bind(callId).first<{ status: string }>();
    if (current?.status === "metadata") throw new HttpError(409, "The recording was started with a different audio format.");
    return { ok: true, status: current?.status ?? "deleted" };
  }
  // Stream straight into KV (no buffering in the Worker).
  await putRecording(env, key, request.body, mime, length);
  const stored = await env.DB.prepare(`UPDATE calls SET recording_mime = ?, recording_bytes = ?, status = 'uploaded', updated_at = ?
    WHERE id = ? AND status = 'metadata'`).bind(mime, length, Date.now(), callId).run();
  if (!stored.meta.changes) {
    const current = await env.DB.prepare("SELECT status FROM calls WHERE id = ?").bind(callId).first<{ status: string }>();
    if (current) return { ok: true, status: current.status };
    await env.DB.prepare("UPDATE deleted_calls SET recording_key = ?, cleanup_after = ? WHERE id = ? AND company_id = ?")
      .bind(key, Date.now() + 300_000, callId, user.company_id).run();
    await env.RECORDINGS.delete(key).catch(() => {});
    return { ok: true, status: "deleted" };
  }
  await enqueue(env, user.company_id, "process_call", callId);
  return { ok: true, status: "uploaded" };
}
