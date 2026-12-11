import { useEffect, useRef, useState } from "react";
import {
  CheckCircle2,
  Copy,
  ExternalLink,
  FileSpreadsheet,
  RefreshCw,
  Send,
  Upload,
} from "lucide-react";
import {
  api,
  fmtAgo,
  todayIst,
  type SalesReportRow,
  type SalesSheetResponse,
} from "../api";
import { Loading, useAction, useApp, useLoad } from "../ui";

export function SalesSheet() {
  const { toast, callsRevision } = useApp();
  const [day, setDay] = useState(todayIst());
  const [edits, setEdits] = useState<Record<string, { qualified: number; disqualified: number; inProgress: number; visits: number }>>({});
  const [showAppsScript, setShowAppsScript] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const { busy: syncing, run: runSync } = useAction();
  const { busy: uploading, run: runUpload } = useAction();

  const { data, error, reload } = useLoad<SalesSheetResponse>(`/api/sales-sheet?day=${day}`, [callsRevision]);

  useEffect(() => {
    setEdits({});
  }, [day, data?.b2b_updated_at]);

  const rowKey = (r: SalesReportRow) => `${r.site}:${r.agentKey}`;
  const getEditable = (r: SalesReportRow) => edits[rowKey(r)] ?? {
    qualified: r.qualified,
    disqualified: r.disqualified,
    inProgress: r.inProgress,
    visits: r.visits,
  };
  const hasEdits = Object.keys(edits).length > 0;

  const setField = (r: SalesReportRow, field: "qualified" | "disqualified" | "inProgress" | "visits", raw: string) => {
    const num = Math.max(0, Math.round(Number(raw) || 0));
    const cur = getEditable(r);
    setEdits((prev) => ({ ...prev, [rowKey(r)]: { ...cur, [field]: num } }));
  };

  const saveManualEdits = async () => {
    if (!data || !hasEdits) return;
    const rows = data.rows.map((r) => ({
      site: r.site,
      salesperson: r.salesperson,
      ...getEditable(r),
    }));
    const ok = await runUpload(
      () => api("/api/sales-sheet/b2b-upload", { body: { day, rows } }),
      "Saved day metrics",
    );
    if (ok) {
      setEdits({});
      reload();
    }
  };

  const handleFile = async (file: File | undefined) => {
    if (!file) return;
    const form = new FormData();
    form.append("day", day);
    form.append("file", file);
    const res = await runUpload(
      () => api<{ report_kind: string; upserted: number; rows_parsed: number }>("/api/sales-sheet/b2b-upload", { form }),
      undefined,
    );
    if (res) {
      toast(`Imported ${res.report_kind.replace(/_/g, " ")} (${res.upserted} agent rows updated)`);
      reload();
    }
    if (fileRef.current) fileRef.current.value = "";
  };

  const triggerSync = async (sendWhatsApp: boolean) => {
    const res = await runSync(
      () => api<{
        sheet: { synced: boolean; updated?: number; inserted?: number; error?: string | null };
        whatsapp: { sent: number; failed: number; error?: string | null };
      }>("/api/sales-sheet/sync", { body: { day, sync_sheet: true, send_whatsapp: sendWhatsApp } }),
      undefined,
    );
    if (!res) return;
    const notes: string[] = [];
    if (res.sheet.synced) notes.push(`Sheet synced (${res.sheet.inserted || 0} added, ${res.sheet.updated || 0} updated)`);
    else if (res.sheet.error) notes.push(`Sheet: ${res.sheet.error}`);
    if (sendWhatsApp) {
      if (res.whatsapp.sent > 0) notes.push(`WhatsApp sent to ${res.whatsapp.sent}`);
      if (res.whatsapp.error) notes.push(`WhatsApp: ${res.whatsapp.error}`);
    }
    toast(notes.join(" · ") || "Report run saved", !!(res.sheet.error || (sendWhatsApp && res.whatsapp.error)));
    reload();
  };

  const copyWhatsApp = async () => {
    if (!data?.whatsapp_text) return;
    try {
      await navigator.clipboard.writeText(data.whatsapp_text);
      toast("WhatsApp Sales Report copied");
    } catch {
      toast("Could not copy automatically — select the text box", true);
    }
  };

  const appsScriptSnippet = `// Runs daily in Google Apps Script (free, unattended) to forward B2BBricks scheduled report emails to Cloudflare Worker.
function forwardB2bReports() {
  var WORKER_URL = "https://qcaller-enterprise.ashishgupta1350.workers.dev/api/integrations/b2bbricks/report";
  var SECRET = "PASTE_B2B_INGEST_SECRET_HERE";
  var threads = GmailApp.search('from:b2bbricks has:attachment filename:xlsx newer_than:1d -label:b2b-synced');
  var label = GmailApp.getUserLabelByName('b2b-synced') || GmailApp.createLabel('b2b-synced');
  threads.forEach(function(t) {
    t.getMessages().forEach(function(m) {
      m.getAttachments().forEach(function(att) {
        if (/\\.xlsx$/i.test(att.getName())) {
          UrlFetchApp.fetch(WORKER_URL + "?token=" + encodeURIComponent(SECRET), {
            method: "post",
            contentType: "application/json",
            payload: JSON.stringify({ filename: att.getName(), base64: Utilities.base64Encode(att.getBytes()) }),
            muteHttpExceptions: true
          });
        }
      });
    });
    t.addLabel(label);
  });
}`;

  return (
    <>
      <div className="page-head">
        <div>
          <div className="eyebrow">Automated 8:00 PM IST Cloudflare Cron · Google Sheets + Official WhatsApp</div>
          <h1 className="large-title">Daily sales sheet</h1>
          <p className="subtitle">MCube calls (all answered + unanswered) merged with B2BBricks outcomes & visits → synced to Google Sheets → WhatsApp report drafted directly from the sheet.</p>
        </div>
        <div className="actions">
          <input
            className="input sm"
            type="date"
            value={day}
            max={todayIst()}
            onChange={(e) => setDay(e.target.value || todayIst())}
            aria-label="Report date"
          />
          <input
            ref={fileRef}
            type="file"
            accept=".xlsx"
            style={{ display: "none" }}
            onChange={(e) => handleFile(e.target.files?.[0])}
          />
          <button className="btn btn-glass sm" disabled={uploading} onClick={() => fileRef.current?.click()}>
            <Upload size={15} /> {uploading ? "Importing…" : "Upload B2BBricks .xlsx"}
          </button>
          <button className="btn btn-glass sm" onClick={reload}><RefreshCw size={15} /></button>
        </div>
      </div>

      {!data ? (
        <Loading error={error} />
      ) : (
        <div className="stack" style={{ gap: 14 }}>
          {/* KPI strip */}
          <div className="grid g5">
            <div className="card glass stat">
              <span className="kv">{data.totals.visits}</span>
              <span className="kl">Site visits</span>
            </div>
            <div className="card glass stat">
              <span className="kv">{data.totals.callsOutgoing}</span>
              <span className="kl">Calls outgoing</span>
              <span className="tiny muted">All MCube dials</span>
            </div>
            <div className="card glass stat">
              <span className="kv">{data.totals.callsIncoming}</span>
              <span className="kl">Calls incoming</span>
              <span className="tiny muted">All MCube inbound</span>
            </div>
            <div className="card glass stat">
              <span className="kv">{data.totals.inProgress}</span>
              <span className="kl">In progress</span>
              <span className="tiny muted">{data.totals.qualified} qualified</span>
            </div>
            <div className="card glass stat">
              <span className="kv">{data.totals.disqualified}</span>
              <span className="kl">Disqualified</span>
              <span className="tiny muted">{data.b2b_synced ? `B2B synced ${fmtAgo(data.b2b_updated_at)}` : "Awaiting B2B report"}</span>
            </div>
          </div>

          <div className="split">
            {/* Left: Color-coded 4-site Google Sheet replica */}
            <section className="card glass" aria-label="Sales Team Daily Report Sheet Preview">
              <div className="row between" style={{ flexWrap: "wrap", gap: 8, marginBottom: 12 }}>
                <div>
                  <h3 style={{ marginBottom: 2 }}>
                    <FileSpreadsheet size={18} /> {data.banner_title}
                  </h3>
                  <div className="tiny muted">
                    Tab: <b>{data.tab_name}</b> · Source: {data.data_source === "google_sheet" ? "Read live from Google Sheet" : "Computed from MCube + B2BBricks"}
                  </div>
                </div>
                <div className="row" style={{ gap: 6, flexWrap: "wrap" }}>
                  {hasEdits && (
                    <button className="btn btn-primary sm" disabled={uploading} onClick={saveManualEdits}>
                      Save edits
                    </button>
                  )}
                  {data.config.spreadsheet_id && (
                    <a
                      className="btn btn-glass sm"
                      href={`https://docs.google.com/spreadsheets/d/${data.config.spreadsheet_id}/edit`}
                      target="_blank"
                      rel="noreferrer"
                    >
                      <ExternalLink size={14} /> Open Google Sheet
                    </a>
                  )}
                  <button
                    className="btn btn-ai sm"
                    disabled={syncing}
                    onClick={() => triggerSync(false)}
                    title="Upsert today's rows into Google Sheet and draft WhatsApp from sheet"
                  >
                    <FileSpreadsheet size={15} /> {syncing ? "Syncing…" : "Sync Google Sheet"}
                  </button>
                </div>
              </div>

              <div className="stack" style={{ gap: 12 }}>
                {data.site_configs.map((cfg) => {
                  const siteRows = data.rows.filter((r) => r.site === cfg.site);
                  const siteVisits = siteRows.reduce((s, r) => s + getEditable(r).visits, 0);
                  return (
                    <div key={cfg.site} className="sheet-site-block">
                      <div className="sheet-site-banner" style={{ background: cfg.fillHex }}>
                        <span>{cfg.headerTitle}</span>
                        <span className="tiny">Visits: <b>{siteVisits}</b></span>
                      </div>
                      <div className="table-wrap" style={{ borderRadius: "0 0 16px 16px" }}>
                        <table className="t sheet-t">
                          <thead>
                            <tr>
                              <th>Date</th>
                              <th>Salesperson</th>
                              <th>Out</th>
                              <th>In</th>
                              <th>Qual</th>
                              <th>Disq</th>
                              <th>Progress</th>
                              <th>Visits</th>
                            </tr>
                          </thead>
                          <tbody>
                            {siteRows.map((r) => {
                              const ed = getEditable(r);
                              return (
                                <tr key={rowKey(r)} style={{ cursor: "default" }}>
                                  <td className="tiny muted" style={{ whiteSpace: "nowrap" }}>{r.dateDisplay}</td>
                                  <td className="name">{r.salesperson}</td>
                                  <td><b>{r.callsOutgoing}</b></td>
                                  <td><b>{r.callsIncoming}</b></td>
                                  <td>
                                    <input className="sheet-num" type="number" min={0} value={ed.qualified} onChange={(e) => setField(r, "qualified", e.target.value)} aria-label={`${r.salesperson} ${r.site} qualified`} />
                                  </td>
                                  <td>
                                    <input className="sheet-num" type="number" min={0} value={ed.disqualified} onChange={(e) => setField(r, "disqualified", e.target.value)} aria-label={`${r.salesperson} ${r.site} disqualified`} />
                                  </td>
                                  <td>
                                    <input className="sheet-num" type="number" min={0} value={ed.inProgress} onChange={(e) => setField(r, "inProgress", e.target.value)} aria-label={`${r.salesperson} ${r.site} in progress`} />
                                  </td>
                                  <td>
                                    <input className="sheet-num" type="number" min={0} value={ed.visits} onChange={(e) => setField(r, "visits", e.target.value)} aria-label={`${r.salesperson} ${r.site} visits`} />
                                  </td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                      </div>
                    </div>
                  );
                })}
              </div>
            </section>

            {/* Right: Live WhatsApp preview + Unattended server status */}
            <div className="stack" style={{ gap: 12 }}>
              <section className="card glass tint-green" aria-label="WhatsApp Sales Report preview">
                <div className="row between" style={{ flexWrap: "wrap", gap: 8, marginBottom: 8 }}>
                  <h3 style={{ marginBottom: 0 }}>WhatsApp report preview</h3>
                  <div className="row" style={{ gap: 6 }}>
                    <button className="btn btn-glass sm" onClick={copyWhatsApp}><Copy size={14} /> Copy</button>
                    <button
                      className="btn btn-wa sm"
                      disabled={syncing}
                      onClick={() => triggerSync(true)}
                      title="Sync sheet, draft from sheet, and send via Official Meta WhatsApp Cloud API"
                    >
                      <Send size={14} /> Send WhatsApp
                    </button>
                  </div>
                </div>
                <pre className="wa-preview">{data.whatsapp_text}</pre>
                {data.last_run && (
                  <div className="tiny muted" style={{ marginTop: 8 }}>
                    {data.last_run.sheet_synced_at && <>Sheet synced {fmtAgo(data.last_run.sheet_synced_at)} · </>}
                    {data.last_run.whatsapp_sent_at && <>WhatsApp sent {fmtAgo(data.last_run.whatsapp_sent_at)} · </>}
                    {data.last_run.sheet_error && <span style={{ color: "var(--bad)" }}>Sheet: {data.last_run.sheet_error} </span>}
                    {data.last_run.whatsapp_error && <span style={{ color: "var(--bad)" }}>WhatsApp: {data.last_run.whatsapp_error}</span>}
                  </div>
                )}
              </section>

              <section className="card glass" aria-label="Unattended server readiness">
                <h3>Server automation status (8:00 PM IST cron)</h3>
                <div className="stack" style={{ gap: 8 }}>
                  <StatusRow ok={data.config.mcube_webhook || data.config.mcube_api} label="MCube calls feed" detail={data.config.mcube_webhook ? "Webhook configured" : data.config.mcube_api ? "API token active (switch to webhook for unattended)" : "Add MCUBE_WEBHOOK_SECRET"} />
                  <StatusRow ok={data.config.b2b_ingest || data.b2b_synced} label="B2BBricks daily reports" detail={data.b2b_synced ? `Loaded for ${day}` : data.config.b2b_ingest ? "Ingest endpoint armed (email / Apps Script / webhook)" : "Set B2B_INGEST_SECRET"} />
                  <StatusRow ok={data.config.google_sheets} label="Google Sheets (Service Account)" detail={data.config.google_sheets ? `Connected (${data.config.spreadsheet_id?.slice(0, 12)}…)` : "Set GOOGLE_SHEETS_SPREADSHEET_ID + GOOGLE_SERVICE_ACCOUNT_JSON"} />
                  <StatusRow ok={data.config.whatsapp} label="Official WhatsApp Cloud API" detail={data.config.whatsapp ? `${data.config.whatsapp_recipients_count} individual recipient(s)` : "Set WA_ACCESS_TOKEN, WA_PHONE_NUMBER_ID, WA_REPORT_RECIPIENTS"} />
                </div>

                <div style={{ marginTop: 12, paddingTop: 10, borderTop: "1px solid var(--line)" }}>
                  <button className="btn btn-plain sm" style={{ padding: 0 }} onClick={() => setShowAppsScript((v) => !v)}>
                    {showAppsScript ? "Hide" : "Show"} Gmail → Worker Apps Script (unattended B2BBricks bridge)
                  </button>
                  {showAppsScript && (
                    <div style={{ marginTop: 8 }}>
                      <p className="tiny muted" style={{ marginBottom: 6 }}>
                        Schedule B2BBricks’s <b>DAILY CRM PRODUCTIVITY REPORT</b> &amp; <b>VISIT REPORT SUMMARY</b> daily at 7:45 PM IST to your Gmail, then run this script on a 7:50 PM IST daily trigger in script.google.com (zero laptop needed):
                      </p>
                      <pre className="wa-preview" style={{ fontSize: 11.5 }}>{appsScriptSnippet}</pre>
                    </div>
                  )}
                </div>
              </section>
            </div>
          </div>
        </div>
      )}
    </>
  );
}

function StatusRow({ ok, label, detail }: { ok: boolean; label: string; detail: string }) {
  return (
    <div className="row" style={{ gap: 8, alignItems: "flex-start" }}>
      <CheckCircle2 size={16} style={{ color: ok ? "var(--ok)" : "var(--ink-3)", marginTop: 2, flex: "none" }} />
      <div className="grow">
        <div className="small"><b>{label}</b></div>
        <div className="tiny muted">{detail}</div>
      </div>
      <span className={`chip ${ok ? "tone-ok" : "tone-wait"}`}>{ok ? "Ready" : "Setup"}</span>
    </div>
  );
}
