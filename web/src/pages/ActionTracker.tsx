import { useMemo, useState } from "react";
import {
  CalendarCheck,
  CheckCircle2,
  Circle,
  Clock,
  ExternalLink,
  FileText,
  Image,
  IndianRupee,
  MapPin,
  PhoneOutgoing,
  Plus,
  RefreshCw,
  Search,
  Sparkles,
  UserCheck,
  X,
} from "lucide-react";
import { ACTION_KINDS, type ActionKind } from "../../../shared/domain";
import { api, fmtDateTime, fmtDuration, type ActionsResponse, type CallActionItem } from "../api";
import { Empty, Loading, Modal, useAction, useApp, useLoad } from "../ui";

const KIND_META: Record<ActionKind, { label: string; tone: string; Icon: typeof PhoneOutgoing; doneLabel: string }> = {
  callback: { label: "Scheduled callback", tone: "tone-accent", Icon: PhoneOutgoing, doneLabel: "Mark called" },
  send_brochure: { label: "Brochure", tone: "tone-info", Icon: FileText, doneLabel: "Mark sent" },
  send_location: { label: "Location / roadmap", tone: "tone-ai", Icon: MapPin, doneLabel: "Mark sent" },
  send_photos: { label: "Photos / media", tone: "tone-info", Icon: Image, doneLabel: "Mark sent" },
  send_pricing: { label: "Pricing / quote", tone: "tone-wait", Icon: IndianRupee, doneLabel: "Mark sent" },
  site_visit: { label: "Site visit", tone: "tone-ok", Icon: CalendarCheck, doneLabel: "Mark done" },
  follow_up: { label: "Follow-up", tone: "tone-neutral", Icon: Clock, doneLabel: "Mark done" },
  other: { label: "Task", tone: "tone-neutral", Icon: Clock, doneLabel: "Mark done" },
};

const KIND_FILTERS: { id: string; label: string }[] = [
  { id: "", label: "All types" },
  { id: "callback", label: "Callbacks" },
  { id: "send_brochure", label: "Brochure" },
  { id: "send_location", label: "Location / map" },
  { id: "send_photos", label: "Photos" },
  { id: "send_pricing", label: "Pricing" },
  { id: "site_visit", label: "Site visit" },
  { id: "follow_up", label: "Follow-up" },
];

interface CallGroup {
  key: string;
  callSource: "mcube" | "qcaller";
  callId: string;
  leadId: string | null;
  clientName: string | null;
  clientPhone: string;
  callStartedAt: number | null;
  callDirection: string | null;
  callDurationSec: number | null;
  items: CallActionItem[];
}

interface AgentGroup {
  agentKey: string;
  agentName: string;
  total: number;
  callbacks: number;
  overdue: number;
  calls: CallGroup[];
}

