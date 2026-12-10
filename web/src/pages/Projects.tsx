import { useEffect, useRef, useState } from "react";
import { BookOpen, Building2, ChevronLeft, ChevronRight, FileUp, Plus, Sparkles, Trash2 } from "lucide-react";
import type { Playbook } from "../../../shared/domain";
import { api, fmtDate, type Knowledge, type Project } from "../api";
import { Empty, Field, Loading, Modal, useAction, useApp, useLoad } from "../ui";

export function Projects() {
  const { isLeader, go } = useApp();
  const { data, error, reload } = useLoad<{ items: Project[] }>("/api/projects");
  const [adding, setAdding] = useState(false);
  const [form, setForm] = useState({ name: "", city: "" });
  const { busy, run } = useAction();

  return (
    <>
      <div className="page-head">
        <div><h1 className="large-title">Projects</h1><p className="subtitle">Each project has its own knowledge base and AI playbook.</p></div>
        {isLeader && <div className="actions"><button className="btn btn-primary sm" onClick={() => setAdding(true)}><Plus /> New project</button></div>}
      </div>
      {!data ? <Loading error={error} /> : data.items.length === 0 ? (
        <div className="card glass"><Empty title="No projects yet">Add The Clermont, One City Rohtak and others to give the AI something to learn from.</Empty></div>
      ) : (
        <div className="grid g3">
          {data.items.map((p) => (
            <button key={p.id} className="card glass tap" onClick={() => go(`/projects/${p.id}`)}>
              <div className="row">
                <div className="item-ic accent"><Building2 size={18} /></div>
                <div className="grow"><b style={{ fontSize: 17 }}>{p.name}</b><div className="small muted">{p.city || "City not set"}</div></div>
                <ChevronRight className="item-chev" size={18} />
              </div>
              <div className="row" style={{ marginTop: 12, flexWrap: "wrap", gap: 6 }}>
                {p.learning ? <span className="chip tone-ai">Learning</span> : <span className="chip tone-ok">Scoring · playbook v{p.playbook_version}</span>}
                <span className="chip tone-neutral">{p.leads} leads</span>
                <span className="chip tone-neutral">{p.learning_calls} learning calls</span>
              </div>
            </button>
          ))}
        </div>
      )}
      {adding && (
        <Modal title="New project" onClose={() => setAdding(false)} foot={<>
          <button className="btn btn-glass" onClick={() => setAdding(false)}>Cancel</button>
          <button className="btn btn-primary" disabled={busy || !form.name.trim()} onClick={async () => {
            const r = await run(() => api<{ id: string }>("/api/projects", { body: form }), "Project added");
            if (r) { setAdding(false); reload(); go(`/projects/${r.id}`); }
          }}>Add project</button>
        </>}>
          <Field label="Name"><input className="input" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} autoFocus /></Field>
          <Field label="City"><input className="input" value={form.city} onChange={(e) => setForm({ ...form, city: e.target.value })} /></Field>
        </Modal>
      )}
    </>
  );
}

