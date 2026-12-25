import { useEffect, useMemo, useState } from "react";
import { ChevronRight, PhoneCall, Plus, Upload, X } from "lucide-react";
import { fmtDate, fmtMinutes, fmtTime, todayIst, type Charts, type Dashboard as Dash, type Lead, type Report } from "../api";
import { BarChart, RankList, type BarGroup, type Rank } from "../charts";
import { Empty, Loading, REASON, Score, useApp, useLoad } from "../ui";
import { AddLead } from "./Leads";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const IST_OFFSET = 5.5 * HOUR;
const NO_AD = "No ad name";

type Arrival = Charts["arrivals"][number];
const sourceName = (source: string) => source.match(/^Meta ad \((.+)\)$/)?.[1] ?? source;
const adName = (ad: string | null) => ad?.split(" / ").pop() ?? NO_AD;
const hourLabel = (ms: number) => new Date(ms).toLocaleTimeString("en-IN", { timeZone: "Asia/Kolkata", hour: "numeric" });
const duration = (minutes: number) => minutes < 60 ? `${Math.max(1, Math.round(minutes))}m` : minutes < 2880 ? `${Math.round(minutes / 60)}h` : `${Math.round(minutes / 1440)}d`;

function rank(names: string[]): Rank[] {
  const counts = new Map<string, number>();
  for (const name of names) counts.set(name, (counts.get(name) ?? 0) + 1);
  return [...counts].map(([key, count]) => ({ key, label: key, count })).sort((a, b) => b.count - a.count);
}

/** Leads per hour (the last 24) or per day (the last 14), up to the end of the chosen day. */
function slots(leads: Arrival[], end: number, daily: boolean): BarGroup[] {
  const size = daily ? DAY : HOUR;
  // Hours and days start on IST clock hours and midnights.
  const last = Math.floor((end - 1 + IST_OFFSET) / size) * size - IST_OFFSET;
  const count = daily ? 14 : 24;
  return Array.from({ length: count }, (_, index) => {
    const from = last - (count - 1 - index) * size;
    return {
      label: daily ? fmtDate(from) : hourLabel(from),
      title: daily ? fmtDate(from) : `${fmtDate(from)}, ${hourLabel(from)} – ${hourLabel(from + size)}`,
      values: [leads.filter((lead) => lead.at >= from && lead.at < from + size).length],
    };
  });
}

