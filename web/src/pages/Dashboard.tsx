import { useState } from "react";
import { ChevronRight, ListChecks, PhoneCall, Plus, Upload, UserCheck } from "lucide-react";
import { fmtMinutes, fmtTime, todayIst, type Dashboard as Dash, type Lead, type Report } from "../api";
import { Empty, Loading, REASON, Score, StageChip, useApp, useLoad } from "../ui";
import { AddLead } from "./Leads";

const STAGE_COLORS: Record<string, string> = {
  new: "#5b9be6", contacted: "#8fa3c4", interested: "#9c84d6", visit_booked: "#4aa3b8", visit_done: "#3f9c92",
  negotiation: "#e0a95a", booked: "#4fae74", lost: "#b8bfc6",
};

export function Dashboard() {
  const { me, isLeader, stageLabel, go, openLead, callsRevision } = useApp();
  const [day, setDay] = useState(todayIst());
  const { data, error, reload } = useLoad<Dash>(`/api/dashboard?day=${day}`, [callsRevision]);
  const today = useLoad<{ items: Lead[] }>(isLeader ? null : "/api/today", [callsRevision]);
  const latest = useLoad<{ items: Report[] }>(`/api/reports?day=${day}`);
  const [adding, setAdding] = useState(false);

  const totals = data?.reps.reduce((t, r) => ({
    calls: t.calls + r.stats.calls, connected: t.connected + r.stats.connected, talk: t.talk + r.stats.talk_sec,
    visits: t.visits + r.stats.visits_booked, contacted: t.contacted + r.stats.new_contacted,
  }), { calls: 0, connected: 0, talk: 0, visits: 0, contacted: 0 });
  const pipelineTotal = data?.pipeline.reduce((a, p) => a + p.n, 0) || 0;
  const firstName = me.user.name.split(" ")[0];
  const hour = new Date().getHours();

  return (
    <>
      <div className="page-head">
        <div>
          <div className="eyebrow">{day === todayIst() ? "Today" : day}</div>
          <h1 className="large-title">Good {hour < 12 ? "morning" : hour < 17 ? "afternoon" : "evening"}, {firstName}</h1>
        </div>
        <div className="actions">
          <input className="input sm" type="date" value={day} max={todayIst()} onChange={(e) => setDay(e.target.value || todayIst())} aria-label="Day" />
          {isLeader && <button className="btn btn-glass sm" onClick={() => go("/leads/import")}><Upload /> Import</button>}
          <button className="btn btn-primary sm" onClick={() => setAdding(true)}><Plus /> Add lead</button>
        </div>
      </div>

      {!data ? <Loading error={error} /> : (
        <>
          <div className="grid g5">
            <Stat value={totals!.calls} label="Calls" />
            <Stat value={totals!.connected} label="Connected" />
            <Stat value={fmtMinutes(totals!.talk)} label="Talk time" />
            <Stat value={totals!.visits} label="Visits booked" />
            <Stat value={data.new_leads} label="New leads" sub={isLeader && data.unassigned ? `${data.unassigned} unassigned` : undefined} onClick={() => go("/leads")} />
          </div>

          <div className="split" style={{ marginTop: 14 }}>
            <div className="stack">
              {!isLeader && (
                <div className="card glass">
                  <h3>Today's calls <span className="muted">{today.data?.items.length ?? ""}</span></h3>
                  {!today.data ? <Loading error={today.error} /> : today.data.items.length === 0
                    ? <Empty title="All caught up">New leads and follow-ups will appear here.</Empty>
                    : <div className="list" style={{ padding: 0 }}>
                      {today.data.items.slice(0, 12).map((l) => (
                        <button key={l.id} className="item" onClick={() => openLead(l.id)}>
                          <div className="item-ic accent"><PhoneCall size={18} /></div>
                          <div className="item-text">
                            <span className="item-title">{l.name}</span>
                            <span className="item-sub">{l.project_name || "No project"} · {l.phone_masked}{l.reason === "followup" && l.next_call_at ? ` · ${fmtTime(l.next_call_at)}` : ""}</span>
                          </div>
                          <span className={`chip ${REASON[l.reason!][1]}`}>{REASON[l.reason!][0]}</span>
                          <ChevronRight className="item-chev" size={18} />
                        </button>
                      ))}
                    </div>}
                </div>
              )}
              <div className="card glass">
                <h3>{isLeader ? "Team activity" : "Your activity"}</h3>
                {data.reps.length === 0 ? <Empty title="No sales reps yet">{isLeader && <>Add reps in <a href="#/team">Team</a> and pair their phones.</>}</Empty> : (
                  <div className="table-wrap">
                    <table className="t">
                      <thead><tr><th>Caller</th><th>Calls</th><th>Connected</th><th className="hide-sm">Talk</th><th className="hide-sm">Visits</th><th>Score</th></tr></thead>
                      <tbody>
                        {data.reps.map((r) => (
                          <tr key={r.id} onClick={() => go(`/calls?rep=${r.id}&day=${day}`)}>
                            <td className="name">{r.name}</td>
                            <td>{r.stats.calls}</td>
                            <td>{r.stats.connected}</td>
                            <td className="hide-sm">{fmtMinutes(r.stats.talk_sec)}</td>
                            <td className="hide-sm">{r.stats.visits_booked}</td>
                            <td><Score value={r.stats.avg_score} /></td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            </div>

            <div className="stack">
              <div className="card glass">
                <h3>Pipeline <span className="muted">{pipelineTotal} leads</span></h3>
                {pipelineTotal === 0 ? <Empty title="No leads yet">Add a lead or import a sheet to start.</Empty> : (
                  <>
                    <div className="bar">
                      {me.settings.stages.map((s) => data.pipeline.find((p) => p.stage === s.id)).filter((p) => !!p).map((p) => <i key={p.stage} title={`${stageLabel(p.stage)}: ${p.n}`} style={{ width: `${(p.n / pipelineTotal) * 100}%`, background: STAGE_COLORS[p.stage] }} />)}
                    </div>
                    <div className="legend">
                      {me.settings.stages.map((s) => {
                        const n = data.pipeline.find((p) => p.stage === s.id)?.n || 0;
                        return n ? <span key={s.id}><i style={{ background: STAGE_COLORS[s.id] }} />{s.label} <b>{n}</b></span> : null;
                      })}
                    </div>
                  </>
                )}
              </div>
              <div className="card glass tint-teal">
                <h3><span className="ai-dot">✦</span> Daily summary</h3>
                {!latest.data ? <Loading error={latest.error} /> : latest.data.items.length === 0
                  ? <p className="small muted">AI call reviews run at 8 p.m. IST.{isLeader ? " Owners can also generate them from Reports." : ""}</p>
                  : latest.data.items.map((r) => (
                    <div key={r.id} style={{ padding: "6px 0" }}>
                      <b className="small">{r.user_name}</b>
                      <p className="small" style={{ color: "var(--ink-2)" }}>{r.ai?.headline || "No calls analysed."}</p>
                    </div>
                  ))}
                <button className="btn btn-plain sm" style={{ padding: 0, marginTop: 6 }} onClick={() => go(`/reports?day=${day}`)}>Open reports <ChevronRight size={16} /></button>
              </div>
              {isLeader && (
                <div className="card glass tint-blue">
                  <h3>Sales intelligence</h3>
                  <div className="stack" style={{ gap: 8 }}>
                    <button className="item" style={{ padding: "8px 0" }} onClick={() => go("/agents")}>
                      <div className="item-ic accent"><UserCheck size={18} /></div>
                      <div className="item-text">
                        <span className="item-title">Agent summary</span>
                        <span className="item-sub">Daily / weekly / monthly completions & AI rep overview</span>
                      </div>
                      <ChevronRight className="item-chev" size={18} />
                    </button>
                    <button className="item" style={{ padding: "8px 0", borderBottom: 0 }} onClick={() => go("/actions")}>
                      <div className="item-ic ai"><ListChecks size={18} /></div>
                      <div className="item-text">
                        <span className="item-title">Next steps</span>
                        <span className="item-sub">Brochures, locations, photos & scheduled callbacks</span>
                      </div>
                      <ChevronRight className="item-chev" size={18} />
                    </button>
                  </div>
                </div>
              )}
              <div className="card glass">
                <h3>Stages</h3>
                <div className="row" style={{ flexWrap: "wrap", gap: 6 }}>
                  {me.settings.stages.map((s) => <StageChip key={s.id} id={s.id} />)}
                </div>
              </div>
            </div>
          </div>
        </>
      )}
      {adding && <AddLead onClose={() => setAdding(false)} onCreated={(id) => { setAdding(false); reload(); openLead(id); }} />}
    </>
  );
}

function Stat({ value, label, sub, onClick }: { value: number | string; label: string; sub?: string; onClick?: () => void }) {
  return (
    <button className="card glass stat tap" onClick={onClick} style={{ cursor: onClick ? "pointer" : "default" }}>
      <span className="kv">{value}</span>
      <span className="kl">{label}</span>
      {sub && <span className="chip tone-wait" style={{ marginTop: 6 }}>{sub}</span>}
    </button>
  );
}
