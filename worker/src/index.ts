// QCaller Enterprise Worker: web CRM API, phone API, static web app, and scheduled jobs.
import type { Env, User } from "./env";
import { HttpError, body, json, str } from "./http";
import { endSession, sessionUser, startSession, userForEmail, verifyGoogleToken, isLeader } from "./auth";
import { enqueue, runJobs } from "./jobs";
import { dailyWork, minuteWork, startTimer } from "./timer";
export { Timer } from "./timer";
import { handleDevice } from "./api/device";
import { deleteCall } from "./api/call-deletion";
import { createLeadFromMcubeCall, getMcubeCallRow, listMcubeCalls, mcubeCallView, retryMcubeCall, streamMcubeRecording, syncMcubeNow } from "./api/mcube";
import { backfillActions, createManualAction, generateAgentOverview, getAgentsSummary, listActions, updateAction } from "./api/agents";
import { getSalesSheetView, handleB2bLeadEventWebhook, handleB2bReportIngest, handleInboundB2bEmail, handleSalesSheetTrigger, syncSalesSheetWeb, uploadB2bReportWeb } from "./api/sales-sheet";
import { handleLeadIntake } from "./api/lead-intake";
import { handleMetaWebhook } from "./api/meta-leads";
import { handleMcubeWebhook } from "./mcube";
import {
  addNote, assignMany, callView, createLead, getCall, importLeads, leadDetail, listCalls, listLeads, streamRecording, todayList, updateLead,
} from "./api/leads";
import {
  activatePlaybook, addMember, addSource, dashboard, deleteSource, editPlaybook, getSettings, knowledge, listDevices, listProjects, listTeam,
  pairCode, removeDevice, reportActivity, reports, requestPlaybook, runReportsNow, saveProject, setLearning, settingsView, updateMember, updateSettings, uploadSourceFile,
} from "./api/admin";
import { istDay } from "../../shared/domain";

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";
    if (!path.startsWith("/api/")) return env.ASSETS.fetch(request);
    keepTimerRunning(env, ctx);
    try {
      if (path.startsWith("/api/device/")) {
        const response = await handleDevice(env, request, path, url);
        // An upload queues work for the background jobs (see kickJobs).
        if (request.method === "PUT" && /\/(recording|chat)$/.test(path)) kickJobs(env, ctx);
        return response;
      }
      if (path === "/api/integrations/mcube/hangup") {
        const result = await handleMcubeWebhook(env, request, url, ctx);
        if (result.queued) kickJobs(env, ctx);
        return json(result);
      }
      if (path === "/api/integrations/leads") return json(await handleLeadIntake(env, request));
      if (path === "/api/integrations/meta") return await handleMetaWebhook(env, request, url);
      if (path === "/api/integrations/b2bbricks/report") {
        return json(await handleB2bReportIngest(env, request, url));
      }
      if (path === "/api/integrations/b2bbricks/lead-event") {
        return json(await handleB2bLeadEventWebhook(env, request, url));
      }
      if (path === "/api/integrations/sales-sheet/run") {
        return json(await handleSalesSheetTrigger(env, request, url));
      }
      return await handleWeb(env, request, path, url, ctx);
    } catch (error) {
      if (error instanceof HttpError) return json({ error: error.message }, error.status);
      console.error("unhandled", request.method, path, error);
      return json({ error: "Something went wrong on the server." }, 500);
    }
  },

  async scheduled(event, env, ctx): Promise<void> {
    ctx.waitUntil(event.cron === "30 14 * * *" ? dailyWork(env) : minuteWork(env));
  },

  async email(message, env, ctx): Promise<void> {
    ctx.waitUntil((async () => {
      const raw = await new Response(message.raw).text();
      await handleInboundB2bEmail(raw, env);
    })().catch((err) => console.warn("inbound B2B email failed", (err as Error).message)));
  },
} satisfies ExportedHandler<Env>;

