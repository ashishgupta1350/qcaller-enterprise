import { useMemo, useState } from "react";
import {
  BellRing,
  CalendarCheck,
  CheckCircle2,
  Circle,
  Clock,
  ExternalLink,
  FileText,
  Image,
  IndianRupee,
  MapPin,
  MessageSquareText,
  Paperclip,
  PhoneOutgoing,
  Plus,
  RefreshCw,
  Search,
  Send,
  Sparkles,
  UserCheck,
  X,
} from "lucide-react";
import { ACTION_KINDS, type ActionKind } from "../../../shared/domain";
import { api, fmtDateTime, fmtDuration, type ActionsResponse, type CallActionItem } from "../api";
import { Empty, Loading, Modal, useAction, useApp, useLoad } from "../ui";

/** Crisp WhatsApp glyph matching Lucide icon sizing. */
function WhatsAppIcon({ size = 15 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" style={{ flex: "none" }}>
      <path d="M20.52 3.48A11.86 11.86 0 0 0 12.06 0C5.49 0 .14 5.35.14 11.92c0 2.1.55 4.15 1.59 5.96L0 24l6.29-1.65a11.86 11.86 0 0 0 5.77 1.47h.01c6.57 0 11.92-5.35 11.92-11.92 0-3.18-1.24-6.17-3.47-8.42ZM12.07 21.8h-.01a9.87 9.87 0 0 1-5.03-1.38l-.36-.21-3.73.98 1-3.64-.24-.37a9.86 9.86 0 0 1-1.52-5.26c0-5.46 4.44-9.9 9.9-9.9 2.64 0 5.12 1.03 6.99 2.9a9.84 9.84 0 0 1 2.9 7c0 5.46-4.44 9.88-9.9 9.88Zm5.43-7.4c-.3-.15-1.76-.87-2.03-.97-.27-.1-.47-.15-.67.15-.2.3-.77.97-.94 1.17-.17.2-.35.22-.65.07-.3-.15-1.25-.46-2.39-1.47-.88-.79-1.48-1.76-1.65-2.06-.17-.3-.02-.46.13-.61.13-.13.3-.35.45-.52.15-.17.2-.3.3-.5.1-.2.05-.37-.02-.52-.07-.15-.67-1.62-.92-2.22-.24-.58-.49-.5-.67-.51h-.57c-.2 0-.52.07-.8.37-.27.3-1.04 1.02-1.04 2.48 0 1.46 1.07 2.88 1.22 3.08.15.2 2.1 3.21 5.09 4.5.71.31 1.27.49 1.7.63.72.23 1.37.2 1.88.12.57-.09 1.76-.72 2.01-1.42.25-.7.25-1.29.17-1.42-.07-.12-.27-.2-.57-.35Z" />
    </svg>
  );
}

type DemoMode = "whatsapp" | "schedule_call" | "remind";

interface DemoPreviewState {
  item: CallActionItem;
  mode: DemoMode;
}

