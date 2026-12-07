import { CRITERIA, STAGE_IDS, isStage, istDay, overallScore, stageLabel, type CallAnalysis, type Playbook, type RepDayStats, startOfIstDay } from "../../../shared/domain";
import type { Env } from "../env";
import { newId, parseJson } from "../http";
import { deleteFile, GeminiError, generateJson, MODELS, transcribe, uploadAudio, type RawLine } from "./gemini";
import { notify } from "../notify";
import { getRecording, RECORDING_DAYS } from "../recordings";

interface CallRow {
  id: string; company_id: string; lead_id: string | null; user_id: string; project_id: string | null; phone: string;
  direction: string; started_at: number; duration_sec: number; recording_key: string | null; recording_mime: string | null;
  recording_bytes: number | null; status: string; learning: number;
}

export interface Line { sec: number; speaker: string; text: string } // "Rep" | "Customer", or the voice label (S1, S2) when the rep is unclear

interface AnalysisReply extends CallAnalysis {
  rep_speaker?: string;
  sales_call?: boolean;
  learning_items?: { kind: "question" | "objection" | "fact" | "pitch"; text: string; answer?: string; quality?: string }[];
}

const SYSTEM = `You are QCaller Enterprise's sales-call analyst for an Indian real-estate developer.
Calls are in Hindi, English or Hinglish. Write everything you produce in clear, simple English.
Be specific and fair. Quote the transcript briefly as evidence. Never invent facts that are not in the transcript or the playbook.`;

