// Agent Summary (owner/admin rep analytics + AI overview) and Next Steps (call action tracker).
import {
  isActionKind,
  istDay,
  maskPhone,
  normalizePhone,
  startOfIstDay,
  type ActionKind,
  type ActionStatus,
  type AgentAiOverview,
  type CallAnalysis,
} from "../../../shared/domain";
import {
  extractActionsFromStoredCall,
  normalizeAgentKey,
  parseActionDueMs,
  sanitizeClientName,
  saveCallActions,
} from "../ai/actions";
import { generateJson, MODELS } from "../ai/gemini";
import type { Line } from "../ai/pipeline";
import { isLeader } from "../auth";
import type { Env, User } from "../env";
import { HttpError, newId, parseJson, str } from "../http";
import { isMcubeAnswered } from "../mcube";

const DAY_MS = 86_400_000;
const IST_OFFSET_MS = 330 * 60_000;

export type SummaryPeriod = "day" | "week" | "month";

interface UnifiedCall {
  id: string;
  source: "mcube" | "qcaller";
  agentKey: string;
  agentName: string;
  empPhone: string | null;
  startedAt: number;
  direction: "in" | "out";
  answered: boolean;
  durationSec: number;
  status: string;
  groupName: string | null;
  disconnectedBy: string | null;
  leadId: string | null;
  leadName: string | null;
  phone: string | null;
  phoneRaw: string;
  summary: string | null;
  analysis: CallAnalysis | null;
  score: number | null;
}

interface ActionRow {
  id: string;
  company_id: string;
  call_source: "mcube" | "qcaller";
  call_id: string;
  lead_id: string | null;
  agent_name: string;
  agent_user_id: string | null;
  client_name: string | null;
  client_phone: string | null;
  client_phone_raw: string;
  kind: ActionKind;
  title: string;
  details: string | null;
  due_at: number | null;
  due_label: string | null;
  status: ActionStatus;
  source_quote: string | null;
  created_at: number;
  updated_at: number;
  lead_name?: string | null;
  lead_stage?: string | null;
  call_started_at?: number | null;
  call_direction?: string | null;
  call_duration_sec?: number | null;
}

const MATERIAL_KINDS = new Set<ActionKind>(["send_brochure", "send_location", "send_photos", "send_pricing"]);

export function formatAgentDisplayName(raw: string | null | undefined): string {
  const cleaned = String(raw || "").trim().replace(/\s+/g, " ");
  if (!cleaned) return "Unassigned";
  // Title-case all-lowercase or all-uppercase names (e.g. "manmohan jha" -> "Manmohan Jha")
  if (cleaned === cleaned.toLowerCase() || cleaned === cleaned.toUpperCase()) {
    return cleaned.replace(/\b\w/g, (c) => c.toUpperCase());
  }
  return cleaned;
}

function maskDisplayPhone(e164: string | null, raw: string): string {
  if (e164) return maskPhone(e164);
  const digits = raw.replace(/\D/g, "");
  if (digits.length <= 5) return "X".repeat(Math.max(3, raw.length));
  return digits.slice(0, 2) + "X".repeat(digits.length - 5) + digits.slice(-3);
}

function pct(num: number, den: number): number | null {
  if (!den) return null;
  return Math.round((num / den) * 100);
}

function median(values: number[]): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : Math.round((sorted[mid - 1]! + sorted[mid]!) / 2);
}

function formatHourRange(hour: number): string {
  const fmt = (h: number) => {
    const wrapped = ((h % 24) + 24) % 24;
    const suffix = wrapped >= 12 ? "pm" : "am";
    const h12 = wrapped % 12 || 12;
    return `${h12} ${suffix}`;
  };
  return `${fmt(hour)} – ${fmt(hour + 1)}`;
}

function fmtMinsShort(sec: number): string {
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return m >= 60 ? `${(sec / 3600).toFixed(1)}h` : `${m}m ${String(s).padStart(2, "0")}s`;
}

function windowBounds(now: number) {
  const dayStart = startOfIstDay(now);
  return {
    dayStart,
    weekStart: dayStart - 6 * DAY_MS,
    monthStart: dayStart - 29 * DAY_MS,
  };
}

async function loadUnifiedCalls30d(env: Env, companyId: string, now: number): Promise<UnifiedCall[]> {
  const { monthStart } = windowBounds(now);
  const [mcubeRows, qcallerRows] = await Promise.all([
    env.DB.prepare(
      `SELECT m.id, m.agent_name, m.emp_phone, m.started_at, m.direction, m.dialstatus,
              m.duration_sec, m.status, m.group_name, m.disconnected_by, m.lead_id,
              m.customer_phone, m.customer_phone_raw, m.summary, m.analysis, m.score,
              COALESCE(l.id, (SELECT l2.id FROM leads l2 WHERE l2.company_id = m.company_id AND l2.phone = m.customer_phone LIMIT 1)) AS matched_lead_id,
              COALESCE(l.name, (SELECT l2.name FROM leads l2 WHERE l2.company_id = m.company_id AND l2.phone = m.customer_phone LIMIT 1)) AS lead_name
       FROM mcube_calls m
       LEFT JOIN leads l ON l.id = m.lead_id
       WHERE m.company_id = ? AND m.started_at >= ?
       ORDER BY m.started_at DESC
       LIMIT 3000`,
    ).bind(companyId, monthStart).all<{
      id: string; agent_name: string | null; emp_phone: string | null; started_at: number;
      direction: "in" | "out"; dialstatus: string; duration_sec: number; status: string;
      group_name: string | null; disconnected_by: string | null; lead_id: string | null;
      customer_phone: string | null; customer_phone_raw: string; summary: string | null;
      analysis: string | null; score: number | null; matched_lead_id: string | null; lead_name: string | null;
    }>(),
    env.DB.prepare(
      `SELECT c.id, u.name AS rep_name, c.started_at, c.direction, c.answered, c.duration_sec,
              c.status, p.name AS project_name, c.lead_id, l.name AS lead_name, c.phone,
              c.summary, c.analysis, c.score
       FROM calls c
       JOIN users u ON u.id = c.user_id
       LEFT JOIN leads l ON l.id = c.lead_id
       LEFT JOIN projects p ON p.id = COALESCE(c.project_id, l.project_id)
       WHERE c.company_id = ? AND c.started_at >= ?
       ORDER BY c.started_at DESC
       LIMIT 3000`,
    ).bind(companyId, monthStart).all<{
      id: string; rep_name: string; started_at: number; direction: "in" | "out"; answered: number;
      duration_sec: number; status: string; project_name: string | null; lead_id: string | null;
      lead_name: string | null; phone: string; summary: string | null; analysis: string | null; score: number | null;
    }>(),
  ]);

  const unified: UnifiedCall[] = [];
  for (const r of mcubeRows.results) {
    const agentName = formatAgentDisplayName(r.agent_name);
    unified.push({
      id: r.id,
      source: "mcube",
      agentKey: normalizeAgentKey(r.agent_name),
      agentName,
      empPhone: r.emp_phone,
      startedAt: r.started_at,
      direction: r.direction === "out" ? "out" : "in",
      answered: isMcubeAnswered(r.dialstatus),
      durationSec: r.duration_sec || 0,
      status: r.status,
      groupName: r.group_name,
      disconnectedBy: r.disconnected_by,
      leadId: r.matched_lead_id || r.lead_id,
      leadName: r.lead_name,
      phone: r.customer_phone,
      phoneRaw: r.customer_phone_raw || r.customer_phone || "Unknown",
      summary: r.summary,
      analysis: parseJson<CallAnalysis | null>(r.analysis, null),
      score: r.score,
    });
  }
  for (const r of qcallerRows.results) {
    const agentName = formatAgentDisplayName(r.rep_name);
    unified.push({
      id: r.id,
      source: "qcaller",
      agentKey: normalizeAgentKey(r.rep_name),
      agentName,
      empPhone: null,
      startedAt: r.started_at,
      direction: r.direction === "out" ? "out" : "in",
      answered: !!r.answered,
      durationSec: r.duration_sec || 0,
      status: r.status,
      groupName: r.project_name || "QCaller app",
      disconnectedBy: null,
      leadId: r.lead_id,
      leadName: r.lead_name,
      phone: r.phone,
      phoneRaw: r.phone,
      summary: r.summary,
      analysis: parseJson<CallAnalysis | null>(r.analysis, null),
      score: r.score,
    });
  }
  unified.sort((a, b) => b.startedAt - a.startedAt);
  return unified;
}

