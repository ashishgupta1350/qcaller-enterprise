// API for paired QCaller phones. Contract: docs/device-api.md.
import { normalizePhone, maskPhone, numberKey } from "../../../shared/domain";
import type { Env, User } from "../env";
import { HttpError, body, json, str } from "../http";
import { claimPairCode, deviceUser } from "../auth";
import { enqueue } from "../jobs";
import { getSettings, listProjects, settingsView } from "./admin";
import {
  addEvent, addNote, callView, createLead, getCall, getLead, leadDetail, listLeads, streamRecording, todayList, updateLead,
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
      projects: (await listProjects(env, user)).map((p) => ({ id: p.id, name: p.name, city: p.city, status: p.status })), server_time: Date.now(),
    });
  }
  if (method === "POST" && path === "/api/device/unpair") {
    await env.DB.prepare("DELETE FROM devices WHERE id = ?").bind(deviceId).run();
    return json({ ok: true });
  }
  if (method === "GET" && path === "/api/device/today") return json({ items: await todayList(env, user), server_time: Date.now() });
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
    return json({ known: true, lead: mine ? { id: lead.id, name: lead.name, project_name: lead.project_name, phone_masked: maskPhone(phone) } : null });
  }

  if (method === "GET" && path === "/api/device/lead-keys") return json({ items: await leadKeys(env, user), server_time: Date.now() });

  if (path === "/api/device/leads") {
    if (method === "GET") return json({ items: await listLeads(env, user, url) });
    if (method === "POST") return json(await leadDetail(env, user, (await createLead(env, user, await body(request), "phone")).id, seeScores), 201);
  }
  if ((m = path.match(/^\/api\/device\/leads\/([\w-]+)$/)) && method === "GET") return json(await leadDetail(env, user, m[1], seeScores));
  if ((m = path.match(/^\/api\/device\/leads\/([\w-]+)\/dial$/)) && method === "GET") {
    const lead = await getLead(env, user, m[1]);
    await addEvent(env, lead, user.id, "dial", {});
    return json({ phone: lead.phone });
  }
  if ((m = path.match(/^\/api\/device\/leads\/([\w-]+)\/stage$/)) && method === "POST") {
    const input = await body(request);
    return json(await updateLead(env, user, m[1], { stage: input.stage, lost_reason: input.lost_reason }));
  }
  if ((m = path.match(/^\/api\/device\/leads\/([\w-]+)\/note$/)) && method === "POST") {
    await addNote(env, user, m[1], str((await body(request)).text, 4000));
    return json({ ok: true });
  }
  if ((m = path.match(/^\/api\/device\/leads\/([\w-]+)\/followup$/)) && method === "POST") {
    const input = await body(request);
    return json(await updateLead(env, user, m[1], { next_call_at: input.at ?? null, next_call_reason: input.reason }));
  }

  if (method === "POST" && path === "/api/device/calls") return json(await recordCall(env, user, await body(request)));
  if ((m = path.match(/^\/api\/device\/calls\/([\w-]+)\/recording$/)) && method === "PUT") return json(await storeRecording(env, user, m[1], request));
  if ((m = path.match(/^\/api\/device\/calls\/([\w-]+)$/)) && method === "GET") return json(callView(await getCall(env, user, m[1]), user, seeScores, true));
  if ((m = path.match(/^\/api\/device\/calls\/([\w-]+)\/audio$/)) && method === "GET") return streamRecording(env, await getCall(env, user, m[1]), request);

  throw new HttpError(404, "Unknown phone API.");
}

/**
 * The phone's leads as number keys (SHA-256 of the E.164 number, the same key QCaller computes), so QCaller knows a
 * call is with a CRM lead however it was dialled, incoming calls included, without ever receiving the number.
 * Reps get their assigned leads; owners and managers get all of the company's.
 */
async function leadKeys(env: Env, user: User) {
  const rows = user.role === "rep"
    ? await env.DB.prepare("SELECT id, name, phone FROM leads WHERE company_id = ? AND assigned_to = ? LIMIT 5000").bind(user.company_id, user.id).all<{ id: string; name: string; phone: string }>()
    : await env.DB.prepare("SELECT id, name, phone FROM leads WHERE company_id = ? LIMIT 5000").bind(user.company_id).all<{ id: string; name: string; phone: string }>();
  return Promise.all(rows.results.map(async (lead) => ({
    key: await numberKey(lead.phone), lead_id: lead.id, name: lead.name, phone_masked: maskPhone(lead.phone),
  })));
}

