import { useState } from "react";
import { PhoneIncoming, PhoneOutgoing } from "lucide-react";
import { api, fmtDateTime, fmtDuration, fromLocalInput, toLocalInput, type LeadDetail, type Member, type Project } from "../api";
import { CallStatus, Drawer, Field, Loading, Modal, PhoneInput, Score, StageChip, useAction, useApp, useLoad } from "../ui";
import { InterestDetails } from "../LeadInterest";
import { formTag } from "../../../shared/domain";
import { CallAnalysisCards } from "../CallAnalysisCards";

const EVENT_TEXT: Record<string, (d: Record<string, unknown>, label: (id: string) => string) => string> = {
  created: (d) => `Lead added (${d.source || "manual"})`,
  import: () => "Imported from a sheet",
  assigned: (d) => (d.to ? "Assigned" : "Unassigned"),
  stage: (d, label) => `Stage: ${label(String(d.from))} → ${label(String(d.to))}${d.reason ? ` (${d.reason})` : ""}${d.auto ? " · automatic" : ""}`,
  note: (d) => `Note: ${d.text}`,
  followup: (d) => (d.at ? `Follow-up set for ${fmtDateTime(Number(d.at))}${d.reason ? `: ${d.reason}` : ""}` : "Follow-up cleared"),
  dial: () => "Number opened on the phone to call",
  whatsapp: () => "WhatsApp opened on the phone",
  call: (d) => `${d.direction === "in" ? "Incoming" : "Outgoing"} call, ${d.answered ? fmtDuration(Number(d.duration_sec)) : "not answered"}`,
  chat: (d) => `WhatsApp chat added (${d.added} new messages)`,
  enquiry: (d) => `Enquired again (${d.source})${d.notes ? `: ${d.notes}` : ""}`,
  call_analysed: (d) => `AI: ${d.summary || "call analysed"}`,
  rep_details: () => "Rep saved after-call details",
};

