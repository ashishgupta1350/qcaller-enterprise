// API handlers, cron orchestrator, and Cloudflare Email Worker handler for the automated
// Daily Sales Sheet (MCube + B2BBricks -> Google Sheets -> Official Meta WhatsApp Cloud API).
import { istDay, parseIstDay } from "../../../shared/domain";
import { isLeader } from "../auth";
import type { Env, User } from "../env";
import { HttpError, newId, parseJson, sha256, str } from "../http";
import { resolveMcubeCompanyId } from "../mcube";
import {
  googleSheetsMode,
  isGoogleSheetsConfigured,
  readDayRowsFromSheet,
  syncDailySalesSheet,
} from "../sales-sheet/google-sheets";
import {
  buildDailySalesRows,
  canonicalAgentName,
  formatWhatsAppSalesReport,
  inferSiteFromText,
  primarySiteForAgent,
  SITE_CONFIGS,
  sheetBannerTitleForDay,
  sheetTabNameForDay,
  upsertB2bMetrics,
  type SalesReportRow,
  type SiteName,
} from "../sales-sheet/report";
import {
  isWhatsAppConfigured,
  parseWhatsAppRecipients,
  sendWhatsAppSalesReport,
  type WhatsAppSendResult,
} from "../sales-sheet/whatsapp";
import { extractXlsxAttachmentsFromMime, parseB2bBricksXlsx } from "../sales-sheet/xlsx";

function validDay(raw: string | null | undefined): string {
  const day = (raw || "").trim() || istDay(Date.now());
  if (parseIstDay(day) === null) throw new HttpError(400, "Choose a valid report date (YYYY-MM-DD).");
  return day;
}

function base64ToArrayBuffer(b64: string): ArrayBuffer {
  const cleaned = b64.replace(/^data:[^;]+;base64,/, "").replace(/\s+/g, "");
  const bin = atob(cleaned);
  const u8 = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
  return u8.buffer;
}

async function verifyB2bSecret(request: Request, url: URL, expected: string | undefined): Promise<void> {
  if (!expected) throw new HttpError(503, "B2B_INGEST_SECRET is not configured.");
  const auth = request.headers.get("authorization") || "";
  let supplied =
    url.searchParams.get("token")
    || url.searchParams.get("secret")
    || request.headers.get("x-b2b-secret")
    || request.headers.get("x-webhook-secret")
    || "";
  if (!supplied && auth.toLowerCase().startsWith("bearer ")) {
    supplied = auth.slice(7).trim();
  } else if (!supplied && auth.toLowerCase().startsWith("basic ")) {
    try {
      const decoded = atob(auth.slice(6).trim());
      const parts = decoded.split(":");
      supplied = parts.slice(1).join(":") || parts[0] || "";
    } catch {
      supplied = "";
    }
  }
  if (!supplied || (await sha256(supplied)) !== (await sha256(expected))) {
    throw new HttpError(401, "Invalid B2BBricks ingest token.");
  }
}

interface RunRow {
  day: string;
  spreadsheet_id: string | null;
  sheet_tab: string | null;
  rows_json: string;
  whatsapp_text: string;
  data_source: string;
  sheet_synced_at: number | null;
  sheet_error: string | null;
  whatsapp_sent_at: number | null;
  whatsapp_recipients: string | null;
  whatsapp_error: string | null;
  updated_at: number;
}

export function configStatus(env: Env) {
  return {
    mcube_webhook: !!env.MCUBE_WEBHOOK_SECRET,
    mcube_api: !!env.MCUBE_API_TOKEN,
    b2b_ingest: !!env.B2B_INGEST_SECRET,
    google_sheets: isGoogleSheetsConfigured(env),
    google_sheets_mode: googleSheetsMode(env),
    spreadsheet_id: env.GOOGLE_SHEETS_SPREADSHEET_ID || null,
    whatsapp: isWhatsAppConfigured(env),
    whatsapp_recipients_count: parseWhatsAppRecipients(env.WA_REPORT_RECIPIENTS).length,
    whatsapp_template: env.WA_TEMPLATE_NAME?.trim() || null,
  };
}

