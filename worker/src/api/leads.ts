import { isStage, maskPhone, normalizePhone, parseIstDay, priorityScore, PURCHASE_INTEREST, todayReason, VISIT_INTEREST, type CallAnalysis, type ImportRow, type LeadInterest } from "../../../shared/domain";
import type { Env, User } from "../env";
import { HttpError, newId, parseJson, sha256, str } from "../http";
import { isLeader, scope } from "../auth";
import { notify } from "../notify";
import { getRecordingBytes, RECORDING_DAYS, streamAudioBytes } from "../recordings";
import { groundedStage } from "../ai/interest";
import { chatView } from "./chats";

export interface LeadRow {
  id: string; company_id: string; project_id: string | null; name: string; phone: string; email: string | null; source: string;
  stage: string; lost_reason: string | null; assigned_to: string | null; budget: string | null; configuration: string | null;
  purpose: string | null; notes: string | null; next_call_at: number | null; next_call_reason: string | null; attempts: number;
  last_call_at: number | null; buyer_potential: number | null; created_at: number; updated_at: number;
  project_name?: string | null; rep_name?: string | null;
  purchase_interest?: string | null; visit_interest?: string | null; last_whatsapp_at?: number | null; archived_at: number | null;
}

/** Reps never receive the real number, only a masked one. */
export function leadView(row: LeadRow, viewer: User) {
  const { phone, company_id: _company, purchase_interest, visit_interest, ...rest } = row;
  const interest: LeadInterest = {
    purchase: parseJson(purchase_interest ?? null, undefined),
    visit: parseJson(visit_interest ?? null, undefined),
  };
  return { ...rest, phone: isLeader(viewer) ? phone : null, phone_masked: maskPhone(phone), interest };
}

/** When someone last opened this lead's WhatsApp chat from QCaller. Whether a message was sent isn't known. */
const LAST_WHATSAPP = `(SELECT MAX(w.created_at) FROM lead_events w WHERE w.lead_id = l.id AND w.kind = 'whatsapp') AS last_whatsapp_at`;

const LEAD_SELECT = `SELECT l.*, p.name AS project_name, u.name AS rep_name, ${LAST_WHATSAPP} FROM leads l
  LEFT JOIN projects p ON p.id = l.project_id LEFT JOIN users u ON u.id = l.assigned_to`;

function latestAiInterest(axis: "purchase" | "visit") {
  return `(SELECT json_set(json_extract(c.analysis, '$.interest.${axis}'), '$.call_at', c.started_at)
    FROM calls c
    WHERE c.lead_id = l.id AND c.company_id = l.company_id AND c.project_id IS l.project_id AND c.status = 'ready'
      AND CASE WHEN json_valid(c.analysis) THEN json_type(c.analysis, '$.interest.${axis}.bucket') = 'text' ELSE 0 END
    ORDER BY c.started_at DESC, c.created_at DESC, c.id DESC LIMIT 1)`;
}

function latestInterest(axis: "purchase" | "visit") {
  const ai = latestAiInterest(axis);
  const stages = axis === "purchase" ? "'interested', 'negotiation', 'booked', 'lost'" : "'visit_booked', 'visit_done', 'lost'";
  const recordedStage = "json_extract(e.data, '$.to')";
  const bucket = axis === "purchase"
    ? `CASE ${recordedStage} WHEN 'interested' THEN 'evaluating' WHEN 'lost' THEN 'declined' ELSE 'buying' END`
    : `CASE ${recordedStage} WHEN 'visit_booked' THEN 'agreed' END`;
  const reason = axis === "purchase"
    ? `CASE ${recordedStage} WHEN 'interested' THEN 'Rep recorded buyer interest.' WHEN 'lost' THEN 'Rep marked the lead lost.' ELSE 'Rep recorded a purchase step.' END`
    : "'Rep recorded a site visit booking.'";
  const manual = `(SELECT json_object('bucket', ${bucket}, 'reason', ${reason}, 'recorded_at', e.created_at)
    FROM lead_events e
    WHERE e.company_id = l.company_id AND e.lead_id = l.id AND e.user_id IS NOT NULL AND e.kind = 'stage'
      AND CASE WHEN json_valid(e.data) THEN ${recordedStage} IN (${stages})
        AND COALESCE(json_extract(e.data, '$.auto'), 0) = 0
        AND (json_type(e.data, '$.project_id') IS NULL OR json_extract(e.data, '$.project_id') IS l.project_id) ELSE 0 END
    ORDER BY e.created_at DESC, e.rowid DESC LIMIT 1)`;
  const effective = `COALESCE(${manual}, ${ai})`;
  return axis === "purchase" ? effective
    : `(CASE WHEN json_type(${effective}, '$.bucket') = 'null' THEN NULL ELSE ${effective} END)`;
}

