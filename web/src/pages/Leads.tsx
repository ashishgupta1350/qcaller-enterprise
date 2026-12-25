import { useMemo, useState } from "react";
import { Camera, FileSpreadsheet, Globe, Keyboard, Megaphone, Plus, Search, Upload } from "lucide-react";
import { api, fmtAgo, fmtDateTime, type Lead, type LeadDetail, type Member, type Project } from "../api";
import { Empty, Field, Loading, Modal, PhoneInput, StageChip, useAction, useApp, useLoad } from "../ui";
import { formTag, PURCHASE_INTEREST, VISIT_INTEREST } from "../../../shared/domain";
import { InterestBadges } from "../LeadInterest";

export function Leads() {
  const { isLeader, me, go, openLead } = useApp();
  const [stage, setStage] = useState(() => new URLSearchParams(location.hash.split("?")[1]).get("stage") || "");
  const [interest, setInterest] = useState("");
  const [project, setProject] = useState("");
  const [rep, setRep] = useState("");
  const [q, setQ] = useState("");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [adding, setAdding] = useState(false);
  const [assignTo, setAssignTo] = useState("");
  const { busy, run } = useAction();

  const params = new URLSearchParams();
  if (project) params.set("project", project);
  if (rep === "none") params.set("unassigned", "1"); else if (rep) params.set("rep", rep);
  if (q.trim()) params.set("q", q.trim());
  if (interest) params.set("interest", interest);
  const { data, error, reload } = useLoad<{ items: Lead[] }>(`/api/leads?${params}`);
  const projects = useLoad<{ items: Project[] }>("/api/projects");
  const team = useLoad<{ items: Member[] }>(isLeader ? "/api/team" : null);
  const reps = (team.data?.items || []).filter((m) => m.active);

  const counts = useMemo(() => {
    const c: Record<string, number> = {};
    for (const l of data?.items || []) c[l.stage] = (c[l.stage] || 0) + 1;
    return c;
  }, [data]);
  const rows = (data?.items || []).filter((l) => !stage || l.stage === stage);
  const allChecked = rows.length > 0 && rows.every((l) => selected.has(l.id));

  const toggle = (id: string) => setSelected((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const assign = async () => {
    const result = await run(() => api<{ changed: number }>("/api/leads/assign", { body: { ids: [...selected], assigned_to: assignTo === "none" ? null : assignTo } }));
    if (result) { setSelected(new Set()); reload(); }
  };

  return (
    <>
      <div className="page-head">
        <div>
          <h1 className="large-title">Leads</h1>
          <p className="subtitle">{data ? `${data.items.length} ${isLeader ? "in the CRM" : "assigned to you"}` : " "}</p>
        </div>
        <div className="actions">
          {isLeader && <button className="btn btn-glass sm" onClick={() => go("/leads/import")}><Upload /> Import Excel / CSV</button>}
          <button className="btn btn-primary sm" onClick={() => setAdding(true)}><Plus /> Add lead</button>
        </div>
      </div>

      <div className="toolbar">
        <label className="searchbox glass"><Search size={18} /><input placeholder={isLeader ? "Search name or phone" : "Search name"} value={q} onChange={(e) => setQ(e.target.value)} /></label>
        <select className="input" value={project} onChange={(e) => setProject(e.target.value)} aria-label="Project">
          <option value="">All projects</option>
          {projects.data?.items.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
        </select>
        <select className="input" value={interest} onChange={(e) => setInterest(e.target.value)} aria-label="Buyer interest">
          <option value="">All buyer interest</option>
          <optgroup label="Purchase">
            {Object.entries(PURCHASE_INTEREST).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
          </optgroup>
          <optgroup label="Site visits">
            {Object.entries(VISIT_INTEREST).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
          </optgroup>
        </select>
        {isLeader && (
          <select className="input" value={rep} onChange={(e) => setRep(e.target.value)} aria-label="Rep">
            <option value="">Everyone</option>
            <option value="none">Unassigned</option>
            {reps.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}
          </select>
        )}
      </div>
      <div className="pills" style={{ marginBottom: 12 }}>
        <button className={`pill${!stage ? " on" : ""}`} onClick={() => setStage("")}>All<span className="n">{data?.items.length ?? ""}</span></button>
        {me.settings.stages.map((s) => (
          <button key={s.id} className={`pill${stage === s.id ? " on" : ""}`} onClick={() => setStage(s.id)}>{s.label}<span className="n">{counts[s.id] || 0}</span></button>
        ))}
      </div>

      {isLeader && selected.size > 0 && (
        <div className="bulkbar glass rise">
          {selected.size} selected
          <select className="input sm" value={assignTo} onChange={(e) => setAssignTo(e.target.value)} aria-label="Assign to" style={{ marginLeft: "auto" }}>
            <option value="">Assign to…</option>
            <option value="none">Nobody (unassign)</option>
            {reps.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}
          </select>
          <button className="btn btn-primary sm" disabled={!assignTo || busy} onClick={assign}>Assign</button>
          <button className="btn btn-plain sm" onClick={() => setSelected(new Set())}>Clear</button>
        </div>
      )}

      {!data ? <Loading error={error} /> : rows.length === 0 ? (
        <div className="card glass"><Empty title={stage || interest || project || rep || q.trim() ? "No leads match these filters" : "No leads yet"}>
          {stage || interest || project || rep || q.trim() ? "Change a filter to see more leads." : isLeader ? "Add a lead, or import your Excel sheet." : "Leads the owner assigns to you will show up here."}
        </Empty></div>
      ) : (
        <div className="table-wrap glass">
          <table className="t">
            <thead>
              <tr>
                {isLeader && <th style={{ width: 36 }}><input type="checkbox" aria-label="Select all" checked={allChecked} onChange={() => setSelected(allChecked ? new Set() : new Set(rows.map((l) => l.id)))} /></th>}
                <th>Lead</th><th>Stage</th><th className="hide-sm">Project</th>{isLeader && <th className="hide-sm">Rep</th>}<th className="hide-sm">Next call</th><th className="hide-sm">Last call</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((l) => (
                <tr key={l.id} className={selected.has(l.id) ? "sel" : ""} onClick={() => openLead(l.id)}>
                  {isLeader && <td onClick={(e) => e.stopPropagation()}><input type="checkbox" aria-label={`Select ${l.name}`} checked={selected.has(l.id)} onChange={() => toggle(l.id)} /></td>}
                  <td><div className="name">{l.name}{formTag(l.form_name) && <span className="chip tone-neutral form-tag" title={l.form_name ?? undefined}>{formTag(l.form_name)}</span>}</div><div className="sub">{l.phone || l.phone_masked} · {l.source}</div></td>
                  <td><StageChip id={l.stage} /><InterestBadges interest={l.interest} /></td>
                  <td className="hide-sm">{l.project_name || <span className="muted">–</span>}</td>
                  {isLeader && <td className="hide-sm">{l.rep_name || <span className="chip tone-wait">Unassigned</span>}</td>}
                  <td className="hide-sm">{l.next_call_at ? fmtDateTime(l.next_call_at) : <span className="muted">–</span>}</td>
                  <td className="hide-sm">{fmtAgo(l.last_call_at)}{l.attempts > 0 && <div className="sub">{l.attempts} unanswered</div>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {isLeader && <Sources />}
      {adding && <AddLead onClose={() => setAdding(false)} onCreated={(id) => { setAdding(false); reload(); openLead(id); }} />}
    </>
  );
}

/** Where leads come from. Manual and Excel/CSV work now; ad and portal integrations are placeholders. */
function Sources() {
  const { go } = useApp();
  const soon = [
    { icon: Megaphone, name: "Facebook lead ads" },
    { icon: Camera, name: "Instagram lead ads" },
    { icon: Globe, name: "99acres" },
    { icon: Globe, name: "MagicBricks" },
    { icon: Globe, name: "Housing.com" },
  ];
  return (
    <>
      <h2 className="section-title">Lead sources</h2>
      <div className="grid g3">
        <div className="card glass slim row"><div className="item-ic accent"><Keyboard size={18} /></div><div className="grow"><b>Typed in</b><div className="small muted">Add lead, here or on the phone</div></div><span className="chip tone-ok">Live</span></div>
        <button className="card glass slim row tap" onClick={() => go("/leads/import")}><div className="item-ic green"><FileSpreadsheet size={18} /></div><div className="grow"><b>Excel / CSV</b><div className="small muted">Import a sheet of leads</div></div><span className="chip tone-ok">Live</span></button>
        {soon.map((s) => (
          <div key={s.name} className="card glass slim row soon" aria-disabled="true">
            <div className="item-ic plain"><s.icon size={18} /></div>
            <div className="grow"><b>{s.name}</b><div className="small muted">Leads arrive automatically</div></div>
            <span className="chip tone-neutral">Coming soon</span>
          </div>
        ))}
      </div>
    </>
  );
}

export function AddLead({ onClose, onCreated }: { onClose: () => void; onCreated: (id: string) => void }) {
  const { isLeader } = useApp();
  const projects = useLoad<{ items: Project[] }>("/api/projects");
  const team = useLoad<{ items: Member[] }>(isLeader ? "/api/team" : null);
  const [form, setForm] = useState<Record<string, string>>({ name: "", phone: "", project_id: "", assigned_to: "", budget: "", configuration: "", source: "", notes: "" });
  const { busy, run } = useAction();
  const set = (k: string) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) => setForm({ ...form, [k]: e.target.value });
  const save = async () => {
    const result = await run(() => api<LeadDetail>("/api/leads", { body: Object.fromEntries(Object.entries(form).filter(([, v]) => v)) }), "Lead added");
    if (result) onCreated(result.lead.id);
  };
  return (
    <Modal title="Add lead" onClose={onClose} foot={<><button className="btn btn-glass" onClick={onClose}>Cancel</button><button className="btn btn-primary" disabled={busy || !form.phone} onClick={save}>Add lead</button></>}>
      <div className="grid g2">
        <Field label="Name"><input className="input" value={form.name} onChange={set("name")} autoFocus /></Field>
        <Field label="Phone"><PhoneInput value={form.phone} onChange={(phone) => setForm((f) => ({ ...f, phone }))} /></Field>
      </div>
      <div className="grid g2">
        <Field label="Project">
          <select className="input" value={form.project_id} onChange={set("project_id")}>
            <option value="">Not decided</option>
            {projects.data?.items.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
        </Field>
        {isLeader && (
          <Field label="Assign to">
            <select className="input" value={form.assigned_to} onChange={set("assigned_to")}>
              <option value="">Unassigned</option>
              {team.data?.items.filter((m) => m.active).map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}
            </select>
          </Field>
        )}
      </div>
      <div className="grid g2">
        <Field label="Budget"><input className="input" value={form.budget} onChange={set("budget")} placeholder="e.g. 1.5 Cr" /></Field>
        <Field label="Configuration"><input className="input" value={form.configuration} onChange={set("configuration")} placeholder="e.g. 3 BHK" /></Field>
      </div>
      <Field label="Source"><input className="input" value={form.source} onChange={set("source")} placeholder="Walk-in, referral, hoarding…" /></Field>
      <Field label="Notes"><textarea className="input" value={form.notes} onChange={set("notes")} /></Field>
    </Modal>
  );
}