async function handleWeb(env: Env, request: Request, path: string, url: URL, ctx: ExecutionContext): Promise<Response> {
  const method = request.method;

  // ----- Public -----
  if (method === "GET" && path === "/api/config") {
    return json({ google_client_id: env.GOOGLE_CLIENT_ID || null, dev_login: env.DEV_LOGIN === "1", company_name: env.COMPANY_NAME || "QCaller Enterprise" });
  }
  if (method === "POST" && path === "/api/auth/google") {
    if (!env.GOOGLE_CLIENT_ID) throw new HttpError(500, "Google sign-in is not set up on the server.");
    const claims = await verifyGoogleToken(String((await body(request)).credential ?? ""), env.GOOGLE_CLIENT_ID);
    const user = await userForEmail(env, claims.email!, claims.name);
    return json({ user: me(user) }, 200, { "set-cookie": await startSession(env, user) });
  }
  if (method === "POST" && path === "/api/auth/dev") {
    // Local testing only: sign in by email without Google. Never set DEV_LOGIN in production.
    if (env.DEV_LOGIN !== "1") throw new HttpError(404, "Not found.");
    const email = str((await body(request)).email, 200);
    if (!email) throw new HttpError(400, "Enter an email.");
    const user = await userForEmail(env, email, undefined);
    return json({ user: me(user) }, 200, { "set-cookie": await startSession(env, user) });
  }
  if (method === "POST" && path === "/api/auth/logout") return json({ ok: true }, 200, { "set-cookie": await endSession(env, request) });

  // ----- Signed in -----
  const user = await sessionUser(env, request);
  const settings = await getSettings(env, user.company_id);
  const seeScores = !!settings.reps_see_scores;
  let m: RegExpMatchArray | null;

  if (method === "GET" && path === "/api/me") {
    const company = await env.DB.prepare("SELECT id, name FROM companies WHERE id = ?").bind(user.company_id).first();
    return json({ user: me(user), company, settings: await settingsView(env, user) });
  }

  // Settings
  if (path === "/api/settings") {
    if (method === "GET") return json(await settingsView(env, user));
    if (method === "PUT") return json(await updateSettings(env, user, await body(request)));
  }

  // Team and phones
  if (path === "/api/team") {
    if (method === "GET") return json({ items: await listTeam(env, user) });
    if (method === "POST") return json(await addMember(env, user, await body(request)), 201);
  }
  if ((m = path.match(/^\/api\/team\/([\w-]+)$/)) && method === "PUT") { await updateMember(env, user, m[1], await body(request)); return json({ ok: true }); }
  if ((m = path.match(/^\/api\/team\/([\w-]+)\/pair$/)) && method === "POST") return json(await pairCode(env, user, m[1]));
  if (method === "GET" && path === "/api/devices") return json({ items: await listDevices(env, user) });
  if ((m = path.match(/^\/api\/devices\/([\w-]+)$/)) && method === "DELETE") { await removeDevice(env, user, m[1]); return json({ ok: true }); }

  // Leads
  if (path === "/api/leads") {
    if (method === "GET") return json({ items: await listLeads(env, user, url) });
    if (method === "POST") return json(await leadDetail(env, user, (await createLead(env, user, await body(request))).id, seeScores), 201);
  }
  if (method === "GET" && path === "/api/today") return json({ items: await todayList(env, user) });
  if (method === "POST" && path === "/api/leads/import") {
    const input = await body<{ rows: never[]; project_id?: string; assigned_to?: string; source?: string }>(request);
    return json(await importLeads(env, user, input.rows, input));
  }
  if (method === "POST" && path === "/api/leads/assign") {
    const input = await body<{ ids: string[]; assigned_to: string | null }>(request);
    return json({ changed: await assignMany(env, user, Array.isArray(input.ids) ? input.ids.map(String) : [], input.assigned_to ?? null) });
  }
  if ((m = path.match(/^\/api\/leads\/([\w-]+)$/))) {
    if (method === "GET") return json(await leadDetail(env, user, m[1], seeScores));
    if (method === "PUT") { await updateLead(env, user, m[1], await body(request)); return json(await leadDetail(env, user, m[1], seeScores)); }
  }
  if ((m = path.match(/^\/api\/leads\/([\w-]+)\/notes$/)) && method === "POST") {
    await addNote(env, user, m[1], str((await body(request)).text, 4000));
    return json(await leadDetail(env, user, m[1], seeScores));
  }

  // Calls
  if (method === "GET" && path === "/api/calls") return json({ items: await listCalls(env, user, url, seeScores) });
  if ((m = path.match(/^\/api\/calls\/([\w-]+)$/))) {
    if (method === "GET") return json(callView(await getCall(env, user, m[1]), user, seeScores, true));
    if (method === "DELETE") return json(await deleteCall(env, user, m[1]));
  }
  if ((m = path.match(/^\/api\/calls\/([\w-]+)\/audio$/)) && method === "GET") return streamRecording(env, await getCall(env, user, m[1]), request);
  if ((m = path.match(/^\/api\/calls\/([\w-]+)\/retry$/)) && method === "POST") {
    if (!isLeader(user)) throw new HttpError(403, "Only the owner can re-run analysis.");
    const call = await getCall(env, user, m[1]);
    if (!call.recording_key) throw new HttpError(400, "This call has no recording.");
    await env.DB.prepare("UPDATE calls SET status = 'uploaded', error = NULL, updated_at = ? WHERE id = ?").bind(Date.now(), call.id).run();
    await enqueue(env, user.company_id, "process_call", call.id, true);
    kickJobs(env, ctx);
    return json({ ok: true });
  }

  // MCube live calls
  if (method === "GET" && path === "/api/mcube/calls") return json(await listMcubeCalls(env, user, url, seeScores));
  if (method === "POST" && path === "/api/mcube/sync") {
    const result = await syncMcubeNow(env, user);
    if (result.queued > 0) kickJobs(env, ctx);
    return json(result);
  }
  if ((m = path.match(/^\/api\/mcube\/calls\/([\w-]+)$/)) && method === "GET") {
    return json(mcubeCallView(await getMcubeCallRow(env, user, m[1]), user, seeScores, true));
  }
  if ((m = path.match(/^\/api\/mcube\/calls\/([\w-]+)\/audio$/)) && method === "GET") {
    return streamMcubeRecording(env, user, m[1], request);
  }
  if ((m = path.match(/^\/api\/mcube\/calls\/([\w-]+)\/retry$/)) && method === "POST") {
    const result = await retryMcubeCall(env, user, m[1]);
    kickJobs(env, ctx);
    return json(result);
  }
  if ((m = path.match(/^\/api\/mcube\/calls\/([\w-]+)\/lead$/)) && method === "POST") {
    return json(await createLeadFromMcubeCall(env, user, m[1], await body(request), seeScores), 201);
  }

  // Projects and knowledge base
  if (path === "/api/projects") {
    if (method === "GET") return json({ items: await listProjects(env, user) });
    if (method === "POST") return json(await saveProject(env, user, null, await body(request)), 201);
  }
  if ((m = path.match(/^\/api\/projects\/([\w-]+)$/))) {
    if (method === "GET") return json(await knowledge(env, user, m[1]));
    if (method === "PUT") return json(await saveProject(env, user, m[1], await body(request)));
  }
  if ((m = path.match(/^\/api\/projects\/([\w-]+)\/sources$/)) && method === "POST") return json(await addSource(env, user, m[1], await body(request)), 201);
  if ((m = path.match(/^\/api\/projects\/([\w-]+)\/sources\/upload$/)) && method === "POST") return json(await uploadSourceFile(env, user, m[1], request), 201);
  if ((m = path.match(/^\/api\/projects\/([\w-]+)\/sources\/([\w-]+)$/)) && method === "DELETE") { await deleteSource(env, user, m[1], m[2]); return json({ ok: true }); }
  if ((m = path.match(/^\/api\/projects\/([\w-]+)\/playbook$/)) && method === "POST") {
    await requestPlaybook(env, user, m[1]);
    kickJobs(env, ctx);
    return json({ ok: true, status: "queued" }, 202);
  }
  if ((m = path.match(/^\/api\/projects\/([\w-]+)\/learning$/)) && method === "PUT") {
    await setLearning(env, user, m[1], !!(await body(request)).learning);
    return json(await knowledge(env, user, m[1]));
  }
  if ((m = path.match(/^\/api\/playbooks\/([\w-]+)$/)) && method === "PUT") { await editPlaybook(env, user, m[1], (await body(request)).content); return json({ ok: true }); }
  if ((m = path.match(/^\/api\/playbooks\/([\w-]+)\/activate$/)) && method === "POST") { await activatePlaybook(env, user, m[1]); return json({ ok: true }); }

  // Dashboard and reports
  if (method === "GET" && path === "/api/dashboard") return json(await dashboard(env, user, url.searchParams.get("day") || istDay(Date.now())));
  if (method === "GET" && path === "/api/reports") return json({ items: await reports(env, user, url) });
  if (method === "GET" && path === "/api/reports/activity") return json(await reportActivity(env, user, url.searchParams.get("day") || istDay(Date.now())));
  if (method === "POST" && path === "/api/reports/run") return json(await runReportsNow(env, user, str((await body(request)).day, 10)));

  // Agent summary & Next steps (action tracker)
  if (method === "GET" && path === "/api/agents/summary") return json(await getAgentsSummary(env, user, url));
  if (method === "POST" && path === "/api/agents/overview") return json(await generateAgentOverview(env, user, await body(request)));
  if (path === "/api/actions") {
    if (method === "GET") return json(await listActions(env, user, url));
    if (method === "POST") return json(await createManualAction(env, user, await body(request)), 201);
  }
  if (method === "POST" && path === "/api/actions/backfill") return json(await backfillActions(env, user, await body(request)));
  if ((m = path.match(/^\/api\/actions\/([\w-]+)$/)) && method === "PUT") return json(await updateAction(env, user, m[1], await body(request)));

  // Daily Sales Sheet (MCube + B2BBricks -> Google Sheets -> Official Meta WhatsApp Cloud API)
  if (method === "GET" && path === "/api/sales-sheet") return json(await getSalesSheetView(env, user, url));
  if (method === "POST" && path === "/api/sales-sheet/b2b-upload") return json(await uploadB2bReportWeb(env, user, request, url));
  if (method === "POST" && path === "/api/sales-sheet/sync") return json(await syncSalesSheetWeb(env, user, await body(request)));

  throw new HttpError(404, "Not found.");
}

const me = (user: User) => ({ id: user.id, name: user.name, email: user.email, role: user.role });

let timerChecked = 0;
/** A copy with a Timer checks for new Meta leads every minute, also before its first recording or chat: any use of the CRM starts it. */
function keepTimerRunning(env: Env, ctx: ExecutionContext) {
  if (!env.TIMER || Date.now() - timerChecked < 60_000) return;
  timerChecked = Date.now();
  ctx.waitUntil(startTimer(env));
}

/**
 * AI jobs run from the every-minute cron, which may run for 15 minutes. A request's waitUntil is cut off
 * about 30 seconds after the response, too short for transcription, so it is only used locally, where
 * `wrangler dev` has no cron. A copy with a Timer instead of cron (timer.ts) starts it right away.
 */
function kickJobs(env: Env, ctx: ExecutionContext) {
  if (env.TIMER) ctx.waitUntil(startTimer(env, true));
  else if (env.DEV_LOGIN === "1") ctx.waitUntil(runJobs(env, 10 * 60_000).catch(() => 0));
}
