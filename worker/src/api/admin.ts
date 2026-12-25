// Team, settings, projects + knowledge base, dashboard and reports (web CRM).
import { CRITERIA, STAGES, istDay, type Playbook, type RepDayStats } from "../../../shared/domain";
import type { Env, User } from "../env";
import { HttpError, newId, parseJson, str } from "../http";
import { createPairCode, isLeader, requireRole, scope } from "../auth";
import { enqueue } from "../jobs";
import { buildDailyReports, isAgency, repDayStats, reportDayStart, reportPeople } from "../ai/pipeline";
import { extractDocument } from "../ai/gemini";
import { charts } from "./charts";

// ---------- Settings ----------

export interface Settings { upload_policy: "all" | "leads" | "choose"; reps_see_scores: number; stage_labels: string; report_email: string | null; report_hour_ist: number }

export async function getSettings(env: Env, companyId: string): Promise<Settings> {
  const row = await env.DB.prepare("SELECT * FROM settings WHERE company_id = ?").bind(companyId).first<Settings>();
  return row || { upload_policy: "choose", reps_see_scores: 1, stage_labels: "{}", report_email: null, report_hour_ist: 20 };
}

export async function settingsView(env: Env, user: User) {
  const s = await getSettings(env, user.company_id);
  const labels = parseJson<Record<string, string>>(s.stage_labels, {});
  return {
    business_type: isAgency(env) ? "agency" : "real_estate",
    upload_policy: s.upload_policy,
    reps_see_scores: !!s.reps_see_scores,
    report_email: isLeader(user) ? s.report_email : null,
    stages: STAGES.map((st) => ({ id: st.id, label: labels[st.id]?.trim() || st.label, default_label: st.label })),
    criteria: CRITERIA,
  };
}

export async function updateSettings(env: Env, user: User, input: Record<string, unknown>) {
  requireRole(user, "owner");
  const current = await getSettings(env, user.company_id);
  const policy = input.upload_policy ?? current.upload_policy;
  if (!["all", "leads", "choose"].includes(String(policy))) throw new HttpError(400, "Unknown upload policy.");
  let labels = parseJson<Record<string, string>>(current.stage_labels, {});
  if (input.stage_labels && typeof input.stage_labels === "object") {
    labels = Object.fromEntries(Object.entries(input.stage_labels as Record<string, unknown>)
      .filter(([id]) => STAGES.some((s) => s.id === id)).map(([id, v]) => [id, String(v ?? "").slice(0, 40)]));
  }
  await env.DB.prepare(
    `INSERT INTO settings (company_id, upload_policy, reps_see_scores, stage_labels, report_email) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(company_id) DO UPDATE SET upload_policy = excluded.upload_policy, reps_see_scores = excluded.reps_see_scores,
       stage_labels = excluded.stage_labels, report_email = excluded.report_email`,
  ).bind(user.company_id, policy, input.reps_see_scores === undefined ? current.reps_see_scores : input.reps_see_scores ? 1 : 0,
    JSON.stringify(labels), input.report_email === undefined ? current.report_email : str(input.report_email, 200)).run();
  return settingsView(env, user);
}

// ---------- Team ----------

export async function listTeam(env: Env, user: User) {
  const s = scope(user, "u.id");
  const rows = await env.DB.prepare(
    `SELECT u.id, u.email, u.name, u.role, u.manager_id, u.active, u.created_at,
       (SELECT MAX(last_seen_at) FROM devices d WHERE d.user_id = u.id) AS phone_last_seen,
       (SELECT COUNT(*) FROM devices d WHERE d.user_id = u.id) AS phones,
       (SELECT COUNT(*) FROM leads l WHERE l.assigned_to = u.id AND l.archived_at IS NULL AND l.stage NOT IN ('booked','lost')) AS open_leads
     FROM users u WHERE u.company_id = ? AND ${s.sql} ORDER BY u.role, u.name`,
  ).bind(user.company_id, ...s.args).all();
  return rows.results;
}