/** GET /api/sales-sheet?day=YYYY-MM-DD */
export async function getSalesSheetView(env: Env, user: User, url: URL) {
  if (!isLeader(user)) throw new HttpError(403, "Only owners and managers can view the Daily Sales Sheet.");
  const day = validDay(url.searchParams.get("day"));
  const preferSheet = url.searchParams.get("from_sheet") === "1";

  const [computed, lastRun] = await Promise.all([
    buildDailySalesRows(env, user.company_id, day),
    env.DB.prepare("SELECT * FROM sales_report_runs WHERE company_id = ? AND day = ?")
      .bind(user.company_id, day).first<RunRow>(),
  ]);

  let rows: SalesReportRow[] = computed.rows;
  let dataSource: "google_sheet" | "computed" = "computed";
  if (preferSheet && isGoogleSheetsConfigured(env)) {
    const sheetRows = await readDayRowsFromSheet(env, day).catch(() => null);
    if (sheetRows) {
      rows = sheetRows;
      dataSource = "google_sheet";
    }
  }

  const whatsappText = formatWhatsAppSalesReport(day, rows);
  const totals = rows.reduce((acc, r) => ({
    callsOutgoing: acc.callsOutgoing + r.callsOutgoing,
    callsIncoming: acc.callsIncoming + r.callsIncoming,
    qualified: acc.qualified + r.qualified,
    disqualified: acc.disqualified + r.disqualified,
    inProgress: acc.inProgress + r.inProgress,
    visits: acc.visits + r.visits,
  }), { callsOutgoing: 0, callsIncoming: 0, qualified: 0, disqualified: 0, inProgress: 0, visits: 0 });

  return {
    day,
    tab_name: sheetTabNameForDay(day),
    banner_title: sheetBannerTitleForDay(day),
    site_configs: SITE_CONFIGS,
    rows,
    totals,
    whatsapp_text: whatsappText,
    data_source: dataSource,
    b2b_synced: computed.b2bSynced,
    b2b_updated_at: computed.b2bUpdatedAt,
    last_run: lastRun ? {
      spreadsheet_id: lastRun.spreadsheet_id,
      sheet_tab: lastRun.sheet_tab,
      data_source: lastRun.data_source,
      sheet_synced_at: lastRun.sheet_synced_at,
      sheet_error: lastRun.sheet_error,
      whatsapp_sent_at: lastRun.whatsapp_sent_at,
      whatsapp_recipients: lastRun.whatsapp_recipients,
      whatsapp_error: lastRun.whatsapp_error,
      updated_at: lastRun.updated_at,
    } : null,
    config: configStatus(env),
  };
}

/** POST /api/sales-sheet/b2b-upload — Leader uploads a B2BBricks .xlsx report or saves manual day outcomes. */
export async function uploadB2bReportWeb(env: Env, user: User, request: Request, url: URL) {
  if (!isLeader(user)) throw new HttpError(403, "Only owners and managers can upload B2BBricks reports.");
  const ct = (request.headers.get("content-type") || "").toLowerCase();

  if (ct.includes("multipart/form-data")) {
    const form = await request.formData();
    const day = validDay(typeof form.get("day") === "string" ? String(form.get("day")) : url.searchParams.get("day"));
    const file = form.get("file");
    if (!(file instanceof File)) throw new HttpError(400, "Attach a B2BBricks .xlsx file.");
    const parsed = await parseB2bBricksXlsx(await file.arrayBuffer(), day);
    if (parsed.reportKind === "unknown") {
      throw new HttpError(400, "Unrecognized Excel columns. Upload B2BBricks DAILY CRM PRODUCTIVITY REPORT, VISIT REPORT SUMMARY, or DAILY EMPLOYEE SUMMARY REPORTS.");
    }
    const upserted = await upsertB2bMetrics(env, user.company_id, day, parsed.metrics, "upload_xlsx");
    return { ok: true, report_kind: parsed.reportKind, day, rows_parsed: parsed.rowsParsed, upserted, metrics: parsed.metrics };
  }

  const input = (await request.json().catch(() => ({}))) as Record<string, unknown>;
  const day = validDay(str(input.day, 16) || url.searchParams.get("day"));

  if (typeof input.base64 === "string" && input.base64.trim()) {
    const parsed = await parseB2bBricksXlsx(base64ToArrayBuffer(input.base64), day);
    if (parsed.reportKind === "unknown") throw new HttpError(400, "Unrecognized B2BBricks Excel format.");
    const upserted = await upsertB2bMetrics(env, user.company_id, day, parsed.metrics, "upload_xlsx");
    return { ok: true, report_kind: parsed.reportKind, day, rows_parsed: parsed.rowsParsed, upserted, metrics: parsed.metrics };
  }

  // Manual row edits from the admin UI
  if (Array.isArray(input.rows)) {
    const metrics = input.rows
      .map((raw) => {
        if (!raw || typeof raw !== "object") return null;
        const r = raw as Record<string, unknown>;
        const agentName = canonicalAgentName(str(r.salesperson ?? r.agentName, 80));
        const site = str(r.site, 32) as SiteName | null;
        if (!agentName || !site || !SITE_CONFIGS.some((s) => s.site === site)) return null;
        return {
          agentName,
          site,
          qualified: Math.max(0, Math.round(Number(r.qualified) || 0)),
          disqualified: Math.max(0, Math.round(Number(r.disqualified) || 0)),
          inProgress: Math.max(0, Math.round(Number(r.inProgress) || 0)),
          visits: Math.max(0, Math.round(Number(r.visits) || 0)),
        };
      })
      .filter((x): x is NonNullable<typeof x> => !!x);
    const upserted = await upsertB2bMetrics(env, user.company_id, day, metrics, "manual");
    return { ok: true, report_kind: "manual", day, rows_parsed: metrics.length, upserted, metrics };
  }

  throw new HttpError(400, "Upload a .xlsx file or provide rows.");
}