const LEAD_INTEREST_SELECT = `SELECT l.*, p.name AS project_name, u.name AS rep_name,
  ${latestInterest("purchase")} AS purchase_interest, ${latestInterest("visit")} AS visit_interest, ${LAST_WHATSAPP}
  FROM leads l LEFT JOIN projects p ON p.id = l.project_id LEFT JOIN users u ON u.id = l.assigned_to`;

export async function getLead(env: Env, user: User, id: string): Promise<LeadRow> {
  const s = scope(user, "l.assigned_to");
  const row = await env.DB.prepare(`${LEAD_INTEREST_SELECT} WHERE l.id = ? AND l.company_id = ? AND ${s.sql}`).bind(id, user.company_id, ...s.args).first<LeadRow>();
  if (!row) throw new HttpError(404, "Lead not found.");
  return row;
}

export async function addEvent(env: Env, lead: { id: string; company_id: string }, userId: string | null, kind: string, data: unknown = {}, callId: string | null = null) {
  await env.DB.prepare(`INSERT INTO lead_events (id, company_id, lead_id, user_id, kind, data, created_at)
    SELECT ?, ?, ?, ?, ?, ?, ? WHERE ? IS NULL OR EXISTS (SELECT 1 FROM calls WHERE id = ? AND company_id = ?)`)
    .bind(newId("ev"), lead.company_id, lead.id, userId, kind, JSON.stringify(data), Date.now(), callId, callId, lead.company_id).run();
}

async function checkRep(env: Env, companyId: string, repId: string | null): Promise<string | null> {
  if (!repId) return null;
  const rep = await env.DB.prepare("SELECT id FROM users WHERE id = ? AND company_id = ? AND active = 1").bind(repId, companyId).first();
  if (!rep) throw new HttpError(400, "That team member doesn't exist.");
  return repId;
}

async function checkProject(env: Env, companyId: string, projectId: string | null): Promise<string | null> {
  if (!projectId) return null;
  const project = await env.DB.prepare("SELECT id FROM projects WHERE id = ? AND company_id = ?").bind(projectId, companyId).first();
  if (!project) throw new HttpError(400, "That project doesn't exist.");
  return projectId;
}