export async function addMember(env: Env, user: User, input: Record<string, unknown>) {
  requireRole(user, "owner");
  const name = str(input.name, 80);
  if (!name) throw new HttpError(400, "Enter a name.");
  const role = String(input.role || "rep");
  if (!["rep", "manager", "owner"].includes(role)) throw new HttpError(400, "Unknown role.");
  const email = str(input.email, 200)?.toLowerCase() || null;
  if (email && await env.DB.prepare("SELECT id FROM users WHERE lower(email) = ?").bind(email).first()) throw new HttpError(409, "Someone already uses that email.");
  const id = newId("u");
  await env.DB.prepare("INSERT INTO users (id, company_id, email, name, role, manager_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .bind(id, user.company_id, email, name, role, str(input.manager_id), Date.now()).run();
  return { id };
}

export async function updateMember(env: Env, user: User, id: string, input: Record<string, unknown>) {
  requireRole(user, "owner");
  const member = await env.DB.prepare("SELECT * FROM users WHERE id = ? AND company_id = ?").bind(id, user.company_id).first<User>();
  if (!member) throw new HttpError(404, "Team member not found.");
  if (member.id === user.id && (input.active === false || (input.role && input.role !== "owner"))) throw new HttpError(400, "You can't remove your own owner access.");
  const email = input.email === undefined ? member.email : str(input.email, 200)?.toLowerCase() || null;
  await env.DB.prepare("UPDATE users SET name = ?, email = ?, role = ?, manager_id = ?, active = ? WHERE id = ?").bind(
    str(input.name, 80) || member.name, email, ["rep", "manager", "owner"].includes(String(input.role)) ? input.role : member.role,
    input.manager_id === undefined ? member.manager_id : str(input.manager_id), input.active === undefined ? member.active : input.active ? 1 : 0, id,
  ).run();
  if (input.active === false) {
    await env.DB.batch([
      env.DB.prepare("DELETE FROM sessions WHERE user_id = ?").bind(id),
      env.DB.prepare("DELETE FROM devices WHERE user_id = ?").bind(id),
    ]);
  }
}

export async function pairCode(env: Env, user: User, memberId: string) {
  if (memberId !== user.id) requireRole(user, "owner");
  const member = await env.DB.prepare("SELECT id FROM users WHERE id = ? AND company_id = ? AND active = 1").bind(memberId, user.company_id).first();
  if (!member) throw new HttpError(404, "Team member not found.");
  return createPairCode(env, memberId);
}

export async function listDevices(env: Env, user: User) {
  requireRole(user, "owner");
  return (await env.DB.prepare(
    "SELECT d.id, d.user_id, u.name AS user_name, d.label, d.app_version, d.created_at, d.last_seen_at FROM devices d JOIN users u ON u.id = d.user_id WHERE d.company_id = ? ORDER BY d.last_seen_at DESC",
  ).bind(user.company_id).all()).results;
}

export async function removeDevice(env: Env, user: User, id: string) {
  requireRole(user, "owner");
  await env.DB.prepare("DELETE FROM devices WHERE id = ? AND company_id = ?").bind(id, user.company_id).run();
}

// ---------- Projects and knowledge base ----------

export async function listProjects(env: Env, user: User) {
  return (await env.DB.prepare(
    `SELECT p.*, (SELECT COUNT(*) FROM leads l WHERE l.project_id = p.id) AS leads,
       (SELECT COUNT(*) FROM learning_items i WHERE i.project_id = p.id) AS learning_items,
       (SELECT COUNT(*) FROM calls c WHERE c.project_id = p.id AND c.learning = 1 AND c.status = 'ready') AS learning_calls,
       (SELECT version FROM playbooks b WHERE b.id = p.active_playbook_id) AS playbook_version
     FROM projects p WHERE p.company_id = ? ORDER BY p.status, p.name`,
  ).bind(user.company_id).all()).results;
}

export async function saveProject(env: Env, user: User, id: string | null, input: Record<string, unknown>) {
  requireRole(user, "owner", "manager");
  const name = str(input.name, 120);
  if (id) {
    const project = await ownProject(env, user, id);
    await env.DB.prepare("UPDATE projects SET name = ?, city = ?, status = ? WHERE id = ?")
      .bind(name || project.name, input.city === undefined ? project.city : str(input.city, 80), input.status === "archived" ? "archived" : "active", id).run();
    return { id };
  }
  if (!name) throw new HttpError(400, "Enter a project name.");
  const newProject = newId("pr");
  await env.DB.prepare("INSERT INTO projects (id, company_id, name, city, created_at) VALUES (?, ?, ?, ?, ?)")
    .bind(newProject, user.company_id, name, str(input.city, 80), Date.now()).run();
  return { id: newProject };
}

async function ownProject(env: Env, user: User, id: string) {
  const project = await env.DB.prepare("SELECT * FROM projects WHERE id = ? AND company_id = ?").bind(id, user.company_id)
    .first<{ id: string; name: string; city: string | null; learning: number; active_playbook_id: string | null }>();
  if (!project) throw new HttpError(404, "Project not found.");
  return project;
}

export async function knowledge(env: Env, user: User, projectId: string) {
  const project = await ownProject(env, user, projectId);
  const sources = await env.DB.prepare("SELECT id, kind, title, body, created_at FROM project_sources WHERE project_id = ? ORDER BY created_at DESC").bind(projectId).all();
  const counts = await env.DB.prepare("SELECT kind, quality, COUNT(*) AS n FROM learning_items WHERE project_id = ? GROUP BY kind, quality").bind(projectId).all();
  const recent = await env.DB.prepare("SELECT id, kind, text, answer, quality, call_id, created_at FROM learning_items WHERE project_id = ? ORDER BY created_at DESC LIMIT 100").bind(projectId).all();
  const playbooks = await env.DB.prepare("SELECT id, version, status, content, created_at, activated_at FROM playbooks WHERE project_id = ? ORDER BY version DESC").bind(projectId).all<{ content: string }>();
  const building = await env.DB.prepare("SELECT status, error FROM jobs WHERE kind = 'build_playbook' AND ref = ? ORDER BY updated_at DESC LIMIT 1").bind(projectId).first();
  const learningCalls = await env.DB.prepare("SELECT COUNT(*) AS n FROM calls WHERE project_id = ? AND learning = 1 AND status = 'ready'").bind(projectId).first<{ n: number }>();
  return {
    project,
    sources: sources.results,
    learning: { calls: learningCalls?.n ?? 0, counts: counts.results, recent: recent.results },
    playbooks: playbooks.results.map((p) => ({ ...p, content: parseJson<Playbook | null>(p.content, null) })),
    building,
  };
}

export async function addSource(env: Env, user: User, projectId: string, input: Record<string, unknown>) {
  requireRole(user, "owner", "manager");
  await ownProject(env, user, projectId);
  const title = str(input.title, 200);
  const text = str(input.body, 200_000);
  if (!title || !text) throw new HttpError(400, "Add a title and some text.");
  const kind = ["research", "document", "note"].includes(String(input.kind)) ? String(input.kind) : "note";
  const id = newId("src");
  await env.DB.prepare("INSERT INTO project_sources (id, company_id, project_id, kind, title, body, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
    .bind(id, user.company_id, projectId, kind, title, text, user.id, Date.now()).run();
  return { id };
}

/** Brochure / price sheet upload: Gemini reads the PDF or image into Markdown. */
export async function uploadSourceFile(env: Env, user: User, projectId: string, request: Request) {
  requireRole(user, "owner", "manager");
  await ownProject(env, user, projectId);
  const form = await request.formData();
  const file = form.get("file");
  if (!(file instanceof File)) throw new HttpError(400, "Choose a file.");
  if (file.size > 15 * 1024 * 1024) throw new HttpError(413, "Files up to 15 MB, please.");
  const mime = file.type || "application/pdf";
  if (!/^(application\/pdf|image\/|text\/)/.test(mime)) throw new HttpError(400, "Upload a PDF, image or text file.");
  const body = mime.startsWith("text/") ? await file.text() : await extractDocument(env, await file.arrayBuffer(), mime);
  return addSource(env, user, projectId, { kind: "document", title: str(form.get("title")) || file.name, body });
}

export async function deleteSource(env: Env, user: User, projectId: string, sourceId: string) {
  requireRole(user, "owner", "manager");
  await env.DB.prepare("DELETE FROM project_sources WHERE id = ? AND project_id = ? AND company_id = ?").bind(sourceId, projectId, user.company_id).run();
}

export async function requestPlaybook(env: Env, user: User, projectId: string) {
  requireRole(user, "owner", "manager");
  await ownProject(env, user, projectId);
  await enqueue(env, user.company_id, "build_playbook", projectId);
}

export async function editPlaybook(env: Env, user: User, id: string, content: unknown) {
  requireRole(user, "owner", "manager");
  const row = await env.DB.prepare("SELECT status FROM playbooks WHERE id = ? AND company_id = ?").bind(id, user.company_id).first<{ status: string }>();
  if (!row) throw new HttpError(404, "Playbook not found.");
  if (row.status !== "draft") throw new HttpError(400, "Only a draft can be edited. Build a new draft to change an active playbook.");
  if (!content || typeof content !== "object") throw new HttpError(400, "Playbook content is missing.");
  await env.DB.prepare("UPDATE playbooks SET content = ? WHERE id = ?").bind(JSON.stringify(content), id).run();
}

/** "Stop learning": activate a draft; scoring starts with this version. */
export async function activatePlaybook(env: Env, user: User, id: string) {
  requireRole(user, "owner");
  const row = await env.DB.prepare("SELECT project_id, status FROM playbooks WHERE id = ? AND company_id = ?").bind(id, user.company_id).first<{ project_id: string; status: string }>();
  if (!row) throw new HttpError(404, "Playbook not found.");
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare("UPDATE playbooks SET status = 'retired' WHERE project_id = ? AND status = 'active'").bind(row.project_id),
    env.DB.prepare("UPDATE playbooks SET status = 'active', activated_at = ? WHERE id = ?").bind(now, id),
    env.DB.prepare("UPDATE projects SET learning = 0, active_playbook_id = ? WHERE id = ?").bind(id, row.project_id),
  ]);
}

