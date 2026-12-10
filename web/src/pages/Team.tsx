import { useEffect, useState } from "react";
import { Plus, Smartphone, Trash2 } from "lucide-react";
import { api, fmtAgo, type Device, type Member, type Role } from "../api";
import { Empty, Field, Loading, Modal, Switch, useAction, useApp, useLoad } from "../ui";

const ROLE: Record<Role, string> = { owner: "Owner", manager: "Manager", rep: "Sales rep" };

export function Team() {
  const { me } = useApp();
  const { data, error, reload } = useLoad<{ items: Member[] }>("/api/team");
  const devices = useLoad<{ items: Device[] }>("/api/devices");
  const [adding, setAdding] = useState(false);
  const [pairFor, setPairFor] = useState<Member | null>(null);
  const [editing, setEditing] = useState<Member | null>(null);
  const { run } = useAction();

  return (
    <>
      <div className="page-head">
        <div><h1 className="large-title">Team</h1><p className="subtitle">Add sales reps, then pair each rep's phone with QCaller.</p></div>
        <div className="actions"><button className="btn btn-primary sm" onClick={() => setAdding(true)}><Plus /> Add person</button></div>
      </div>
      {!data ? <Loading error={error} /> : (
        <div className="table-wrap glass team-table">
          <table className="t">
            <thead><tr><th>Name</th><th>Role</th><th className="hide-sm">Open leads</th><th>Phone</th><th /></tr></thead>
            <tbody>
              {data.items.map((m) => (
                <tr key={m.id} onClick={() => setEditing(m)} style={{ opacity: m.active ? 1 : 0.5 }}>
                  <td><div className="name">{m.name}{m.id === me.user.id && <span className="muted"> (you)</span>}</div><div className="sub">{m.email || "No Google login (phone only)"}</div></td>
                  <td>{ROLE[m.role]}{!m.active && <span className="chip tone-neutral" style={{ marginLeft: 6 }}>Off</span>}</td>
                  <td className="hide-sm">{m.open_leads}</td>
                  <td>{m.phones ? <span className="chip tone-ok">Paired · {fmtAgo(m.phone_last_seen)}</span> : <span className="chip tone-wait">Not paired</span>}</td>
                  <td onClick={(e) => e.stopPropagation()} style={{ textAlign: "right" }}>
                    {m.active ? <button className="btn btn-glass sm" onClick={() => setPairFor(m)}><Smartphone /> Pair phone</button> : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <h2 className="section-title">Paired phones <span className="n">{devices.data?.items.length ?? ""}</span></h2>
      {!devices.data ? <Loading error={devices.error} /> : devices.data.items.length === 0 ? (
        <div className="card glass"><Empty title="No phones paired yet">Press “Pair phone” next to a rep and type the code in QCaller › Settings › Company.</Empty></div>
      ) : (
        <div className="list glass">
          {devices.data.items.map((d) => (
            <div key={d.id} className="item">
              <div className="item-ic blue"><Smartphone size={18} /></div>
              <div className="item-text"><span className="item-title">{d.user_name} · {d.label || "Phone"}</span><span className="item-sub">QCaller {d.app_version || "?"} · last seen {fmtAgo(d.last_seen_at)}</span></div>
              <button className="btn btn-plain sm" onClick={async () => {
                if (confirm(`Unpair ${d.user_name}'s phone? It stops sending calls until paired again.`) && await run(() => api(`/api/devices/${d.id}`, { method: "DELETE" }), "Phone unpaired")) { devices.reload(); reload(); }
              }}><Trash2 /> Unpair</button>
            </div>
          ))}
        </div>
      )}

      {adding && <MemberForm onClose={() => setAdding(false)} onSaved={() => { setAdding(false); reload(); }} />}
      {editing && <MemberForm member={editing} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); reload(); devices.reload(); }} />}
      {pairFor && <PairPhone member={pairFor} onClose={() => { setPairFor(null); reload(); devices.reload(); }} />}
    </>
  );
}

function MemberForm({ member, onClose, onSaved }: { member?: Member; onClose: () => void; onSaved: () => void }) {
  const { me } = useApp();
  const [form, setForm] = useState({ name: member?.name || "", email: member?.email || "", role: member?.role || "rep", active: member ? !!member.active : true });
  const { busy, run } = useAction();
  const self = member?.id === me.user.id;
  const save = async () => {
    const body = { name: form.name, email: form.email || null, role: form.role, ...(member ? { active: form.active } : {}) };
    const ok = await run(() => (member ? api(`/api/team/${member.id}`, { method: "PUT", body }) : api("/api/team", { body })), member ? "Saved" : "Added");
    if (ok) onSaved();
  };
  return (
    <Modal title={member ? member.name : "Add person"} onClose={onClose} foot={<>
      <button className="btn btn-glass" onClick={onClose}>Cancel</button>
      <button className="btn btn-primary" disabled={busy || !form.name.trim()} onClick={save}>{member ? "Save" : "Add"}</button>
    </>}>
      <Field label="Name"><input className="input" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} autoFocus /></Field>
      <Field label="Google email (optional, for signing in to this website)"><input className="input" type="email" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} placeholder="name@gmail.com" /></Field>
      <Field label="Role">
        <div className="segmented glass">
          {(["rep", "owner"] as Role[]).map((r) => <button key={r} disabled={self} className={form.role === r ? "on" : ""} onClick={() => setForm({ ...form, role: r })}>{ROLE[r]}</button>)}
          <button disabled title="Managers with their own reps arrive in the next version">Manager · soon</button>
        </div>
      </Field>
      {member && !self && (
        <div className="row between"><div><b>Access</b><div className="small muted">Turning it off signs them out and unpairs their phone.</div></div><Switch on={form.active} onChange={(v) => setForm({ ...form, active: v })} label="Access" /></div>
      )}
    </Modal>
  );
}

function PairPhone({ member, onClose }: { member: Member; onClose: () => void }) {
  const { busy, run } = useAction();
  const [code, setCode] = useState<{ code: string; expires_at: number } | null>(null);
  const [now, setNow] = useState(Date.now());
  const make = async () => { const r = await run(() => api<{ code: string; expires_at: number }>(`/api/team/${member.id}/pair`, { method: "POST" })); if (r) setCode(r); };
  useEffect(() => { make(); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { const t = window.setInterval(() => setNow(Date.now()), 1000); return () => window.clearInterval(t); }, []);
  const left = code ? Math.max(0, Math.round((code.expires_at - now) / 1000)) : 0;
  const link = code ? `qcaller-enterprise://pair?server=${encodeURIComponent(location.origin)}&code=${code.code}` : "";
  return (
    <Modal title={`Pair ${member.name}'s phone`} onClose={onClose} foot={<button className="btn btn-primary" onClick={onClose}>Done</button>}>
      <ol className="clean" style={{ fontSize: 15 }}>
        <li>On the phone, open <b>QCaller › Settings › Company</b>.</li>
        <li>Enter this server: <b>{location.origin}</b></li>
        <li>Type the code below.</li>
      </ol>
      {code ? (
        <>
          <div className="code-big">{code.code.slice(0, 4)} {code.code.slice(4)}</div>
          {left > 0 ? <p className="small muted" style={{ textAlign: "center" }}>Works once, for {Math.floor(left / 60)}:{String(left % 60).padStart(2, "0")} more</p>
            : <div className="row" style={{ justifyContent: "center" }}><span className="chip tone-wait">Expired</span><button className="btn btn-glass sm" disabled={busy} onClick={make}>New code</button></div>}
          <p className="tiny muted" style={{ overflowWrap: "anywhere" }}>Or send the rep this link to open on the phone: {link}</p>
        </>
      ) : <p className="muted">Making a code…</p>}
    </Modal>
  );
}