export async function createLead(env: Env, user: User, input: Record<string, unknown>, source = "manual"): Promise<LeadRow> {
  const phone = normalizePhone(str(input.phone));
  if (!phone) throw new HttpError(400, "Enter a valid phone number.");
  const duplicate = await env.DB.prepare("SELECT id FROM leads WHERE company_id = ? AND phone = ?").bind(user.company_id, phone).first<{ id: string }>();
  if (duplicate) throw new HttpError(409, "A lead with this phone number already exists.");
  // Reps can add walk-in leads, always assigned to themselves.
  const assigned = isLeader(user) ? await checkRep(env, user.company_id, str(input.assigned_to)) : user.id;
  const now = Date.now();
  const id = newId("ld");
  await env.DB.prepare(
    `INSERT INTO leads (id, company_id, project_id, name, phone, email, source, stage, assigned_to, budget, configuration, purpose, notes, created_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'new', ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(id, user.company_id, await checkProject(env, user.company_id, str(input.project_id)), str(input.name, 120) || "Unknown", phone, str(input.email, 200),
    str(input.source, 60) || source, assigned, str(input.budget, 120), str(input.configuration, 120), str(input.purpose, 120), str(input.notes), user.id, now, now).run();
  const lead = { id, company_id: user.company_id };
  await addEvent(env, lead, user.id, "created", { source: str(input.source, 60) || source });
  if (assigned && assigned !== user.id) await announceAssignment(env, user.company_id, assigned, [id]);
  return getLead(env, user, id);
}

async function announceAssignment(env: Env, companyId: string, repId: string, leadIds: string[]) {
  if (!leadIds.length) return;
  const first = await env.DB.prepare("SELECT name FROM leads WHERE id = ?").bind(leadIds[0]).first<{ name: string }>();
  await notify(env, companyId, repId, "lead_assigned",
    leadIds.length === 1 ? "New lead to call" : `${leadIds.length} new leads to call`,
    leadIds.length === 1 ? `${first?.name ?? "A lead"} is waiting in Today's calls.` : "They're waiting in Today's calls.",
    { lead_id: leadIds.length === 1 ? leadIds[0] : null });
}

const LEAD_PAGE_SIZE = 200;

async function queryLeads(env: Env, user: User, url: URL, after?: string) {
  const s = scope(user, "l.assigned_to");
  const where = ["l.company_id = ?", s.sql];
  const args: unknown[] = [user.company_id, ...s.args];
  const filter = (param: string, column: string) => {
    const value = url.searchParams.get(param);
    if (value) { where.push(`${column} = ?`); args.push(value); }
  };
  where.push(url.searchParams.get("archived") ? "l.archived_at IS NOT NULL" : "l.archived_at IS NULL");
  filter("stage", "l.stage");
  filter("project", "l.project_id");
  filter("rep", "l.assigned_to");
  filter("source", "l.source");
  const interest = url.searchParams.get("interest");
  if (interest) {
    const axis = Object.hasOwn(PURCHASE_INTEREST, interest) ? "purchase" : Object.hasOwn(VISIT_INTEREST, interest) ? "visit" : null;
    if (!axis) throw new HttpError(400, "Unknown buyer interest category.");
    where.push(`json_extract(${latestInterest(axis)}, '$.bucket') = ?`);
    args.push(interest);
  }
  if (url.searchParams.get("unassigned")) where.push("l.assigned_to IS NULL");
  const q = url.searchParams.get("q")?.trim();
  if (q) {
    const digits = q.replace(/\D/g, "");
    where.push(digits.length >= 4 && isLeader(user) ? "(l.name LIKE ? OR l.phone LIKE ?)" : "l.name LIKE ?");
    args.push(`%${q}%`);
    if (digits.length >= 4 && isLeader(user)) args.push(`%${digits}%`);
  }
  if (after !== undefined) {
    where.push("l.id > ?");
    args.push(after);
  }
  const order = after === undefined ? "l.updated_at DESC" : "l.id";
  const limit = after === undefined ? 1000 : LEAD_PAGE_SIZE + 1;
  const rows = await env.DB.prepare(
    `${LEAD_INTEREST_SELECT} WHERE ${where.join(" AND ")} ORDER BY ${order} LIMIT ?`,
  ).bind(...args, limit).all<LeadRow>();
  return rows.results;
}

export async function listLeads(env: Env, user: User, url: URL) {
  return (await queryLeads(env, user, url)).map((row) => leadView(row, user));
}

export async function listLeadPage(env: Env, user: User, url: URL) {
  const rows = await queryLeads(env, user, url, url.searchParams.get("after") ?? "");
  const page = rows.slice(0, LEAD_PAGE_SIZE);
  return {
    items: page.map((row) => leadView(row, user)),
    next_cursor: rows.length > LEAD_PAGE_SIZE ? page[page.length - 1]!.id : null,
  };
}