export function ActionTracker() {
  const { go, openCall, openMcubeCall, openLead, toast, callsRevision } = useApp();
  const initialAgent = () => new URLSearchParams(location.hash.split("?")[1] || "").get("agent") || "";
  const [agent, setAgent] = useState(initialAgent);
  const [status, setStatus] = useState<"pending" | "done" | "all">("pending");
  const [kind, setKind] = useState("");
  const [q, setQ] = useState("");
  const [callbackPreview, setCallbackPreview] = useState<CallActionItem | null>(null);
  const [adding, setAdding] = useState(false);
  const { busy: extracting, run: runExtract } = useAction();
  const { busy: updating, run: runUpdate } = useAction();

  const qs = new URLSearchParams({ status });
  if (agent) qs.set("agent", agent);
  if (kind) qs.set("kind", kind);
  if (q.trim()) qs.set("q", q.trim());

  const { data, error, reload } = useLoad<ActionsResponse>(`/api/actions?${qs}`, [callsRevision]);
  const now = Date.now();

  const groupedByAgent = useMemo<AgentGroup[]>(() => {
    const items = data?.items ?? [];
    const byAgent = new Map<string, { agentKey: string; agentName: string; items: CallActionItem[] }>();
    for (const item of items) {
      const entry = byAgent.get(item.agent_key) || { agentKey: item.agent_key, agentName: item.agent_name, items: [] };
      entry.items.push(item);
      byAgent.set(item.agent_key, entry);
    }

    return [...byAgent.values()].map((ag) => {
      const byCall = new Map<string, CallGroup>();
      for (const item of ag.items) {
        const cKey = `${item.call_source}:${item.call_id}`;
        const cg = byCall.get(cKey) || {
          key: cKey,
          callSource: item.call_source,
          callId: item.call_id,
          leadId: item.lead_id,
          clientName: item.client_name || item.lead_name,
          clientPhone: item.client_phone || item.client_phone_masked,
          callStartedAt: item.call_started_at,
          callDirection: item.call_direction,
          callDurationSec: item.call_duration_sec,
          items: [],
        };
        if (!cg.clientName && (item.client_name || item.lead_name)) {
          cg.clientName = item.client_name || item.lead_name;
        }
        cg.items.push(item);
        byCall.set(cKey, cg);
      }

      const calls = [...byCall.values()].sort((a, b) => {
        const aDue = Math.min(...a.items.map((i) => i.due_at ?? Number.MAX_SAFE_INTEGER));
        const bDue = Math.min(...b.items.map((i) => i.due_at ?? Number.MAX_SAFE_INTEGER));
        return aDue - bDue || (b.callStartedAt ?? 0) - (a.callStartedAt ?? 0);
      });

      return {
        agentKey: ag.agentKey,
        agentName: ag.agentName,
        total: ag.items.length,
        callbacks: ag.items.filter((i) => i.kind === "callback" && i.status === "pending").length,
        overdue: ag.items.filter((i) => i.status === "pending" && i.due_at != null && i.due_at < now).length,
        calls,
      };
    }).sort((a, b) => b.overdue - a.overdue || b.total - a.total || a.agentName.localeCompare(b.agentName));
  }, [data?.items, now]);

  const backfill = async (force = false) => {
    const res = await runExtract(
      () => api<{ scanned: number; created: number; ai_calls: number; fallback_calls: number }>("/api/actions/backfill", { body: { force, limit: 30 } }),
      undefined,
    );
    if (res) {
      toast(`Scanned ${res.scanned} calls · created ${res.created} action ${res.created === 1 ? "item" : "items"}`);
      reload();
    }
  };

  const setItemStatus = async (item: CallActionItem, next: "pending" | "done" | "dismissed") => {
    const res = await runUpdate(
      () => api(`/api/actions/${item.id}`, { method: "PUT", body: { status: next } }),
      next === "done" ? `Completed: ${item.title}` : next === "dismissed" ? "Dismissed action" : "Reopened action",
    );
    if (res) reload();
  };

  const openSourceCall = (cg: CallGroup) => {
    if (cg.callId.startsWith("manual_")) return;
    if (cg.callSource === "mcube") openMcubeCall(cg.callId);
    else openCall(cg.callId);
  };

  const counts = data?.counts;

  return (
    <>
      <div className="page-head">
        <div>
          <div className="eyebrow">Admin preview · Designed for rep dashboards & QCaller app</div>
          <h1 className="large-title">Next steps</h1>
          <p className="subtitle">AI-extracted follow-up actions per agent — brochures, site locations, photos, callbacks and visits, grouped by client & call.</p>
        </div>
        <div className="actions">
          <button
            className="btn btn-ai sm"
            disabled={extracting}
            onClick={() => backfill(false)}
          >
            <Sparkles size={15} />
            {extracting
              ? "Extracting…"
              : data && data.unscanned_calls > 0
                ? `Extract from calls (${data.unscanned_calls} new)`
                : "Scan calls for actions"}
          </button>
          <button className="btn btn-glass sm" onClick={() => setAdding(true)}><Plus size={15} /> Add action</button>
          <button className="btn btn-glass sm" onClick={reload}><RefreshCw size={15} /></button>
        </div>
      </div>

      {counts && (
        <div className="grid g5" style={{ marginBottom: 14 }}>
          <button className={`card glass stat tap${status === "pending" && !kind ? " tint-blue" : ""}`} onClick={() => { setStatus("pending"); setKind(""); }}>
            <span className="kv">{counts.pending}</span>
            <span className="kl">Pending actions</span>
          </button>
          <button className="card glass stat tap" onClick={() => { setStatus("pending"); setKind(""); }}>
            <span className="kv" style={counts.overdue > 0 ? { color: "var(--bad)" } : undefined}>{counts.overdue}</span>
            <span className="kl">Overdue</span>
            <span className="tiny muted" style={{ marginTop: 2, display: "block" }}>{counts.due_today} due today</span>
          </button>
          <button className={`card glass stat tap${kind === "callback" ? " tint-blue" : ""}`} onClick={() => { setStatus("pending"); setKind(kind === "callback" ? "" : "callback"); }}>
            <span className="kv">{counts.callbacks}</span>
            <span className="kl">Scheduled callbacks</span>
          </button>
          <button className={`card glass stat tap${kind === "materials" ? " tint-teal" : ""}`} onClick={() => { setStatus("pending"); setKind(kind === "materials" ? "" : "materials"); }}>
            <span className="kv">{counts.materials}</span>
            <span className="kl">Materials to send</span>
            <span className="tiny muted" style={{ marginTop: 2, display: "block" }}>Brochure, map, photos</span>
          </button>
          <button className={`card glass stat tap${kind === "site_visit" ? " tint-green" : ""}`} onClick={() => { setStatus("pending"); setKind(kind === "site_visit" ? "" : "site_visit"); }}>
            <span className="kv">{counts.site_visits}</span>
            <span className="kl">Site visits</span>
            <span className="tiny muted" style={{ marginTop: 2, display: "block" }}>{counts.done} completed total</span>
          </button>
        </div>
      )}

      {/* Filters */}
      <div className="toolbar">
        <div className="searchbox glass">
          <Search size={17} />
          <input
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="Search client, phone, brochure, location…"
            aria-label="Search actions"
          />
          {q && <button className="btn-plain" onClick={() => setQ("")} aria-label="Clear search"><X size={16} /></button>}
        </div>

        <select className="input sm" aria-label="Filter by agent" value={agent} onChange={(e) => setAgent(e.target.value)}>
          <option value="">All agents ({data?.agents.length ?? 0})</option>
          {(data?.agents ?? []).map((a) => (
            <option key={a.agent_key} value={a.agent_key}>
              {a.agent_name} ({a.pending} open{a.callbacks ? `, ${a.callbacks} cb` : ""})
            </option>
          ))}
        </select>

        <div className="segmented glass status-tabs" role="tablist" aria-label="Action status">
          {(["pending", "done", "all"] as const).map((s) => (
            <button key={s} role="tab" aria-selected={status === s} className={status === s ? "on" : ""} onClick={() => setStatus(s)}>
              {s === "pending" ? `Pending${counts ? ` (${counts.pending})` : ""}` : s === "done" ? `Done${counts ? ` (${counts.done})` : ""}` : "All"}
            </button>
          ))}
        </div>
      </div>

      <div className="pills" style={{ marginBottom: 14 }}>
        {KIND_FILTERS.map((f) => (
          <button key={f.id} className={`pill${kind === f.id ? " on" : ""}`} onClick={() => setKind(f.id)}>
            {f.label}
          </button>
        ))}
      </div>

      {!data ? (
        <Loading error={error} />
      ) : groupedByAgent.length === 0 ? (
        <div className="card glass">
          <Empty title={data.unscanned_calls > 0 ? `${data.unscanned_calls} analysed calls ready to scan` : "No matching follow-up actions"}>
            {data.unscanned_calls > 0 ? (
              <div style={{ marginTop: 10 }}>
                <button className="btn btn-primary sm" disabled={extracting} onClick={() => backfill(false)}>
                  <Sparkles size={15} /> {extracting ? "Extracting actions…" : `Extract next steps from ${data.unscanned_calls} calls`}
                </button>
              </div>
            ) : (
              "Actions extracted automatically from future MCube & QCaller sales calls will appear here against each agent."
            )}
          </Empty>
        </div>
      ) : (
        <div className="stack" style={{ gap: 18 }}>
          {groupedByAgent.map((ag) => (
            <section key={ag.agentKey} className="stack" style={{ gap: 10 }} aria-label={`${ag.agentName} actions`}>
              <div className="row between" style={{ flexWrap: "wrap", padding: "0 4px" }}>
                <div className="row" style={{ gap: 8 }}>
                  <UserCheck size={18} style={{ color: "var(--accent)" }} />
                  <h2 style={{ fontSize: 20, fontWeight: 800 }}>{ag.agentName}</h2>
                  <span className="chip tone-neutral">{ag.total} {ag.total === 1 ? "action" : "actions"}</span>
                  {ag.callbacks > 0 && <span className="chip tone-accent">{ag.callbacks} {ag.callbacks === 1 ? "callback" : "callbacks"}</span>}
                  {ag.overdue > 0 && <span className="chip tone-bad">{ag.overdue} overdue</span>}
                </div>
                <button className="btn btn-plain sm" onClick={() => go(`/agents?agent=${encodeURIComponent(ag.agentKey)}`)}>
                  Agent summary →
                </button>
              </div>

              {ag.calls.map((cg) => {
                const isManual = cg.callId.startsWith("manual_");
                return (
                  <div key={cg.key} className="card glass action-call-card">
                    {/* Client + phone + source call header */}
                    <div className="row between action-call-head">
                      <div className="row" style={{ gap: 10, flexWrap: "wrap" }}>
                        <div>
                          <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
                            <b style={{ fontSize: 16.5 }}>{cg.clientName || "Customer"}</b>
                            <span className="action-phone">{cg.clientPhone}</span>
                            {cg.items.length > 1 && (
                              <span className="chip tone-ai">{cg.items.length} actions from this call</span>
                            )}
                          </div>
                          <div className="tiny muted" style={{ marginTop: 2 }}>
                            {cg.callStartedAt ? `Call on ${fmtDateTime(cg.callStartedAt)}` : "Manual reminder"}
                            {cg.callDirection ? ` · ${cg.callDirection === "in" ? "Inbound" : "Outbound"}` : ""}
                            {cg.callDurationSec ? ` · ${fmtDuration(cg.callDurationSec)}` : ""}
                          </div>
                        </div>
                      </div>
                      <div className="row" style={{ gap: 6 }}>
                        {cg.leadId && (
                          <button className="btn btn-glass sm" onClick={() => openLead(cg.leadId!)}>Open lead</button>
                        )}
                        {!isManual && (
                          <button className="btn btn-glass sm" onClick={() => openSourceCall(cg)}>
                            <ExternalLink size={14} /> Open call
                          </button>
                        )}
                      </div>
                    </div>

                    {/* Individual reminders from this call */}
                    <div className="action-items-list">
                      {cg.items.map((item) => {
                        const meta = KIND_META[item.kind] || KIND_META.other;
                        const Icon = meta.Icon;
                        const isDone = item.status === "done";
                        const isOverdue = item.status === "pending" && item.due_at != null && item.due_at < now;
                        return (
                          <div key={item.id} className={`action-row${isDone ? " is-done" : ""}`}>
                            <button
                              className="action-check"
                              disabled={updating}
                              onClick={() => setItemStatus(item, isDone ? "pending" : "done")}
                              aria-label={isDone ? "Mark pending" : "Mark completed"}
                              title={isDone ? "Reopen" : "Mark done"}
                            >
                              {isDone ? <CheckCircle2 size={21} style={{ color: "var(--ok)" }} /> : <Circle size={21} style={{ color: "var(--ink-3)" }} />}
                            </button>

                            <div className="grow" style={{ minWidth: 0 }}>
                              <div className="row" style={{ gap: 6, flexWrap: "wrap", marginBottom: 4 }}>
                                <span className={`chip ${meta.tone}`}><Icon size={12} /> {meta.label}</span>
                                {(item.due_label || item.due_at) && (
                                  <span className={`chip ${isDone ? "tone-neutral" : isOverdue ? "tone-bad" : "tone-wait"}`}>
                                    <Clock size={12} />
                                    {item.due_label || ""}
                                    {item.due_at ? `${item.due_label ? " · " : ""}${fmtDateTime(item.due_at)}` : ""}
                                    {isOverdue ? " (overdue)" : ""}
                                  </span>
                                )}
                              </div>
                              <div className="action-title">{item.title}</div>
                              {item.details && <div className="small muted" style={{ marginTop: 2 }}>{item.details}</div>}
                              {item.source_quote && <div className="tiny muted action-quote">“{item.source_quote}”</div>}
                            </div>

                            <div className="row action-btns">
                              {item.kind === "callback" && !isDone && (
                                <button
                                  className="btn btn-primary sm"
                                  onClick={() => setCallbackPreview(item)}
                                  title="Dummy preview button for scheduled callback"
                                >
                                  <PhoneOutgoing size={14} /> Call back <span className="demo-tag">Demo</span>
                                </button>
                              )}
                              {item.kind !== "callback" && !isDone && (
                                <button
                                  className="btn btn-tint sm"
                                  disabled={updating}
                                  onClick={() => setItemStatus(item, "done")}
                                >
                                  {meta.doneLabel}
                                </button>
                              )}
                              {!isDone && (
                                <button
                                  className="btn btn-plain sm"
                                  disabled={updating}
                                  onClick={() => setItemStatus(item, "dismissed")}
                                  title="Dismiss reminder"
                                  aria-label="Dismiss reminder"
                                >
                                  <X size={15} />
                                </button>
                              )}
                              {isDone && (
                                <button className="btn btn-glass sm" disabled={updating} onClick={() => setItemStatus(item, "pending")}>
                                  Reopen
                                </button>
                              )}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                );
              })}
            </section>
          ))}
        </div>
      )}

      {/* Dummy Scheduled Callback Preview Modal */}
      {callbackPreview && (
        <Modal title="Scheduled callback (Preview)" onClose={() => setCallbackPreview(null)}>
          <div className="stack" style={{ gap: 12 }}>
            <div className="note tone-info">
              <b>Dummy callback trigger</b> — this preview shows what the sales rep will see when ported to their individual dashboard and the QCaller Android app (wired to QCaller dialer / MCube click-to-call).
            </div>
            <dl className="kvlist">
              <dt>Sales agent</dt><dd><b>{callbackPreview.agent_name}</b></dd>
              <dt>Client</dt><dd>{callbackPreview.client_name || "Customer"}</dd>
              <dt>Phone number</dt><dd><b>{callbackPreview.client_phone || callbackPreview.client_phone_masked}</b></dd>
              <dt>Schedule</dt>
              <dd>
                {callbackPreview.due_label || "As scheduled"}
                {callbackPreview.due_at ? ` (${fmtDateTime(callbackPreview.due_at)})` : ""}
              </dd>
              <dt>Reminder</dt><dd>{callbackPreview.title}</dd>
              {callbackPreview.details && <><dt>Details</dt><dd>{callbackPreview.details}</dd></>}
              {callbackPreview.source_quote && <><dt>From call</dt><dd className="muted">“{callbackPreview.source_quote}”</dd></>}
            </dl>
          </div>
          <div className="foot">
            <button className="btn btn-glass sm" onClick={() => setCallbackPreview(null)}>Close</button>
            <button
              className="btn btn-primary sm"
              disabled={updating}
              onClick={async () => {
                const item = callbackPreview;
                setCallbackPreview(null);
                await setItemStatus(item, "done");
              }}
            >
              <PhoneOutgoing size={15} /> Simulate callback & mark done
            </button>
          </div>
        </Modal>
      )}

      {/* Add Manual Action Modal */}
      {adding && (
        <AddActionModal
          agents={(data?.agents ?? []).map((a) => a.agent_name)}
          defaultAgent={agent ? (data?.agents.find((a) => a.agent_key === agent)?.agent_name || "") : ""}
          onClose={() => setAdding(false)}
          onCreated={() => { setAdding(false); reload(); }}
        />
      )}
    </>
  );
}

function AddActionModal({
  agents,
  defaultAgent,
  onClose,
  onCreated,
}: {
  agents: string[];
  defaultAgent: string;
  onClose: () => void;
  onCreated: () => void;
}) {
  const [agentName, setAgentName] = useState(defaultAgent || agents[0] || "");
  const [kind, setKind] = useState<ActionKind>("callback");
  const [clientName, setClientName] = useState("");
  const [clientPhone, setClientPhone] = useState("");
  const [title, setTitle] = useState("");
  const [dueLabel, setDueLabel] = useState("In 20 minutes");
  const [details, setDetails] = useState("");
  const { busy, run } = useAction();

  const submit = async () => {
    if (!title.trim() || !agentName.trim()) return;
    const ok = await run(
      () => api("/api/actions", {
        body: {
          agent_name: agentName.trim(),
          kind,
          client_name: clientName.trim() || undefined,
          client_phone: clientPhone.trim() || "Unknown",
          title: title.trim(),
          due_label: dueLabel.trim() || undefined,
          details: details.trim() || undefined,
        },
      }),
      "Action added",
    );
    if (ok) onCreated();
  };

  return (
    <Modal title="Add follow-up action" onClose={onClose}>
      <div className="stack">
        <div className="grid g2">
          <div className="field">
            <label>Sales agent</label>
            <input className="input" list="agent-list-suggest" value={agentName} onChange={(e) => setAgentName(e.target.value)} placeholder="e.g. Amit Kumar" />
            <datalist id="agent-list-suggest">
              {agents.map((a) => <option key={a} value={a} />)}
            </datalist>
          </div>
          <div className="field">
            <label>Action type</label>
            <select className="input" value={kind} onChange={(e) => setKind(e.target.value as ActionKind)}>
              {ACTION_KINDS.map((k) => <option key={k.id} value={k.id}>{k.label}</option>)}
            </select>
          </div>
        </div>
        <div className="grid g2">
          <div className="field">
            <label>Client name</label>
            <input className="input" value={clientName} onChange={(e) => setClientName(e.target.value)} placeholder="Optional" />
          </div>
          <div className="field">
            <label>Client phone</label>
            <input className="input" value={clientPhone} onChange={(e) => setClientPhone(e.target.value)} placeholder="+91 98..." />
          </div>
        </div>
        <div className="field">
          <label>Action</label>
          <input className="input" value={title} onChange={(e) => setTitle(e.target.value)} placeholder="e.g. Call back in 20 min to confirm brochure" />
        </div>
        <div className="field">
          <label>Schedule</label>
          <input className="input" value={dueLabel} onChange={(e) => setDueLabel(e.target.value)} placeholder="e.g. In 20 minutes, Today 5 pm, Sun 10 am" />
        </div>
        <div className="field">
          <label>Details</label>
          <textarea className="input" value={details} onChange={(e) => setDetails(e.target.value)} placeholder="Project, plot size, channel (WhatsApp/SMS)…" />
        </div>
      </div>
      <div className="foot">
        <button className="btn btn-glass sm" onClick={onClose}>Cancel</button>
        <button className="btn btn-primary sm" disabled={busy || !title.trim() || !agentName.trim()} onClick={submit}>
          {busy ? "Saving…" : "Save action"}
        </button>
      </div>
    </Modal>
  );
}