function isVisitPositive(a: CallAnalysis | null): boolean {
  const b = a?.interest?.visit?.bucket;
  if (b === "requested" || b === "planned" || b === "agreed") return true;
  return a?.suggested_stage === "visit_booked" || a?.suggested_stage === "visit_done";
}

function periodLabel(period: SummaryPeriod): string {
  return period === "day" ? "today" : period === "week" ? "over the last 7 days" : "over the last 30 days";
}

function buildGeneralSummary(
  agentName: string,
  period: SummaryPeriod,
  props: {
    completed_calls: number;
    total_attempts: number;
    connect_rate: number | null;
    total_talk_sec: number;
    avg_talk_sec: number;
    analysed_calls: number;
    sales_calls: number;
    non_sales_calls: number;
    avg_potential: number | null;
    hot_prospects: number;
    visits_planned_or_agreed: number;
    duration_buckets: { short_under_30s: number; medium_30s_to_2m: number; deep_over_2m: number };
    actions_summary: { pending: number; overdue: number; callbacks: number; materials: number; done: number };
  },
): string {
  const span = periodLabel(period);
  if (props.total_attempts === 0) {
    return `${agentName} has no recorded calls ${span}.`;
  }
  const parts: string[] = [];
  if (props.completed_calls === 0) {
    parts.push(`${agentName} attempted ${props.total_attempts} ${props.total_attempts === 1 ? "call" : "calls"} ${span}, with 0 answered connections.`);
  } else {
    parts.push(
      `${agentName} completed ${props.completed_calls} of ${props.total_attempts} ${props.total_attempts === 1 ? "call" : "calls"} ${span}`
      + ` (${props.connect_rate ?? 0}% connect rate, ${Math.max(1, Math.round(props.total_talk_sec / 60))} min total talk time, avg ${fmtMinsShort(props.avg_talk_sec)}).`,
    );
  }
  if (props.analysed_calls > 0) {
    if (props.sales_calls === 0) {
      parts.push(`None of the ${props.analysed_calls} analysed calls were live buyer conversations (${props.non_sales_calls} voicemail, wrong number, short drop, or non-buyer calls).`);
    } else {
      const bits: string[] = [
        `${props.sales_calls} of ${props.analysed_calls} analysed calls were genuine buyer conversations`,
      ];
      if (props.avg_potential != null) bits.push(`averaging ${props.avg_potential}/10 buyer potential`);
      const highlights: string[] = [];
      if (props.hot_prospects > 0) highlights.push(`${props.hot_prospects} hot ${props.hot_prospects === 1 ? "prospect" : "prospects"} (7+/10)`);
      if (props.visits_planned_or_agreed > 0) highlights.push(`${props.visits_planned_or_agreed} site ${props.visits_planned_or_agreed === 1 ? "visit" : "visits"} lined up`);
      if (props.duration_buckets.deep_over_2m > 0) highlights.push(`${props.duration_buckets.deep_over_2m} deep 2m+ ${props.duration_buckets.deep_over_2m === 1 ? "call" : "calls"}`);
      parts.push(`${bits.join(", ")}${highlights.length ? ` with ${highlights.join(", ")}` : ""}.`);
    }
  }
  if (props.actions_summary.pending > 0) {
    const sub: string[] = [];
    if (props.actions_summary.callbacks > 0) sub.push(`${props.actions_summary.callbacks} ${props.actions_summary.callbacks === 1 ? "callback" : "callbacks"}`);
    if (props.actions_summary.materials > 0) sub.push(`${props.actions_summary.materials} material ${props.actions_summary.materials === 1 ? "send" : "sends"}`);
    if (props.actions_summary.overdue > 0) sub.push(`${props.actions_summary.overdue} overdue`);
    parts.push(`${props.actions_summary.pending} open follow-up ${props.actions_summary.pending === 1 ? "action is" : "actions are"} tracked${sub.length ? ` (${sub.join(", ")})` : ""}.`);
  }
  return parts.join(" ");
}

function buildHeuristicOverview(
  agentName: string,
  period: SummaryPeriod,
  selectedCalls: UnifiedCall[],
  props: ReturnType<typeof computeAgentProperties>,
  generalSummary: string,
): AgentAiOverview {
  const strengths: string[] = [];
  const gaps: string[] = [];
  const coaching: string[] = [];
  const themes = new Set<string>();
  const hotProspects: string[] = [];

  if (props.completed_calls > 0 && (props.connect_rate ?? 0) >= 35) {
    strengths.push(`Healthy ${props.connect_rate}% connect rate (${props.completed_calls}/${props.total_attempts} calls answered).`);
  }
  if (props.duration_buckets.deep_over_2m > 0) {
    strengths.push(`Held ${props.duration_buckets.deep_over_2m} in-depth conversations over 2 minutes (longest ${fmtMinsShort(props.longest_call_sec)}).`);
  }
  if (props.visits_planned_or_agreed > 0) {
    strengths.push(`Drove ${props.visits_planned_or_agreed} site visit ${props.visits_planned_or_agreed === 1 ? "commitment" : "commitments"} ${periodLabel(period)}.`);
  }
  if (props.hot_prospects > 0) {
    strengths.push(`Engaged ${props.hot_prospects} high-intent buyer ${props.hot_prospects === 1 ? "lead" : "leads"} rated 7+/10.`);
  }
  if (strengths.length === 0) {
    strengths.push(`Active dialing cadence with ${props.total_attempts} call attempts logged ${periodLabel(period)}.`);
  }

  if (props.non_sales_calls > props.sales_calls && props.analysed_calls >= 2) {
    gaps.push(`${props.non_sales_calls} of ${props.analysed_calls} analysed calls were non-sales (wrong numbers, voicemails, or non-buyer calls) — check lead list hygiene.`);
    coaching.push("Audit lead source / dialing list before calling so talk time focuses on verified property buyers.");
  }
  if (props.duration_buckets.short_under_30s > props.duration_buckets.deep_over_2m && props.completed_calls >= 3) {
    gaps.push(`${props.duration_buckets.short_under_30s} answered calls ended under 30 seconds — review opening hook and qualification script.`);
    coaching.push("Tighten the first 15-second intro to confirm project interest and keep prospects on the line.");
  }
  if (props.actions_summary.overdue > 0) {
    gaps.push(`${props.actions_summary.overdue} promised follow-up actions are currently overdue.`);
    coaching.push("Clear overdue brochure/location sends and callbacks before dialing fresh leads.");
  }
  if (props.sales_calls > 0 && props.visits_planned_or_agreed === 0) {
    gaps.push("Real buyer conversations did not yet convert into scheduled site visits.");
    coaching.push("End every qualified call by proposing two concrete site-visit slots (e.g., Saturday or Sunday morning).");
  }
  if (coaching.length === 0) {
    coaching.push("Confirm WhatsApp brochure & site location delivery right after each call and lock exact callback times.");
  }

  for (const c of selectedCalls) {
    if (!c.answered || !c.analysis || c.analysis.sales_call === false) continue;
    const pot = c.analysis.buyer_potential ?? 0;
    if (pot >= 7 && hotProspects.length < 4) {
      const who = c.leadName || c.phoneRaw;
      hotProspects.push(`${who} (${pot}/10): ${c.analysis.next_step || c.summary?.slice(0, 90) || "High-intent prospect"}`);
    }
    if (c.groupName) themes.add(c.groupName);
    if (c.analysis.needs?.configuration) themes.add(c.analysis.needs.configuration);
    if (c.analysis.needs?.budget) themes.add(`Budget: ${c.analysis.needs.budget}`);
    for (const kp of c.analysis.key_points || []) {
      const loc = kp.match(/\b(One City|Hamlet|Clermont|Bahadurgarh|Rohtak|Sector \d+[A-Z]?|Mohali|SCO|DDJAY)\b/i);
      if (loc) themes.add(loc[0]);
    }
  }

  const headline = props.sales_calls === 0 && props.analysed_calls > 0
    ? `${agentName} had ${props.completed_calls} connected calls ${periodLabel(period)}, mostly non-buyer/wrong-number contacts.`
    : props.visits_planned_or_agreed > 0
      ? `${agentName} generated strong pipeline momentum with ${props.visits_planned_or_agreed} site visits and ${props.hot_prospects} hot prospects ${periodLabel(period)}.`
      : `${agentName} completed ${props.completed_calls} calls (${props.connect_rate ?? 0}% connect) with ${props.sales_calls} buyer conversations ${periodLabel(period)}.`;

  return {
    headline,
    summary: generalSummary,
    strengths: strengths.slice(0, 4),
    gaps: gaps.slice(0, 4),
    coaching: coaching.slice(0, 3),
    themes: [...themes].slice(0, 6),
    hot_prospects: hotProspects,
    generated_by: "heuristic",
  };
}

