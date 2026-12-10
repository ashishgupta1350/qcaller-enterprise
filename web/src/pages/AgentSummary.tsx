import { useEffect, useState } from "react";
import {
  ChevronRight,
  Clock,
  Flame,
  ListChecks,
  Phone,
  PhoneIncoming,
  PhoneOutgoing,
  RefreshCw,
  Sparkles,
  TrendingUp,
} from "lucide-react";
import {
  api,
  fmtAgo,
  fmtDateTime,
  fmtDuration,
  fmtMinutes,
  fmtTime,
  type AgentCachedOverview,
  type AgentSummaryResponse,
  type SummaryPeriod,
} from "../api";
import { Empty, Loading, StageChip, useAction, useApp, useLoad } from "../ui";

const STAGE_COLORS: Record<string, string> = {
  new: "#5b9be6",
  contacted: "#8fa3c4",
  interested: "#9c84d6",
  visit_booked: "#4aa3b8",
  visit_done: "#3f9c92",
  negotiation: "#e0a95a",
  booked: "#4fae74",
  lost: "#b8bfc6",
};

const PERIODS: { id: SummaryPeriod; label: string }[] = [
  { id: "day", label: "Today" },
  { id: "week", label: "7 days" },
  { id: "month", label: "30 days" },
];

function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return "?";
  if (parts.length === 1) return parts[0]!.slice(0, 2).toUpperCase();
  return (parts[0]![0]! + parts[parts.length - 1]![0]!).toUpperCase();
}