/**
 * Full daily pipeline:
 * 1. Computes MCube (all answered+unanswered calls) + B2BBricks metrics
 * 2. Upserts into the single Google Sheet (`Dec 2026`)
 * 3. Reads back `day`'s rows directly from the Google Sheet
 * 4. Drafts the exact WhatsApp message from the sheet data
 * 5. Sends via Official Meta WhatsApp Cloud API when requested
 */
export async function runDailySalesSheetPipeline(
  env: Env,
  companyId: string,
  day: string,
  opts: { syncSheet?: boolean; sendWhatsApp?: boolean; recipients?: string[] } = {},
) {
  const now = Date.now();
  const computed = await buildDailySalesRows(env, companyId, day);
  let activeRows: SalesReportRow[] = computed.rows;
  let dataSource: "google_sheet" | "computed" = "computed";
  let sheetSyncedAt: number | null = null;
  let sheetError: string | null = null;
  let sheetTab = sheetTabNameForDay(day);
  let sheetMeta: { updated: number; inserted: number } | null = null;

  if (opts.syncSheet !== false && isGoogleSheetsConfigured(env)) {
    try {
      const synced = await syncDailySalesSheet(env, day, computed.rows);
      sheetTab = synced.tabName;
      sheetMeta = { updated: synced.updated, inserted: synced.inserted };
      sheetSyncedAt = Date.now();
      // Draft the WhatsApp message directly from the Google Sheet data (reflects any manual sheet edits too!)
      const fromSheet = await readDayRowsFromSheet(env, day);
      if (fromSheet) {
        activeRows = fromSheet;
        dataSource = "google_sheet";
      }
    } catch (error) {
      sheetError = (error as Error).message.slice(0, 500);
    }
  } else if (opts.syncSheet && !isGoogleSheetsConfigured(env)) {
    sheetError = "Google Sheets is not configured (set GOOGLE_SHEETS_SPREADSHEET_ID and GOOGLE_SERVICE_ACCOUNT_JSON).";
  }

  const whatsappText = formatWhatsAppSalesReport(day, activeRows);
  let whatsappSentAt: number | null = null;
  let whatsappError: string | null = null;
  let whatsappRecipients: string | null = null;
  let whatsappResults: WhatsAppSendResult[] = [];

  if (opts.sendWhatsApp) {
    try {
      const sent = await sendWhatsAppSalesReport(env, whatsappText, opts.recipients);
      whatsappResults = sent.results;
      whatsappRecipients = sent.results.filter((r) => r.ok).map((r) => r.recipient).join(",");
      if (sent.sent > 0) whatsappSentAt = Date.now();
      if (sent.failed > 0) {
        whatsappError = sent.results.filter((r) => !r.ok).map((r) => `${r.recipient}: ${r.error}`).join("; ").slice(0, 500);
      }
    } catch (error) {
      whatsappError = (error as Error).message.slice(0, 500);
    }
  }

  await env.DB.prepare(
    `INSERT INTO sales_report_runs (
       id, company_id, day, spreadsheet_id, sheet_tab, rows_json, whatsapp_text, data_source,
       sheet_synced_at, sheet_error, whatsapp_sent_at, whatsapp_recipients, whatsapp_error, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(company_id, day) DO UPDATE SET
       spreadsheet_id = COALESCE(excluded.spreadsheet_id, sales_report_runs.spreadsheet_id),
       sheet_tab = excluded.sheet_tab,
       rows_json = excluded.rows_json,
       whatsapp_text = excluded.whatsapp_text,
       data_source = excluded.data_source,
       sheet_synced_at = COALESCE(excluded.sheet_synced_at, sales_report_runs.sheet_synced_at),
       sheet_error = excluded.sheet_error,
       whatsapp_sent_at = COALESCE(excluded.whatsapp_sent_at, sales_report_runs.whatsapp_sent_at),
       whatsapp_recipients = COALESCE(excluded.whatsapp_recipients, sales_report_runs.whatsapp_recipients),
       whatsapp_error = excluded.whatsapp_error,
       updated_at = excluded.updated_at`,
  ).bind(
    newId("srr"),
    companyId,
    day,
    env.GOOGLE_SHEETS_SPREADSHEET_ID || null,
    sheetTab,
    JSON.stringify(activeRows),
    whatsappText,
    dataSource,
    sheetSyncedAt,
    sheetError,
    whatsappSentAt,
    whatsappRecipients,
    whatsappError,
    now,
    now,
  ).run();

  return {
    day,
    tab_name: sheetTab,
    data_source: dataSource,
    rows: activeRows,
    whatsapp_text: whatsappText,
    sheet: { synced: !!sheetSyncedAt, ...sheetMeta, error: sheetError },
    whatsapp: { sent: whatsappResults.filter((r) => r.ok).length, failed: whatsappResults.filter((r) => !r.ok).length, results: whatsappResults, error: whatsappError },
  };
}