function computeAgentProperties(
  periodCalls: UnifiedCall[],
  all30dCalls: UnifiedCall[],
  period: SummaryPeriod,
  now: number,
  actionsSummary: { pending: number; overdue: number; callbacks: number; materials: number; done: number },
) {
  const completed = periodCalls.filter((c) => c.answered);
  const durations = completed.map((c) => c.durationSec);
  const totalTalkSec = durations.reduce((a, b) => a + b, 0);
  const avgTalkSec = completed.length ? Math.round(totalTalkSec / completed.length) : 0;

  const analysed = completed.filter((c) => !!c.analysis);
  const salesCalls = analysed.filter((c) => c.analysis?.sales_call !== false);
  const nonSalesCalls = analysed.filter((c) => c.analysis?.sales_call === false);

  const potentials = salesCalls
    .map((c) => c.analysis?.buyer_potential)
    .filter((v): v is number => typeof v === "number" && v > 0);
  const avgPotential = potentials.length
    ? Math.round((potentials.reduce((a, b) => a + b, 0) / potentials.length) * 10) / 10
    : null;

  const scores = salesCalls.map((c) => c.score).filter((v): v is number => typeof v === "number");
  const avgScore = scores.length ? Math.round(scores.reduce((a, b) => a + b, 0) / scores.length) : null;

  const stageMap = new Map<string, number>();
  for (const c of salesCalls) {
    const st = c.analysis?.suggested_stage;
    if (st) stageMap.set(st, (stageMap.get(st) || 0) + 1);
  }
  const stages = [...stageMap.entries()]
    .map(([stage, count]) => ({ stage, count }))
    .sort((a, b) => b.count - a.count);

  const groupMap = new Map<string, { name: string; calls: number; completed: number; talk_sec: number }>();
  for (const c of periodCalls) {
    const name = c.groupName || "General";
    const entry = groupMap.get(name) || { name, calls: 0, completed: 0, talk_sec: 0 };
    entry.calls++;
    if (c.answered) {
      entry.completed++;
      entry.talk_sec += c.durationSec;
    }
    groupMap.set(name, entry);
  }
  const groups = [...groupMap.values()].sort((a, b) => b.completed - a.completed || b.calls - a.calls).slice(0, 6);

  // Peak calling hour & first/last call span in IST
  const hourCounts = new Map<number, number>();
  let firstCallAt: number | null = null;
  let lastCallAt: number | null = null;
  for (const c of periodCalls) {
    if (firstCallAt == null || c.startedAt < firstCallAt) firstCallAt = c.startedAt;
    if (lastCallAt == null || c.startedAt > lastCallAt) lastCallAt = c.startedAt;
    const istHour = new Date(c.startedAt + IST_OFFSET_MS).getUTCHours();
    hourCounts.set(istHour, (hourCounts.get(istHour) || 0) + 1);
  }
  let peakHour: number | null = null;
  let peakCount = 0;
  for (const [h, cnt] of hourCounts) {
    if (cnt > peakCount) {
      peakHour = h;
      peakCount = cnt;
    }
  }

  // Daily trend (last 7 days for day/week, last 14 days for month)
  const trendDays = period === "month" ? 14 : 7;
  const todayStart = startOfIstDay(now);
  const dailyTrend: { day: string; label: string; completed: number; attempts: number; talk_sec: number }[] = [];
  for (let i = trendDays - 1; i >= 0; i--) {
    const start = todayStart - i * DAY_MS;
    const end = start + DAY_MS;
    const dayStr = istDay(start);
    const label = new Date(start).toLocaleDateString("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short" });
    let comp = 0;
    let att = 0;
    let talk = 0;
    for (const c of all30dCalls) {
      if (c.startedAt >= start && c.startedAt < end) {
        att++;
        if (c.answered) {
          comp++;
          talk += c.durationSec;
        }
      }
    }
    dailyTrend.push({ day: dayStr, label, completed: comp, attempts: att, talk_sec: talk });
  }

  const disconnected = { customer: 0, executive: 0, other: 0 };
  for (const c of completed) {
    const d = (c.disconnectedBy || "").toLowerCase();
    if (d.includes("cust")) disconnected.customer++;
    else if (d.includes("exe") || d.includes("agent") || d.includes("rep")) disconnected.executive++;
    else disconnected.other++;
  }

  return {
    total_attempts: periodCalls.length,
    completed_calls: completed.length,
    missed_calls: periodCalls.length - completed.length,
    connect_rate: pct(completed.length, periodCalls.length),
    inbound_completed: completed.filter((c) => c.direction === "in").length,
    outbound_completed: completed.filter((c) => c.direction === "out").length,
    inbound_attempts: periodCalls.filter((c) => c.direction === "in").length,
    outbound_attempts: periodCalls.filter((c) => c.direction === "out").length,
    total_talk_sec: totalTalkSec,
    avg_talk_sec: avgTalkSec,
    longest_call_sec: durations.length ? Math.max(...durations) : 0,
    median_talk_sec: median(durations),
    duration_buckets: {
      short_under_30s: completed.filter((c) => c.durationSec < 30).length,
      medium_30s_to_2m: completed.filter((c) => c.durationSec >= 30 && c.durationSec < 120).length,
      deep_over_2m: completed.filter((c) => c.durationSec >= 120).length,
    },
    analysed_calls: analysed.length,
    sales_calls: salesCalls.length,
    non_sales_calls: nonSalesCalls.length,
    sales_yield_pct: pct(salesCalls.length, analysed.length),
    avg_potential: avgPotential,
    hot_prospects: salesCalls.filter((c) => (c.analysis?.buyer_potential ?? 0) >= 7).length,
    warm_prospects: salesCalls.filter((c) => {
      const p = c.analysis?.buyer_potential ?? 0;
      return p >= 5 && p < 7;
    }).length,
    low_prospects: salesCalls.filter((c) => (c.analysis?.buyer_potential ?? 0) > 0 && (c.analysis?.buyer_potential ?? 0) < 5).length,
    avg_score: avgScore,
    visits_planned_or_agreed: salesCalls.filter((c) => isVisitPositive(c.analysis)).length,
    buying_intent: salesCalls.filter((c) => c.analysis?.interest?.purchase?.bucket === "buying").length,
    evaluating_intent: salesCalls.filter((c) => c.analysis?.interest?.purchase?.bucket === "evaluating").length,
    declined_intent: salesCalls.filter((c) => c.analysis?.interest?.purchase?.bucket === "declined").length,
    disconnected_by: disconnected,
    active_span: {
      first_call_at: firstCallAt,
      last_call_at: lastCallAt,
      peak_hour_label: peakHour != null ? formatHourRange(peakHour) : null,
    },
    stages,
    groups,
    daily_trend: dailyTrend,
    actions_summary: actionsSummary,
  };
}