export function Dashboard() {
  const { me, isLeader, go, openLead, callsRevision } = useApp();
  const [day, setDay] = useState(todayIst());
  const { data, error, reload } = useLoad<Dash>(`/api/dashboard?day=${day}`, [callsRevision]);
  const today = useLoad<{ items: Lead[] }>(isLeader ? null : "/api/today", [callsRevision]);
  const latest = useLoad<{ items: Report[] }>(`/api/reports?day=${day}`);
  const [adding, setAdding] = useState(false);
  const [daily, setDaily] = useState(false);
  const [source, setSource] = useState<string | null>(null);
  const [ad, setAd] = useState<string | null>(null);

  // New leads show up by themselves while the page is open.
  useEffect(() => {
    const refresh = () => { if (document.visibilityState === "visible") reload(); };
    const timer = window.setInterval(refresh, 60_000);
    document.addEventListener("visibilitychange", refresh);
    return () => { window.clearInterval(timer); document.removeEventListener("visibilitychange", refresh); };
  }, [reload]);

  const view = useMemo(() => {
    if (!data) return null;
    const dayStart = Date.parse(`${data.day}T00:00:00.000Z`) - IST_OFFSET;
    const end = Math.min(Date.now(), dayStart + DAY);
    const leads = data.charts.arrivals.map((lead) => ({ ...lead, source: sourceName(lead.source), ad: adName(lead.ad) }));
    const fromSource = leads.filter((lead) => !source || lead.source === source);
    const fromAd = leads.filter((lead) => !ad || lead.ad === ad);
    const shown = fromSource.filter((lead) => !ad || lead.ad === ad);
    const stages = new Map(source || ad
      ? rank(shown.filter((lead) => !lead.archived).map((lead) => lead.stage)).map((item) => [item.key, item.count])
      : data.pipeline.map((item) => [item.stage, item.n]));
    return {
      groups: slots(shown, end, daily),
      total: shown.length,
      before: leads.filter((lead) => lead.at >= dayStart - DAY && lead.at < dayStart).length,
      sources: rank(fromAd.map((lead) => lead.source)),
      ads: rank(fromSource.map((lead) => lead.ad)).slice(0, 6),
      stages,
      calls: data.charts.calls.map((item) => ({
        label: new Date(item.day).toLocaleDateString("en-IN", { timeZone: "Asia/Kolkata", weekday: "short" }), title: fmtDate(item.day), values: [item.made, item.connected],
      })),
    };
  }, [data, source, ad, daily]);

  const isToday = day === todayIst();
  const firstName = me.user.name.split(" ")[0];
  const hour = new Date().getHours();
  const callsToday = data?.charts.calls.at(-1);

  return (
    <>
      <div className="page-head">
        <div>
          <h1 className="large-title">Good {hour < 12 ? "morning" : hour < 17 ? "afternoon" : "evening"}, {firstName}</h1>
          <p className="subtitle">{isToday ? "Here is how your leads are doing." : `Showing ${fmtDate(Date.parse(`${day}T06:00:00Z`))}.`}</p>
        </div>
        <div className="actions">
          <input className="input sm" type="date" value={day} max={todayIst()} onChange={(e) => setDay(e.target.value || todayIst())} aria-label="Day" />
          {isLeader && <button className="btn btn-glass sm" onClick={() => go("/leads/import")}><Upload /> Import</button>}
          <button className="btn btn-primary sm" onClick={() => setAdding(true)}><Plus /> Add lead</button>
        </div>
      </div>

      {!data || !view ? <Loading error={error} /> : (
        <div className="home">
          <div className="grid g4">
            <Stat label={isToday ? "New today" : "New leads"} value={data.new_leads} sub={`${view.before} the day before`} onClick={() => go("/leads")} />
            <Stat label="Not called yet" value={data.charts.not_called} sub={`of ${data.charts.open} open leads`} onClick={() => go("/leads?stage=new")} />
            <Stat label={isToday ? "Calls today" : "Calls"} value={callsToday?.made ?? 0} sub={`${callsToday?.connected ?? 0} connected`} onClick={() => go(`/calls?day=${day}`)} />
            <Stat label="Time to first call" value={data.charts.first_call_minutes == null ? "–" : duration(data.charts.first_call_minutes)}
              sub={data.charts.first_call_minutes == null ? "after your first call" : "typical, last 30 days"} />
          </div>

          {(source || ad) && (
            <div className="filters" role="status">
              Showing {view.total} {view.total === 1 ? "lead" : "leads"} of the last 30 days from
              {source && <button className="pill on" onClick={() => setSource(null)} aria-label={`Clear ${source}`}>{source} <X size={14} /></button>}
              {ad && <button className="pill on" onClick={() => setAd(null)} aria-label={`Clear ${ad}`}>{ad} <X size={14} /></button>}
            </div>
          )}

          <div className="split">
            <section className="card glass">
              <div className="card-head">
                <div><h2>When leads come in</h2><p>{daily ? "Last 14 days" : isToday ? "Last 24 hours" : "By hour"}</p></div>
                <div className="segmented" role="group" aria-label="Show leads by">
                  <button className={daily ? "" : "on"} aria-pressed={!daily} onClick={() => setDaily(false)}>Hour</button>
                  <button className={daily ? "on" : ""} aria-pressed={daily} onClick={() => setDaily(true)}>Day</button>
                </div>
              </div>
              <BarChart groups={view.groups} names={["leads"]} every={daily ? 3 : 6} label="Leads over time" />
            </section>
            <section className="card glass">
              <div className="card-head"><div><h2>Where they come from</h2><p>Last 30 days. Choose one to filter.</p></div></div>
              {view.sources.length === 0 ? <Empty title="No leads in this period" /> : <RankList items={view.sources} selected={source} onSelect={(key) => setSource(source === key ? null : key)} />}
            </section>
          </div>

          <div className="grid g3">
            <section className="card glass">
              <div className="card-head"><div><h2>Which ad brought them</h2><p>Last 30 days. Choose one to filter.</p></div></div>
              {view.ads.length === 0 ? <Empty title="No leads in this period" /> : <RankList items={view.ads} selected={ad} onSelect={(key) => setAd(ad === key ? null : key)} />}
            </section>
            <section className="card glass">
              <div className="card-head"><div><h2>Pipeline</h2><p>{source || ad ? "Last 30 days, filtered" : "All leads"}. Choose a stage to open it.</p></div></div>
              <RankList items={me.settings.stages.map((stage) => ({ key: stage.id, label: stage.label, count: view.stages.get(stage.id) ?? 0 }))}
                onSelect={(key) => go(`/leads?stage=${key}`)} />
            </section>
            <section className="card glass">
              <div className="card-head">
                <div><h2>Calls</h2><p>7 days, all leads</p></div>
                <div className="legend"><span><i style={{ background: "#378ADD" }} />Made</span><span><i style={{ background: "#D85A30" }} />Connected</span></div>
              </div>
              {view.calls.every((item) => item.values[0] === 0)
                ? <Empty title="No calls yet">Calls you make to leads from QCaller will show here.</Empty>
                : <BarChart groups={view.calls} names={["made", "connected"]} label="Calls per day" />}
            </section>
          </div>

          {!isLeader && (
            <section className="card glass">
              <div className="card-head"><div><h2>Today's calls</h2><p>{today.data?.items.length ?? 0} to make</p></div></div>
              {!today.data ? <Loading error={today.error} /> : today.data.items.length === 0
                ? <Empty title="All caught up">New leads and follow-ups will appear here.</Empty>
                : today.data.items.slice(0, 12).map((l) => (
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
            </section>
          )}

          <div className="split">
            <section className="card glass">
              <div className="card-head"><div><h2>{isLeader ? "Team activity" : "Your activity"}</h2><p>{isToday ? "Today" : fmtDate(Date.parse(`${day}T06:00:00Z`))}</p></div></div>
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
            </section>
            <section className="card glass">
              <div className="card-head">
                <div><h2>Daily summary</h2><p>AI review of the day's calls</p></div>
                <button className="btn btn-glass sm" onClick={() => go(`/reports?day=${day}`)}>Reports</button>
              </div>
              {!latest.data ? <Loading error={latest.error} /> : latest.data.items.length === 0
                ? <p className="small muted">AI call reviews run at 8 p.m. IST.{isLeader ? " Owners can also generate them from Reports." : ""}</p>
                : latest.data.items.map((r) => (
                  <div key={r.id} style={{ padding: "6px 0" }}>
                    <b className="small">{r.user_name}</b>
                    <p className="small muted">{r.ai?.headline || "No calls analysed."}</p>
                  </div>
                ))}
            </section>
          </div>
        </div>
      )}
      {adding && <AddLead onClose={() => setAdding(false)} onCreated={(id) => { setAdding(false); reload(); openLead(id); }} />}
    </>
  );
}

function Stat({ value, label, sub, onClick }: { value: number | string; label: string; sub: string; onClick?: () => void }) {
  const content = <><span className="kl">{label}</span><span className="kv">{value}</span><span className="ks">{sub}</span></>;
  return onClick ? <button className="card glass stat tap" onClick={onClick}>{content}</button> : <div className="card glass stat">{content}</div>;
}