export function ProjectPage({ id }: { id: string }) {
  const { isOwner, isLeader, go } = useApp();
  const { data, error, reload } = useLoad<Knowledge>(`/api/projects/${id}`);
  const [addSource, setAddSource] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  const [view, setView] = useState<string | null>(null);
  const sourceUpload = useRef<HTMLInputElement>(null);
  const { busy, run } = useAction();

  const building = data?.building && ["queued", "running"].includes(data.building.status);
  useEffect(() => {
    if (!building) return;
    const t = window.setInterval(reload, 8000);
    return () => window.clearInterval(t);
  }, [building, reload]);

  if (!data) return <Loading error={error} />;
  const { project, sources, learning, playbooks } = data;
  const active = playbooks.find((p) => p.status === "active");
  const draft = playbooks.find((p) => p.status === "draft");
  const shown = playbooks.find((p) => p.id === view) || draft || active;
  const count = (kind: string) => learning.counts.filter((c) => c.kind === kind).reduce((a, c) => a + c.n, 0);

  const upload = async (file: File) => {
    const form = new FormData();
    form.set("file", file);
    form.set("title", file.name.replace(/\.[^.]+$/, ""));
    if (await run(() => api(`/api/projects/${id}/sources/upload`, { form }), "Document read and added")) reload();
  };

  return (
    <>
      <button className="back" onClick={() => go("/projects")} style={{ marginBottom: 8 }}><span className="round btn-glass"><ChevronLeft size={20} /></span> Projects</button>
      <div className="page-head project-heading">
        <div>
          <div className="eyebrow">{project.city || "Project"}</div>
          <h1 className="large-title">{project.name}</h1>
        </div>
        <div className="actions">
          {project.learning ? <span className="chip tone-ai" style={{ fontSize: 14, padding: "7px 14px" }}>Learning mode</span>
            : <span className="chip tone-ok" style={{ fontSize: 14, padding: "7px 14px" }}>Scoring calls with playbook v{active?.version}</span>}
        </div>
      </div>

      <nav className="project-jump" aria-label="Project sections">
        {([["project-learning", "Learning"], ["project-playbook", "Playbook"], ["project-sources", "Sources"]] as const)
          .map(([section, label]) => <button key={section} type="button" className="btn btn-glass sm"
            onClick={() => {
              const target = document.getElementById(section);
              target?.focus({ preventScroll: true });
              target?.scrollIntoView({ block: "start" });
            }}>{label}</button>)}
      </nav>
      <div className="split project-layout">
        <div className="stack">
          <div id="project-learning" tabIndex={-1} className={`card glass ${project.learning ? "tint-lilac" : "tint-green"}`}>
            <h3><Sparkles size={18} /> {project.learning ? "The AI is learning this project" : "Learning is stopped"}</h3>
            {project.learning ? (
              <p className="small">Every call for {project.name} adds to the knowledge below. When the playbook looks right, press <b>Stop learning</b>: calls are then scored against it.</p>
            ) : (
              <p className="small">Calls are scored against playbook v{active?.version}. Resume learning to collect more calls and build a better version.</p>
            )}
            <div className="kgrid" style={{ marginTop: 12 }}>
              <div className="glass"><b>{learning.calls}</b><span>Learning calls</span></div>
              <div className="glass"><b>{count("question")}</b><span>Buyer questions</span></div>
              <div className="glass"><b>{count("objection")}</b><span>Objections</span></div>
            </div>
            {isLeader && (
              <div className="row" style={{ marginTop: 14, flexWrap: "wrap" }}>
                <button className="btn btn-ai sm" disabled={busy || !!building} onClick={async () => { if (await run(() => api(`/api/projects/${id}/playbook`, { method: "POST" }), "Building a draft playbook…")) reload(); }}>
                  <Sparkles /> {building ? "Building draft…" : draft ? "Rebuild draft" : "Build playbook draft"}
                </button>
                {isOwner && !project.learning && <button className="btn btn-glass sm" disabled={busy} onClick={async () => { if (await run(() => api(`/api/projects/${id}/learning`, { method: "PUT", body: { learning: true } }), "Learning resumed")) reload(); }}>Resume learning</button>}
              </div>
            )}
            {data.building?.status === "failed" && <div className="note tone-bad small" style={{ marginTop: 10 }}>Last build failed: {data.building.error}</div>}
          </div>

          <h2 id="project-playbook" tabIndex={-1} className="section-title project-playbook-heading">Playbook {shown && <span className="n">v{shown.version}</span>}
            {playbooks.length > 1 && (
              <select className="input sm" style={{ marginLeft: "auto" }} value={shown?.id} onChange={(e) => setView(e.target.value)} aria-label="Version">
                {playbooks.map((p) => <option key={p.id} value={p.id}>v{p.version} · {p.status}</option>)}
              </select>
            )}
          </h2>
          {!shown ? (
            <div className="card glass"><Empty title="No playbook yet">Add knowledge sources and build a draft with project facts, pricing, and answers to common questions.</Empty></div>
          ) : (
            <PlaybookView key={shown.id} pb={shown} canEdit={isLeader && shown.status === "draft"} canActivate={isOwner && shown.status === "draft"} onChanged={reload} learning={!!project.learning} />
          )}
        </div>

        <div className="stack">
          <div id="project-sources" tabIndex={-1} className="card glass">
            <h3><BookOpen size={18} /> Knowledge sources <span className="muted">{sources.length}</span></h3>
            <p className="small muted" style={{ marginBottom: 10 }}>Research, brochures and price sheets. The AI only treats these and real calls as facts.</p>
            {sources.length === 0 ? <p className="small muted">Nothing yet.</p> : (
              <div className="list" style={{ padding: 0 }}>
                {sources.map((s) => (
                  <div key={s.id}>
                    <div className="item project-source-row">
                      <button type="button" className="project-source-toggle" aria-expanded={open === s.id} aria-controls={`source-${s.id}`}
                        onClick={() => setOpen(open === s.id ? null : s.id)}>
                        <span className={`item-ic ${s.kind === "research" ? "ai" : s.kind === "document" ? "blue" : "plain"}`}><BookOpen size={16} aria-hidden /></span>
                        <span className="item-text"><span className="item-title">{s.title}</span><span className="item-sub">{s.kind} · {fmtDate(s.created_at)} · {Math.round(s.body.length / 1000)}k chars</span></span>
                        <ChevronRight className="item-chev" size={16} aria-hidden />
                      </button>
                      {isLeader && <button className="round project-source-delete" type="button" aria-label="Delete source" onClick={async () => {
                        if (confirm(`Delete "${s.title}"?`) && await run(() => api(`/api/projects/${id}/sources/${s.id}`, { method: "DELETE" }), "Source deleted")) reload();
                      }}><Trash2 size={16} /></button>}
                    </div>
                    <pre id={`source-${s.id}`} hidden={open !== s.id} className="small project-source-body">{s.body}</pre>
                  </div>
                ))}
              </div>
            )}
            {isLeader && (
              <div className="row" style={{ marginTop: 12, flexWrap: "wrap" }}>
                <button className="btn btn-glass sm" onClick={() => setAddSource(true)}><Plus /> Add text</button>
                <button type="button" className="btn btn-glass sm" disabled={busy} onClick={() => sourceUpload.current?.click()}>
                  <FileUp /> {busy ? "Reading…" : "Upload PDF / image"}
                </button>
                <input ref={sourceUpload} type="file" hidden accept="application/pdf,image/*,text/plain,.md" onChange={(e) => {
                  const file = e.currentTarget.files?.[0];
                  if (file) void upload(file);
                  e.currentTarget.value = "";
                }} />
              </div>
            )}
          </div>

          <div className="card glass">
            <h3>Learnt from calls <span className="muted">{learning.recent.length}</span></h3>
            {learning.recent.length === 0 ? <p className="small muted">Questions, objections and pitches from learning-mode calls appear here.</p> : (
              <ul className="timeline">
                {learning.recent.slice(0, 30).map((i) => (
                  <li key={i.id} className="project-learning-item">
                    <span className={`chip ${i.kind === "objection" ? "tone-wait" : i.kind === "question" ? "tone-info" : "tone-ai"}`} style={{ height: "fit-content" }}>{i.kind}</span>
                    <span className="grow small">{i.text}{i.answer && <div className="muted">Rep: {i.answer}</div>}</span>
                    {i.quality && <span className={`chip ${i.quality === "good" ? "tone-ok" : i.quality === "wrong" ? "tone-bad" : "tone-neutral"}`} style={{ height: "fit-content" }}>{i.quality}</span>}
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      </div>

      {addSource && <AddSource projectId={id} onClose={() => setAddSource(false)} onAdded={() => { setAddSource(false); reload(); }} />}
    </>
  );
}

function AddSource({ projectId, onClose, onAdded }: { projectId: string; onClose: () => void; onAdded: () => void }) {
  const [form, setForm] = useState({ kind: "note", title: "", body: "" });
  const { busy, run } = useAction();
  return (
    <Modal title="Add knowledge" onClose={onClose} foot={<>
      <button className="btn btn-glass" onClick={onClose}>Cancel</button>
      <button className="btn btn-primary" disabled={busy || !form.title.trim() || !form.body.trim()} onClick={async () => { if (await run(() => api(`/api/projects/${projectId}/sources`, { body: form }), "Added")) onAdded(); }}>Add</button>
    </>}>
      <div className="segmented glass">
        {[["note", "Note"], ["research", "Research"], ["document", "Document"]].map(([k, l]) => <button key={k} className={form.kind === k ? "on" : ""} onClick={() => setForm({ ...form, kind: k })}>{l}</button>)}
      </div>
      <Field label="Title"><input className="input" value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} placeholder="e.g. December price list" /></Field>
      <Field label="Text"><textarea className="input" style={{ minHeight: 220 }} value={form.body} onChange={(e) => setForm({ ...form, body: e.target.value })} placeholder="Paste facts, prices, payment plans, FAQs…" /></Field>
    </Modal>
  );
}

function PlaybookView({ pb, canEdit, canActivate, onChanged, learning }: {
  pb: Knowledge["playbooks"][number]; canEdit: boolean; canActivate: boolean; onChanged: () => void; learning: boolean;
}) {
  const [editing, setEditing] = useState<string | null>(null);
  const [confirm, setConfirm] = useState(false);
  const { busy, run } = useAction();
  const c = pb.content;
  if (!c) return <div className="card glass"><p className="small muted">This version has no content.</p></div>;

  return (
    <div className="stack">
      <div className="card glass">
        <div className="row project-playbook-actions">
          <span className={`chip ${pb.status === "active" ? "tone-ok" : pb.status === "draft" ? "tone-ai" : "tone-neutral"}`}>{pb.status === "draft" ? "Draft" : pb.status === "active" ? "Active" : "Retired"}</span>
          <span className="small muted">Made {fmtDate(pb.created_at)}</span>
          <span className="grow" />
          {canEdit && !editing && <button className="btn btn-glass sm" onClick={() => setEditing(JSON.stringify(c, null, 2))}>Edit</button>}
          {canActivate && <button className="btn btn-primary sm" onClick={() => setConfirm(true)}>{learning ? "Stop learning & use this" : "Use this version"}</button>}
        </div>
        {editing !== null ? (
          <div className="stack">
            <p className="small muted">Edit the playbook as JSON. Keep the keys; change the text.</p>
            <textarea className="input project-playbook-editor" aria-label="Playbook JSON" value={editing} onChange={(e) => setEditing(e.target.value)} />
            <div className="row" style={{ justifyContent: "flex-end" }}>
              <button className="btn btn-glass sm" onClick={() => setEditing(null)}>Cancel</button>
              <button className="btn btn-primary sm" disabled={busy} onClick={async () => {
                let parsed: Playbook;
                try { parsed = JSON.parse(editing); } catch { alert("That isn't valid JSON. Check commas and quotes."); return; }
                if (await run(() => api(`/api/playbooks/${pb.id}`, { method: "PUT", body: { content: parsed } }), "Draft saved")) { setEditing(null); onChanged(); }
              }}>Save draft</button>
            </div>
          </div>
        ) : <p style={{ fontSize: 15.5 }}>{c.overview}</p>}
      </div>
      {editing === null && (
        <>
          <Section title="Key facts" items={c.facts?.map((f) => <><b>{f.topic}:</b> {f.fact}{f.source && <span className="muted"> ({f.source})</span>}</>)} />
          <Section title="Pricing and payment plans" items={c.pricing?.map((p) => <><b>{p.item}:</b> {p.detail}{p.asOf && <span className="muted"> · as of {p.asOf}</span>}</>)} />
          <Section title="Call flow" items={c.pitch?.map((p) => <>{p}</>)} ordered />
          <Section title="FAQs" items={c.faqs?.map((f) => <><b>{f.q}</b><br />{f.a}</>)} />
          <Section title="Objections" items={c.objections?.map((o) => <><b>“{o.objection}”</b><br />{o.answer}</>)} />
          <Section title="Never say" items={c.dont_say?.map((d) => <>{d}</>)} tone="tint-peach" />
        </>
      )}
      {confirm && (
        <Modal title={learning ? "Stop learning?" : "Use this version?"} onClose={() => setConfirm(false)} foot={<>
          <button className="btn btn-glass" onClick={() => setConfirm(false)}>Cancel</button>
          <button className="btn btn-primary" disabled={busy} onClick={async () => { if (await run(() => api(`/api/playbooks/${pb.id}/activate`, { method: "POST" }), "Playbook is live; new calls will be scored")) { setConfirm(false); onChanged(); } }}>{learning ? "Stop learning" : "Use it"}</button>
        </>}>
          <p>From now on, every call for this project is scored against playbook v{pb.version}, and reps get tips. Calls already made are not re-scored.</p>
        </Modal>
      )}
    </div>
  );
}

function Section({ title, items, ordered, tone }: { title: string; items?: React.ReactNode[]; ordered?: boolean; tone?: string }) {
  if (!items?.length) return null;
  const List = ordered ? "ol" : "ul";
  return (
    <div className={`card glass ${tone || ""}`}>
      <h3>{title} <span className="muted">{items.length}</span></h3>
      <List className="clean" style={{ fontSize: 14.5 }}>{items.map((x, i) => <li key={i} style={{ marginBottom: 6 }}>{x}</li>)}</List>
    </div>
  );
}