function parsePeriod(raw: string | null | undefined): SummaryPeriod {
  if (raw === "week" || raw === "month") return raw;
  return "day";
}

async function loadAgentActionCounts(env: Env, companyId: string, now: number) {
  const rows = await env.DB.prepare(
    "SELECT agent_name, kind, status, due_at, call_source, call_id FROM call_actions WHERE company_id = ?",
  ).bind(companyId).all<{
    agent_name: string; kind: ActionKind; status: ActionStatus; due_at: number | null;
    call_source: string; call_id: string;
  }>();

  const byAgent = new Map<string, { pending: number; overdue: number; callbacks: number; materials: number; done: number }>();
  const pendingByCall = new Map<string, number>();

  for (const r of rows.results) {
    const key = normalizeAgentKey(r.agent_name);
    const entry = byAgent.get(key) || { pending: 0, overdue: 0, callbacks: 0, materials: 0, done: 0 };
    if (r.status === "pending") {
      entry.pending++;
      if (r.due_at != null && r.due_at < now) entry.overdue++;
      if (r.kind === "callback") entry.callbacks++;
      if (MATERIAL_KINDS.has(r.kind)) entry.materials++;
      const callKey = `${r.call_source}:${r.call_id}`;
      pendingByCall.set(callKey, (pendingByCall.get(callKey) || 0) + 1);
    } else if (r.status === "done") {
      entry.done++;
    }
    byAgent.set(key, entry);
  }
  return { byAgent, pendingByCall };
}

/** GET /api/agents/summary?agent=&period=day|week|month */
export async function getAgentsSummary(env: Env, user: User, url: URL, now = Date.now()) {
  if (!isLeader(user)) throw new HttpError(403, "Only owners and managers can view the Agent Summary.");
  const period = parsePeriod(url.searchParams.get("period"));
  const requestedAgent = url.searchParams.get("agent")?.trim();
  const { dayStart, weekStart, monthStart } = windowBounds(now);
  const periodStart = period === "day" ? dayStart : period === "week" ? weekStart : monthStart;

  const [calls, { byAgent: actionCounts, pendingByCall }] = await Promise.all([
    loadUnifiedCalls30d(env, user.company_id, now),
    loadAgentActionCounts(env, user.company_id, now),
  ]);

  // Group calls per agentKey
  const grouped = new Map<string, {
    agentKey: string;
    agentName: string;
    empPhone: string | null;
    sources: Set<"mcube" | "qcaller">;
    calls: UnifiedCall[];
  }>();

  for (const c of calls) {
    const existing = grouped.get(c.agentKey);
    if (!existing) {
      grouped.set(c.agentKey, {
        agentKey: c.agentKey,
        agentName: c.agentName,
        empPhone: c.empPhone,
        sources: new Set([c.source]),
        calls: [c],
      });
    } else {
      existing.calls.push(c);
      existing.sources.add(c.source);
      if (!existing.empPhone && c.empPhone) existing.empPhone = c.empPhone;
    }
  }

  const agents = [...grouped.values()].map((g) => {
    const inDay = g.calls.filter((c) => c.startedAt >= dayStart);
    const inWeek = g.calls.filter((c) => c.startedAt >= weekStart);
    const inMonth = g.calls.filter((c) => c.startedAt >= monthStart);
    const inPeriod = period === "day" ? inDay : period === "week" ? inWeek : inMonth;

    const stat = (list: UnifiedCall[]) => {
      const comp = list.filter((c) => c.answered);
      const talk = comp.reduce((a, b) => a + b.durationSec, 0);
      return {
        completed: comp.length,
        attempts: list.length,
        connect: pct(comp.length, list.length),
        talk,
        avgTalk: comp.length ? Math.round(talk / comp.length) : 0,
      };
    };
    const d = stat(inDay);
    const w = stat(inWeek);
    const m = stat(inMonth);

    const periodAnswered = inPeriod.filter((c) => c.answered);
    const sales = periodAnswered.filter((c) => c.analysis && c.analysis.sales_call !== false);
    const potentials = sales.map((c) => c.analysis?.buyer_potential).filter((v): v is number => typeof v === "number" && v > 0);
    const acts = actionCounts.get(g.agentKey) || { pending: 0, overdue: 0, callbacks: 0, materials: 0, done: 0 };

    return {
      agent_key: g.agentKey,
      agent_name: g.agentName,
      emp_phone: g.empPhone,
      sources: [...g.sources],
      completed: { day: d.completed, week: w.completed, month: m.completed },
      attempts: { day: d.attempts, week: w.attempts, month: m.attempts },
      connect_rate: { day: d.connect, week: w.connect, month: m.connect },
      talk_sec: { day: d.talk, week: w.talk, month: m.talk },
      avg_talk_sec: { day: d.avgTalk, week: w.avgTalk, month: m.avgTalk },
      sales_calls: sales.length,
      hot_leads: sales.filter((c) => (c.analysis?.buyer_potential ?? 0) >= 7).length,
      visits: sales.filter((c) => isVisitPositive(c.analysis)).length,
      avg_potential: potentials.length ? Math.round((potentials.reduce((a, b) => a + b, 0) / potentials.length) * 10) / 10 : null,
      pending_actions: acts.pending,
      overdue_actions: acts.overdue,
      last_call_at: g.calls[0]?.startedAt ?? null,
    };
  }).sort((a, b) =>
    b.completed[period] - a.completed[period]
    || b.completed.month - a.completed.month
    || b.attempts[period] - a.attempts[period]
    || a.agent_name.localeCompare(b.agent_name),
  );

  // Team totals across daily/weekly/monthly
  const teamTotals = agents.reduce((acc, a) => ({
    completed: {
      day: acc.completed.day + a.completed.day,
      week: acc.completed.week + a.completed.week,
      month: acc.completed.month + a.completed.month,
    },
    attempts: {
      day: acc.attempts.day + a.attempts.day,
      week: acc.attempts.week + a.attempts.week,
      month: acc.attempts.month + a.attempts.month,
    },
    pending_actions: acc.pending_actions + a.pending_actions,
    hot_leads: acc.hot_leads + a.hot_leads,
    visits: acc.visits + a.visits,
  }), {
    completed: { day: 0, week: 0, month: 0 },
    attempts: { day: 0, week: 0, month: 0 },
    pending_actions: 0,
    hot_leads: 0,
    visits: 0,
  });

  const selectedKey = requestedAgent
    ? (grouped.has(normalizeAgentKey(requestedAgent)) ? normalizeAgentKey(requestedAgent) : agents[0]?.agent_key)
    : agents[0]?.agent_key;

  if (!selectedKey || !grouped.has(selectedKey)) {
    return { period, period_ref: istDay(now), team: teamTotals, agents, selected: null };
  }

  const chosenGroup = grouped.get(selectedKey)!;
  const chosenRoster = agents.find((a) => a.agent_key === selectedKey)!;
  const periodCalls = chosenGroup.calls.filter((c) => c.startedAt >= periodStart);
  const acts = actionCounts.get(selectedKey) || { pending: 0, overdue: 0, callbacks: 0, materials: 0, done: 0 };
  const properties = computeAgentProperties(periodCalls, chosenGroup.calls, period, now, acts);
  const generalSummary = buildGeneralSummary(chosenRoster.agent_name, period, properties);

  const periodRef = istDay(now);
  const cachedOverview = await env.DB.prepare(
    `SELECT overview, call_count, model, updated_at FROM agent_overviews
     WHERE company_id = ? AND agent_key = ? AND period = ? AND period_ref = ?`,
  ).bind(user.company_id, selectedKey, period, periodRef).first<{
    overview: string; call_count: number; model: string | null; updated_at: number;
  }>();

  const parsedOverview = cachedOverview ? parseJson<AgentAiOverview | null>(cachedOverview.overview, null) : null;

  const recentCalls = periodCalls
    .filter((c) => c.answered)
    .slice(0, 30)
    .map((c) => ({
      id: c.id,
      source: c.source,
      started_at: c.startedAt,
      direction: c.direction,
      duration_sec: c.durationSec,
      lead_id: c.leadId,
      client_name: c.leadName || null,
      phone: c.phone || c.phoneRaw,
      phone_masked: maskDisplayPhone(c.phone, c.phoneRaw),
      group_name: c.groupName,
      status: c.status,
      sales_call: c.analysis ? c.analysis.sales_call !== false : null,
      buyer_potential: c.analysis?.sales_call === false ? null : (c.analysis?.buyer_potential ?? null),
      suggested_stage: c.analysis?.sales_call === false ? null : (c.analysis?.suggested_stage ?? null),
      summary: c.summary,
      next_step: c.analysis?.next_step ?? null,
      pending_actions: pendingByCall.get(`${c.source}:${c.id}`) || 0,
    }));

  return {
    period,
    period_ref: periodRef,
    team: teamTotals,
    agents,
    selected: {
      agent_key: chosenRoster.agent_key,
      agent_name: chosenRoster.agent_name,
      emp_phone: chosenRoster.emp_phone,
      sources: chosenRoster.sources,
      completed: chosenRoster.completed,
      attempts: chosenRoster.attempts,
      connect_rate: chosenRoster.connect_rate,
      talk_sec: chosenRoster.talk_sec,
      avg_talk_sec: chosenRoster.avg_talk_sec,
      properties,
      general_summary: generalSummary,
      ai_overview: parsedOverview ? {
        overview: parsedOverview,
        call_count: cachedOverview!.call_count,
        model: cachedOverview!.model,
        updated_at: cachedOverview!.updated_at,
        stale: cachedOverview!.call_count !== properties.analysed_calls,
      } : null,
      recent_calls: recentCalls,
    },
  };
}

