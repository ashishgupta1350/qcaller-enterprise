import { useEffect, useState } from "react";
import { ChevronRight, PhoneIncoming, PhoneOutgoing, RefreshCw, RotateCcw, Search, UserPlus } from "lucide-react";
import { api, fmtAgo, fmtDateTime, fmtDuration, todayIst, type McubeCall, type McubeCallsResponse, type Project } from "../api";
import { CallAnalysisCards, TranscriptCard } from "../CallAnalysisCards";
import { RecordingPlayer } from "../RecordingPlayer";
import { Drawer, Empty, Field, Loading, McubeCallStatus, Score, StageChip, useAction, useApp, useLoad } from "../ui";

const ACTIVE_STATUSES = new Set(["queued", "downloading", "transcribing", "analysing"]);

function dialTone(dialstatus: string): string {
  const s = dialstatus.toUpperCase();
  if (s === "ANSWER" || s === "ANSWERED" || s === "CONNECTED") return "tone-ok";
  if (s === "CANCEL" || s === "BUSY" || s.includes("BUSY")) return "tone-wait";
  return "tone-neutral";
}

export function McubeCallsView() {
  const { isLeader, openMcubeCall, callsRevision, bumpCalls } = useApp();
  const [day, setDay] = useState("");
  const [direction, setDirection] = useState("");
  const [status, setStatus] = useState("");
  const [q, setQ] = useState("");
  const { busy, run } = useAction();

  const params = new URLSearchParams();
  if (day) params.set("day", day);
  if (direction) params.set("direction", direction);
  if (status) params.set("status", status);
  if (q.trim()) params.set("q", q.trim());

  const { data, error, reload } = useLoad<McubeCallsResponse>(`/api/mcube/calls?${params}`, [callsRevision]);
  const working = data?.items.some((c) => ACTIVE_STATUSES.has(c.status));

  useEffect(() => {
    const intervalMs = working ? 5_000 : 15_000;
    const timer = window.setInterval(reload, intervalMs);
    return () => window.clearInterval(timer);
  }, [working, reload]);

  const syncNow = async () => {
    const res = await run(() => api<{ fetched: number; inserted: number; queued: number }>("/api/mcube/sync", { method: "POST" }), "Synced MCube call log");
    if (res) bumpCalls();
  };

  const sync = data?.sync;

  return (
    <>
      <div className="mcube-sync-bar card glass slim">
        <div className="mcube-sync-row">
          <span className={`chip ${sync?.last_error ? "tone-bad" : sync?.api_configured ? "tone-ok" : "tone-wait"}`}>
            <span className="live-dot" aria-hidden />
            {sync?.last_error ? "Sync error" : sync?.api_configured ? "Auto-sync active" : "Waiting for MCube token"}
          </span>
          <span className="small muted mcube-sync-meta">
            {sync?.last_success_at ? `Last poll ${fmtAgo(sync.last_success_at)}` : "Not polled yet"}
            {sync?.last_webhook_at ? ` · Last webhook ${fmtAgo(sync.last_webhook_at)}` : ""}
            {" · Auto-refresh "}
            {working ? "5s" : "15s"}
          </span>
          <div className="row mcube-sync-actions" style={{ gap: 8 }}>
            {isLeader && (
              <button className="btn btn-ai sm" disabled={busy || !sync?.api_configured} onClick={syncNow}>
                <RefreshCw className={busy ? "spin" : undefined} /> {busy ? "Syncing…" : "Sync now"}
              </button>
            )}
            <button className="btn btn-glass sm" onClick={reload}><RefreshCw /> Refresh</button>
          </div>
        </div>
        {sync?.last_error && (
          <div className="note tone-bad small" style={{ marginTop: 8 }}>
            MCube call-log sync failed: {sync.last_error}
          </div>
        )}
        {sync && !sync.api_configured && !sync.last_webhook_at && (
          <div className="note tone-wait small" style={{ marginTop: 8 }}>
            Set <code>MCUBE_API_TOKEN</code> (and <code>MCUBE_WEBHOOK_SECRET</code> for hangup webhooks) in <code>.dev.vars</code> / Wrangler secrets to start ingesting live MCube calls automatically.
          </div>
        )}
      </div>

      <div className="toolbar">
        <label className="searchbox glass">
          <Search size={18} />
          <input placeholder={isLeader ? "Search number, lead, agent or group" : "Search lead, agent or group"} value={q} onChange={(e) => setQ(e.target.value)} />
        </label>
        <input className="input sm" type="date" value={day} max={todayIst()} onChange={(e) => setDay(e.target.value)} aria-label="MCube call date" />
        <select className="input" value={direction} onChange={(e) => setDirection(e.target.value)} aria-label="Direction">
          <option value="">All directions</option>
          <option value="in">Inbound</option>
          <option value="out">Outbound</option>
        </select>
        <select className="input" value={status} onChange={(e) => setStatus(e.target.value)} aria-label="Status">
          <option value="">Any status</option>
          <option value="processing">Processing</option>
          <option value="done">Done</option>
          <option value="failed">Failed</option>
          <option value="no_recording">No recording</option>
        </select>
      </div>

      {!data ? <Loading error={error} /> : data.items.length === 0 ? (
        <div className="card glass">
          <Empty title="No MCube calls yet">
            MCube calls appear here automatically from the call-log poller and on-hangup webhook.
          </Empty>
        </div>
      ) : (
        <>
          <div className="table-wrap glass calls-table">
            <table className="t">
              <thead>
                <tr>
                  <th>When</th>
                  <th>Customer / Lead</th>
                  <th>Agent</th>
                  <th className="hide-sm">Duration</th>
                  <th className="hide-sm">Summary</th>
                  <th>Status</th>
                </tr>
              </thead>
              <tbody>
                {data.items.map((c) => (
                  <tr key={c.id} onClick={() => openMcubeCall(c.id)}>
                    <td style={{ whiteSpace: "nowrap" }}>
                      <div>{fmtDateTime(c.started_at)}</div>
                      <div className="sub">
                        {c.direction === "in" ? "Inbound" : "Outbound"}
                        {c.group_name ? ` · ${c.group_name}` : c.did ? ` · ${c.did}` : ""}
                      </div>
                    </td>
                    <td>
                      <div className="name" style={{ whiteSpace: "nowrap" }}>
                        {c.lead_name || c.customer_phone || c.customer_phone_masked}
                      </div>
                      <div className="sub row" style={{ gap: 6, marginTop: 2, flexWrap: "wrap" }}>
                        {c.lead_name && <span style={{ whiteSpace: "nowrap" }}>{c.customer_phone || c.customer_phone_masked}</span>}
                        {c.lead_stage ? <StageChip id={c.lead_stage} /> : <span className="muted">Unmatched</span>}
                      </div>
                    </td>
                    <td style={{ whiteSpace: "nowrap" }}>
                      <div>{c.agent_name || "–"}</div>
                      {(c.emp_phone || c.emp_phone_masked) && <div className="sub">{c.emp_phone || c.emp_phone_masked}</div>}
                    </td>
                    <td className="hide-sm" style={{ whiteSpace: "nowrap" }}>
                      <div>{c.duration_sec > 0 || c.dialstatus.toUpperCase() === "ANSWER" ? fmtDuration(c.duration_sec) : "Not answered"}</div>
                      <span className={`chip ${dialTone(c.dialstatus)}`} style={{ marginTop: 2, fontSize: 11.5, padding: "2px 8px" }}>{c.dialstatus}</span>
                    </td>
                    <td className="hide-sm" style={{ maxWidth: 360 }}>
                      <div className="sub" style={{ display: "-webkit-box", WebkitLineClamp: 2, WebkitBoxOrient: "vertical", overflow: "hidden", color: c.error ? "var(--bad)" : "var(--ink-2)" }}>
                        {c.error || c.summary || ""}
                      </div>
                    </td>
                    <td>
                      <div className="row" style={{ gap: 6 }}>
                        <McubeCallStatus status={c.status} />
                        {c.status === "done" && c.score != null && <Score value={c.score} learning={!!c.learning} />}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div className="calls-mobile stack">
            {data.items.map((c) => (
              <button type="button" key={c.id} className="card glass tap call-list-card" onClick={() => openMcubeCall(c.id)}>
                <div className="row call-list-head">
                  <div className="grow">
                    <b>{c.lead_name || c.customer_phone || c.customer_phone_masked}</b>
                    <div className="small muted">
                      {c.lead_name ? (c.customer_phone || c.customer_phone_masked) : "Unmatched"}
                      {c.agent_name ? ` · ${c.agent_name}` : ""}
                    </div>
                  </div>
                  <McubeCallStatus status={c.status} />
                </div>
                <div className="small muted row" style={{ flexWrap: "wrap", gap: 6 }}>
                  <span>{fmtDateTime(c.started_at)}</span>
                  <span>· {c.direction === "in" ? "Inbound" : "Outbound"}</span>
                  <span>· {c.duration_sec > 0 ? fmtDuration(c.duration_sec) : c.dialstatus}</span>
                  {c.lead_stage && <StageChip id={c.lead_stage} />}
                </div>
                {c.summary && <div className="small" style={{ color: "var(--ink-2)" }}>{c.summary}</div>}
                <div className="call-list-action small">
                  {c.has_recording ? "Listen & view summary" : "View call details"} <ChevronRight size={16} aria-hidden />
                </div>
              </button>
            ))}
          </div>
        </>
      )}
    </>
  );
}

export function McubeCallDrawer({ id, onClose }: { id: string; onClose: () => void }) {
  const { isLeader, openLead, bumpCalls } = useApp();
  const { data, error, reload, setData } = useLoad<McubeCall>(`/api/mcube/calls/${id}`);
  const projects = useLoad<{ items: Project[] }>("/api/projects");
  const { busy, run } = useAction();
  const [addingLead, setAddingLead] = useState(false);
  const [leadName, setLeadName] = useState("");
  const [leadProject, setLeadProject] = useState("");

  const active = data && ACTIVE_STATUSES.has(data.status);
  useEffect(() => {
    if (!active) return;
    const timer = window.setInterval(reload, 4_000);
    return () => window.clearInterval(timer);
  }, [active, reload]);

  if (!data) return <Drawer onClose={onClose}><Loading error={error} /></Drawer>;

  const retry = async () => {
    const res = await run(() => api(`/api/mcube/calls/${id}/retry`, { method: "POST" }), "MCube call queued for retry");
    if (res) {
      bumpCalls();
      reload();
    }
  };

  const createLead = async () => {
    const res = await run(() => api<{ call: McubeCall }>(`/api/mcube/calls/${id}/lead`, {
      method: "POST",
      body: { name: leadName.trim() || "MCube caller", project_id: leadProject || null },
    }), "Lead created and linked");
    if (res?.call) {
      setData(res.call);
      setAddingLead(false);
      bumpCalls();
    }
  };

  const displayNumber = data.customer_phone || data.customer_phone_masked;

  return (
    <Drawer onClose={onClose}>
      <div className="eyebrow">
        {data.direction === "in" ? "Inbound MCube" : "Outbound MCube"} · {fmtDateTime(data.started_at)}
        {data.group_name ? ` · ${data.group_name}` : ""}
      </div>
      <h1 className="large-title">{data.lead_name || displayNumber}</h1>
      <div className="row" style={{ margin: "4px 0 14px", flexWrap: "wrap" }}>
        <McubeCallStatus status={data.status} />
        <span className={`chip ${dialTone(data.dialstatus)}`}>{data.dialstatus}</span>
        <span className="small muted">
          {data.duration_sec > 0 ? fmtDuration(data.duration_sec) : "0s"} · {displayNumber}
        </span>
        {isLeader && data.has_recording && !active && (
          <button className="btn btn-glass sm" disabled={busy} onClick={retry}>
            <RotateCcw /> {data.status === "done" ? "Re-run AI" : "Retry"}
          </button>
        )}
      </div>

      {data.status === "failed" && (
        <div className="note tone-bad row" style={{ marginBottom: 12 }}>
          <span className="grow">Couldn't process this MCube call: {data.error}</span>
          {isLeader && data.has_recording && (
            <button className="btn btn-glass sm" disabled={busy} onClick={retry}>Try again</button>
          )}
        </div>
      )}

      {active && (
        <div className="note tone-info row" style={{ marginBottom: 12 }}>
          <span className="grow">
            {data.status === "queued" && "Queued for recording download and Gemini transcription."}
            {data.status === "downloading" && "Downloading call recording from MCube…"}
            {data.status === "transcribing" && "Transcribing audio with Gemini…"}
            {data.status === "analysing" && "Generating smart summary and buyer insights…"}
          </span>
          <button className="btn btn-plain sm" onClick={reload}>Refresh</button>
        </div>
      )}

      <div className="card glass" style={{ marginBottom: 12 }}>
        <div className="row between" style={{ marginBottom: 6 }}>
          <h3 style={{ margin: 0 }}>Lead details</h3>
          {data.lead_id && (
            <button className="btn btn-plain sm" onClick={() => openLead(data.lead_id!)}>Open lead</button>
          )}
        </div>
        {data.lead_id ? (
          <>
            <div className="row" style={{ flexWrap: "wrap", gap: 8, marginBottom: 8 }}>
              <b>{data.lead_name}</b>
              {data.lead_stage && <StageChip id={data.lead_stage} />}
              {data.lead_buyer_potential != null && <span className="chip tone-ai">Buyer potential {data.lead_buyer_potential}/10</span>}
            </div>
            <dl className="kvlist">
              <dt>Phone</dt><dd>{displayNumber}</dd>
              <dt>Project</dt><dd>{data.lead_project_name || "–"}</dd>
              <dt>Assigned rep</dt><dd>{data.lead_rep_name || "Unassigned"}</dd>
              <dt>Budget</dt><dd>{data.lead_budget || "–"}</dd>
              <dt>Configuration</dt><dd>{data.lead_configuration || "–"}</dd>
              <dt>Purpose</dt><dd>{data.lead_purpose || "–"}</dd>
              {data.lead_notes && <><dt>Notes</dt><dd style={{ whiteSpace: "pre-wrap" }}>{data.lead_notes}</dd></>}
            </dl>
          </>
        ) : (
          <div>
            <p className="small muted">No existing CRM lead matched {displayNumber}.</p>
            {isLeader && !addingLead && (
              <button className="btn btn-glass sm" style={{ marginTop: 8 }} onClick={() => setAddingLead(true)}>
                <UserPlus /> Add as lead
              </button>
            )}
            {isLeader && addingLead && (
              <div className="stack" style={{ marginTop: 10 }}>
                <div className="grid g2">
                  <Field label="Name">
                    <input className="input" value={leadName} onChange={(e) => setLeadName(e.target.value)} placeholder="Customer name" autoFocus />
                  </Field>
                  <Field label="Project">
                    <select className="input" value={leadProject} onChange={(e) => setLeadProject(e.target.value)}>
                      <option value="">Not decided</option>
                      {projects.data?.items.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                    </select>
                  </Field>
                </div>
                <div className="row" style={{ justifyContent: "flex-end" }}>
                  <button className="btn btn-glass sm" onClick={() => setAddingLead(false)}>Cancel</button>
                  <button className="btn btn-primary sm" disabled={busy} onClick={createLead}>Save lead</button>
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      {data.has_recording && data.status !== "queued" && data.status !== "downloading" && (
        <RecordingPlayer key={id} callId={id} src={`/api/mcube/calls/${id}/audio`} duration={data.duration_sec} />
      )}

      <CallAnalysisCards analysis={data.analysis} score={data.score} learning={!!data.learning} />

      <div className="card glass" style={{ marginTop: 12 }}>
        <h3>
          {data.direction === "in" ? <PhoneIncoming size={17} /> : <PhoneOutgoing size={17} />}
          Call metadata
        </h3>
        <dl className="kvlist">
          <dt>MCube Call ID</dt><dd style={{ fontFamily: "ui-monospace, Consolas, monospace", fontSize: 13 }}>{data.mcube_call_id}</dd>
          <dt>Direction</dt><dd>{data.direction === "in" ? "Inbound" : "Outbound"}</dd>
          <dt>Dial status</dt><dd>{data.dialstatus}</dd>
          <dt>Agent</dt><dd>{data.agent_name || "–"}{(data.emp_phone || data.emp_phone_masked) ? ` (${data.emp_phone || data.emp_phone_masked})` : ""}</dd>
          <dt>Customer</dt><dd>{displayNumber}</dd>
          <dt>Group</dt><dd>{data.group_name || "–"}</dd>
          <dt>DID</dt><dd>{data.did || "–"}</dd>
          <dt>Started</dt><dd>{fmtDateTime(data.started_at)}</dd>
          <dt>Answered</dt><dd>{data.answered_at ? fmtDateTime(data.answered_at) : "–"}</dd>
          <dt>Ended</dt><dd>{data.ended_at ? fmtDateTime(data.ended_at) : "–"}</dd>
          <dt>Duration</dt><dd>{fmtDuration(data.duration_sec)}</dd>
          <dt>Disconnected by</dt><dd>{data.disconnected_by || "–"}</dd>
          <dt>Ingest source</dt><dd>{data.ingest_source === "webhook" ? "Hangup webhook" : "Call-log poller"}</dd>
        </dl>
      </div>

      <TranscriptCard transcript={data.transcript} />
    </Drawer>
  );
}