export async function updateLead(env: Env, user: User, id: string, input: Record<string, unknown>, callId?: string) {
  const lead = await getLead(env, user, id);
  const sets: string[] = [];
  const args: unknown[] = [];
  const events: [string, unknown][] = [];
  const closed = input.stage === "booked" || input.stage === "lost";
  if (input.stage !== undefined) {
    if (!isStage(input.stage)) throw new HttpError(400, "Unknown stage.");
    if (input.stage === "lost" && !str(input.lost_reason)) throw new HttpError(400, "Say why the lead was lost.");
    sets.push("stage = ?", "lost_reason = ?");
    args.push(input.stage, input.stage === "lost" ? str(input.lost_reason, 300) : null);
    if (input.stage !== lead.stage || input.stage_confirmed === true) {
      events.push(["stage", { from: lead.stage, to: input.stage, reason: str(input.lost_reason, 300),
        call_id: callId,
        project_id: input.project_id !== undefined ? str(input.project_id) : lead.project_id }]);
    }
    if (closed) sets.push("next_call_at = NULL", "next_call_reason = NULL");
  }
  if (input.assigned_to !== undefined) {
    if (!isLeader(user)) throw new HttpError(403, "Only the owner can reassign leads.");
    const rep = await checkRep(env, user.company_id, str(input.assigned_to));
    sets.push("assigned_to = ?");
    args.push(rep);
    if (rep !== lead.assigned_to) events.push(["assigned", { to: rep }]);
  }
  if (input.project_id !== undefined) { sets.push("project_id = ?"); args.push(await checkProject(env, user.company_id, str(input.project_id))); }
  if (input.next_call_at !== undefined && !closed) {
    const at = input.next_call_at == null ? null : Number(input.next_call_at);
    if (at != null && !Number.isFinite(at)) throw new HttpError(400, "Bad follow-up time.");
    const reason = at == null ? null : input.next_call_reason === undefined
      ? lead.next_call_reason : str(input.next_call_reason, 200);
    sets.push("next_call_at = ?");
    args.push(at);
    if (at != null && input.next_call_reason === undefined) {
      sets.push("next_call_reason = COALESCE(next_call_reason, 'Follow-up')");
    } else {
      sets.push("next_call_reason = ?");
      args.push(at == null ? null : reason || "Follow-up");
    }
    events.push(["followup", { at, reason, call_id: callId }]);
  }
  for (const field of ["name", "email", "budget", "configuration", "purpose", "notes"] as const) {
    if (input[field] !== undefined) {
      if (field === "name" && !str(input.name)) throw new HttpError(400, "Name can't be empty.");
      sets.push(`${field} = ?`);
      args.push(str(input[field], field === "notes" ? 4000 : 200));
    }
  }
  if (input.archived !== undefined && !!input.archived !== (lead.archived_at != null)) {
    if (!isLeader(user)) throw new HttpError(403, "Only the owner can archive leads.");
    sets.push("archived_at = ?");
    args.push(input.archived ? Date.now() : null);
    events.push([input.archived ? "archived" : "restored", {}]);
  }
  if (input.phone !== undefined) {
    if (!isLeader(user)) throw new HttpError(403, "Only the owner can change phone numbers.");
    const phone = normalizePhone(str(input.phone));
    if (!phone) throw new HttpError(400, "Enter a valid phone number.");
    sets.push("phone = ?");
    args.push(phone);
  }
  if (!sets.length) return leadView(lead, user);
  const now = Date.now();
  // A lost response can cause a phone to retry after another rep has made a correction.
  const receipt = callId ? `ev_rep_${await sha256(JSON.stringify([lead.company_id, callId, input]))}` : null;
  const guard = `? IS NULL OR (
    EXISTS (SELECT 1 FROM calls WHERE id = ? AND company_id = ? AND lead_id = ?)
    AND NOT EXISTS (SELECT 1 FROM lead_events WHERE id = ?)
  )`;
  const guardArgs = [callId ?? null, callId ?? null, lead.company_id, id, receipt];
  const changes = [
    env.DB.prepare(`UPDATE leads SET ${sets.join(", ")}, updated_at = ? WHERE id = ? AND company_id = ? AND (${guard})`)
      .bind(...args, now, id, lead.company_id, ...guardArgs),
    ...events.map(([kind, data]) => env.DB.prepare(
      `INSERT INTO lead_events (id, company_id, lead_id, user_id, kind, data, created_at)
       SELECT ?, ?, ?, ?, ?, ?, ? WHERE ${guard}`,
    ).bind(newId("ev"), lead.company_id, lead.id, user.id, kind, JSON.stringify(data), now, ...guardArgs)),
  ];
  if (receipt) {
    changes.push(env.DB.prepare(
      `INSERT INTO lead_events (id, company_id, lead_id, user_id, kind, data, created_at)
       SELECT ?, ?, ?, ?, 'rep_details', ?, ? WHERE ${guard}`,
    ).bind(receipt, lead.company_id, lead.id, user.id, JSON.stringify({ call_id: callId }), now, ...guardArgs));
  }
  await env.DB.batch(changes);
  const newRep = events.find(([k]) => k === "assigned")?.[1] as { to: string | null } | undefined;
  if (newRep?.to && newRep.to !== user.id) await announceAssignment(env, user.company_id, newRep.to, [id]);
  return leadView(await getLead(env, user, id), user);
}