/** POST /api/sales-sheet/sync — Admin manual trigger for Sheet sync and/or WhatsApp send. */
export async function syncSalesSheetWeb(env: Env, user: User, input: Record<string, unknown>) {
  if (!isLeader(user)) throw new HttpError(403, "Only owners and managers can sync the Daily Sales Sheet.");
  const day = validDay(str(input.day, 16));
  const syncSheet = input.sync_sheet !== false;
  const sendWhatsApp = !!input.send_whatsapp;
  const recipients = Array.isArray(input.recipients) ? input.recipients.map(String) : undefined;
  return runDailySalesSheetPipeline(env, user.company_id, day, { syncSheet, sendWhatsApp, recipients });
}

/**
 * POST /api/integrations/b2bbricks/report — Unattended server-to-server .xlsx ingestion
 * (called by Google Apps Script Gmail forwarder or external cron with B2B_INGEST_SECRET).
 */
export async function handleB2bReportIngest(env: Env, request: Request, url: URL) {
  if (request.method !== "POST") throw new HttpError(405, "Method not allowed.");
  await verifyB2bSecret(request, url, env.B2B_INGEST_SECRET);
  const companyId = await resolveMcubeCompanyId(env);
  if (!companyId) throw new HttpError(503, "No company initialized yet.");

  const ct = (request.headers.get("content-type") || "").toLowerCase();
  let day = validDay(url.searchParams.get("day"));
  let buffer: ArrayBuffer;

  if (ct.includes("application/json")) {
    const payload = (await request.json().catch(() => ({}))) as { day?: string; base64?: string };
    if (payload.day) day = validDay(payload.day);
    if (!payload.base64) throw new HttpError(400, "Missing base64 spreadsheet payload.");
    buffer = base64ToArrayBuffer(payload.base64);
  } else {
    buffer = await request.arrayBuffer();
  }

  const parsed = await parseB2bBricksXlsx(buffer, day);
  const upserted = parsed.reportKind !== "unknown"
    ? await upsertB2bMetrics(env, companyId, day, parsed.metrics, "email_xlsx")
    : 0;

  return { ok: true, report_kind: parsed.reportKind, day, rows_parsed: parsed.rowsParsed, upserted };
}

/**
 * POST /api/integrations/b2bbricks/lead-event — Unattended webhook for B2BBricks
 * `Integrations & APIs -> Conversation API -> Lead status change -> Target Vendor: Webhook`.
 */