/** POST /api/agents/overview — generates and caches an executive AI overview for one sales rep. */
export async function generateAgentOverview(
  env: Env,
  user: User,
  input: Record<string, unknown>,
  now = Date.now(),
) {
  if (!isLeader(user)) throw new HttpError(403, "Only owners and managers can generate agent overviews.");
  const agentParam = str(input.agent, 120);
  if (!agentParam) throw new HttpError(400, "Choose an agent first.");
  const period = parsePeriod(str(input.period, 16));
  const agentKey = normalizeAgentKey(agentParam);

  const { dayStart, weekStart, monthStart } = windowBounds(now);
  const periodStart = period === "day" ? dayStart : period === "week" ? weekStart : monthStart;

  const [allCalls, { byAgent: actionCounts }] = await Promise.all([
    loadUnifiedCalls30d(env, user.company_id, now),
    loadAgentActionCounts(env, user.company_id, now),
  ]);

  const agentCalls30d = allCalls.filter((c) => c.agentKey === agentKey);
  if (!agentCalls30d.length) throw new HttpError(404, "No recent calls found for this agent.");
  const agentName = agentCalls30d[0]!.agentName;
  const periodCalls = agentCalls30d.filter((c) => c.startedAt >= periodStart);
  const acts = actionCounts.get(agentKey) || { pending: 0, overdue: 0, callbacks: 0, materials: 0, done: 0 };
  const props = computeAgentProperties(periodCalls, agentCalls30d, period, now, acts);
  const generalSummary = buildGeneralSummary(agentName, period, props);

  const analysedCalls = periodCalls.filter((c) => c.answered && c.analysis).slice(0, 40);
  let overview: AgentAiOverview;
  let modelUsed = "heuristic";
  let fallback = false;

  if (env.GEMINI_API_KEY && analysedCalls.length > 0) {
    try {
      const digest = analysedCalls.map((c, idx) => {
        const a = c.analysis!;
        const kp = a.key_points?.length ? ` Key points: ${a.key_points.join(" | ")}` : "";
        return `${idx + 1}. [${c.direction.toUpperCase()}, ${fmtMinsShort(c.durationSec)}, ${a.sales_call === false ? "NON-SALES" : `sales, potential ${a.buyer_potential}/10`}${a.suggested_stage ? `, stage ${a.suggested_stage}` : ""}] ${c.leadName || c.phoneRaw}: ${c.summary || ""}${kp}${a.next_step ? ` Next step: ${a.next_step}` : ""}`;
      }).join("\n").slice(0, 28_000);

      const prompt = [
        `Prepare an owner-level sales performance overview for sales rep "${agentName}" ${periodLabel(period)} (IST date ${istDay(now)}).`,
        `KPIs: ${JSON.stringify({
          completed_calls: props.completed_calls,
          total_attempts: props.total_attempts,
          connect_rate_pct: props.connect_rate,
          total_talk_min: Math.round(props.total_talk_sec / 60),
          avg_talk_sec: props.avg_talk_sec,
          duration_buckets: props.duration_buckets,
          sales_calls: props.sales_calls,
          non_sales_calls: props.non_sales_calls,
          avg_potential: props.avg_potential,
          hot_prospects: props.hot_prospects,
          visits_planned_or_agreed: props.visits_planned_or_agreed,
          pending_actions: props.actions_summary.pending,
          overdue_actions: props.actions_summary.overdue,
        })}`,
        `ANALYSED CALLS (${analysedCalls.length}):\n${digest}`,
        `Return one JSON object with these keys:
- headline: one punchy executive sentence summarizing how ${agentName}'s calls are going
- summary: 2-3 clear sentences evaluating conversion momentum, pitch quality, buyer engagement, and any operational pattern the owner should know
- strengths: 2-4 specific bullet points citing real calls, buyers, prices/projects or behaviors that went well
- gaps: 1-4 specific risks, weak spots, or missed opportunities (e.g. non-sales dial waste, short hang-ups, weak follow-up locks, objections left unanswered)
- coaching: 2-3 concrete, practical coaching tips the owner can discuss with ${agentName} in a 5-minute 1-on-1
- themes: 3-6 short recurring buyer topics, projects, sizes or objections heard on ${agentName}'s calls (e.g. "100-200 gaj plots", "Rohtak Sec 27A", "Weekend site visits")
- hot_prospects: up to 4 short lines highlighting the strongest buyer leads/phones worth owner attention (omit or [] if none)`,
      ].join("\n\n");

      const system = `You are a sharp sales director coaching the owner of an Indian real-estate developer.
Be concrete, honest, and grounded strictly in the call data provided. Cite actual client names/numbers, projects, rates, and call patterns. Never invent numbers.`;

      const ai = await generateJson<AgentAiOverview>(
        env,
        env.ANALYSIS_MODEL ? [env.ANALYSIS_MODEL] : MODELS.analysis,
        system,
        prompt,
        90_000,
      );
      overview = {
        headline: str(ai.headline, 300) || generalSummary,
        summary: str(ai.summary, 1200) || generalSummary,
        strengths: Array.isArray(ai.strengths) ? ai.strengths.map((s) => str(s, 300)).filter((v): v is string => !!v).slice(0, 5) : [],
        gaps: Array.isArray(ai.gaps) ? ai.gaps.map((s) => str(s, 300)).filter((v): v is string => !!v).slice(0, 5) : [],
        coaching: Array.isArray(ai.coaching) ? ai.coaching.map((s) => str(s, 300)).filter((v): v is string => !!v).slice(0, 4) : [],
        themes: Array.isArray(ai.themes) ? ai.themes.map((s) => str(s, 80)).filter((v): v is string => !!v).slice(0, 8) : [],
        hot_prospects: Array.isArray(ai.hot_prospects) ? ai.hot_prospects.map((s) => str(s, 220)).filter((v): v is string => !!v).slice(0, 4) : [],
        generated_by: "ai",
      };
      modelUsed = env.ANALYSIS_MODEL || "gemini";
    } catch (error) {
      console.warn("agent overview AI fallback", agentName, (error as Error).message);
      overview = buildHeuristicOverview(agentName, period, periodCalls, props, generalSummary);
      fallback = true;
    }
  } else {
    overview = buildHeuristicOverview(agentName, period, periodCalls, props, generalSummary);
    fallback = analysedCalls.length > 0;
  }

  const periodRef = istDay(now);
  await env.DB.prepare(
    `INSERT INTO agent_overviews (id, company_id, agent_key, agent_name, period, period_ref, call_count, overview, model, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(company_id, agent_key, period, period_ref) DO UPDATE SET
       agent_name = excluded.agent_name,
       call_count = excluded.call_count,
       overview = excluded.overview,
       model = excluded.model,
       updated_at = excluded.updated_at`,
  ).bind(
    newId("ao"),
    user.company_id,
    agentKey,
    agentName,
    period,
    periodRef,
    props.analysed_calls,
    JSON.stringify(overview),
    modelUsed,
    now,
    now,
  ).run();

  return {
    overview,
    call_count: props.analysed_calls,
    model: modelUsed,
    updated_at: now,
    stale: false,
    fallback,
  };
}