/** Back into learning mode (scoring pauses; the active playbook stays as the base for the next draft). */
export async function setLearning(env: Env, user: User, projectId: string, learning: boolean) {
  requireRole(user, "owner");
  const project = await ownProject(env, user, projectId);
  if (!learning && !project.active_playbook_id) throw new HttpError(400, "Build and activate a playbook first.");
  await env.DB.prepare("UPDATE projects SET learning = ? WHERE id = ?").bind(learning ? 1 : 0, projectId).run();
}

// ---------- Dashboard and reports ----------

function visibleStats(stats: RepDayStats, showScores: boolean): RepDayStats {
  return showScores ? stats : { ...stats, avg_score: null, criteria: {} };
}

export async function reportActivity(env: Env, user: User, day: string) {
  const from = reportDayStart(day);
  const showScores = isLeader(user) || !!(await getSettings(env, user.company_id)).reps_see_scores;
  const people = await reportPeople(env, user.company_id, from, scope(user, "u.id"));
  const activity = await Promise.all(people.map(async person => ({
    ...person,
    stats: visibleStats(await repDayStats(env, user.company_id, person.id, from), showScores),
  })));
  return { day, people: activity };
}

export async function dashboard(env: Env, user: User, day: string) {
  const from = reportDayStart(day);
  const { people: reps } = await reportActivity(env, user, day);
  const ls = scope(user, "assigned_to");
  const pipeline = await env.DB.prepare(`SELECT stage, COUNT(*) AS n FROM leads WHERE company_id = ? AND archived_at IS NULL AND ${ls.sql} GROUP BY stage`).bind(user.company_id, ...ls.args).all();
  const fresh = await env.DB.prepare(`SELECT COUNT(*) AS n FROM leads WHERE company_id = ? AND ${ls.sql} AND created_at >= ? AND created_at < ?`)
    .bind(user.company_id, ...ls.args, from, from + 86_400_000).first<{ n: number }>();
  const unassigned = isLeader(user)
    ? (await env.DB.prepare("SELECT COUNT(*) AS n FROM leads WHERE company_id = ? AND archived_at IS NULL AND assigned_to IS NULL AND stage NOT IN ('booked','lost')").bind(user.company_id).first<{ n: number }>())?.n ?? 0
    : 0;
  return { day, reps, pipeline: pipeline.results, new_leads: fresh?.n ?? 0, unassigned, charts: await charts(env, user, from) };
}

