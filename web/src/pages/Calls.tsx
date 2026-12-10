import { Fragment, useEffect, useState } from "react";
import { ChevronRight, RefreshCw, Trash2 } from "lucide-react";
import { api, fmtDateTime, fmtDuration, todayIst, type Call, type Member, type Project } from "../api";
import { CallStatus, Drawer, Empty, Loading, Score, StageChip, useAction, useApp, useLoad } from "../ui";
import { InterestDetails } from "../LeadInterest";
import { RecordingPlayer } from "../RecordingPlayer";

const hashParams = () => new URLSearchParams(location.hash.split("?")[1] || "");

export function Calls() {
  const { isLeader, openCall, callsRevision } = useApp();
  const [rep, setRep] = useState(() => hashParams().get("rep") || "");
  const [day, setDay] = useState(() => hashParams().get("day") || "");
  const [project, setProject] = useState("");
  const [status, setStatus] = useState("");
  const params = new URLSearchParams();
  if (rep) params.set("rep", rep);
  if (day) params.set("day", day);
  if (project) params.set("project", project);
  if (status) params.set("status", status);
  const { data, error, reload } = useLoad<{ items: Call[] }>(`/api/calls?${params}`, [callsRevision]);
  const projects = useLoad<{ items: Project[] }>("/api/projects");
  const team = useLoad<{ items: Member[] }>(isLeader ? "/api/team" : null);

  // Refresh while calls are still being processed.
  const working = data?.items.some((c) => ["uploaded", "transcribing", "analysing"].includes(c.status));
  useEffect(() => {
    if (!working) return;
    const t = window.setInterval(reload, 15_000);
    return () => window.clearInterval(t);
  }, [working, reload]);

  return (
    <>
      <div className="page-head">
        <div><h1 className="large-title">Calls</h1><p className="subtitle">Recorded on QCaller, transcribed and reviewed by AI.</p></div>
        <div className="actions"><button className="btn btn-glass sm" onClick={reload}><RefreshCw /> Refresh</button></div>
      </div>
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
          <option value="">Any status</option>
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
  );
}

export function CallDrawer({ id, onClose, onDeleted }: { id: string; onClose: () => void; onDeleted: () => void }) {
  const { me, isOwner, openLead, toast } = useApp();
  const { data, error, reload } = useLoad<Call>(`/api/calls/${id}`);
  const { busy, run } = useAction();
  if (!data) return <Drawer onClose={onClose}><Loading error={error} /></Drawer>;
  const a = data.analysis;
  const timed = data.transcript?.some((l) => l.sec > 0);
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

      {a && (
        <>
          <div className={`card glass ${data.learning ? "tint-lilac" : "tint-teal"}`}>
            <h3 className="call-review-heading"><span className="ai-dot" aria-hidden>✦</span>
              <span className="grow">{a.sales_call === false ? "Not a sales call" : data.learning ? "Learning mode" : "AI review"}</span>
              <Score value={data.score} learning={!!data.learning} />
            </h3>
            <p style={{ fontSize: 15.5 }}>{a.summary}</p>
            {data.learning ? <p className="small muted" style={{ marginTop: 8 }}>This project is still learning, so calls feed the playbook and aren't scored yet.</p> : null}
            {a.next_step && <p className="small" style={{ marginTop: 8 }}><b>Next step:</b> {a.next_step}</p>}
            {a.suggested_stage && <p className="small row" style={{ marginTop: 6, gap: 6 }}><b>Suggested stage:</b> <StageChip id={a.suggested_stage} /></p>}
            <InterestDetails interest={a.interest} />
          </div>

          {a.scores && Object.keys(a.scores).length > 0 && (
            <div className="card glass" style={{ marginTop: 12 }}>
              <h3>Scores</h3>
              {me.settings.criteria.map((c) => a.scores?.[c.id] != null && (
                <div key={c.id}>
                  <div className="crit"><span>{c.label}</span><span className="meter"><i style={{ width: `${(a.scores![c.id]! / 10) * 100}%` }} /></span><b>{a.scores![c.id]}</b></div>
                  {a.evidence?.[c.id] && <p className="tiny muted" style={{ margin: "-2px 0 6px" }}>“{a.evidence[c.id]}”</p>}
                </div>
              ))}
            </div>
          )}
          {a.tips && a.tips.length > 0 && (
            <div className="card glass tint-blue" style={{ marginTop: 12 }}>
              <h3>Tips for the next call</h3>
              <ul className="clean tips">{a.tips.map((t, i) => <li key={i}>{t}</li>)}</ul>
            </div>
          )}
          {a.wrong_facts && a.wrong_facts.length > 0 && (
            <div className="card glass" style={{ marginTop: 12 }}>
              <h3>Wrong facts</h3>
              {a.wrong_facts.map((w, i) => <div key={i} className="note tone-bad" style={{ marginBottom: 6 }}><b>Said:</b> {w.said}<br /><b>Correct:</b> {w.correct}</div>)}
            </div>
          )}
          {a.needs && Object.values(a.needs).some(Boolean) && (
            <div className="card glass" style={{ marginTop: 12 }}>
              <h3>AI-extracted buyer needs</h3>
              <dl className="kvlist">
                {(["budget", "configuration", "timeline", "purpose", "financing"] as const).map((k) => a.needs[k] ? <Fragment key={k}><dt>{k[0].toUpperCase() + k.slice(1)}</dt><dd>{String(a.needs[k])}</dd></Fragment> : null)}
              </dl>
            </div>
          )}
        </>
      )}

      {data.transcript && data.transcript.length > 0 && (
        <>
          <h2 className="section-title">Transcript</h2>
          <div className="card glass">
            <div className="transcript">
              {data.transcript.map((l, i) => (
                <div key={i} className={`turn${l.speaker === "Rep" ? " rep" : ""}`}>
                  <small>{l.speaker || "Speaker"}{timed ? ` · ${Math.floor(l.sec / 60)}:${String(l.sec % 60).padStart(2, "0")}` : ""}</small>
                  {l.text}
                </div>
              ))}
            </div>
          </div>
        </>
      )}
      {data.rep_note && <div className="note tone-info" style={{ marginTop: 12 }}><b>Rep's note:</b> {data.rep_note}</div>}
    </Drawer>
  );
}
