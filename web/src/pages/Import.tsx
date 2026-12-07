import { useMemo, useState } from "react";
import { ChevronLeft, FileSpreadsheet } from "lucide-react";
import { readSheet } from "read-excel-file/browser";
import { checkImport, guessColumns, parseCsv, type ImportField } from "../../../shared/domain";
import { api, type Member, type Project } from "../api";
import { Field, useAction, useApp, useLoad } from "../ui";

const FIELDS: { id: ImportField; label: string; required?: boolean }[] = [
  { id: "phone", label: "Phone", required: true }, { id: "name", label: "Name" }, { id: "email", label: "Email" },
  { id: "project", label: "Project" }, { id: "budget", label: "Budget" }, { id: "configuration", label: "Configuration" },
  { id: "source", label: "Source" }, { id: "rep", label: "Rep (name or email)" }, { id: "notes", label: "Notes" },
];

export function Import() {
  const { go, toast } = useApp();
  const [fileName, setFileName] = useState("");
  const [headers, setHeaders] = useState<string[]>([]);
  const [rows, setRows] = useState<string[][]>([]);
  const [map, setMap] = useState<Partial<Record<ImportField, number>>>({});
  const [defaults, setDefaults] = useState({ project_id: "", assigned_to: "", source: "" });
  const [result, setResult] = useState<{ created: number; skipped: { phone: string; reason: string }[] } | null>(null);
  const projects = useLoad<{ items: Project[] }>("/api/projects");
  const team = useLoad<{ items: Member[] }>("/api/team");
  const { busy, run } = useAction();

  const checks = useMemo(() => checkImport(rows, map), [rows, map]);
  const good = checks.filter((c) => c.ok);
  const bad = checks.filter((c) => !c.ok);

  const load = async (file: File) => {
    setResult(null);
    try {
      let table: string[][];
      if (/\.(xlsx|xlsm)$/i.test(file.name)) {
        const sheet = await readSheet(file);
        table = sheet.map((r) => r.map((c) => (c == null ? "" : c instanceof Date ? c.toISOString().slice(0, 10) : String(c))));
      } else {
        table = parseCsv(await file.text());
      }
      table = table.filter((r) => r.some((c) => c.trim()));
      if (table.length < 2) throw new Error("The file needs a header row and at least one lead.");
      setFileName(file.name);
      setHeaders(table[0]);
      setRows(table.slice(1));
      setMap(guessColumns(table[0]));
    } catch (e) {
      toast(`Couldn't read that file: ${(e as Error).message}`, true);
    }
  };

  const submit = async () => {
    const r = await run(() => api<{ created: number; skipped: { phone: string; reason: string }[] }>("/api/leads/import", {
      body: { rows: good.map((c) => c.value), project_id: defaults.project_id || null, assigned_to: defaults.assigned_to || null, source: defaults.source || null },
    }));
    if (r) setResult(r);
  };

  return (
    <>
      <button className="back" onClick={() => go("/leads")} style={{ marginBottom: 8 }}><span className="round btn-glass"><ChevronLeft size={20} /></span> Leads</button>
      <div className="page-head"><div><h1 className="large-title">Import leads</h1><p className="subtitle">Excel (.xlsx) or CSV. The first row must be column names.</p></div></div>

      {result ? (
        <div className="card glass tint-green">
          <h3>{result.created} leads imported</h3>
          {result.skipped.length > 0 && <p className="small">{result.skipped.length} skipped: {result.skipped.slice(0, 8).map((s) => `${s.phone} (${s.reason})`).join(", ")}{result.skipped.length > 8 ? "…" : ""}</p>}
          <div className="row" style={{ marginTop: 12 }}>
            <button className="btn btn-primary" onClick={() => go("/leads")}>See leads</button>
            <button className="btn btn-glass" onClick={() => { setResult(null); setRows([]); setHeaders([]); setFileName(""); }}>Import another file</button>
          </div>
        </div>
      ) : (
        <div className="stack">
          <label className="card glass tap row" style={{ cursor: "pointer" }}>
            <div className="tile-ic"><FileSpreadsheet size={22} /></div>
            <div className="grow"><b>{fileName || "Choose a file"}</b><div className="small muted">{fileName ? `${rows.length} rows found` : "Drop in the sheet you already use. Phone numbers are checked and cleaned."}</div></div>
            <input type="file" accept=".xlsx,.csv,text/csv" hidden onChange={(e) => e.target.files?.[0] && load(e.target.files[0])} />
            <span className="btn btn-glass sm">Browse</span>
          </label>

          {headers.length > 0 && (
            <>
              <div className="card glass">
                <h3>Match the columns</h3>
                <div className="grid g3">
                  {FIELDS.map((f) => (
                    <Field key={f.id} label={f.label + (f.required ? " *" : "")}>
                      <select className="input" value={map[f.id] ?? ""} onChange={(e) => setMap({ ...map, [f.id]: e.target.value === "" ? undefined : Number(e.target.value) })}>
                        <option value="">Not in file</option>
                        {headers.map((h, i) => <option key={i} value={i}>{h || `Column ${i + 1}`}</option>)}
                      </select>
                    </Field>
                  ))}
                </div>
              </div>
              <div className="card glass">
                <h3>For rows that don't say</h3>
                <div className="grid g3">
                  <Field label="Project">
                    <select className="input" value={defaults.project_id} onChange={(e) => setDefaults({ ...defaults, project_id: e.target.value })}>
                      <option value="">None</option>
                      {projects.data?.items.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                    </select>
                  </Field>
                  <Field label="Assign to">
                    <select className="input" value={defaults.assigned_to} onChange={(e) => setDefaults({ ...defaults, assigned_to: e.target.value })}>
                      <option value="">Unassigned</option>
                      {team.data?.items.filter((m) => m.active).map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}
                    </select>
                  </Field>
                  <Field label="Source"><input className="input" value={defaults.source} placeholder="e.g. Expo Dec 2026" onChange={(e) => setDefaults({ ...defaults, source: e.target.value })} /></Field>
                </div>
              </div>
              <div className="card glass">
                <h3>Preview <span className="muted">{good.length} ready · {bad.length} with problems</span></h3>
                <div className="table-wrap" style={{ maxHeight: 360, overflowY: "auto" }}>
                  <table className="t">
                    <thead><tr><th>Row</th><th>Name</th><th>Phone</th><th>Project</th><th>Check</th></tr></thead>
                    <tbody>
                      {checks.slice(0, 200).map((c) => (
                        <tr key={c.row} style={{ cursor: "default" }}>
                          <td className="muted">{c.row + 2}</td>
                          <td>{c.value?.name ?? (map.name != null ? rows[c.row][map.name!] : "")}</td>
                          <td>{c.value?.phone ?? (map.phone != null ? rows[c.row][map.phone!] : "")}</td>
                          <td>{c.value?.project ?? ""}</td>
                          <td>{c.ok ? <span className="chip tone-ok">Ready</span> : <span className="chip tone-bad">{c.reason}</span>}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                {checks.length > 200 && <p className="small muted" style={{ marginTop: 8 }}>Showing the first 200 of {checks.length} rows.</p>}
                <p className="small muted" style={{ marginTop: 8 }}>Numbers already in the CRM are skipped, so importing the same sheet twice is safe.</p>
              </div>
              <div className="row" style={{ justifyContent: "flex-end" }}>
                <button className="btn btn-primary big" disabled={busy || !good.length || map.phone == null} onClick={submit}>Import {good.length} leads</button>
              </div>
            </>
          )}
        </div>
      )}
    </>
  );
}