/** A call's note, once: the phone sends it again when a reply gets lost. */
export async function addCallNote(env: Env, lead: { id: string; company_id: string }, userId: string, callId: string, text: string) {
  const id = `ev_note_${await sha256(JSON.stringify([lead.company_id, callId, text]))}`;
  await env.DB.prepare(`INSERT OR IGNORE INTO lead_events (id, company_id, lead_id, user_id, kind, data, created_at)
    SELECT ?, ?, ?, ?, 'note', ?, ? WHERE EXISTS (SELECT 1 FROM calls WHERE id = ? AND company_id = ? AND lead_id = ?)`)
    .bind(id, lead.company_id, lead.id, userId, JSON.stringify({ call_id: callId, text }), Date.now(), callId, lead.company_id, lead.id).run();
}

export async function addNote(env: Env, user: User, id: string, text: string | null, callId: string | null = null) {
  if (!text) throw new HttpError(400, "Write a note first.");
  const lead = await getLead(env, user, id);
  if (callId) await addCallNote(env, lead, user.id, callId, text.slice(0, 2000));
  else await addEvent(env, lead, user.id, "note", { text: text.slice(0, 4000) });
  await env.DB.prepare("UPDATE leads SET updated_at = ? WHERE id = ?").bind(Date.now(), id).run();
}

export async function assignMany(env: Env, user: User, ids: string[], repId: string | null) {
  if (!isLeader(user)) throw new HttpError(403, "Only the owner can assign leads.");
  const rep = await checkRep(env, user.company_id, repId);
  const changed: string[] = [];
  for (const id of ids.slice(0, 1000)) {
    const lead = await env.DB.prepare("SELECT id, company_id, assigned_to FROM leads WHERE id = ? AND company_id = ?").bind(id, user.company_id).first<{ id: string; company_id: string; assigned_to: string | null }>();
    if (!lead || lead.assigned_to === rep) continue;
    await env.DB.prepare("UPDATE leads SET assigned_to = ?, updated_at = ? WHERE id = ?").bind(rep, Date.now(), id).run();
    await addEvent(env, lead, user.id, "assigned", { to: rep });
    changed.push(id);
  }
  if (rep && rep !== user.id) await announceAssignment(env, user.company_id, rep, changed);
  return changed.length;
}

