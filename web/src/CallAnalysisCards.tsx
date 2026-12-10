import { Fragment } from "react";
import { ACTION_KINDS, type CallAnalysis } from "../../shared/domain";
import { InterestDetails } from "./LeadInterest";
import { Score, StageChip, useApp } from "./ui";

const ACTION_KIND_LABEL = Object.fromEntries(ACTION_KINDS.map((k) => [k.id, k.label]));

export function CallAnalysisCards({
  analysis: a,
  score,
  learning,
}: {
  analysis: CallAnalysis | null | undefined;
  score: number | null | undefined;
  learning: boolean;
}) {
  const { me } = useApp();
  if (!a) return null;
  return (
    <>
      <div className={`card glass ${learning ? "tint-lilac" : "tint-teal"}`}>
        <h3 className="call-review-heading">
          <span className="ai-dot" aria-hidden>✦</span>
          <span className="grow">{a.sales_call === false ? "Not a sales call" : learning ? "Smart summary" : "AI review"}</span>
          {a.sales_call !== false && a.buyer_potential != null && (
            <span className="chip tone-ai">Potential {a.buyer_potential}/10</span>
          )}
          <Score value={score} learning={learning} />
        </h3>
        <p style={{ fontSize: 15.5 }}>{a.summary}</p>
        {a.key_points && a.key_points.length > 0 && (
          <ul className="clean small" style={{ marginTop: 10 }}>
            {a.key_points.map((pt, i) => <li key={i}>{pt}</li>)}
          </ul>
        )}
        {learning && a.sales_call !== false ? (
          <p className="tiny muted" style={{ marginTop: 8 }}>Rubric scores and rep tips appear once a lead’s project has an active playbook (learning mode off).</p>
        ) : null}
        {a.next_step && <p className="small" style={{ marginTop: 8 }}><b>Next step:</b> {a.next_step}</p>}
        {a.actions && a.actions.length > 0 && (
          <div style={{ marginTop: 10 }}>
            <b className="small">Extracted follow-up actions ({a.actions.length})</b>
            <ul className="clean small" style={{ marginTop: 4 }}>
              {a.actions.map((act, i) => (
                <li key={i}>
                  <span className="chip tone-info" style={{ marginRight: 6, padding: "2px 8px", fontSize: 11.5 }}>{ACTION_KIND_LABEL[act.kind] || act.kind}</span>
                  <b>{act.title}</b>
                  {act.due_label ? <span className="muted"> · {act.due_label}</span> : null}
                </li>
              ))}
            </ul>
          </div>
        )}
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
  );
}

export function TranscriptCard({ transcript }: { transcript?: { sec: number; speaker: string; text: string }[] }) {
  if (!transcript || transcript.length === 0) return null;
  const timed = transcript.some((l) => l.sec > 0);
  return (
    <>
      <h2 className="section-title">Transcript</h2>
      <div className="card glass">
        <div className="transcript">
          {transcript.map((l, i) => (
            <div key={i} className={`turn${l.speaker === "Rep" ? " rep" : ""}`}>
              <small>{l.speaker || "Speaker"}{timed ? ` · ${Math.floor(l.sec / 60)}:${String(l.sec % 60).padStart(2, "0")}` : ""}</small>
              {l.text}
            </div>
          ))}
        </div>
      </div>
    </>
  );
}
