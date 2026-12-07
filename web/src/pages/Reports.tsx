import { useState } from "react";
import { Sparkles } from "lucide-react";
import { api, fmtMinutes, todayIst, type Report } from "../api";
import { Empty, Loading, Score, useAction, useApp, useLoad } from "../ui";

export function Reports() {
  const { isOwner, me } = useApp();
  const [day, setDay] = useState(todayIst());
  const { data, error, reload } = useLoad<{ items: Report[] }>(`/api/reports?day=${day}`);
  const { busy, run } = useAction();

  return (
    <>
      <div className="page-head">
        <div><h1 className="large-title">Daily reports</h1><p className="subtitle">The AI reviews each rep's calls every evening at 8 pm IST{isOwner ? " and emails you the summary" : ""}.</p></div>
        <div className="actions">
          <input className="input sm" type="date" value={day} max={todayIst()} onChange={(e) => setDay(e.target.value || todayIst())} aria-label="Day" />
          {isOwner && <button className="btn btn-ai sm" disabled={busy} onClick={async () => { if (await run(() => api("/api/reports/run", { body: { day } }), "Reports written")) reload(); }}><Sparkles /> {busy ? "Writing…" : "Write now"}</button>}
        </div>
      </div>
      {!data ? <Loading error={error} /> : data.items.length === 0 ? (
        <div className="card glass"><Empty title="No report for this day">{isOwner ? "Reports are written at 8 pm IST, or press Write now." : "Your review appears here in the evening."}</Empty></div>
      ) : (
        <div className="grid g2">
          {data.items.map((r) => (
            <div key={r.id} className="card glass">
              <div className="row" style={{ marginBottom: 6 }}>
                <b style={{ fontSize: 19 }}>{r.user_name}</b>
                <span className="grow" />
                <Score value={r.stats.avg_score} />
              </div>
              <div className="kgrid" style={{ gridTemplateColumns: "repeat(4, 1fr)", marginBottom: 12 }}>
                <div className="glass"><b>{r.stats.calls}</b><span>Calls</span></div>
                <div className="glass"><b>{r.stats.connected}</b><span>Connected</span></div>
                <div className="glass"><b>{fmtMinutes(r.stats.talk_sec)}</b><span>Talk</span></div>
                <div className="glass"><b>{r.stats.visits_booked}</b><span>Visits</span></div>
              </div>
              {Object.keys(r.stats.criteria || {}).length > 0 && (
                <div style={{ marginBottom: 10 }}>
                  {me.settings.criteria.map((c) => r.stats.criteria[c.id] != null && (
                    <div key={c.id} className="crit"><span>{c.label}</span><span className="meter"><i style={{ width: `${(r.stats.criteria[c.id]! / 10) * 100}%` }} /></span><b>{r.stats.criteria[c.id]}</b></div>
                  ))}
                </div>
              )}
              {r.ai ? (
                <div className="stack" style={{ gap: 8 }}>
                  <p style={{ fontWeight: 650 }}>{r.ai.headline}</p>
                  <Block title="Good" tone="tone-ok" items={r.ai.good} />
                  <Block title="Not so good" tone="tone-bad" items={r.ai.bad} />
                  <Block title="Work on" tone="tone-info" items={r.ai.improve} />
                </div>
              ) : <p className="small muted">No analysed calls this day.</p>}
            </div>
          ))}
        </div>
      )}
    </>
  );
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