/** Full processing of one uploaded call. Throws GeminiError for retryable failures. */
export async function processCall(env: Env, callId: string): Promise<void> {
  const call = await env.DB.prepare("SELECT * FROM calls WHERE id = ?").bind(callId).first<CallRow>();
  if (!call || !call.recording_key) return;
  const set = (fields: Record<string, unknown>) => {
    const keys = Object.keys(fields);
    return env.DB.prepare(`UPDATE calls SET ${keys.map((k) => `${k} = ?`).join(", ")}, updated_at = ? WHERE id = ?`)
      .bind(...keys.map((k) => fields[k]), Date.now(), callId).run();
  };

  // 1. Transcribe (audio streams from KV to Gemini's Files API).
  await set({ status: "transcribing", error: null });
  const object = await getRecording(env, call.recording_key);
  if (!object) {
    await set({ status: "failed", error: `Recording file is missing (recordings are kept ${RECORDING_DAYS} days).` });
    return;
  }
  const mime = call.recording_mime || object.type || "audio/ogg";
  const file = await uploadAudio(env, object.body, object.size, mime);
  let raw: RawLine[];
  try {
    raw = (await transcribe(env, file, call.duration_sec)).lines;
  } finally {
    await deleteFile(env, file.name);
  }
  if (!raw.length) {
    await set({ status: "ready", transcript: "[]", summary: "No speech was heard in this recording." });
    return;
  }

  // 2. Analyse with the lead, project and (if not learning) the active playbook.
  await set({ status: "analysing" });
  const lead = call.lead_id
    ? await env.DB.prepare("SELECT name, stage, budget, configuration, purpose, notes FROM leads WHERE id = ?").bind(call.lead_id).first<Record<string, string | null>>()
    : null;
  const project = call.project_id
    ? await env.DB.prepare("SELECT id, name, city, learning, active_playbook_id FROM projects WHERE id = ?").bind(call.project_id).first<{ id: string; name: string; city: string | null; learning: number; active_playbook_id: string | null }>()
    : null;
  const playbookRow = project?.active_playbook_id
    ? await env.DB.prepare("SELECT content FROM playbooks WHERE id = ?").bind(project.active_playbook_id).first<{ content: string }>()
    : null;
  const playbook = playbookRow ? parseJson<Playbook | null>(playbookRow.content, null) : null;
  const learning = !project || project.learning === 1 || !playbook;
  const timed = raw.some((l) => l.sec > 0);
  const transcriptText = raw.map((l) => `${timed ? `[${l.sec}s] ` : ""}${l.speaker || "?"}: ${l.text}`).join("\n");
  const prompt = [
    `Current time (IST): ${new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 16).replace("T", " ")}`,
    `Call: ${call.direction === "out" ? "the rep called the customer" : "the customer called the rep"}, ${Math.round(call.duration_sec / 60)} min.`,
    project ? `Project: ${project.name}${project.city ? ", " + project.city : ""}.` : "Project: not set.",
    lead ? `Lead before this call: ${JSON.stringify(lead)}` : "",
    playbook && !learning ? `PLAYBOOK (the truth to check the rep against):\n${JSON.stringify(playbook)}` : "",
    `TRANSCRIPT (speaker labels S1, S2, ... come from voice diarization; work out which one is the sales rep):\n${transcriptText}`,
    `Return one JSON object with these keys:
- sales_call: true if this is a conversation with a property buyer or prospect, false for anything else (colleagues, vendors, personal, wrong number)
- rep_speaker: the label of the sales rep (e.g. "S1"), or "" if unclear
- summary: 2-4 sentences
- needs: {budget, configuration, timeline, purpose, financing} with only what the customer said
- buyer_potential: 1-10 (fit, funds, timing, willingness for a next step)
- suggested_stage: one of ${STAGE_IDS.join(", ")}
- next_call_at: ISO 8601 IST time if a callback or visit time was agreed or implied, else omit
- next_step: one line
${learning
    ? `- learning_items: up to 15 items the company can learn from: {kind: "question"|"objection"|"fact"|"pitch", text, answer (what the rep replied), quality: "good"|"weak"|"wrong"}`
    : `- scores: {${CRITERIA.map((c) => `${c.id}: 1-10 (${c.label}: ${c.hint})`).join("; ")}}
- evidence: {facts, discovery, objections, next_step} each a short quote
- wrong_facts: [{said, correct}] for every claim that contradicts the playbook
- tips: 2-3 concrete, kind tips for the rep for their next call`}`,
  ].filter(Boolean).join("\n\n");

  const reply = await generateJson<AnalysisReply>(env, env.ANALYSIS_MODEL ? [env.ANALYSIS_MODEL] : MODELS.analysis, SYSTEM, prompt, 150_000);
  if (!reply.summary) console.warn("analysis reply without summary", callId, Object.keys(reply).join(","));
  const repLabel = String(reply.rep_speaker || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  const lines: Line[] = raw.map((l) => ({
    sec: l.sec,
    speaker: !l.speaker || !repLabel ? l.speaker : l.speaker === repLabel ? "Rep" : "Customer",
    text: l.text,
  }));
  // Calls with colleagues, vendors or family are kept but never scored or learnt from.
  const salesCall = reply.sales_call !== false;
  const scoring = !learning && salesCall;
  const analysis: CallAnalysis = {
    summary: String(reply.summary || ""),
    sales_call: salesCall,
    needs: reply.needs || {},
    buyer_potential: clamp(reply.buyer_potential, 1, 10) ?? 5,
    suggested_stage: isStage(reply.suggested_stage) ? reply.suggested_stage : undefined,
    next_call_at: reply.next_call_at,
    next_step: reply.next_step,
    ...(!scoring ? {} : {
      scores: Object.fromEntries(CRITERIA.map((c) => [c.id, clamp(reply.scores?.[c.id], 1, 10)]).filter(([, v]) => v != null)),
      evidence: reply.evidence,
      wrong_facts: Array.isArray(reply.wrong_facts) ? reply.wrong_facts.slice(0, 10) : [],
      tips: Array.isArray(reply.tips) ? reply.tips.slice(0, 3).map(String) : [],
    }),
  };
  const score = scoring ? overallScore(analysis.scores || {}) : null;

  // 3. Save the call, feed learning mode, and update the lead.
  const now = Date.now();
  const statements: D1PreparedStatement[] = [
    env.DB.prepare("UPDATE calls SET status = 'ready', transcript = ?, summary = ?, analysis = ?, score = ?, learning = ?, error = NULL, updated_at = ? WHERE id = ?")
      .bind(JSON.stringify(lines), analysis.summary, JSON.stringify(analysis), score, learning && salesCall ? 1 : 0, now, callId),
  ];
  if (learning && salesCall && project && Array.isArray(reply.learning_items)) {
    for (const item of reply.learning_items.slice(0, 15)) {
      if (!item?.text || !["question", "objection", "fact", "pitch"].includes(item.kind)) continue;
      statements.push(env.DB.prepare("INSERT INTO learning_items (id, company_id, project_id, call_id, kind, text, answer, quality, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .bind(newId("li"), call.company_id, project.id, callId, item.kind, String(item.text).slice(0, 1000), item.answer ? String(item.answer).slice(0, 1500) : null, item.quality || null, now));
    }
  }
  if (call.lead_id) {
    const nextAt = analysis.next_call_at ? Date.parse(analysis.next_call_at.includes("+") || analysis.next_call_at.endsWith("Z") ? analysis.next_call_at : analysis.next_call_at + "+05:30") : NaN;
    statements.push(env.DB.prepare(
      `UPDATE leads SET buyer_potential = ?, budget = COALESCE(budget, ?), configuration = COALESCE(configuration, ?), purpose = COALESCE(purpose, ?),
         next_call_at = CASE WHEN ? > ? AND (next_call_at IS NULL OR next_call_at < ?) THEN ? ELSE next_call_at END,
         next_call_reason = CASE WHEN ? > ? AND (next_call_at IS NULL OR next_call_at < ?) THEN ? ELSE next_call_reason END,
         updated_at = ? WHERE id = ?`,
    ).bind(
      analysis.buyer_potential, analysis.needs.budget || null, analysis.needs.configuration || null, analysis.needs.purpose || null,
      nextAt || 0, now, now, nextAt || null,
      nextAt || 0, now, now, analysis.next_step || "Follow-up agreed on the call",
      now, call.lead_id,
    ));
    statements.push(env.DB.prepare("INSERT INTO lead_events (id, company_id, lead_id, user_id, kind, data, created_at) VALUES (?, ?, ?, NULL, 'call_analysed', ?, ?)")
      .bind(newId("ev"), call.company_id, call.lead_id, JSON.stringify({ call_id: callId, summary: analysis.summary, score, suggested_stage: analysis.suggested_stage }), now));
  }
  await env.DB.batch(statements);

  if (score != null) {
    const settings = await env.DB.prepare("SELECT reps_see_scores FROM settings WHERE company_id = ?").bind(call.company_id).first<{ reps_see_scores: number }>();
    if (settings?.reps_see_scores) {
      await notify(env, call.company_id, call.user_id, "call_scored", `Call scored ${score}/100`, analysis.tips?.[0] || analysis.summary, { lead_id: call.lead_id, call_id: callId });
    }
  }
}

const clamp = (value: unknown, min: number, max: number): number | undefined => {
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(min, Math.min(max, Math.round(n))) : undefined;
};

// ---------- Playbook ----------

export async function buildPlaybook(env: Env, projectId: string): Promise<string> {
  const project = await env.DB.prepare("SELECT * FROM projects WHERE id = ?").bind(projectId).first<{ id: string; company_id: string; name: string; city: string | null; active_playbook_id: string | null }>();
  if (!project) throw new GeminiError("Project not found", false);
  const sources = await env.DB.prepare("SELECT kind, title, body FROM project_sources WHERE project_id = ? ORDER BY created_at").bind(projectId).all<{ kind: string; title: string; body: string }>();
  const items = await env.DB.prepare("SELECT kind, text, answer, quality FROM learning_items WHERE project_id = ? ORDER BY created_at DESC LIMIT 400").bind(projectId).all<{ kind: string; text: string; answer: string | null; quality: string | null }>();
  const previous = project.active_playbook_id
    ? await env.DB.prepare("SELECT content FROM playbooks WHERE id = ?").bind(project.active_playbook_id).first<{ content: string }>()
    : null;
  const prompt = [
    `Build a sales playbook for the project "${project.name}"${project.city ? " in " + project.city : ""}.`,
    `Use the RESEARCH and DOCUMENTS as the source of truth for facts and prices (keep their dates). Use the CALL LEARNINGS to find what buyers really ask and object to, which answers worked ("good") and which claims were wrong.`,
    `If a call learning contradicts the research, trust the research and add the wrong claim to dont_say.`,
    previous ? `PREVIOUS PLAYBOOK (improve it, keep what is still right):\n${previous.content}` : "",
    `RESEARCH AND DOCUMENTS:\n${sources.results.map((s) => `## ${s.title} (${s.kind})\n${s.body}`).join("\n\n").slice(0, 120_000) || "(none yet)"}`,
    `CALL LEARNINGS (${items.results.length}):\n${items.results.map((i) => `- [${i.kind}${i.quality ? ", " + i.quality : ""}] ${i.text}${i.answer ? " → rep said: " + i.answer : ""}`).join("\n").slice(0, 60_000) || "(none yet)"}`,
    `Return JSON: {overview, facts: [{topic, fact, source}], pricing: [{item, detail, asOf}], pitch: [steps of a good call], faqs: [{q, a}], objections: [{objection, answer}], dont_say: [..], rubric: {${CRITERIA.map((c) => `${c.id}: what a 9/10 looks like for this project`).join(", ")}}}. English. Answers must be truthful and short enough to say on a call.`,
  ].filter(Boolean).join("\n\n");
  const content = await generateJson<Playbook>(env, env.PLAYBOOK_MODEL ? [env.PLAYBOOK_MODEL] : MODELS.playbook, SYSTEM, prompt, 240_000);
  const version = ((await env.DB.prepare("SELECT MAX(version) AS v FROM playbooks WHERE project_id = ?").bind(projectId).first<{ v: number | null }>())?.v || 0) + 1;
  const id = newId("pb");
  await env.DB.prepare("INSERT INTO playbooks (id, company_id, project_id, version, status, content, created_at) VALUES (?, ?, ?, ?, 'draft', ?, ?)")
    .bind(id, project.company_id, projectId, version, JSON.stringify(content), Date.now()).run();
  return id;
}

// ---------- Daily report ----------

export async function repDayStats(env: Env, userId: string, day: string): Promise<RepDayStats> {
  const from = startOfIstDay(Date.parse(`${day}T12:00:00+05:30`));
  const to = from + 86_400_000;
  const calls = await env.DB.prepare("SELECT duration_sec, answered, analysis, score FROM calls WHERE user_id = ? AND started_at >= ? AND started_at < ?")
    .bind(userId, from, to).all<{ duration_sec: number; answered: number; analysis: string | null; score: number | null }>();
  const events = await env.DB.prepare(
    "SELECT kind, data FROM lead_events WHERE user_id = ? AND created_at >= ? AND created_at < ? AND kind IN ('stage', 'call')",
  ).bind(userId, from, to).all<{ kind: string; data: string }>();
  const scored = calls.results.filter((c) => c.score != null);
  const criteria: RepDayStats["criteria"] = {};
  for (const c of CRITERIA) {
    const values = scored.map((r) => parseJson<CallAnalysis>(r.analysis, {} as CallAnalysis).scores?.[c.id]).filter((v): v is number => typeof v === "number");
    if (values.length) criteria[c.id] = Math.round((values.reduce((a, b) => a + b, 0) / values.length) * 10) / 10;
  }
  return {
    calls: calls.results.length,
    connected: calls.results.filter((c) => c.answered).length,
    talk_sec: calls.results.reduce((a, c) => a + (c.duration_sec || 0), 0),
    new_contacted: events.results.filter((e) => e.kind === "call" && parseJson<{ first?: boolean }>(e.data, {}).first).length,
    visits_booked: events.results.filter((e) => e.kind === "stage" && parseJson<{ to?: string }>(e.data, {}).to === "visit_booked").length,
    avg_score: scored.length ? Math.round(scored.reduce((a, c) => a + (c.score || 0), 0) / scored.length) : null,
    criteria,
  };
}

export async function buildDailyReports(env: Env, companyId: string, day = istDay(Date.now())): Promise<number> {
  const reps = await env.DB.prepare("SELECT id, name FROM users WHERE company_id = ? AND role = 'rep' AND active = 1").bind(companyId).all<{ id: string; name: string }>();
  const settings = await env.DB.prepare("SELECT stage_labels, report_email FROM settings WHERE company_id = ?").bind(companyId).first<{ stage_labels: string; report_email: string | null }>();
  const labels = parseJson<Record<string, string>>(settings?.stage_labels, {});
  const lines: string[] = [];
  let made = 0;
  for (const rep of reps.results) {
    const stats = await repDayStats(env, rep.id, day);
    const from = startOfIstDay(Date.parse(`${day}T12:00:00+05:30`));
    const calls = await env.DB.prepare(
      `SELECT c.summary, c.score, c.analysis, c.duration_sec, l.name AS lead_name, l.stage FROM calls c LEFT JOIN leads l ON l.id = c.lead_id
       WHERE c.user_id = ? AND c.started_at >= ? AND c.started_at < ? AND c.status = 'ready' ORDER BY c.started_at LIMIT 60`,
    ).bind(rep.id, from, from + 86_400_000).all<{ summary: string | null; score: number | null; analysis: string | null; duration_sec: number; lead_name: string | null; stage: string | null }>();
    let ai: { headline: string; good: string[]; bad: string[]; improve: string[] } | null = null;
    if (calls.results.length) {
      try {
        ai = await generateJson(env, MODELS.analysis, SYSTEM, [
          `Write the owner's end-of-day review of sales rep ${rep.name} for ${day}.`,
          `Numbers: ${JSON.stringify(stats)}`,
          `Calls:\n${calls.results.map((c) => {
            const a = parseJson<CallAnalysis>(c.analysis, {} as CallAnalysis);
            return `- ${c.lead_name || "Unknown"} (${stageLabel(c.stage || "", labels)}), ${Math.round(c.duration_sec / 60)} min, score ${c.score ?? "learning"}: ${c.summary || ""}${a.wrong_facts?.length ? " WRONG FACTS: " + a.wrong_facts.map((w) => w.said).join("; ") : ""}`;
          }).join("\n")}`,
          `Return JSON {headline: one sentence, good: [2-4 points], bad: [1-4 points], improve: [2-3 specific coaching points]}. Name the leads you refer to.`,
        ].join("\n\n"));
      } catch (error) {
        console.warn("daily report AI failed", rep.id, (error as Error).message);
      }
    }
    await env.DB.prepare(
      `INSERT INTO daily_reports (id, company_id, user_id, day, stats, ai, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(user_id, day) DO UPDATE SET stats = excluded.stats, ai = excluded.ai, created_at = excluded.created_at`,
    ).bind(newId("rp"), companyId, rep.id, day, JSON.stringify(stats), ai ? JSON.stringify(ai) : null, Date.now()).run();
    made++;
    lines.push(`${rep.name}: ${stats.calls} calls, ${stats.connected} connected, ${Math.round(stats.talk_sec / 60)} min talk, ${stats.visits_booked} visits booked, avg score ${stats.avg_score ?? "-"}.${ai ? " " + ai.headline : ""}`);
  }
  if (made) {
    const owners = await env.DB.prepare("SELECT id, email FROM users WHERE company_id = ? AND role = 'owner' AND active = 1").bind(companyId).all<{ id: string; email: string | null }>();
    for (const owner of owners.results) {
      await notify(env, companyId, owner.id, "daily_report", `Team report for ${day}`, lines.join("\n").slice(0, 900), {});
    }
    const to = settings?.report_email || owners.results.find((o) => o.email)?.email;
    if (to) await sendReportEmail(env, to, `QCaller Enterprise: team report ${day}`, lines.join("\n"));
  }
  return made;
}

async function sendReportEmail(env: Env, to: string, subject: string, text: string): Promise<void> {
  if (!env.EMAIL || !env.REPORT_FROM_EMAIL) return; // Email Routing not configured; the report is still in the CRM and pushed.
  const raw = [
    `From: QCaller Enterprise <${env.REPORT_FROM_EMAIL}>`, `To: ${to}`, `Subject: ${subject}`,
    `Message-ID: <${crypto.randomUUID()}@${env.REPORT_FROM_EMAIL.split("@")[1]}>`, `Date: ${new Date().toUTCString()}`,
    "MIME-Version: 1.0", "Content-Type: text/plain; charset=utf-8", "", text, "", "Open the CRM for full details.",
  ].join("\r\n");
  try {
    const { EmailMessage } = await import("cloudflare:email");
    await env.EMAIL.send(new EmailMessage(env.REPORT_FROM_EMAIL, to, raw));
  } catch (error) {
    console.warn("report email failed", (error as Error).message);
  }
}