export function AgentSummary() {
  const { go, openCall, openMcubeCall, stageLabel, callsRevision } = useApp();
  const initialAgent = () => new URLSearchParams(location.hash.split("?")[1] || "").get("agent") || "";
  const [period, setPeriod] = useState<SummaryPeriod>("day");
  const [selectedAgent, setSelectedAgent] = useState<string>(initialAgent);
  const [liveOverview, setLiveOverview] = useState<{ key: string; data: AgentCachedOverview } | null>(null);
  const { busy: generating, run } = useAction();

  const qs = new URLSearchParams({ period });
  if (selectedAgent) qs.set("agent", selectedAgent);
  const { data, error, reload } = useLoad<AgentSummaryResponse>(`/api/agents/summary?${qs}`, [callsRevision]);

  const sel = data?.selected ?? null;
  const overviewKey = sel ? `${sel.agent_key}:${period}` : "";
  const activeOverview = (liveOverview && liveOverview.key === overviewKey ? liveOverview.data : sel?.ai_overview) ?? null;

  useEffect(() => {
    if (data?.selected && !selectedAgent) {
      setSelectedAgent(data.selected.agent_key);
    }
  }, [data?.selected, selectedAgent]);

  const generateOverview = async () => {
    if (!sel) return;
    const res = await run(
      () => api<AgentCachedOverview>("/api/agents/overview", { body: { agent: sel.agent_key, period } }),
      undefined,
    );
    if (res) {
      setLiveOverview({ key: `${sel.agent_key}:${period}`, data: res });
      reload();
    }
  };

  const p = sel?.properties;
  const totalStageCalls = p?.stages.reduce((acc, s) => acc + s.count, 0) || 0;
  const maxTrend = p ? Math.max(1, ...p.daily_trend.map((d) => d.completed)) : 1;
  const maxBucket = p ? Math.max(1, p.completed_calls) : 1;

  return (
    <>
      <div className="page-head">
        <div>
          <div className="eyebrow">Owner view · Call intelligence</div>
          <h1 className="large-title">Agent summary</h1>
          <p className="subtitle">Daily, weekly and monthly call completion, call quality metrics, and AI coaching overview per sales rep.</p>
        </div>
        <div className="actions">
          <div className="segmented glass period-tabs" role="tablist" aria-label="Time window">
            {PERIODS.map((item) => (
              <button
                key={item.id}
                role="tab"
                aria-selected={period === item.id}
                className={period === item.id ? "on" : ""}
                onClick={() => setPeriod(item.id)}
              >
                {item.label}
              </button>
            ))}
          </div>
          <button className="btn btn-glass sm" onClick={reload}><RefreshCw size={15} /> Refresh</button>
        </div>
      </div>

      {!data ? (
        <Loading error={error} />
      ) : data.agents.length === 0 ? (
        <div className="card glass">
          <Empty title="No agent calls recorded in the last 30 days">
            Sync MCube calls or record calls on QCaller to populate the agent dashboard.
          </Empty>
        </div>
      ) : (
        <div className="stack" style={{ gap: 16 }}>
          {/* Team completion overview + clickable agent roster */}
          <section className="card glass" aria-label="All agents call completions">
            <div className="row between" style={{ flexWrap: "wrap", marginBottom: 10 }}>
              <div>
                <h3 style={{ marginBottom: 2 }}>Sales rep completions <span className="muted">{data.agents.length} agents</span></h3>
                <p className="tiny muted">
                  Team completed: <b>{data.team.completed.day}</b> today · <b>{data.team.completed.week}</b> in 7d · <b>{data.team.completed.month}</b> in 30d
                  {data.team.pending_actions > 0 ? ` · ${data.team.pending_actions} open next steps` : ""}
                </p>
              </div>
              <div className="row" style={{ gap: 8 }}>
                <label className="tiny muted" htmlFor="agent-picker">Inspect rep</label>
                <select
                  id="agent-picker"
                  className="input sm"
                  aria-label="Choose sales rep"
                  value={sel?.agent_key || ""}
                  onChange={(e) => setSelectedAgent(e.target.value)}
                >
                  {data.agents.map((a) => (
                    <option key={a.agent_key} value={a.agent_key}>
                      {a.agent_name} ({a.completed.day}d / {a.completed.week}w / {a.completed.month}m)
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div className="table-wrap">
              <table className="t">
                <thead>
                  <tr>
                    <th>Sales rep</th>
                    <th>Daily (today)</th>
                    <th>Weekly (7d)</th>
                    <th>Monthly (30d)</th>
                    <th>Connect %</th>
                    <th className="hide-sm">Talk time</th>
                    <th className="hide-sm">Hot / Visits</th>
                    <th>Open steps</th>
                  </tr>
                </thead>
                <tbody>
                  {data.agents.map((a) => {
                    const isSel = sel?.agent_key === a.agent_key;
                    const rate = a.connect_rate[period];
                    const talk = a.talk_sec[period];
                    const avgTalk = a.avg_talk_sec[period];
                    return (
                      <tr
                        key={a.agent_key}
                        className={isSel ? "sel" : ""}
                        onClick={() => setSelectedAgent(a.agent_key)}
                      >
                        <td>
                          <div className="row" style={{ gap: 10 }}>
                            <span className={`agent-avatar${isSel ? " on" : ""}`}>{initials(a.agent_name)}</span>
                            <div>
                              <div className="name">{a.agent_name}</div>
                              <div className="sub">
                                {a.sources.map((s) => (s === "mcube" ? "MCube" : "QCaller")).join(" · ")}
                                {a.last_call_at ? ` · Last ${fmtAgo(a.last_call_at)}` : ""}
                              </div>
                            </div>
                          </div>
                        </td>
                        <td>
                          <b className="agent-num">{a.completed.day}</b>
                          <span className="sub"> / {a.attempts.day}</span>
                        </td>
                        <td>
                          <b className="agent-num">{a.completed.week}</b>
                          <span className="sub"> / {a.attempts.week}</span>
                        </td>
                        <td>
                          <b className="agent-num">{a.completed.month}</b>
                          <span className="sub"> / {a.attempts.month}</span>
                        </td>
                        <td>
                          {rate == null ? <span className="muted">—</span> : (
                            <span className={`chip ${rate >= 40 ? "tone-ok" : rate >= 25 ? "tone-info" : "tone-wait"}`}>
                              {rate}%
                            </span>
                          )}
                        </td>
                        <td className="hide-sm">
                          <div><b>{fmtMinutes(talk)}</b></div>
                          <div className="sub">avg {fmtDuration(avgTalk)}</div>
                        </td>
                        <td className="hide-sm">
                          <div className="row" style={{ gap: 5, flexWrap: "wrap" }}>
                            {a.hot_leads > 0 && <span className="chip tone-ok"><Flame size={12} /> {a.hot_leads} hot</span>}
                            {a.visits > 0 && <span className="chip tone-ai">{a.visits} visits</span>}
                            {a.hot_leads === 0 && a.visits === 0 && <span className="sub">—</span>}
                          </div>
                        </td>
                        <td>
                          {a.pending_actions > 0 ? (
                            <span className={`chip ${a.overdue_actions > 0 ? "tone-bad" : "tone-accent"}`}>
                              {a.pending_actions} open{a.overdue_actions > 0 ? ` · ${a.overdue_actions} late` : ""}
                            </span>
                          ) : (
                            <span className="sub">0</span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </section>

          {/* Selected agent deep dive */}
          {sel && p && (
            <>
              <section className="card glass tint-blue" aria-label={`${sel.agent_name} selected profile`}>
                <div className="row between" style={{ flexWrap: "wrap", gap: 12, marginBottom: 14 }}>
                  <div className="row" style={{ gap: 12 }}>
                    <span className="agent-avatar lg on">{initials(sel.agent_name)}</span>
                    <div>
                      <h2 style={{ fontSize: 24, fontWeight: 800, letterSpacing: "-.02em" }}>{sel.agent_name}</h2>
                      <div className="small muted">
                        {sel.emp_phone ? `${sel.emp_phone} · ` : ""}
                        {sel.sources.map((s) => (s === "mcube" ? "MCube" : "QCaller")).join(" + ")}
                        {p.active_span.first_call_at && p.active_span.last_call_at
                          ? ` · Active ${fmtTime(p.active_span.first_call_at)} – ${fmtTime(p.active_span.last_call_at)}`
                          : ""}
                        {p.active_span.peak_hour_label ? ` · Peak ${p.active_span.peak_hour_label}` : ""}
                      </div>
                    </div>
                  </div>
                  <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
                    <button
                      className="btn btn-glass sm"
                      onClick={() => go(`/actions?agent=${encodeURIComponent(sel.agent_key)}`)}
                    >
                      <ListChecks size={15} /> Next steps ({p.actions_summary.pending})
                    </button>
                    <button
                      className="btn btn-glass sm"
                      onClick={() => go(`/calls/mcube`)}
                    >
                      <Phone size={15} /> Open call log
                    </button>
                  </div>
                </div>

                {/* Daily / Weekly / Monthly completion hero strip */}
                <div className="grid g3">
                  <div className={`card glass slim agent-window${period === "day" ? " active" : ""}`} onClick={() => setPeriod("day")} role="button" tabIndex={0}>
                    <div className="row between">
                      <span className="eyebrow">Daily (today)</span>
                      {sel.connect_rate.day != null && <span className="chip tone-info">{sel.connect_rate.day}% connect</span>}
                    </div>
                    <div className="agent-window-val">{sel.completed.day} <span>completed</span></div>
                    <div className="tiny muted">{sel.attempts.day} attempts · {fmtMinutes(sel.talk_sec.day)} talk · avg {fmtDuration(sel.avg_talk_sec.day)}</div>
                  </div>
                  <div className={`card glass slim agent-window${period === "week" ? " active" : ""}`} onClick={() => setPeriod("week")} role="button" tabIndex={0}>
                    <div className="row between">
                      <span className="eyebrow">Weekly (7 days)</span>
                      {sel.connect_rate.week != null && <span className="chip tone-info">{sel.connect_rate.week}% connect</span>}
                    </div>
                    <div className="agent-window-val">{sel.completed.week} <span>completed</span></div>
                    <div className="tiny muted">{sel.attempts.week} attempts · {fmtMinutes(sel.talk_sec.week)} talk · avg {fmtDuration(sel.avg_talk_sec.week)}</div>
                  </div>
                  <div className={`card glass slim agent-window${period === "month" ? " active" : ""}`} onClick={() => setPeriod("month")} role="button" tabIndex={0}>
                    <div className="row between">
                      <span className="eyebrow">Monthly (30 days)</span>
                      {sel.connect_rate.month != null && <span className="chip tone-info">{sel.connect_rate.month}% connect</span>}
                    </div>
                    <div className="agent-window-val">{sel.completed.month} <span>completed</span></div>
                    <div className="tiny muted">{sel.attempts.month} attempts · {fmtMinutes(sel.talk_sec.month)} talk · avg {fmtDuration(sel.avg_talk_sec.month)}</div>
                  </div>
                </div>
              </section>

              {/* Owner call-intelligence KPI strip for selected period */}
              <div className="grid g5">
                <div className="card glass stat">
                  <span className="kv">{fmtDuration(p.avg_talk_sec)}</span>
                  <span className="kl">Avg talk time</span>
                  <span className="tiny muted" style={{ marginTop: 4, display: "block" }}>
                    {fmtMinutes(p.total_talk_sec)} total · longest {fmtDuration(p.longest_call_sec)}
                  </span>
                </div>
                <div className="card glass stat">
                  <span className="kv">{p.sales_yield_pct != null ? `${p.sales_yield_pct}%` : "—"}</span>
                  <span className="kl">Real buyer yield</span>
                  <span className="tiny muted" style={{ marginTop: 4, display: "block" }}>
                    {p.sales_calls} buyer · {p.non_sales_calls} non-sales
                  </span>
                </div>
                <div className="card glass stat">
                  <span className="kv">{p.avg_potential != null ? `${p.avg_potential}/10` : "—"}</span>
                  <span className="kl">Avg buyer potential</span>
                  <span className="tiny muted" style={{ marginTop: 4, display: "block" }}>
                    {p.hot_prospects} hot (7+) · {p.warm_prospects} warm
                  </span>
                </div>
                <div className="card glass stat">
                  <span className="kv">{p.visits_planned_or_agreed}</span>
                  <span className="kl">Site visits</span>
                  <span className="tiny muted" style={{ marginTop: 4, display: "block" }}>
                    {p.buying_intent} buying · {p.evaluating_intent} evaluating
                  </span>
                </div>
                <button
                  className="card glass stat tap"
                  onClick={() => go(`/actions?agent=${encodeURIComponent(sel.agent_key)}`)}
                >
                  <span className="kv">{p.actions_summary.pending}</span>
                  <span className="kl">Open next steps</span>
                  <span className="tiny muted" style={{ marginTop: 4, display: "block" }}>
                    {p.actions_summary.callbacks} callbacks · {p.actions_summary.materials} sends
                    {p.actions_summary.overdue > 0 ? ` · ${p.actions_summary.overdue} overdue` : ""}
                  </span>
                </button>
              </div>

              {/* AI Overview (left) + General Summary & Call Properties (right) */}
              <div className="split">
                <section className="card glass tint-teal" aria-label="AI sales overview">
                  <div className="row between" style={{ flexWrap: "wrap", gap: 8, marginBottom: 10 }}>
                    <h3 style={{ marginBottom: 0 }}>
                      <span className="ai-dot" aria-hidden>✦</span>
                      AI overview — {sel.agent_name}
                    </h3>
                    {activeOverview && (
                      <div className="row" style={{ gap: 6 }}>
                        {activeOverview.stale && <span className="chip tone-wait">New calls</span>}
                        <button className="btn btn-ai sm" disabled={generating} onClick={generateOverview}>
                          <Sparkles size={15} /> {generating ? "Analysing…" : "Refresh AI"}
                        </button>
                      </div>
                    )}
                  </div>

                  {activeOverview ? (
                    <div className="stack" style={{ gap: 10 }}>
                      <p style={{ fontSize: 16.5, fontWeight: 750, lineHeight: 1.35 }}>{activeOverview.overview.headline}</p>
                      <p className="small" style={{ color: "var(--ink-2)", lineHeight: 1.5 }}>{activeOverview.overview.summary}</p>

                      {activeOverview.overview.strengths.length > 0 && (
                        <div className="note tone-ok">
                          <b>What’s working well</b>
                          <ul className="clean small" style={{ marginTop: 4 }}>
                            {activeOverview.overview.strengths.map((item, idx) => <li key={idx}>{item}</li>)}
                          </ul>
                        </div>
                      )}

                      {activeOverview.overview.gaps.length > 0 && (
                        <div className="note tone-bad">
                          <b>Risks & bottlenecks</b>
                          <ul className="clean small" style={{ marginTop: 4 }}>
                            {activeOverview.overview.gaps.map((item, idx) => <li key={idx}>{item}</li>)}
                          </ul>
                        </div>
                      )}

                      {activeOverview.overview.coaching.length > 0 && (
                        <div className="note tone-info">
                          <b>1-on-1 coaching focus</b>
                          <ul className="clean small" style={{ marginTop: 4 }}>
                            {activeOverview.overview.coaching.map((item, idx) => <li key={idx}>{item}</li>)}
                          </ul>
                        </div>
                      )}

                      {activeOverview.overview.themes.length > 0 && (
                        <div>
                          <div className="tiny muted" style={{ fontWeight: 700, marginBottom: 6 }}>RECURRING BUYER THEMES & OBJECTIONS</div>
                          <div className="row" style={{ flexWrap: "wrap", gap: 6 }}>
                            {activeOverview.overview.themes.map((t, idx) => (
                              <span key={idx} className="chip tone-ai">{t}</span>
                            ))}
                          </div>
                        </div>
                      )}

                      {activeOverview.overview.hot_prospects && activeOverview.overview.hot_prospects.length > 0 && (
                        <div>
                          <div className="tiny muted" style={{ fontWeight: 700, marginBottom: 4 }}>HIGH-POTENTIAL DEALS TO WATCH</div>
                          <ul className="clean small">
                            {activeOverview.overview.hot_prospects.map((h, idx) => <li key={idx}>{h}</li>)}
                          </ul>
                        </div>
                      )}

                      <div className="tiny muted">
                        {activeOverview.overview.generated_by === "heuristic"
                          ? "Computed locally (AI quota unavailable) · "
                          : "AI-synthesised from transcripts · "}
                        {activeOverview.call_count} analysed calls · Updated {fmtAgo(activeOverview.updated_at)}
                      </div>
                    </div>
                  ) : (
                    <div className="stack" style={{ gap: 10 }}>
                      <p className="small" style={{ color: "var(--ink-2)" }}>
                        Generate an executive AI assessment across {sel.agent_name}’s {p.analysed_calls} analysed calls — highlighting pitch strengths, non-sales dial waste, recurring buyer objections, hot deals, and 1-on-1 coaching focus.
                      </p>
                      <div>
                        <button className="btn btn-primary sm" disabled={generating || p.analysed_calls === 0} onClick={generateOverview}>
                          <Sparkles size={15} /> {generating ? "Generating…" : `Generate AI overview (${p.analysed_calls} calls)`}
                        </button>
                      </div>
                    </div>
                  )}
                </section>

                <div className="stack" style={{ gap: 12 }}>
                  {/* General summary card */}
                  <section className="card glass" aria-label="General summary">
                    <h3>General summary</h3>
                    <p className="small" style={{ color: "var(--ink-2)", lineHeight: 1.5 }}>{sel.general_summary}</p>
                    <div className="row" style={{ flexWrap: "wrap", gap: 6, marginTop: 10 }}>
                      <span className="chip tone-info"><PhoneOutgoing size={12} /> {p.outbound_completed} outbound ({p.outbound_attempts} tried)</span>
                      <span className="chip tone-ok"><PhoneIncoming size={12} /> {p.inbound_completed} inbound ({p.inbound_attempts} tried)</span>
                      {p.disconnected_by.customer + p.disconnected_by.executive > 0 && (
                        <span className="chip tone-neutral">
                          Hangup: {p.disconnected_by.customer} buyer · {p.disconnected_by.executive} rep
                        </span>
                      )}
                    </div>
                  </section>

                  {/* Call duration depth breakdown */}
                  <section className="card glass" aria-label="Call duration breakdown">
                    <h3><Clock size={16} /> Call depth <span className="muted">talk duration mix</span></h3>
                    <div className="stack" style={{ gap: 8 }}>
                      <DepthBar label="Deep discovery (2m+)" count={p.duration_buckets.deep_over_2m} max={maxBucket} color="var(--ok)" />
                      <DepthBar label="Standard pitch (30s–2m)" count={p.duration_buckets.medium_30s_to_2m} max={maxBucket} color="var(--accent)" />
                      <DepthBar label="Short / quick drop (<30s)" count={p.duration_buckets.short_under_30s} max={maxBucket} color="var(--wait)" />
                    </div>
                  </section>

                  {/* Pipeline stages & calling groups */}
                  <section className="card glass" aria-label="Call outcomes and groups">
                    <h3>Stage & group mix</h3>
                    {totalStageCalls > 0 ? (
                      <>
                        <div className="bar">
                          {p.stages.map((s) => (
                            <i
                              key={s.stage}
                              title={`${stageLabel(s.stage)}: ${s.count}`}
                              style={{ width: `${(s.count / totalStageCalls) * 100}%`, background: STAGE_COLORS[s.stage] || "#8fa3c4" }}
                            />
                          ))}
                        </div>
                        <div className="legend">
                          {p.stages.map((s) => (
                            <span key={s.stage}>
                              <i style={{ background: STAGE_COLORS[s.stage] || "#8fa3c4" }} />
                              {stageLabel(s.stage)} <b>{s.count}</b>
                            </span>
                          ))}
                        </div>
                      </>
                    ) : (
                      <p className="tiny muted">No buyer stage outcomes in this period yet.</p>
                    )}
                    {p.groups.length > 0 && (
                      <div style={{ marginTop: 12, paddingTop: 10, borderTop: "1px solid var(--line)" }}>
                        <div className="tiny muted" style={{ fontWeight: 700, marginBottom: 6 }}>CALLING GROUPS / PROJECTS</div>
                        <div className="row" style={{ flexWrap: "wrap", gap: 6 }}>
                          {p.groups.map((g) => (
                            <span key={g.name} className="chip tone-neutral">
                              {g.name}: {g.completed}/{g.calls} ({fmtMinutes(g.talk_sec)})
                            </span>
                          ))}
                        </div>
                      </div>
                    )}
                  </section>
                </div>
              </div>

              {/* Daily trend bar chart */}
              <section className="card glass" aria-label="Daily completed call trend">
                <div className="row between" style={{ marginBottom: 10 }}>
                  <h3 style={{ marginBottom: 0 }}><TrendingUp size={16} /> Completed calls trend <span className="muted">last {p.daily_trend.length} days</span></h3>
                  <span className="tiny muted">Bar height = completed calls per day (IST)</span>
                </div>
                <div className="trend-grid">
                  {p.daily_trend.map((d) => {
                    const heightPct = Math.max(6, Math.round((d.completed / maxTrend) * 100));
                    const isPeak = d.completed > 0 && d.completed === maxTrend;
                    return (
                      <div key={d.day} className="trend-col" title={`${d.label}: ${d.completed} completed / ${d.attempts} attempts (${fmtMinutes(d.talk_sec)})`}>
                        <span className="tiny trend-count">{d.completed > 0 ? d.completed : ""}</span>
                        <div className="trend-bar-wrap">
                          <i className={isPeak ? "top" : ""} style={{ height: `${d.completed > 0 ? heightPct : 4}%`, opacity: d.completed > 0 ? 1 : 0.25 }} />
                        </div>
                        <span className="tiny muted trend-lbl">{d.label}</span>
                      </div>
                    );
                  })}
                </div>
              </section>

              {/* Recent completed calls for this agent */}
              <section className="card glass" aria-label={`${sel.agent_name} recent calls`}>
                <div className="row between" style={{ marginBottom: 8 }}>
                  <h3 style={{ marginBottom: 0 }}>Completed calls <span className="muted">{sel.recent_calls.length} shown</span></h3>
                  <span className="tiny muted">Click any call to listen & read transcript</span>
                </div>
                {sel.recent_calls.length === 0 ? (
                  <Empty title="No completed calls in this period" />
                ) : (
                  <div className="table-wrap">
                    <table className="t">
                      <thead>
                        <tr>
                          <th>When</th>
                          <th>Client / phone</th>
                          <th>Duration</th>
                          <th>Summary</th>
                          <th>Signal</th>
                        </tr>
                      </thead>
                      <tbody>
                        {sel.recent_calls.map((c) => (
                          <tr
                            key={`${c.source}:${c.id}`}
                            onClick={() => (c.source === "mcube" ? openMcubeCall(c.id) : openCall(c.id))}
                          >
                            <td style={{ whiteSpace: "nowrap" }}>
                              <div>{fmtDateTime(c.started_at)}</div>
                              <div className="sub">{c.direction === "in" ? "Inbound" : "Outbound"}{c.group_name ? ` · ${c.group_name}` : ""}</div>
                            </td>
                            <td>
                              <div className="name">{c.client_name || c.phone}</div>
                              {c.client_name && <div className="sub">{c.phone}</div>}
                            </td>
                            <td style={{ whiteSpace: "nowrap" }}><b>{fmtDuration(c.duration_sec)}</b></td>
                            <td className="small" style={{ maxWidth: 420 }}>
                              {c.summary ? (c.summary.length > 140 ? `${c.summary.slice(0, 140)}…` : c.summary) : <span className="muted">{c.status}</span>}
                              {c.next_step && <div className="sub" style={{ marginTop: 2 }}>Next: {c.next_step}</div>}
                            </td>
                            <td>
                              <div className="row" style={{ gap: 5, flexWrap: "wrap" }}>
                                {c.sales_call === false && <span className="chip tone-neutral">Non-sales</span>}
                                {c.buyer_potential != null && (
                                  <span className={`chip ${c.buyer_potential >= 7 ? "tone-ok" : c.buyer_potential >= 5 ? "tone-ai" : "tone-neutral"}`}>
                                    {c.buyer_potential}/10
                                  </span>
                                )}
                                {c.suggested_stage && <StageChip id={c.suggested_stage} />}
                                {c.pending_actions > 0 && <span className="chip tone-accent">{c.pending_actions} steps</span>}
                                <ChevronRight size={15} className="muted" />
                              </div>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </section>
            </>
          )}
        </div>
      )}
    </>
  );
}

function DepthBar({ label, count, max, color }: { label: string; count: number; max: number; color: string }) {
  const pct = max > 0 ? Math.round((count / max) * 100) : 0;
  return (
    <div className="depth-row">
      <div className="row between small">
        <span>{label}</span>
        <b>{count} <span className="tiny muted">({pct}%)</span></b>
      </div>
      <span className="meter"><i style={{ width: `${pct}%`, background: color }} /></span>
    </div>
  );
}
