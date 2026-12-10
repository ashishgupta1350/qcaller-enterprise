import { useEffect, useState } from "react";
import { ChevronRight, RefreshCw, Trash2 } from "lucide-react";
import { api, fmtDateTime, fmtDuration, todayIst, type Call, type Member, type Project } from "../api";
import { CallAnalysisCards, TranscriptCard } from "../CallAnalysisCards";
import { CallStatus, Drawer, Empty, Loading, Score, useAction, useApp, useLoad } from "../ui";
import { RecordingPlayer } from "../RecordingPlayer";
import { McubeCallsView } from "./McubeCalls";

const hashParams = () => new URLSearchParams(location.hash.split("?")[1] || "");

export function Calls({ tab = "qcaller" }: { tab?: "qcaller" | "mcube" }) {
  const { isLeader, openCall, callsRevision, go } = useApp();
  const [rep, setRep] = useState(() => hashParams().get("rep") || "");
  const [day, setDay] = useState(() => hashParams().get("day") || "");
  const [project, setProject] = useState("");
  const [status, setStatus] = useState("");
  const params = new URLSearchParams();
  if (rep) params.set("rep", rep);
  if (day) params.set("day", day);
  if (project) params.set("project", project);
  if (status) params.set("status", status);
  if (status !== "no_recording") params.set("answered", "1");
  const { data, error, reload } = useLoad<{ items: Call[] }>(tab === "qcaller" ? `/api/calls?${params}` : null, [callsRevision]);
  const projects = useLoad<{ items: Project[] }>(tab === "qcaller" ? "/api/projects" : null);
  const team = useLoad<{ items: Member[] }>(tab === "qcaller" && isLeader ? "/api/team" : null);

  // Refresh while calls are still being processed.
  const working = tab === "qcaller" && data?.items.some((c) => ["uploaded", "transcribing", "analysing"].includes(c.status));
  useEffect(() => {
    if (!working) return;
    const t = window.setInterval(reload, 15_000);
    return () => window.clearInterval(t);
  }, [working, reload]);

  return (
    <>
      <div className="page-head">
        <div>
          <h1 className="large-title">Calls</h1>
          <p className="subtitle">
            {tab === "mcube" ? "Live MCube cloud calls, recordings, transcripts and AI summaries." : "Recorded on QCaller, transcribed and reviewed by AI."}
          </p>
        </div>
        <div className="actions">
          <div className="segmented glass calls-tabs" role="tablist" aria-label="Call source">
            <button type="button" role="tab" aria-selected={tab === "qcaller"} className={tab === "qcaller" ? "on" : ""} onClick={() => go("/calls")}>
              QCaller app
            </button>
            <button type="button" role="tab" aria-selected={tab === "mcube"} className={tab === "mcube" ? "on" : ""} onClick={() => go("/calls/mcube")}>
              MCube live calls
            </button>
          </div>
          {tab === "qcaller" && <button className="btn btn-glass sm" onClick={reload}><RefreshCw /> Refresh</button>}
        </div>
      </div>

      {tab === "mcube" ? (
        <McubeCallsView />
      ) : (
        <>
          <div className="toolbar">
            <input className="input sm" type="date" value={day} max={todayIst()} onChange={(e) => setDay(e.target.value)} aria-label="Call date" />
            {isLeader && (
              <select className="input" value={rep} onChange={(e) => setRep(e.target.value)} aria-label="Rep">
                <option value="">Everyone</option>
                {team.data?.items.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}
              </select>
            )}
            <select className="input" value={project} onChange={(e) => setProject(e.target.value)} aria-label="Project">
              <option value="">All projects</option>
              {projects.data?.items.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
            <select className="input" value={status} onChange={(e) => setStatus(e.target.value)} aria-label="Status">
              <option value="">Answered calls</option>
              <option value="ready">Ready</option><option value="transcribing">Transcribing</option><option value="analysing">Analysing</option>
              <option value="failed">Failed</option><option value="no_recording">No recording</option>
            </select>
          </div>
          {!data ? <Loading error={error} /> : data.items.length === 0 ? (
            <div className="card glass"><Empty title="No calls yet">Calls appear here after a rep calls from QCaller and the recording uploads.</Empty></div>
          ) : (
            <>
              <div className="table-wrap glass calls-table">
                <table className="t">
                  <thead><tr><th>When</th><th>Lead</th>{isLeader && <th className="hide-sm">Rep</th>}<th className="hide-sm">Length</th><th className="hide-sm">Summary</th><th>Score</th></tr></thead>
                  <tbody>
                    {data.items.map((c) => (
                      <tr key={c.id} onClick={() => openCall(c.id)}>
                        <td style={{ whiteSpace: "nowrap" }}>{fmtDateTime(c.started_at)}<div className="sub">{c.direction === "in" ? "Incoming" : "Outgoing"}</div></td>
                        <td><div className="name">{c.lead_name || "Unknown"}</div><div className="sub">{c.project_name || c.phone_masked}</div></td>
                        {isLeader && <td className="hide-sm">{c.rep_name}</td>}
                        <td className="hide-sm">{c.answered ? fmtDuration(c.duration_sec) : "Not answered"}</td>
                        <td className="hide-sm" style={{ maxWidth: 380 }}><div className="sub" style={{ display: "-webkit-box", WebkitLineClamp: 2, WebkitBoxOrient: "vertical", overflow: "hidden", color: "var(--ink-2)" }}>{c.summary || ""}</div></td>
                        <td>{c.status === "ready" ? <Score value={c.score} learning={!!c.learning} /> : <CallStatus status={c.status} />}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <div className="calls-mobile stack">
                {data.items.map((c) => (
                  <button type="button" key={c.id} className="card glass tap call-list-card" onClick={() => openCall(c.id)}>
                    <div className="row call-list-head">
                      <div className="grow">
                        <b>{c.lead_name || "Unknown"}</b>
                        <div className="small muted">{c.project_name || c.phone_masked}</div>
                      </div>
                      {c.status === "ready" ? <Score value={c.score} learning={!!c.learning} /> : <CallStatus status={c.status} />}
                    </div>
                    <div className="small muted">{fmtDateTime(c.started_at)} · {c.direction === "in" ? "Incoming" : "Outgoing"}
                      {c.answered ? ` · ${fmtDuration(c.duration_sec)}` : ""}</div>
                    <div className="call-list-action small">{c.has_recording ? "Review recording" : "Open call"} <ChevronRight size={16} aria-hidden /></div>
                  </button>
                ))}
              </div>
            </>
          )}
        </>
      )}
    </>
  );
}

export function CallDrawer({ id, onClose, onDeleted }: { id: string; onClose: () => void; onDeleted: () => void }) {
  const { isOwner, openLead, toast } = useApp();
  const { data, error, reload } = useLoad<Call>(`/api/calls/${id}`);
  const { busy, run } = useAction();
  if (!data) return <Drawer onClose={onClose}><Loading error={error} /></Drawer>;
  const remove = async () => {
    const who = data.lead_name || "Unknown caller";
    if (!window.confirm(`Permanently delete the call with ${who} from ${fmtDateTime(data.started_at)}?\n\nThis removes the call, recording, transcript and AI review. The lead stays in the CRM. This action can't be undone.`)) return;
    const result = await run(() => api<{ ok: boolean; recording_cleanup_pending: boolean }>(`/api/calls/${id}`, { method: "DELETE" }));
    if (result?.ok) {
      toast(result.recording_cleanup_pending ? "Call deleted. Recording cleanup is queued." : "Call deleted.");
      onDeleted();
    }
  };

  return (
    <Drawer onClose={onClose}>
      <div className="eyebrow">{data.direction === "in" ? "Incoming" : "Outgoing"} · {fmtDateTime(data.started_at)} · {data.rep_name}</div>
      <h1 className="large-title">{data.lead_name || "Unknown caller"}</h1>
      <div className="row" style={{ margin: "4px 0 14px", flexWrap: "wrap" }}>
        <CallStatus status={data.status} />
        <span className="small muted">{data.answered ? fmtDuration(data.duration_sec) : "Not answered"} · {data.phone || data.phone_masked}</span>
        {data.lead_id && <button className="btn btn-plain sm" onClick={() => openLead(data.lead_id!)}>Open lead</button>}
        {isOwner && <button className="btn btn-danger sm" disabled={busy} onClick={remove}><Trash2 /> Delete call</button>}
      </div>

      {data.status === "failed" && (
        <div className="note tone-bad row" style={{ marginBottom: 12 }}>
          <span className="grow">Couldn't process this call: {data.error}</span>
          {isOwner && <button className="btn btn-glass sm" disabled={busy} onClick={async () => { if (await run(() => api(`/api/calls/${id}/retry`, { method: "POST" }), "Trying again")) reload(); }}>Try again</button>}
        </div>
      )}
      {["uploaded", "transcribing", "analysing"].includes(data.status) && <div className="note tone-info" style={{ marginBottom: 12 }}>The AI is working on this call. It usually takes a minute or two. <button className="btn btn-plain sm" onClick={reload}>Refresh</button></div>}
      {data.has_recording && <RecordingPlayer key={id} callId={id} duration={data.duration_sec} />}

      <CallAnalysisCards analysis={data.analysis} score={data.score} learning={!!data.learning} />

      <TranscriptCard transcript={data.transcript} />
      {data.rep_note && <div className="note tone-info" style={{ marginTop: 12 }}><b>Rep's note:</b> {data.rep_note}</div>}
    </Drawer>
  );
}