// ---------- Next Steps / Action Tracker ----------

function actionView(row: ActionRow, viewer: User) {
  const leader = isLeader(viewer);
  return {
    id: row.id,
    call_source: row.call_source,
    call_id: row.call_id,
    lead_id: row.lead_id,
    lead_name: row.lead_name ?? null,
    lead_stage: row.lead_stage ?? null,
    agent_name: formatAgentDisplayName(row.agent_name),
    agent_key: normalizeAgentKey(row.agent_name),
    agent_user_id: row.agent_user_id,
    client_name: sanitizeClientName(row.client_name) || sanitizeClientName(row.lead_name) || null,
    client_phone: leader ? (row.client_phone || row.client_phone_raw) : null,
    client_phone_masked: maskDisplayPhone(row.client_phone, row.client_phone_raw),
    kind: row.kind,
    title: row.title,
    details: row.details,
    due_at: row.due_at,
    due_label: row.due_label,
    status: row.status,
    source_quote: row.source_quote,
    call_started_at: row.call_started_at ?? null,
    call_direction: row.call_direction ?? null,
    call_duration_sec: row.call_duration_sec ?? null,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

/** GET /api/actions?agent=&status=pending|done|dismissed|all&kind=&q= */
export async function listActions(env: Env, user: User, url: URL, now = Date.now()) {
  if (!isLeader(user)) throw new HttpError(403, "Only owners and managers can view the admin action tracker.");
  const companyId = user.company_id;
  const statusParam = url.searchParams.get("status") || "pending";
  const agentParam = url.searchParams.get("agent")?.trim();
  const kindParam = url.searchParams.get("kind")?.trim();
  const q = url.searchParams.get("q")?.trim().toLowerCase();

  const rows = await env.DB.prepare(
    `SELECT a.*,
            l.name AS lead_name,
            l.stage AS lead_stage,
            COALESCE(m.started_at, c.started_at) AS call_started_at,
            COALESCE(m.direction, c.direction) AS call_direction,
            COALESCE(m.duration_sec, c.duration_sec) AS call_duration_sec
     FROM call_actions a
     LEFT JOIN leads l ON l.id = a.lead_id
     LEFT JOIN mcube_calls m ON a.call_source = 'mcube' AND m.id = a.call_id
     LEFT JOIN calls c ON a.call_source = 'qcaller' AND c.id = a.call_id
     WHERE a.company_id = ?
     ORDER BY
       CASE WHEN a.status = 'pending' THEN 0 WHEN a.status = 'done' THEN 1 ELSE 2 END,
       CASE WHEN a.due_at IS NULL THEN 1 ELSE 0 END,
       a.due_at ASC,
       a.created_at DESC
     LIMIT 500`,
  ).bind(companyId).all<ActionRow>();

  const endToday = startOfIstDay(now) + DAY_MS - 1;
  const counts = { pending: 0, done: 0, dismissed: 0, overdue: 0, due_today: 0, callbacks: 0, materials: 0, site_visits: 0 };
  const agentMap = new Map<string, { agent_key: string; agent_name: string; pending: number; callbacks: number; overdue: number }>();

  for (const r of rows.results) {
    const key = normalizeAgentKey(r.agent_name);
    const display = formatAgentDisplayName(r.agent_name);
    const ag = agentMap.get(key) || { agent_key: key, agent_name: display, pending: 0, callbacks: 0, overdue: 0 };
    if (r.status === "pending") {
      counts.pending++;
      ag.pending++;
      if (r.due_at != null && r.due_at < now) {
        counts.overdue++;
        ag.overdue++;
      }
      if (r.due_at != null && r.due_at <= endToday) counts.due_today++;
      if (r.kind === "callback") {
        counts.callbacks++;
        ag.callbacks++;
      }
      if (MATERIAL_KINDS.has(r.kind)) counts.materials++;
      if (r.kind === "site_visit") counts.site_visits++;
    } else if (r.status === "done") {
      counts.done++;
    } else {
      counts.dismissed++;
    }
    agentMap.set(key, ag);
  }

  let filtered = rows.results;
  if (statusParam !== "all" && ["pending", "done", "dismissed"].includes(statusParam)) {
    filtered = filtered.filter((r) => r.status === statusParam);
  }
  if (agentParam) {
    const want = normalizeAgentKey(agentParam);
    filtered = filtered.filter((r) => normalizeAgentKey(r.agent_name) === want);
  }
  if (kindParam && isActionKind(kindParam)) {
    filtered = filtered.filter((r) => r.kind === kindParam);
  } else if (kindParam === "materials") {
    filtered = filtered.filter((r) => MATERIAL_KINDS.has(r.kind));
  }
  if (q) {
    filtered = filtered.filter((r) =>
      (r.title || "").toLowerCase().includes(q)
      || (r.details || "").toLowerCase().includes(q)
      || (r.agent_name || "").toLowerCase().includes(q)
      || (r.client_name || "").toLowerCase().includes(q)
      || (r.lead_name || "").toLowerCase().includes(q)
      || (r.client_phone_raw || "").toLowerCase().includes(q)
      || (r.client_phone || "").toLowerCase().includes(q)
      || (r.source_quote || "").toLowerCase().includes(q),
    );
  }

  // Count how many analysed MCube/QCaller sales calls haven't been scanned for actions yet
  const [unscannedMcube, unscannedQcaller] = await Promise.all([
    env.DB.prepare(
      `SELECT COUNT(*) AS n FROM mcube_calls m
       WHERE m.company_id = ? AND m.status = 'done'
         AND COALESCE(json_extract(m.analysis, '$.sales_call'), 1) != 0
         AND json_extract(m.analysis, '$.actions') IS NULL
         AND NOT EXISTS (SELECT 1 FROM call_actions a WHERE a.company_id = m.company_id AND a.call_source = 'mcube' AND a.call_id = m.id)`,
    ).bind(companyId).first<{ n: number }>(),
    env.DB.prepare(
      `SELECT COUNT(*) AS n FROM calls c
       WHERE c.company_id = ? AND c.status = 'ready'
         AND COALESCE(json_extract(c.analysis, '$.sales_call'), 1) != 0
         AND json_extract(c.analysis, '$.actions') IS NULL
         AND NOT EXISTS (SELECT 1 FROM call_actions a WHERE a.company_id = c.company_id AND a.call_source = 'qcaller' AND a.call_id = c.id)`,
    ).bind(companyId).first<{ n: number }>(),
  ]);

  return {
    items: filtered.map((r) => actionView(r, user)),
    counts,
    agents: [...agentMap.values()].sort((a, b) => b.pending - a.pending || a.agent_name.localeCompare(b.agent_name)),
    unscanned_calls: (unscannedMcube?.n || 0) + (unscannedQcaller?.n || 0),
  };
}

/** PUT /api/actions/:id — mark done/pending/dismissed or update schedule/title. */
export async function updateAction(env: Env, user: User, id: string, input: Record<string, unknown>) {
  if (!isLeader(user)) throw new HttpError(403, "Only owners and managers can update actions.");
  const existing = await env.DB.prepare("SELECT * FROM call_actions WHERE id = ? AND company_id = ?")
    .bind(id, user.company_id).first<ActionRow>();
  if (!existing) throw new HttpError(404, "Action not found.");

  const sets: string[] = [];
  const args: unknown[] = [];

  if (input.status !== undefined) {
    const status = str(input.status, 20) || "";
    if (!["pending", "done", "dismissed"].includes(status)) throw new HttpError(400, "Invalid status.");
    sets.push("status = ?");
    args.push(status);
  }
  if (input.title !== undefined) {
    const title = str(input.title, 140);
    if (!title) throw new HttpError(400, "Title cannot be empty.");
    sets.push("title = ?");
    args.push(title);
  }
  if (input.details !== undefined) {
    sets.push("details = ?");
    args.push(str(input.details, 400) || null);
  }
  if (input.due_at !== undefined) {
    const dueAt = input.due_at === null ? null : Number(input.due_at);
    if (dueAt !== null && !Number.isFinite(dueAt)) throw new HttpError(400, "Invalid due time.");
    sets.push("due_at = ?");
    args.push(dueAt);
  }
  if (input.due_label !== undefined) {
    sets.push("due_label = ?");
    args.push(str(input.due_label, 80) || null);
  }

  if (sets.length) {
    sets.push("updated_at = ?");
    args.push(Date.now(), id, user.company_id);
    await env.DB.prepare(`UPDATE call_actions SET ${sets.join(", ")} WHERE id = ? AND company_id = ?`).bind(...args).run();
  }

  const updated = await env.DB.prepare(
    `SELECT a.*, l.name AS lead_name, l.stage AS lead_stage,
            COALESCE(m.started_at, c.started_at) AS call_started_at,
            COALESCE(m.direction, c.direction) AS call_direction,
            COALESCE(m.duration_sec, c.duration_sec) AS call_duration_sec
     FROM call_actions a
     LEFT JOIN leads l ON l.id = a.lead_id
     LEFT JOIN mcube_calls m ON a.call_source = 'mcube' AND m.id = a.call_id
     LEFT JOIN calls c ON a.call_source = 'qcaller' AND c.id = a.call_id
     WHERE a.id = ? AND a.company_id = ?`,
  ).bind(id, user.company_id).first<ActionRow>();

  return actionView(updated!, user);
}

/** POST /api/actions — manually create a follow-up action for an agent. */
export async function createManualAction(env: Env, user: User, input: Record<string, unknown>) {
  if (!isLeader(user)) throw new HttpError(403, "Only owners and managers can create actions.");
  const agentName = formatAgentDisplayName(str(input.agent_name, 120));
  const title = str(input.title, 140);
  if (!title) throw new HttpError(400, "Enter an action title.");
  const rawKind = str(input.kind, 40) || "follow_up";
  const kind: ActionKind = isActionKind(rawKind) ? rawKind : "follow_up";
  const phoneRaw = str(input.client_phone, 64) || "Unknown";
  const phoneNorm = normalizePhone(phoneRaw);
  const now = Date.now();
  const dueLabel = str(input.due_label, 80) || undefined;
  const dueAt = typeof input.due_at === "number" && Number.isFinite(input.due_at)
    ? input.due_at
    : parseActionDueMs(str(input.due_at, 64) || undefined, dueLabel, now);

  const id = newId("act");
  await env.DB.prepare(
    `INSERT INTO call_actions (
       id, company_id, call_source, call_id, lead_id, agent_name, agent_user_id,
       client_name, client_phone, client_phone_raw, kind, title, details,
       due_at, due_label, status, source_quote, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, ?, ?)`,
  ).bind(
    id,
    user.company_id,
    str(input.call_source, 16) === "qcaller" ? "qcaller" : "mcube",
    str(input.call_id, 64) || `manual_${id}`,
    str(input.lead_id, 64) || null,
    agentName,
    str(input.client_name, 80) || null,
    phoneNorm,
    phoneRaw,
    kind,
    title,
    str(input.details, 400) || null,
    dueAt,
    dueLabel || null,
    now,
    now,
  ).run();

  const row = await env.DB.prepare("SELECT * FROM call_actions WHERE id = ?").bind(id).first<ActionRow>();
  return actionView(row!, user);
}

/** POST /api/actions/backfill — scans already-analysed sales calls and populates discrete call_actions. */
export async function backfillActions(env: Env, user: User, input: Record<string, unknown> = {}) {
  if (!isLeader(user)) throw new HttpError(403, "Only owners and managers can backfill actions.");
  const companyId = user.company_id;
  const force = !!input.force;
  const limit = Math.max(1, Math.min(40, Number(input.limit) || 25));

  const mcubeQuery = force
    ? `SELECT m.id, m.lead_id, m.agent_name, m.customer_phone, m.customer_phone_raw,
              m.started_at, m.direction, m.duration_sec, m.summary, m.analysis, m.transcript,
              l.name AS lead_name
       FROM mcube_calls m LEFT JOIN leads l ON l.id = m.lead_id
       WHERE m.company_id = ? AND m.status = 'done'
         AND COALESCE(json_extract(m.analysis, '$.sales_call'), 1) != 0
       ORDER BY m.started_at DESC LIMIT ?`
    : `SELECT m.id, m.lead_id, m.agent_name, m.customer_phone, m.customer_phone_raw,
              m.started_at, m.direction, m.duration_sec, m.summary, m.analysis, m.transcript,
              l.name AS lead_name
       FROM mcube_calls m LEFT JOIN leads l ON l.id = m.lead_id
       WHERE m.company_id = ? AND m.status = 'done'
         AND COALESCE(json_extract(m.analysis, '$.sales_call'), 1) != 0
         AND json_extract(m.analysis, '$.actions') IS NULL
         AND NOT EXISTS (SELECT 1 FROM call_actions a WHERE a.company_id = m.company_id AND a.call_source = 'mcube' AND a.call_id = m.id)
       ORDER BY m.started_at DESC LIMIT ?`;

  const mcubeRows = await env.DB.prepare(mcubeQuery).bind(companyId, limit).all<{
    id: string; lead_id: string | null; agent_name: string | null; customer_phone: string | null;
    customer_phone_raw: string; started_at: number; direction: "in" | "out"; duration_sec: number;
    summary: string | null; analysis: string | null; transcript: string | null; lead_name: string | null;
  }>();

  const remaining = Math.max(0, limit - mcubeRows.results.length);
  const qcallerRows = remaining > 0
    ? await env.DB.prepare(
      force
        ? `SELECT c.id, c.lead_id, c.user_id, u.name AS rep_name, c.phone, c.started_at, c.direction,
                  c.duration_sec, c.summary, c.analysis, c.transcript, l.name AS lead_name
           FROM calls c JOIN users u ON u.id = c.user_id LEFT JOIN leads l ON l.id = c.lead_id
           WHERE c.company_id = ? AND c.status = 'ready'
             AND COALESCE(json_extract(c.analysis, '$.sales_call'), 1) != 0
           ORDER BY c.started_at DESC LIMIT ?`
        : `SELECT c.id, c.lead_id, c.user_id, u.name AS rep_name, c.phone, c.started_at, c.direction,
                  c.duration_sec, c.summary, c.analysis, c.transcript, l.name AS lead_name
           FROM calls c JOIN users u ON u.id = c.user_id LEFT JOIN leads l ON l.id = c.lead_id
           WHERE c.company_id = ? AND c.status = 'ready'
             AND COALESCE(json_extract(c.analysis, '$.sales_call'), 1) != 0
             AND json_extract(c.analysis, '$.actions') IS NULL
             AND NOT EXISTS (SELECT 1 FROM call_actions a WHERE a.company_id = c.company_id AND a.call_source = 'qcaller' AND a.call_id = c.id)
           ORDER BY c.started_at DESC LIMIT ?`,
    ).bind(companyId, remaining).all<{
      id: string; lead_id: string | null; user_id: string; rep_name: string; phone: string;
      started_at: number; direction: "in" | "out"; duration_sec: number;
      summary: string | null; analysis: string | null; transcript: string | null; lead_name: string | null;
    }>()
    : { results: [] };

  type Task = {
    source: "mcube" | "qcaller";
    id: string;
    leadId: string | null;
    agentName: string;
    agentUserId: string | null;
    leadName: string | null;
    phone: string | null;
    phoneRaw: string;
    startedAt: number;
    direction: "in" | "out";
    durationSec: number;
    summary: string | null;
    analysis: CallAnalysis | null;
    transcript: Line[];
  };

  const tasks: Task[] = [
    ...mcubeRows.results.map((r): Task => ({
      source: "mcube",
      id: r.id,
      leadId: r.lead_id,
      agentName: formatAgentDisplayName(r.agent_name),
      agentUserId: null,
      leadName: r.lead_name,
      phone: r.customer_phone,
      phoneRaw: r.customer_phone_raw,
      startedAt: r.started_at,
      direction: r.direction === "out" ? "out" : "in",
      durationSec: r.duration_sec || 0,
      summary: r.summary,
      analysis: parseJson<CallAnalysis | null>(r.analysis, null),
      transcript: parseJson<Line[]>(r.transcript, []),
    })),
    ...qcallerRows.results.map((r): Task => ({
      source: "qcaller",
      id: r.id,
      leadId: r.lead_id,
      agentName: formatAgentDisplayName(r.rep_name),
      agentUserId: r.user_id,
      leadName: r.lead_name,
      phone: r.phone,
      phoneRaw: r.phone,
      startedAt: r.started_at,
      direction: r.direction === "out" ? "out" : "in",
      durationSec: r.duration_sec || 0,
      summary: r.summary,
      analysis: parseJson<CallAnalysis | null>(r.analysis, null),
      transcript: parseJson<Line[]>(r.transcript, []),
    })),
  ];

  let scanned = 0;
  let created = 0;
  let aiCalls = 0;
  let fallbackCalls = 0;

  // Process in small parallel batches of 4 so 15-25 calls finish well inside a single request.
  for (let i = 0; i < tasks.length; i += 4) {
    const batch = tasks.slice(i, i + 4);
    const results = await Promise.all(batch.map(async (t) => {
      const extracted = await extractActionsFromStoredCall(env, {
        startedAt: t.startedAt,
        direction: t.direction,
        durationSec: t.durationSec,
        agentName: t.agentName,
        leadName: t.leadName,
        summary: t.summary,
        analysis: t.analysis,
        transcript: t.transcript,
      });
      const n = await saveCallActions(env, {
        companyId,
        callSource: t.source,
        callId: t.id,
        leadId: t.leadId,
        agentName: t.agentName,
        agentUserId: t.agentUserId,
        leadName: t.leadName,
        clientPhone: t.phone,
        clientPhoneRaw: t.phoneRaw,
        startedAt: t.startedAt,
        actions: extracted.actions,
      });
      // Also store extracted actions on the call's JSON analysis so CallAnalysisCards displays them and marks the call scanned.
      if (t.analysis) {
        const updatedAnalysis: CallAnalysis = { ...t.analysis, actions: extracted.actions };
        const table = t.source === "mcube" ? "mcube_calls" : "calls";
        await env.DB.prepare(`UPDATE ${table} SET analysis = ? WHERE id = ?`).bind(JSON.stringify(updatedAnalysis), t.id).run();
      }
      return { n, source: extracted.source };
    }));
    for (const r of results) {
      scanned++;
      created += r.n;
      if (r.source === "ai") aiCalls++;
      else fallbackCalls++;
    }
  }

  return { scanned, created, ai_calls: aiCalls, fallback_calls: fallbackCalls };
}