export function LeadDrawer({ id, onClose }: { id: string; onClose: () => void }) {
  const { isLeader, me, stageLabel, openCall, callsRevision } = useApp();
  const { data, error, setData } = useLoad<LeadDetail>(`/api/leads/${id}`, [callsRevision]);
  const projects = useLoad<{ items: Project[] }>("/api/projects");
  const team = useLoad<{ items: Member[] }>(isLeader ? "/api/team" : null);
  const [note, setNote] = useState("");
  const [lostFor, setLostFor] = useState<string | null>(null);
  const [edit, setEdit] = useState<Record<string, string> | null>(null);
  const [followUp, setFollowUp] = useState<{ date: string; reason: string } | null>(null);
  const { busy, run } = useAction();

  const update = async (body: Record<string, unknown>, done?: string) => {
    const r = await run(() => api<LeadDetail>(`/api/leads/${id}`, { method: "PUT", body }), done);
    if (r) setData(r);
    return r;
  };

  if (!data) return <Drawer onClose={onClose}><Loading error={error} /></Drawer>;
  const { lead, chat, events, calls } = data;

  return (
    <Drawer onClose={onClose}>
      <div className="eyebrow">{lead.project_name || "No project"} · {lead.source}</div>
      <h1 className="large-title">{lead.name}</h1>
      {formTag(lead.form_name) && <span className="chip tone-neutral form-tag" title={lead.form_name ?? undefined}>{formTag(lead.form_name)}</span>}
      <div className="row" style={{ margin: "4px 0 14px", flexWrap: "wrap" }}>
        <StageChip id={lead.stage} />
        {lead.phone ? <a href={`tel:${lead.phone}`} className="small">{lead.phone}</a> : <span className="small muted">{lead.phone_masked}</span>}
        {lead.buyer_potential != null && <span className="chip tone-ai">Buyer potential {lead.buyer_potential}/10</span>}
      </div>

      <div className="card glass">
        <div className="grid g2">
          <Field label="Stage">
            <select className="input" value={lead.stage} disabled={busy} onChange={(e) => (e.target.value === "lost" ? setLostFor("") : update({ stage: e.target.value }, "Stage updated"))}>
              {me.settings.stages.map((s) => <option key={s.id} value={s.id}>{s.label}</option>)}
            </select>
          </Field>
          {isLeader ? (
            <Field label="Rep">
              <select className="input" value={lead.assigned_to || ""} disabled={busy} onChange={(e) => update({ assigned_to: e.target.value || null }, "Assigned")}>
                <option value="">Unassigned</option>
                {team.data?.items.filter((m) => m.active).map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}
              </select>
            </Field>
          ) : <Field label="Rep"><div className="input" style={{ display: "flex", alignItems: "center" }}>{lead.rep_name}</div></Field>}
          <Field label="Project">
            <select className="input" value={lead.project_id || ""} disabled={busy} onChange={(e) => update({ project_id: e.target.value || null }, "Project updated")}>
              <option value="">Not decided</option>
              {projects.data?.items.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
          </Field>
        </div>
        <div className="lead-follow-up">
          <div className="grow">
            <h3>Next follow-up</h3>
            <div>{lead.next_call_at ? `${fmtDateTime(lead.next_call_at)} IST` : "No follow-up scheduled"}</div>
            {lead.next_call_reason && <p className="small muted">{lead.next_call_reason}</p>}
          </div>
          <button className="btn btn-glass sm" disabled={busy} onClick={() =>
            setFollowUp({ date: toLocalInput(lead.next_call_at), reason: lead.next_call_reason || "" })}>
            {lead.next_call_at ? "Edit follow-up" : "Schedule follow-up"}
          </button>
        </div>
        {lead.stage === "lost" && lead.lost_reason && <div className="note tone-wait" style={{ marginTop: 10 }}>Lost: {lead.lost_reason}</div>}
      </div>

      {followUp && (
        <Modal title={lead.next_call_at ? "Edit follow-up" : "Schedule follow-up"} onClose={() => { if (!busy) setFollowUp(null); }} foot={<>
          <button className="btn btn-glass sm" disabled={busy} onClick={() => setFollowUp(null)}>Cancel</button>
          <button className="btn btn-primary sm" disabled={busy || (!followUp.date && !lead.next_call_at)} onClick={async () => {
            const at = fromLocalInput(followUp.date);
            const reason = followUp.reason.trim();
            if (await update({
              next_call_at: at, ...(reason !== (lead.next_call_reason || "") ? { next_call_reason: reason } : {}),
            }, at ? "Follow-up saved" : "Follow-up cleared")) setFollowUp(null);
          }}>Save follow-up</button>
        </>}>
          <Field label="Date and time (IST)"><input className="input" type="datetime-local" aria-label="Date and time (IST)"
            value={followUp.date} disabled={busy} onChange={(e) => setFollowUp({ ...followUp, date: e.target.value })} /></Field>
          <Field label="Reason"><textarea className="input" aria-label="Follow-up reason" value={followUp.reason} maxLength={200}
            disabled={busy} onChange={(e) => setFollowUp({ ...followUp, reason: e.target.value })} /></Field>
          {lead.next_call_at && followUp.date && <button className="btn btn-plain sm" type="button" disabled={busy}
            onClick={() => setFollowUp({ ...followUp, date: "" })}>Clear date and time</button>}
        </Modal>
      )}

      {(lead.interest?.purchase || lead.interest?.visit) && <>
        <h2 className="section-title">Buyer interest</h2>
        <div className="card glass"><InterestDetails interest={lead.interest} /></div>
      </>}

      <h2 className="section-title">Details {!edit && <button className="see btn-plain" style={{ border: 0, background: "none" }} onClick={() => setEdit({ name: lead.name, email: lead.email || "", budget: lead.budget || "", configuration: lead.configuration || "", purpose: lead.purpose || "", notes: lead.notes || "", ...(isLeader ? { phone: lead.phone || "" } : {}) })}>Edit</button>}</h2>
      <div className="card glass">
        {edit ? (
          <div className="stack">
            <div className="grid g2">
              {Object.keys(edit).filter((k) => k !== "notes").map((k) => (
                <Field key={k} label={k[0].toUpperCase() + k.slice(1)}>{k === "phone"
                  ? <PhoneInput value={edit.phone} onChange={(phone) => setEdit((cur) => cur && { ...cur, phone })} />
                  : <input className="input" value={edit[k]} onChange={(e) => setEdit({ ...edit, [k]: e.target.value })} />}</Field>
              ))}
            </div>
            <Field label="Notes"><textarea className="input" value={edit.notes} onChange={(e) => setEdit({ ...edit, notes: e.target.value })} /></Field>
            <div className="row" style={{ justifyContent: "flex-end" }}>
              <button className="btn btn-glass sm" onClick={() => setEdit(null)}>Cancel</button>
              <button className="btn btn-primary sm" disabled={busy} onClick={async () => { if (await update(edit, "Saved")) setEdit(null); }}>Save</button>
            </div>
          </div>
        ) : (
          <dl className="kvlist">
            <dt>Budget</dt><dd>{lead.budget || "–"}</dd>
            <dt>Configuration</dt><dd>{lead.configuration || "–"}</dd>
            <dt>Purpose</dt><dd>{lead.purpose || "–"}</dd>
            <dt>Email</dt><dd>{lead.email || "–"}</dd>
            <dt>Calls tried</dt><dd>{lead.attempts ? `${lead.attempts} unanswered in a row` : "–"}</dd>
            <dt>Notes</dt><dd style={{ whiteSpace: "pre-wrap" }}>{lead.notes || "–"}</dd>
          </dl>
        )}
      </div>

      {chat && <>
        <h2 className="section-title">WhatsApp chat <span className="n">{chat.message_count}</span></h2>
        {chat.status === "queued" && <div className="card glass"><p className="small muted">AI is reading the chat. Open this lead again in a minute.</p></div>}
        {chat.status === "failed" && <div className="card glass"><p className="small muted">The chat is saved, but AI couldn't read it. Paste it again on the phone to retry.</p></div>}
        <CallAnalysisCards analysis={chat.analysis} score={null} learning={false} />
      </>}

      <h2 className="section-title">Calls <span className="n">{calls.length}</span></h2>
      {calls.length === 0 ? <div className="card glass"><p className="small muted">No calls yet. The rep calls from Today's calls in QCaller; calls show up here automatically.</p></div> : (
        <div className="list glass">
          {calls.map((c) => (
            <button key={c.id} className="item" onClick={() => openCall(c.id)}>
              <div className={`item-ic ${c.direction === "in" ? "green" : "blue"}`}>{c.direction === "in" ? <PhoneIncoming size={18} /> : <PhoneOutgoing size={18} />}</div>
              <div className="item-text">
                <span className="item-title">{fmtDateTime(c.started_at)} · {c.answered ? fmtDuration(c.duration_sec) : "Not answered"}</span>
                <span className="item-sub" style={{ whiteSpace: "normal" }}>{c.summary || c.rep_name}</span>
              </div>
              {c.status === "ready" ? <Score value={c.score} learning={!!c.learning} /> : <CallStatus status={c.status} />}
            </button>
          ))}
        </div>
      )}

      <h2 className="section-title">Timeline</h2>
      <div className="card glass">
        <div className="row" style={{ gap: 8, marginBottom: 6 }}>
          <input className="input grow" placeholder="Add a note" value={note} onChange={(e) => setNote(e.target.value)} onKeyDown={(e) => e.key === "Enter" && note.trim() && document.getElementById("add-note")?.click()} />
          <button id="add-note" className="btn btn-glass sm" disabled={busy || !note.trim()} onClick={async () => {
            const r = await run(() => api<LeadDetail>(`/api/leads/${id}/notes`, { body: { text: note } }));
            if (r) { setData(r); setNote(""); }
          }}>Add</button>
        </div>
        <ul className="timeline">
          {events.map((e) => (
            <li key={e.id}>
              <span className="when">{fmtDateTime(e.created_at)}</span>
              <span className="grow">{(EVENT_TEXT[e.kind] || (() => e.kind))(e.data, stageLabel)}{e.user_name && <span className="muted small"> · {e.user_name}</span>}</span>
            </li>
          ))}
        </ul>
      </div>

      {lostFor !== null && (
        <Modal title="Why was this lead lost?" onClose={() => setLostFor(null)} foot={<>
          <button className="btn btn-glass" onClick={() => setLostFor(null)}>Cancel</button>
          <button className="btn btn-primary" disabled={!lostFor.trim() || busy} onClick={async () => { if (await update({ stage: "lost", lost_reason: lostFor }, "Marked lost")) setLostFor(null); }}>Mark lost</button>
        </>}>
          <div className="choices">
            {["Budget too low", "Bought elsewhere", "Location not suitable", "Not reachable", "Not interested", "Fake / wrong number"].map((r) => (
              <button key={r} className={`choice${lostFor === r ? " on" : ""}`} onClick={() => setLostFor(r)}>{r}</button>
            ))}
          </div>
          <input className="input" placeholder="Or type a reason" value={lostFor} onChange={(e) => setLostFor(e.target.value)} />
        </Modal>
      )}
    </Drawer>
  );
}