/** Call metadata from the phone. Idempotent on the phone's call id. Updates the lead's retry/follow-up state. */
async function recordCall(env: Env, user: User, input: Record<string, unknown>) {
  const id = String(input.id ?? "");
  if (!/^c-[\w-]{3,80}$/.test(id)) throw new HttpError(400, "Bad call id.");
  const existing = await env.DB.prepare("SELECT id, lead_id, status FROM calls WHERE id = ? AND company_id = ?").bind(id, user.company_id).first<{ id: string; lead_id: string | null; status: string }>();
  if (existing) return { call_id: existing.id, lead_id: existing.lead_id, status: existing.status, upload: existing.status === "metadata" };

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
  const dueCleared = lead.next_call_at != null && lead.next_call_at <= now + 3_600_000;
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO calls (id, company_id, lead_id, user_id, project_id, phone, direction, started_at, duration_sec, answered, status, rep_note, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(id, user.company_id, lead.id, user.id, lead.project_id, phone, direction, startedAt, duration, answered, hasRecording ? "metadata" : "no_recording", str(input.note, 2000), now, now),
    env.DB.prepare(
      `UPDATE leads SET last_call_at = ?, attempts = ?, stage = CASE WHEN ? = 1 AND stage = 'new' THEN 'contacted' ELSE stage END,
         next_call_at = CASE WHEN ? = 1 THEN NULL ELSE next_call_at END, next_call_reason = CASE WHEN ? = 1 THEN NULL ELSE next_call_reason END, updated_at = ? WHERE id = ?`,
    ).bind(startedAt, answered ? 0 : lead.attempts + 1, answered, dueCleared ? 1 : 0, dueCleared ? 1 : 0, now, lead.id),
  ]);
  await addEvent(env, lead, user.id, "call", { call_id: id, direction, answered: !!answered, duration_sec: duration, first });
  if (answered && lead.stage === "new") await addEvent(env, lead, user.id, "stage", { from: "new", to: "contacted", auto: true });
  if (str(input.note)) await addEvent(env, lead, user.id, "note", { text: str(input.note, 2000) });
  return { call_id: id, lead_id: lead.id, status: hasRecording ? "metadata" : "no_recording", upload: hasRecording };
}

interface LeadState { id: string; company_id: string; project_id: string | null; stage: string; attempts: number; last_call_at: number | null; next_call_at: number | null }

async function storeRecording(env: Env, user: User, callId: string, request: Request) {
  const call = await env.DB.prepare("SELECT id, status, recording_key FROM calls WHERE id = ? AND company_id = ? AND user_id = ?").bind(callId, user.company_id, user.id)
    .first<{ id: string; status: string; recording_key: string | null }>();
  if (!call) throw new HttpError(404, "Send the call details first.");
  if (call.recording_key && call.status !== "metadata") return { ok: true, status: call.status };
  const mime = (request.headers.get("content-type") || "audio/ogg").split(";")[0].trim().toLowerCase();
  if (!AUDIO_EXT[mime]) throw new HttpError(415, "Unsupported audio type.");
  const length = Number(request.headers.get("content-length"));
  if (!length || length > MAX_RECORDING_BYTES) throw new HttpError(413, "Recording is empty or larger than 25 MB.");
  if (!request.body) throw new HttpError(400, "No audio received.");
  const key = `${user.company_id}/${user.id}/${callId}.${AUDIO_EXT[mime]}`;
  // Stream straight into KV (no buffering in the Worker).
  await putRecording(env, key, request.body, mime, length);
  await env.DB.prepare("UPDATE calls SET recording_key = ?, recording_mime = ?, recording_bytes = ?, status = 'uploaded', updated_at = ? WHERE id = ?")
    .bind(key, mime, length, Date.now(), callId).run();
  await enqueue(env, user.company_id, "process_call", callId);
  return { ok: true, status: "uploaded" };
}