const KIND_META: Record<ActionKind, { label: string; tone: string; Icon: typeof PhoneOutgoing }> = {
  callback: { label: "Scheduled callback", tone: "tone-accent", Icon: PhoneOutgoing },
  send_brochure: { label: "Brochure", tone: "tone-info", Icon: FileText },
  send_location: { label: "Location / roadmap", tone: "tone-ai", Icon: MapPin },
  send_photos: { label: "Photos / media", tone: "tone-info", Icon: Image },
  send_pricing: { label: "Pricing / quote", tone: "tone-wait", Icon: IndianRupee },
  site_visit: { label: "Site visit", tone: "tone-ok", Icon: CalendarCheck },
  follow_up: { label: "Follow-up", tone: "tone-neutral", Icon: Clock },
  other: { label: "Task", tone: "tone-neutral", Icon: Clock },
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

const WHATSAPP_LABEL: Partial<Record<ActionKind, string>> = {
  send_brochure: "Send brochure",
  send_location: "Send location",
  send_photos: "Send photos",
  send_pricing: "Send pricing",
};

const WHATSAPP_ATTACHMENT: Partial<Record<ActionKind, string>> = {
  send_brochure: "OneGroup_Project_Brochure.pdf · Demo attachment",
  send_location: "Google Maps Location Pin & Route · Demo pin",
  send_photos: "Site_Photos_and_Layout_Pack.zip (6 images) · Demo media",
  send_pricing: "Payment_Plan_&_Rate_Sheet.pdf · Demo attachment",
};

function draftDemoMessage(item: CallActionItem, mode: DemoMode): string {
  const who = item.client_name ? `${item.client_name} ji` : "Sir/Ma'am";
  const detail = item.details || item.title;
  if (mode === "whatsapp") {
    if (item.kind === "send_brochure") {
      return `Namaste ${who}, as discussed with ${item.agent_name} from One Group, sharing the project brochure & details (${detail}). Please reply here if you'd like to plan a site visit.`;
    }
    if (item.kind === "send_location") {
      return `Namaste ${who}, sharing the exact Google Maps location pin & directions as discussed with ${item.agent_name} (${detail}).`;
    }
    if (item.kind === "send_photos") {
      return `Namaste ${who}, sharing the latest site photos & layout details as requested (${detail}).`;
    }
    if (item.kind === "send_pricing") {
      return `Namaste ${who}, sharing the price sheet & payment plan discussed with ${item.agent_name} (${detail}).`;
    }
  }
  if (mode === "remind") {
    const when = item.due_label ? ` (${item.due_label})` : "";
    if (item.kind === "site_visit") {
      return `Namaste ${who}, gentle reminder for your upcoming site visit${when} with ${item.agent_name} from One Group. Reply YES to confirm or let us know if you need the location pin.`;
    }
    return `Namaste ${who}, following up from One Group regarding our recent conversation: ${detail}${when}. Would you like a quick call or brochure on WhatsApp?`;
  }
  return `Auto-scheduled callback for ${item.agent_name} → ${item.client_name || "Customer"} (${item.client_phone || item.client_phone_masked}): ${item.title}`;
}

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
  const [demoPreview, setDemoPreview] = useState<DemoPreviewState | null>(null);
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

  const setItemStatus = async (item: CallActionItem, next: "pending" | "done" | "dismissed", customToast?: string) => {
    const res = await runUpdate(
      () => api(`/api/actions/${item.id}`, { method: "PUT", body: { status: next } }),
      customToast ?? (next === "done" ? `Completed: ${item.title}` : next === "dismissed" ? "Dismissed action" : "Reopened action"),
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
          <p className="subtitle">AI-extracted follow-up actions per agent — send brochures/locations on WhatsApp, schedule callbacks, and trigger reminders.</p>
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
                        const waLabel = WHATSAPP_LABEL[item.kind];
                        const isCallLike = item.kind === "callback" || /call ?back|call\b/i.test(item.title);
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
                              {!isDone && waLabel && (
                                <>
                                  <button
                                    className="btn btn-wa sm"
                                    onClick={() => setDemoPreview({ item, mode: "whatsapp" })}
                                    title="Demo: send directly on WhatsApp"
                                  >
                                    <WhatsAppIcon size={15} /> {waLabel} <span className="demo-tag">Demo</span>
                                  </button>
                                  <button
                                    className="btn btn-glass sm"
                                    onClick={() => setDemoPreview({ item, mode: "schedule_call" })}
                                    title="Demo: schedule follow-up call"
                                  >
                                    <PhoneOutgoing size={14} /> Call
                                  </button>
                                </>
                              )}

                              {!isDone && item.kind === "callback" && (
                                <>
                                  <button
                                    className="btn btn-primary sm"
                                    onClick={() => setDemoPreview({ item, mode: "schedule_call" })}
                                    title="Demo: trigger or schedule callback"
                                  >
                                    <PhoneOutgoing size={14} /> Schedule call <span className="demo-tag">Demo</span>
                                  </button>
                                  <button
                                    className="btn btn-glass sm"
                                    onClick={() => setDemoPreview({ item, mode: "remind" })}
                                    title="Demo: send reminder message"
                                  >
                                    <MessageSquareText size={14} /> Remind
                                  </button>
                                </>
                              )}

                              {!isDone && item.kind === "site_visit" && (
                                <>
                                  <button
                                    className="btn btn-ai sm"
                                    onClick={() => setDemoPreview({ item, mode: "remind" })}
                                    title="Demo: send site visit reminder via WhatsApp / SMS"
                                  >
                                    <BellRing size={14} /> Remind visit <span className="demo-tag dark">Demo</span>
                                  </button>
                                  <button
                                    className="btn btn-primary sm"
                                    onClick={() => setDemoPreview({ item, mode: "schedule_call" })}
                                    title="Demo: schedule confirmation call"
                                  >
                                    <PhoneOutgoing size={14} /> Schedule call
                                  </button>
                                </>
                              )}

                              {!isDone && !waLabel && item.kind !== "callback" && item.kind !== "site_visit" && (
                                <>
                                  {isCallLike ? (
                                    <>
                                      <button
                                        className="btn btn-primary sm"
                                        onClick={() => setDemoPreview({ item, mode: "schedule_call" })}
                                        title="Demo: schedule follow-up call"
                                      >
                                        <PhoneOutgoing size={14} /> Schedule call <span className="demo-tag">Demo</span>
                                      </button>
                                      <button
                                        className="btn btn-ai sm"
                                        onClick={() => setDemoPreview({ item, mode: "remind" })}
                                        title="Demo: send follow-up reminder message"
                                      >
                                        <MessageSquareText size={14} /> Remind
                                      </button>
                                    </>
                                  ) : (
                                    <>
                                      <button
                                        className="btn btn-ai sm"
                                        onClick={() => setDemoPreview({ item, mode: "remind" })}
                                        title="Demo: send follow-up reminder message"
                                      >
                                        <MessageSquareText size={14} /> Remind <span className="demo-tag dark">Demo</span>
                                      </button>
                                      <button
                                        className="btn btn-primary sm"
                                        onClick={() => setDemoPreview({ item, mode: "schedule_call" })}
                                        title="Demo: schedule callback"
                                      >
                                        <PhoneOutgoing size={14} /> Schedule call
                                      </button>
                                    </>
                                  )}
                                </>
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

      {/* Interactive Capability Demo Modal (WhatsApp send / Schedule call / Remind) */}
      {demoPreview && (
        <DemoActionModal
          preview={demoPreview}
          busy={updating}
          onClose={() => setDemoPreview(null)}
          onSimulate={async (customToast) => {
            const target = demoPreview.item;
            setDemoPreview(null);
            await setItemStatus(target, "done", customToast);
          }}
        />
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

function DemoActionModal({
  preview,
  busy,
  onClose,
  onSimulate,
}: {
  preview: DemoPreviewState;
  busy: boolean;
  onClose: () => void;
  onSimulate: (toastText: string) => Promise<void>;
}) {
  const { item, mode } = preview;
  const phone = item.client_phone || item.client_phone_masked;
  const [message, setMessage] = useState(() => draftDemoMessage(item, mode));
  const [channel, setChannel] = useState<"whatsapp" | "sms" | "app">(mode === "whatsapp" ? "whatsapp" : "whatsapp");

  const modalTitle =
    mode === "whatsapp"
      ? `${WHATSAPP_LABEL[item.kind] || "Send on WhatsApp"} (Demo)`
      : mode === "schedule_call"
        ? "Schedule callback (Demo)"
        : item.kind === "site_visit"
          ? "Send site visit reminder (Demo)"
          : "Send follow-up reminder (Demo)";

  const bannerText =
    mode === "whatsapp"
      ? "Capability preview — once WhatsApp Business API / QCaller mobile is linked, tapping this sends the pre-filled message and brochure/location attachment directly to the customer."
      : mode === "schedule_call"
        ? "Capability preview — once ported to each sales rep's dashboard & QCaller Android app, this schedules an exact-time callback alarm and triggers MCube click-to-call / QCaller dialer."
        : "Capability preview — sends a pre-drafted follow-up message to the buyer (WhatsApp / SMS) or pushes a timed reminder notification to the sales rep's QCaller app.";

  const attachment = mode === "whatsapp" ? WHATSAPP_ATTACHMENT[item.kind] : null;

  const confirmToast =
    mode === "whatsapp"
      ? `Demo: Sent via WhatsApp to ${phone} & marked done`
      : mode === "schedule_call"
        ? `Demo: Callback scheduled for ${item.agent_name} → ${phone}`
        : `Demo: ${channel === "whatsapp" ? "WhatsApp" : channel === "sms" ? "SMS" : "Rep app"} reminder sent for ${phone}`;

  return (
    <Modal title={modalTitle} onClose={onClose}>
      <div className="stack" style={{ gap: 12 }}>
        <div className={`note ${mode === "whatsapp" ? "tone-ok" : "tone-info"}`}>
          <b>Demo mode</b> — {bannerText}
        </div>

        <dl className="kvlist">
          <dt>Sales agent</dt><dd><b>{item.agent_name}</b></dd>
          <dt>Client</dt><dd>{item.client_name || "Customer"}</dd>
          <dt>Phone number</dt><dd><b>{phone}</b></dd>
          <dt>Schedule</dt>
          <dd>
            {item.due_label || "As scheduled"}
            {item.due_at ? ` (${fmtDateTime(item.due_at)})` : ""}
          </dd>
          <dt>Action</dt><dd>{item.title}</dd>
          {item.source_quote && <><dt>From call</dt><dd className="muted">“{item.source_quote}”</dd></>}
        </dl>

        {mode === "remind" && (
          <div className="field">
            <label>Delivery channel (demo)</label>
            <div className="row" style={{ gap: 6, flexWrap: "wrap" }}>
              <button type="button" className={`pill${channel === "whatsapp" ? " on" : ""}`} onClick={() => setChannel("whatsapp")}>
                WhatsApp buyer
              </button>
              <button type="button" className={`pill${channel === "sms" ? " on" : ""}`} onClick={() => setChannel("sms")}>
                SMS buyer
              </button>
              <button type="button" className={`pill${channel === "app" ? " on" : ""}`} onClick={() => setChannel("app")}>
                Push to {item.agent_name}’s QCaller app
              </button>
            </div>
          </div>
        )}

        {(mode === "whatsapp" || mode === "remind") && (
          <div className="field">
            <label>{mode === "whatsapp" ? "WhatsApp message preview" : "Reminder message preview"}</label>
            <textarea className="input" value={message} onChange={(e) => setMessage(e.target.value)} />
          </div>
        )}

        {attachment && (
          <div className="row demo-attachment">
            <Paperclip size={15} />
            <span className="small"><b>{attachment}</b></span>
          </div>
        )}
      </div>

      <div className="foot">
        <button className="btn btn-glass sm" onClick={onClose}>Close</button>
        {mode === "whatsapp" ? (
          <button className="btn btn-wa sm" disabled={busy} onClick={() => onSimulate(confirmToast)}>
            <WhatsAppIcon size={15} /> Simulate WhatsApp send & mark done
          </button>
        ) : mode === "schedule_call" ? (
          <button className="btn btn-primary sm" disabled={busy} onClick={() => onSimulate(confirmToast)}>
            <PhoneOutgoing size={15} /> Simulate scheduled call & mark done
          </button>
        ) : (
          <button className="btn btn-ai sm" disabled={busy} onClick={() => onSimulate(confirmToast)}>
            <Send size={15} /> Simulate reminder & mark done
          </button>
        )}
      </div>
    </Modal>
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
