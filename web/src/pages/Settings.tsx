import { useState } from "react";
import { api, type SettingsView } from "../api";
import { InstallAppButton } from "../InstallApp";
import { Field, Switch, useAction, useApp } from "../ui";

const POLICIES: { id: SettingsView["upload_policy"]; title: string; text: string }[] = [
  { id: "choose", title: "CRM leads, rep chooses the rest", text: "Calls with CRM leads upload automatically. For any other call QCaller asks “Send to CRM” or “Keep private”. Recommended." },
  { id: "leads", title: "Only calls with CRM leads", text: "Calls to and from numbers in the CRM upload automatically. Other calls stay on the phone without asking." },
  { id: "all", title: "All calls", text: "Every recorded call uploads. Unknown numbers become new leads for that rep." },
];

export function Settings() {
  const { me, reloadMe } = useApp();
  const [s, setS] = useState(me.settings);
  const [labels, setLabels] = useState<Record<string, string>>(Object.fromEntries(me.settings.stages.map((st) => [st.id, st.label])));
  const { busy, run } = useAction();

  const save = async (body: Record<string, unknown>, done = "Saved") => {
    const r = await run(() => api<SettingsView>("/api/settings", { method: "PUT", body }), done);
    if (r) { setS(r); await reloadMe(); }
  };

  return (
    <>
      <div className="page-head"><div><h1 className="large-title">Settings</h1><p className="subtitle">{me.company.name}</p></div><InstallAppButton /></div>
      <div className="split">
        <div className="stack">
          <div className="card glass">
            <h3>Which calls go to the CRM</h3>
            <div className="stack" style={{ gap: 8 }}>
              {POLICIES.map((p) => (
                <button key={p.id} className={`opt${s.upload_policy === p.id ? " on" : ""}`} disabled={busy} onClick={() => save({ upload_policy: p.id }, "Upload rule changed; phones pick it up on their next sync")}>
                  <span className="radio" />
                  <span><b>{p.title}</b><span>{p.text}</span></span>
                </button>
              ))}
            </div>
          </div>
          <div className="card glass">
            <h3>Stage names</h3>
            <p className="small muted" style={{ marginBottom: 10 }}>Rename stages to match how your team talks. The order stays the same.</p>
            <div className="grid g2">
              {s.stages.map((st) => (
                <Field key={st.id} label={st.default_label}>
                  <input className="input" value={labels[st.id] ?? ""} onChange={(e) => setLabels({ ...labels, [st.id]: e.target.value })} />
                </Field>
              ))}
            </div>
            <div className="row" style={{ justifyContent: "flex-end", marginTop: 12 }}>
              <button className="btn btn-primary sm" disabled={busy} onClick={() => save({ stage_labels: labels }, "Stage names saved")}>Save names</button>
            </div>
          </div>
        </div>
        <div className="stack">
          <div className="card glass">
            <div className="row between">
              <div><b>Reps see their own scores and tips</b><div className="small muted">When off, only you see scores.</div></div>
              <Switch on={s.reps_see_scores} onChange={(v) => save({ reps_see_scores: v })} label="Reps see scores" />
            </div>
          </div>
          <div className="card glass">
            <h3>Daily report email</h3>
            <ReportEmail value={s.report_email || ""} busy={busy} onSave={(v) => save({ report_email: v || null })} />
            <p className="small muted" style={{ marginTop: 8 }}>Sent at 8 pm IST with each rep's summary. WhatsApp delivery is coming later.</p>
          </div>
          <div className="card glass tint-blue">
            <h3>What the AI scores</h3>
            <ul className="clean small">{s.criteria.map((c) => <li key={c.id}><b>{c.label}:</b> {c.hint}</li>)}</ul>
          </div>
        </div>
      </div>
    </>
  );
}

function ReportEmail({ value, busy, onSave }: { value: string; busy: boolean; onSave: (v: string) => void }) {
  const [v, setV] = useState(value);
  return (
    <div className="row" style={{ gap: 8 }}>
      <input className="input grow" type="email" value={v} onChange={(e) => setV(e.target.value)} placeholder="owner@company.com" />
      <button className="btn btn-glass sm" disabled={busy || v === value} onClick={() => onSave(v)}>Save</button>
    </div>
  );
}