export async function handleB2bLeadEventWebhook(env: Env, request: Request, url: URL) {
  if (request.method !== "POST") throw new HttpError(405, "Method not allowed.");
  await verifyB2bSecret(request, url, env.B2B_INGEST_SECRET);
  const companyId = await resolveMcubeCompanyId(env);
  if (!companyId) throw new HttpError(503, "No company initialized yet.");

  const raw = (await request.json().catch(() => ({}))) as Record<string, unknown>;
  const day = istDay(Date.now());
  const empName = canonicalAgentName(str(raw.EmployeeName ?? raw.employee_name ?? raw.agent ?? raw.assigned_to, 120));
  if (!empName) return { ok: true, ignored: "unknown_agent" };

  const statusText = String(raw.FollowUpStatusText ?? raw.status ?? raw.Status ?? "").toLowerCase();
  const siteHint = [raw.ProjectName, raw.project, raw.SiteName, raw.Location, raw.Remark].filter(Boolean).join(" ");
  const site = inferSiteFromText(siteHint) || primarySiteForAgent(empName);
  const agentKey = empName.toLowerCase();

  let col: "qualified" | "disqualified" | "in_progress" | "visits" | null = null;
  if (/visit.*done|visit.*completed|site visit/.test(statusText)) col = "visits";
  else if (/disqualified|cancelled|rejected/.test(statusText)) col = "disqualified";
  else if (/qualified|completed|won/.test(statusText)) col = "qualified";
  else if (/progress|follow/.test(statusText)) col = "in_progress";

  if (!col) return { ok: true, ignored: "unmapped_status" };

  const now = Date.now();
  await env.DB.prepare(
    `INSERT INTO b2b_daily_metrics (id, company_id, day, agent_key, agent_name, site, ${col}, source, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 1, 'webhook', ?)
     ON CONFLICT(company_id, day, agent_key, site) DO UPDATE SET
       ${col} = b2b_daily_metrics.${col} + 1,
       updated_at = excluded.updated_at`,
  ).bind(newId("b2b"), companyId, day, agentKey, empName, site, now).run();

  return { ok: true, day, agent: empName, site, incremented: col };
}

/** Cloudflare Email Worker handler: parses incoming B2BBricks scheduled daily report emails automatically. */
export async function handleInboundB2bEmail(rawEmail: string, env: Env): Promise<{ attachments: number; upserted: number }> {
  const companyId = await resolveMcubeCompanyId(env);
  if (!companyId) return { attachments: 0, upserted: 0 };

  const day = istDay(Date.now());
  const attachments = extractXlsxAttachmentsFromMime(rawEmail);
  let upserted = 0;
  for (const att of attachments) {
    try {
      const parsed = await parseB2bBricksXlsx(att.bytes, day);
      if (parsed.reportKind !== "unknown") {
        upserted += await upsertB2bMetrics(env, companyId, day, parsed.metrics, "email_xlsx");
      }
    } catch (err) {
      console.warn("B2BBricks email attachment parse failed", att.filename, (err as Error).message);
    }
  }
  return { attachments: attachments.length, upserted };
}

/**
 * POST /api/integrations/sales-sheet/run — Unattended trigger protected by B2B_INGEST_SECRET
 * (lets Apps Script menu or automated verification trigger a Sheet sync / WhatsApp preview or send).
 */
export async function handleSalesSheetTrigger(env: Env, request: Request, url: URL) {
  if (request.method !== "POST") throw new HttpError(405, "Method not allowed.");
  await verifyB2bSecret(request, url, env.B2B_INGEST_SECRET);
  const companyId = await resolveMcubeCompanyId(env);
  if (!companyId) throw new HttpError(503, "No company initialized yet.");
  const input = (await request.json().catch(() => ({}))) as Record<string, unknown>;
  const day = validDay(str(input.day, 16) || url.searchParams.get("day"));
  const syncSheet = input.sync_sheet !== false;
  const sendWhatsApp = !!input.send_whatsapp;
  const recipients = Array.isArray(input.recipients) ? input.recipients.map(String) : undefined;
  const result = await runDailySalesSheetPipeline(env, companyId, day, { syncSheet, sendWhatsApp, recipients });
  return { ...result, config: configStatus(env) };
}

/** Scheduled 8:00 PM IST daily job: syncs Google Sheet, reads back from sheet, and sends Official WhatsApp report. */
export async function runScheduledSalesSheet(env: Env, day = istDay(Date.now())): Promise<void> {
  const companyId = await resolveMcubeCompanyId(env);
  if (!companyId) return;
  await runDailySalesSheetPipeline(env, companyId, day, {
    syncSheet: isGoogleSheetsConfigured(env),
    sendWhatsApp: isWhatsAppConfigured(env),
  });
}

// Re-export parseJson reference cleanly unused check avoided
void parseJson;