/** Bulk import of rows already checked in the browser; re-validated here. Existing phone numbers are skipped. */
export async function importLeads(env: Env, user: User, rows: ImportRow[], defaults: { project_id?: string | null; assigned_to?: string | null; source?: string | null }) {
  if (!isLeader(user)) throw new HttpError(403, "Only the owner can import leads.");
  if (!Array.isArray(rows) || rows.length > 5000) throw new HttpError(400, "Send between 1 and 5000 rows.");
  const projects = await env.DB.prepare("SELECT id, name FROM projects WHERE company_id = ?").bind(user.company_id).all<{ id: string; name: string }>();
  const team = await env.DB.prepare("SELECT id, name, email FROM users WHERE company_id = ? AND active = 1").bind(user.company_id).all<{ id: string; name: string; email: string | null }>();
  const projectFor = (name?: string) => name ? projects.results.find((p) => p.name.toLowerCase().includes(name.toLowerCase()) || name.toLowerCase().includes(p.name.toLowerCase()))?.id ?? null : null;
  const repFor = (name?: string) => name ? team.results.find((u) => u.name.toLowerCase() === name.toLowerCase() || u.email?.toLowerCase() === name.toLowerCase())?.id ?? null : null;
  const defaultProject = await checkProject(env, user.company_id, defaults.project_id ?? null);
  const defaultRep = await checkRep(env, user.company_id, defaults.assigned_to ?? null);
  const skipped: { phone: string; reason: string }[] = [];
  const byRep = new Map<string, string[]>();
  let created = 0;
  const now = Date.now();
  for (const row of rows) {
    const phone = normalizePhone(row?.phone);
    if (!phone) { skipped.push({ phone: String(row?.phone ?? ""), reason: "Invalid phone" }); continue; }
    const id = newId("ld");
    const rep = repFor(row.rep) ?? defaultRep;
    const result = await env.DB.prepare(
      `INSERT OR IGNORE INTO leads (id, company_id, project_id, name, phone, email, source, stage, assigned_to, budget, configuration, notes, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'new', ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(id, user.company_id, projectFor(row.project) ?? defaultProject, str(row.name, 120) || "Unknown", phone, str(row.email, 200),
      str(row.source, 60) || str(defaults.source, 60) || "import", rep, str(row.budget, 120), str(row.configuration, 120), str(row.notes), user.id, now, now).run();
    if (!result.meta.changes) { skipped.push({ phone, reason: "Already in the CRM" }); continue; }
    created++;
    await addEvent(env, { id, company_id: user.company_id }, user.id, "import", {});
    if (rep && rep !== user.id) byRep.set(rep, [...(byRep.get(rep) || []), id]);
  }
  for (const [rep, ids] of byRep) await announceAssignment(env, user.company_id, rep, ids);
  return { created, skipped };
}

/** Today's calls for one person, sorted by priority. */
export async function todayList(env: Env, user: User, now = Date.now()) {
  const rows = await env.DB.prepare(`${LEAD_SELECT} WHERE l.company_id = ? AND l.assigned_to = ? AND l.archived_at IS NULL AND l.stage NOT IN ('booked', 'lost')`)
    .bind(user.company_id, user.id).all<LeadRow>();
  return rows.results
    .map((row) => ({ row, reason: todayReason(row, now), priority: priorityScore(row, now) }))
    .filter((item) => item.reason)
    .sort((a, b) => b.priority - a.priority)
    .map(({ row, reason, priority }) => ({ ...leadView(row, user), reason, priority }));
}

// ---------- Calls ----------

export interface CallRow {
  id: string; company_id: string; lead_id: string | null; user_id: string; project_id: string | null; phone: string; direction: string;
  started_at: number; duration_sec: number; answered: number; recording_key: string | null; status: string; error: string | null;
  learning: number; transcript: string | null; summary: string | null; analysis: string | null; score: number | null; rep_note: string | null;
  lead_name?: string | null; rep_name?: string | null; project_name?: string | null;
}

const CALL_SELECT = `SELECT c.*, l.name AS lead_name, u.name AS rep_name, p.name AS project_name FROM calls c
  LEFT JOIN leads l ON l.id = c.lead_id LEFT JOIN users u ON u.id = c.user_id LEFT JOIN projects p ON p.id = c.project_id`;

/** Hides scores from reps when the owner turned that off; masks numbers for reps. */
export function callView(row: CallRow, viewer: User, repsSeeScores: boolean, full = false) {
  const analysis = parseJson<CallAnalysis | null>(row.analysis, null);
  if (analysis) analysis.suggested_stage = groundedStage(analysis.suggested_stage, analysis.interest);
  const hideScores = !isLeader(viewer) && !repsSeeScores;
  const { company_id: _c, recording_key, phone, transcript, analysis: _a, ...rest } = row;
  return {
    ...rest,
    phone: isLeader(viewer) ? phone : null,
    phone_masked: maskPhone(phone),
    has_recording: !!recording_key && row.status !== "metadata",
    score: hideScores ? null : row.score,
    analysis: analysis && hideScores ? { ...analysis, scores: undefined, evidence: undefined, tips: undefined, wrong_facts: undefined } : analysis,
    ...(full ? { transcript: parseJson(transcript, []) } : {}),
  };
}

export async function listCalls(env: Env, user: User, url: URL, repsSeeScores: boolean) {
  const s = scope(user, "c.user_id");
  const where = ["c.company_id = ?", s.sql];
  const args: unknown[] = [user.company_id, ...s.args];
  for (const [param, column] of [["rep", "c.user_id"], ["project", "c.project_id"], ["status", "c.status"], ["lead", "c.lead_id"]] as const) {
    const value = url.searchParams.get(param);
    if (value) { where.push(`${column} = ?`); args.push(value); }
  }
  const answered = url.searchParams.get("answered");
  if (answered === "1") where.push("c.answered = 1");
  const from = Number(url.searchParams.get("from"));
  if (from) { where.push("c.started_at >= ?"); args.push(from); }
  const day = url.searchParams.get("day");
  if (day) {
    const start = parseIstDay(day);
    if (start === null) throw new HttpError(400, "Choose a valid call date.");
    where.push("c.started_at >= ? AND c.started_at < ?");
    args.push(start, start + 86_400_000);
  }
  const rows = await env.DB.prepare(`${CALL_SELECT} WHERE ${where.join(" AND ")} ORDER BY c.started_at DESC LIMIT 500`).bind(...args).all<CallRow>();
  return rows.results.map((r) => callView(r, user, repsSeeScores));
}

export async function getCall(env: Env, user: User, id: string): Promise<CallRow> {
  const s = scope(user, "c.user_id");
  const row = await env.DB.prepare(`${CALL_SELECT} WHERE c.id = ? AND c.company_id = ? AND ${s.sql}`).bind(id, user.company_id, ...s.args).first<CallRow>();
  if (!row) throw new HttpError(404, "Call not found.");
  return row;
}

export async function leadDetail(env: Env, user: User, id: string, repsSeeScores: boolean) {
  const lead = await getLead(env, user, id);
  const events = await env.DB.prepare(
    "SELECT e.id, e.kind, e.data, e.created_at, u.name AS user_name FROM lead_events e LEFT JOIN users u ON u.id = e.user_id WHERE e.lead_id = ? ORDER BY e.created_at DESC LIMIT 200",
  ).bind(id).all<{ id: string; kind: string; data: string; created_at: number; user_name: string | null }>();
  const calls = await env.DB.prepare(`${CALL_SELECT} WHERE c.lead_id = ? ORDER BY c.started_at DESC LIMIT 100`).bind(id).all<CallRow>();
  return {
    lead: leadView(lead, user),
    chat: await chatView(env, id),
    events: events.results.map((e) => ({ ...e, data: parseJson(e.data, {}) })),
    calls: calls.results.filter((c) => isLeader(user) || c.user_id === user.id).map((c) => callView(c, user, repsSeeScores, true)),
  };
}

/** Streams a recording with HTTP Range support so the audio player can seek. */
export async function streamRecording(env: Env, call: CallRow, request: Request): Promise<Response> {
  if (!call.recording_key) throw new HttpError(404, "This call has no recording.");
  // KV has no ranged reads; recordings are at most 25 MiB, so read it whole and slice.
  const object = await getRecordingBytes(env, call.recording_key);
  if (!object) throw new HttpError(404, `Recording is no longer stored (recordings are kept ${RECORDING_DAYS} days).`);
  return streamAudioBytes(object.bytes, object.type, request);
}