export async function reports(env: Env, user: User, url: URL) {
  const s = scope(user, "r.user_id");
  const where = ["r.company_id = ?", s.sql];
  const args: unknown[] = [user.company_id, ...s.args];
  const day = url.searchParams.get("day");
  if (day) { where.push("r.day = ?"); args.push(day); }
  const rep = url.searchParams.get("rep");
  if (rep) { where.push("r.user_id = ?"); args.push(rep); }
  const rows = await env.DB.prepare(
    `SELECT r.id, r.user_id, u.name AS user_name, r.day, r.stats, r.ai, r.created_at FROM daily_reports r JOIN users u ON u.id = r.user_id
     WHERE ${where.join(" AND ")} ORDER BY r.day DESC, u.name LIMIT 200`,
  ).bind(...args).all<{ stats: string; ai: string | null }>();
  const showScores = isLeader(user) || !!(await getSettings(env, user.company_id)).reps_see_scores;
  return rows.results.map((r) => ({
    ...r,
    stats: visibleStats(parseJson<RepDayStats>(r.stats, {} as RepDayStats), showScores),
    ai: showScores ? parseJson(r.ai, null) : null,
  }));
}

export async function phoneActivity(env: Env, user: User, day: string, repsSeeScores: boolean) {
  const from = reportDayStart(day);
  const canSeeReview = isLeader(user) || repsSeeScores;
  const [summary, calls, report] = await Promise.all([
    repDayStats(env, user.company_id, user.id, from),
    env.DB.prepare(
      `SELECT c.id, c.lead_id, l.name AS lead_name, c.direction, c.started_at, c.duration_sec, c.answered
       FROM calls c LEFT JOIN leads l ON l.id = c.lead_id AND l.company_id = c.company_id
       WHERE c.company_id = ? AND c.user_id = ? AND c.started_at >= ? AND c.started_at < ?
       ORDER BY c.started_at DESC, c.id DESC LIMIT 200`,
    ).bind(user.company_id, user.id, from, from + 86_400_000).all(),
    canSeeReview ? env.DB.prepare("SELECT ai FROM daily_reports WHERE company_id = ? AND user_id = ? AND day = ?")
      .bind(user.company_id, user.id, day).first<{ ai: string | null }>() : null,
  ]);
  return { day, stats: visibleStats(summary, canSeeReview), calls: calls.results, review: parseJson(report?.ai, null) };
}

export async function runReportsNow(env: Env, user: User, day?: string | null) {
  requireRole(user, "owner");
  return { reports: await buildDailyReports(env, user.company_id, day || istDay(Date.now())) };
}
