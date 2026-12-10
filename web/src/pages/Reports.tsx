import { useState } from "react";
import { Phone, Sparkles } from "lucide-react";
import type { RepDayStats } from "../../../shared/domain";
import { api, fmtMinutes, todayIst, type CallerActivity, type Report } from "../api";
import { Empty, Loading, Score, useAction, useApp, useLoad } from "../ui";

export function Reports() {
  const { isOwner, isLeader, me, go } = useApp();
  const [day, setDay] = useState(() => new URLSearchParams(location.hash.split("?")[1]).get("day") || todayIst());
  const [caller, setCaller] = useState("");
  const activity = useLoad<{ people: CallerActivity[] }>(`/api/reports/activity?day=${day}`);
  const reviews = useLoad<{ items: Report[] }>(`/api/reports?day=${day}`);
  const { busy, run } = useAction();
  const people = activity.data?.people ?? [];
  const selected = caller === me.user.id || people.some((person) => person.id === caller) ? caller : "";
  const shown = selected ? people.filter((person) => person.id === selected) : people;
  const team = people.reduce((total, { stats }) => ({
    calls: total.calls + stats.calls, outgoing: total.outgoing + stats.outgoing,
    incoming: total.incoming + stats.incoming, connected: total.connected + stats.connected,
    talk_sec: total.talk_sec + stats.talk_sec, visits_booked: total.visits_booked + stats.visits_booked,
  }), { calls: 0, outgoing: 0, incoming: 0, connected: 0, talk_sec: 0, visits_booked: 0 });
  const openCalls = (id?: string) => go(`/calls?${new URLSearchParams({ day, ...(id ? { rep: id } : {}) })}`);

  return (
    <>
      <div className="page-head">
        <div><h1 className="large-title">Daily reports</h1><p className="subtitle">Call activity updates as calls sync. AI reviews run at 8 p.m. IST.</p></div>
        <div className="actions">
          <input className="input sm" type="date" value={day} max={todayIst()} onChange={(e) => setDay(e.target.value || todayIst())} aria-label="Day" />
          {isOwner && <button className="btn btn-ai sm" disabled={busy} onClick={async () => {
            if (await run(() => api("/api/reports/run", { body: { day } }), "AI reviews written")) reviews.reload();
          }}><Sparkles /> {busy ? "Writing…" : "Generate AI reviews"}</button>}
        </div>
      </div>
      {activity.data && isLeader && (
        <div className="toolbar">
          <select className="input" aria-label="Caller" value={selected} onChange={(e) => setCaller(e.target.value)}>
            <option value="">All callers</option>
            <option value={me.user.id}>My activity</option>
            {people.filter((person) => person.id !== me.user.id).map((person) => <option key={person.id} value={person.id}>{person.name}</option>)}
          </select>
        </div>
      )}
      {!activity.data ? <Loading error={activity.error} /> : (
        <div className="stack">
          {isLeader && !selected && (
            <section className="card glass" aria-label="Team totals">
              <div className="row report-head">
                <h3 className="grow">Team totals</h3>
                <button className="btn btn-glass sm" onClick={() => openCalls()}><Phone /> View team calls</button>
              </div>
              <ReportKpis stats={team} />
            </section>
          )}
          {!shown.length && <div className="card glass"><Empty title="No caller activity available" /></div>}
          <div className="grid g2">
          {shown.map((person) => {
            const review = reviews.data?.items.find((item) => item.user_id === person.id)?.ai;
            const stats = person.stats;
            return (
            <section key={person.id} className="card glass" aria-label={`${person.name} activity`}>
              <div className="row report-head">
                <div><b style={{ fontSize: 19 }}>{person.name}</b>
                  <div className="small muted">{person.role === "owner" ? "Owner" : person.role === "manager" ? "Manager" : "Sales rep"}
                    {person.id === me.user.id ? " · You" : ""}</div></div>
                <span className="grow" />
                {stats.avg_score != null && <Score value={stats.avg_score} />}
              </div>
              <ReportKpis stats={stats} />
              <button className="btn btn-glass sm" style={{ marginBottom: 10 }} onClick={() => openCalls(person.id)}><Phone /> View calls</button>
              {Object.keys(stats.criteria).length > 0 && (
                <div style={{ marginBottom: 10 }}>
                  {me.settings.criteria.map((c) => stats.criteria[c.id] != null && (
                    <div key={c.id} className="crit"><span>{c.label}</span><span className="meter"><i style={{ width: `${(stats.criteria[c.id]! / 10) * 100}%` }} /></span><b>{stats.criteria[c.id]}</b></div>
                  ))}
                </div>
              )}
              {review ? (
                <div className="stack" style={{ gap: 8 }}>
                  <p style={{ fontWeight: 650 }}>{review.headline}</p>
                  <Block title="Good" tone="tone-ok" items={review.good} />
                  <Block title="Not so good" tone="tone-bad" items={review.bad} />
                  <Block title="Work on" tone="tone-info" items={review.improve} />
                </div>
              ) : reviews.error ? <p className="small muted">AI reviews could not be loaded.</p>
                : stats.calls > 0 && (isLeader || me.settings.reps_see_scores) && <p className="small muted">AI review is pending.</p>}
            </section>
            );
          })}
          </div>
        </div>
      )}
    </>
  );
}

function ReportKpis({ stats }: { stats: Pick<RepDayStats, "calls" | "incoming" | "outgoing" | "connected" | "talk_sec" | "visits_booked"> }) {
  return <div className="kgrid report-kpis">
    <div className="glass"><b>{stats.calls}</b><span>Calls</span></div>
    <div className="glass"><b>{stats.outgoing}</b><span>Outgoing</span></div>
    <div className="glass"><b>{stats.incoming}</b><span>Incoming</span></div>
    <div className="glass"><b>{stats.connected}</b><span>Connected</span></div>
    <div className="glass"><b>{fmtMinutes(stats.talk_sec)}</b><span>Talk time</span></div>
    <div className="glass"><b>{stats.visits_booked}</b><span>Visits booked</span></div>
  </div>;
}

function Block({ title, tone, items }: { title: string; tone: string; items: string[] }) {
  if (!items?.length) return null;
  return (
    <div className={`note ${tone}`}>
      <b>{title}</b>
      <ul className="clean" style={{ marginTop: 4 }}>{items.map((t, i) => <li key={i}>{t}</li>)}</ul>
    </div>
  );
}
