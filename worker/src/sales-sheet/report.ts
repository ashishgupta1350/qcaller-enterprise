// Daily Sales Report data model, site/agent routing, MCube + B2BBricks merge, and exact WhatsApp formatter.
import { istDay, parseIstDay, type CallAnalysis } from "../../../shared/domain";
import type { Env } from "../env";
import { newId, parseJson } from "../http";
import type { ParsedB2bMetric } from "./xlsx";

export type SiteName = "Mohali" | "Rohtak" | "Bahadurgarh" | "Gurugram";

export interface SiteRosterEntry {
  site: SiteName;
  fullName: string;      // Shown in Google Sheet & top Site Visits banner ("Tarun Chauhan", "Amit Kumar", "Devender", "Manmohan")
  shortName: string;     // Shown on per-agent WhatsApp bullet line ("Tarun", "Komal", "Manmohan", "Amit", "Devender")
  agentKey: string;      // Canonical lowercase key
}

export interface SiteConfig {
  site: SiteName;
  headerTitle: string;   // Uppercase section banner in sheet ("MOHALI", "ROHTAK", ...)
  fillHex: string;       // Exact fill hex from user's uploaded Dec 2026 sheet
  agents: SiteRosterEntry[];
}

export const SITE_CONFIGS: readonly SiteConfig[] = [
  {
    site: "Mohali",
    headerTitle: "MOHALI",
    fillHex: "#9FC5E8",
    agents: [
      { site: "Mohali", fullName: "Tarun Chauhan", shortName: "Tarun", agentKey: "tarun chauhan" },
      { site: "Mohali", fullName: "Komal Thakur", shortName: "Komal", agentKey: "komal thakur" },
      { site: "Mohali", fullName: "Manmohan", shortName: "Manmohan", agentKey: "manmohan" },
    ],
  },
  {
    site: "Rohtak",
    headerTitle: "ROHTAK",
    fillHex: "#B6D7A8",
    agents: [
      { site: "Rohtak", fullName: "Amit Kumar", shortName: "Amit", agentKey: "amit kumar" },
      { site: "Rohtak", fullName: "Devender", shortName: "Devender", agentKey: "devender" },
    ],
  },
  {
    site: "Bahadurgarh",
    headerTitle: "BAHADURGARH",
    fillHex: "#F9CB9C",
    agents: [
      { site: "Bahadurgarh", fullName: "Devender", shortName: "Devender", agentKey: "devender" },
    ],
  },
  {
    site: "Gurugram",
    headerTitle: "GURUGRAM",
    fillHex: "#B4A7D6",
    agents: [
      { site: "Gurugram", fullName: "Manmohan", shortName: "Manmohan", agentKey: "manmohan" },
    ],
  },
] as const;

export interface SalesReportRow {
  day: string;           // YYYY-MM-DD (IST)
  dateDisplay: string;   // DD/MM/YYYY
  site: SiteName;
  salesperson: string;   // "Tarun Chauhan", "Komal Thakur", "Manmohan", "Amit Kumar", "Devender"
  shortName: string;     // "Tarun", "Komal", "Manmohan", "Amit", "Devender"
  agentKey: string;
  callsOutgoing: number;
  callsIncoming: number;
  qualified: number;
  disqualified: number;
  inProgress: number;
  visits: number;
}

const AGENT_ALIASES: Record<string, { fullName: string; agentKey: string; primarySite: SiteName }> = {
  "tarun chauhan": { fullName: "Tarun Chauhan", agentKey: "tarun chauhan", primarySite: "Mohali" },
  "tarun": { fullName: "Tarun Chauhan", agentKey: "tarun chauhan", primarySite: "Mohali" },
  "komal thakur": { fullName: "Komal Thakur", agentKey: "komal thakur", primarySite: "Mohali" },
  "komal": { fullName: "Komal Thakur", agentKey: "komal thakur", primarySite: "Mohali" },
  "manmohan": { fullName: "Manmohan", agentKey: "manmohan", primarySite: "Mohali" },
  "manmohan jha": { fullName: "Manmohan", agentKey: "manmohan", primarySite: "Mohali" },
  "amit kumar": { fullName: "Amit Kumar", agentKey: "amit kumar", primarySite: "Rohtak" },
  "amit": { fullName: "Amit Kumar", agentKey: "amit kumar", primarySite: "Rohtak" },
  "devender": { fullName: "Devender", agentKey: "devender", primarySite: "Bahadurgarh" },
  "devendra": { fullName: "Devender", agentKey: "devender", primarySite: "Bahadurgarh" },
};

/** Maps MCube / B2BBricks rep names (e.g. "Devendra", "Komal", "manmohan jha") to our canonical sheet salesperson. */
export function canonicalAgentName(raw: string | null | undefined): string | null {
  const key = String(raw || "").trim().toLowerCase().replace(/\s+/g, " ");
  if (!key) return null;
  if (AGENT_ALIASES[key]) return AGENT_ALIASES[key]!.fullName;
  for (const [alias, info] of Object.entries(AGENT_ALIASES)) {
    if (key.startsWith(alias + " ") || key === alias) return info.fullName;
  }
  return null;
}

export function canonicalAgentKey(raw: string | null | undefined): string | null {
  const full = canonicalAgentName(raw);
  if (!full) return null;
  return AGENT_ALIASES[full.toLowerCase()]?.agentKey ?? full.toLowerCase();
}

export function primarySiteForAgent(canonicalName: string): SiteName {
  const key = canonicalName.trim().toLowerCase();
  return AGENT_ALIASES[key]?.primarySite ?? "Mohali";
}

/** Routes a project/location/transcript text to one of the 4 One Group sites. */
export function inferSiteFromText(text: string | null | undefined): SiteName | null {
  const s = String(text || "").toLowerCase();
  if (!s) return null;
  if (/bahadurgarh|sector\s*42\b|sec\s*42\b|beri road|pdm university/.test(s)) return "Bahadurgarh";
  if (/rohtak|sector\s*27a?\b|sec\s*27a?\b|sector\s*37\b|sec\s*37\b|imt chowk|kheri sadh|gohana road|delhi road/.test(s)) return "Rohtak";
  if (/saavira|gurugram|gurgaon|sector\s*48\b|sec\s*48\b/.test(s)) return "Gurugram";
  if (/mohali|clermont|hamlet|one city hub|one rise|sector\s*98\b|sec\s*98\b|sahibzada ajit singh|sas nagar|punjab/.test(s)) return "Mohali";
  return null;
}

export function formatDateDDMMYYYY(day: string): string {
  const [y, m, d] = day.split("-");
  return `${d}/${m}/${y}`;
}

const MONTH_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const MONTH_UPPER = ["JANUARY", "FEBRUARY", "MARCH", "APRIL", "MAY", "JUNE", "JULY", "AUGUST", "SEPTEMBER", "OCTOBER", "NOVEMBER", "DECEMBER"];

export function sheetTabNameForDay(day: string): string {
  const [y, m] = day.split("-");
  const idx = Math.max(0, Math.min(11, Number(m) - 1));
  return `${MONTH_SHORT[idx]} ${y}`;
}

export function sheetBannerTitleForDay(day: string): string {
  const [y, m] = day.split("-");
  const idx = Math.max(0, Math.min(11, Number(m) - 1));
  return `SALES TEAM DAILY REPORT ${MONTH_UPPER[idx]} ${y}`;
}

export function formatShortDayBanner(day: string): string {
  const [, m, d] = day.split("-");
  const idx = Math.max(0, Math.min(11, Number(m) - 1));
  return `${d} ${MONTH_SHORT[idx]}`;
}

/** Saves parsed B2BBricks metrics into `b2b_daily_metrics` (idempotent upsert per agent+site+day). */
export async function upsertB2bMetrics(
  env: Env,
  companyId: string,
  day: string,
  metrics: ParsedB2bMetric[],
  source: string,
  now = Date.now(),
): Promise<number> {
  if (!metrics.length) return 0;
  const stmts: D1PreparedStatement[] = [];
  for (const m of metrics) {
    const agentKey = canonicalAgentKey(m.agentName);
    if (!agentKey) continue;
    // Merge only supplied fields so uploading VISIT REPORT SUMMARY doesn't zero out CRM PRODUCTIVITY counts and vice versa.
    stmts.push(
      env.DB.prepare(
        `INSERT INTO b2b_daily_metrics (
           id, company_id, day, agent_key, agent_name, site,
           qualified, disqualified, in_progress, visits, calls_out_b2b, calls_in_b2b, source, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(company_id, day, agent_key, site) DO UPDATE SET
           agent_name = excluded.agent_name,
           qualified = CASE WHEN ? THEN excluded.qualified ELSE b2b_daily_metrics.qualified END,
           disqualified = CASE WHEN ? THEN excluded.disqualified ELSE b2b_daily_metrics.disqualified END,
           in_progress = CASE WHEN ? THEN excluded.in_progress ELSE b2b_daily_metrics.in_progress END,
           visits = CASE WHEN ? THEN excluded.visits ELSE b2b_daily_metrics.visits END,
           calls_out_b2b = CASE WHEN ? THEN excluded.calls_out_b2b ELSE b2b_daily_metrics.calls_out_b2b END,
           calls_in_b2b = CASE WHEN ? THEN excluded.calls_in_b2b ELSE b2b_daily_metrics.calls_in_b2b END,
           source = excluded.source,
           updated_at = excluded.updated_at`,
      ).bind(
        newId("b2b"),
        companyId,
        day,
        agentKey,
        m.agentName,
        m.site,
        m.qualified ?? 0,
        m.disqualified ?? 0,
        m.inProgress ?? 0,
        m.visits ?? 0,
        m.callsOutB2b ?? 0,
        m.callsInB2b ?? 0,
        source,
        now,
        m.qualified !== undefined ? 1 : 0,
        m.disqualified !== undefined ? 1 : 0,
        m.inProgress !== undefined ? 1 : 0,
        m.visits !== undefined ? 1 : 0,
        m.callsOutB2b !== undefined ? 1 : 0,
        m.callsInB2b !== undefined ? 1 : 0,
      ),
    );
  }
  if (stmts.length) await env.DB.batch(stmts);
  return stmts.length;
}

/** Builds the complete 4-site daily report rows combining ALL MCube calls (answered + unanswered) + B2BBricks metrics. */
export async function buildDailySalesRows(
  env: Env,
  companyId: string,
  day: string,
): Promise<{
  day: string;
  rows: SalesReportRow[];
  mcubeTotalOut: number;
  mcubeTotalIn: number;
  b2bSynced: boolean;
  b2bUpdatedAt: number | null;
}> {
  const start = parseIstDay(day);
  if (start === null) throw new Error(`Invalid IST day: ${day}`);
  const end = start + 86_400_000;

  const [mcubeCalls, b2bRows] = await Promise.all([
    env.DB.prepare(
      `SELECT m.agent_name, m.direction, m.group_name, m.did, m.summary, m.analysis, p.city AS project_city, p.name AS project_name
       FROM mcube_calls m
       LEFT JOIN leads l ON l.id = COALESCE(m.lead_id, (SELECT l2.id FROM leads l2 WHERE l2.company_id = m.company_id AND l2.phone = m.customer_phone LIMIT 1))
       LEFT JOIN projects p ON p.id = l.project_id
       WHERE m.company_id = ? AND m.started_at >= ? AND m.started_at < ?`,
    ).bind(companyId, start, end).all<{
      agent_name: string | null;
      direction: string;
      group_name: string | null;
      did: string | null;
      summary: string | null;
      analysis: string | null;
      project_city: string | null;
      project_name: string | null;
    }>(),
    env.DB.prepare(
      "SELECT agent_key, site, qualified, disqualified, in_progress, visits, calls_out_b2b, calls_in_b2b, updated_at FROM b2b_daily_metrics WHERE company_id = ? AND day = ?",
    ).bind(companyId, day).all<{
      agent_key: string;
      site: SiteName;
      qualified: number;
      disqualified: number;
      in_progress: number;
      visits: number;
      calls_out_b2b: number;
      calls_in_b2b: number;
      updated_at: number;
    }>(),
  ]);

  const dateDisplay = formatDateDDMMYYYY(day);
  const rowMap = new Map<string, SalesReportRow>();
  const rows: SalesReportRow[] = [];

  for (const cfg of SITE_CONFIGS) {
    for (const ag of cfg.agents) {
      const row: SalesReportRow = {
        day,
        dateDisplay,
        site: cfg.site,
        salesperson: ag.fullName,
        shortName: ag.shortName,
        agentKey: ag.agentKey,
        callsOutgoing: 0,
        callsIncoming: 0,
        qualified: 0,
        disqualified: 0,
        inProgress: 0,
        visits: 0,
      };
      rows.push(row);
      rowMap.set(`${cfg.site}:${ag.agentKey}`, row);
    }
  }

  // 1. Count ALL MCube calls (both answered and unanswered) per agent & site.
  let mcubeTotalOut = 0;
  let mcubeTotalIn = 0;
  for (const c of mcubeCalls.results) {
    const dir = c.direction === "out" ? "out" : "in";
    if (dir === "out") mcubeTotalOut++;
    else mcubeTotalIn++;

    const canonical = canonicalAgentName(c.agent_name);
    const agentKey = canonicalAgentKey(c.agent_name);
    if (!canonical || !agentKey) continue;

    // Determine site: only split multi-site agents (Devender -> Bahadurgarh/Rohtak, Manmohan -> Mohali/Gurugram) when text clearly signals the secondary site.
    const primary = primarySiteForAgent(canonical);
    let site: SiteName = primary;
    if (agentKey === "devender" || agentKey === "manmohan") {
      const analysis = parseJson<CallAnalysis | null>(c.analysis, null);
      const hintText = [c.project_city, c.project_name, c.summary, ...(analysis?.key_points || [])].filter(Boolean).join(" ");
      const inferred = inferSiteFromText(hintText);
      if (inferred && rowMap.has(`${inferred}:${agentKey}`)) {
        site = inferred;
      }
    }

    const row = rowMap.get(`${site}:${agentKey}`);
    if (!row) continue;
    if (dir === "out") row.callsOutgoing++;
    else row.callsIncoming++;
  }

  // 2. Overlay B2BBricks outcomes (Qualified, Disqualified, In Progress, Visits),
  //    and fall back to B2BBricks call counts only when no MCube rows exist yet for this day.
  const useB2bCallFallback = mcubeCalls.results.length === 0;
  let b2bUpdatedAt: number | null = null;
  for (const b of b2bRows.results) {
    if (b2bUpdatedAt == null || b.updated_at > b2bUpdatedAt) b2bUpdatedAt = b.updated_at;
    const row = rowMap.get(`${b.site}:${b.agent_key}`);
    if (!row) continue;
    row.qualified = b.qualified;
    row.disqualified = b.disqualified;
    row.inProgress = b.in_progress;
    row.visits = b.visits;
    if (useB2bCallFallback) {
      row.callsOutgoing = b.calls_out_b2b || 0;
      row.callsIncoming = b.calls_in_b2b || 0;
    }
  }

  return {
    day,
    rows,
    mcubeTotalOut,
    mcubeTotalIn,
    b2bSynced: b2bRows.results.length > 0,
    b2bUpdatedAt,
  };
}

/**
 * Formats the exact WhatsApp Daily Sales Report directly from the sheet rows.
 * Matches the user's shared 09 Dec format character-for-character.
 */
export function formatWhatsAppSalesReport(day: string, rows: SalesReportRow[]): string {
  const totalVisits = rows.reduce((sum, r) => sum + r.visits, 0);
  const totalOut = rows.reduce((sum, r) => sum + r.callsOutgoing, 0);
  const totalIn = rows.reduce((sum, r) => sum + r.callsIncoming, 0);

  const lines: string[] = [
    `📊 Sales Report | ${formatShortDayBanner(day)}`,
    `🏠🔥 SITE VISITS TODAY: ${totalVisits} 🔥`,
  ];

  const visitWinners = rows
    .filter((r) => r.visits > 0)
    .sort((a, b) => b.visits - a.visits);
  for (const r of visitWinners) {
    lines.push(`✅ ${r.salesperson} (${r.site}): ${r.visits}`);
  }

  for (const cfg of SITE_CONFIGS) {
    const siteRows = rows.filter((r) => r.site === cfg.site);
    const siteVisits = siteRows.reduce((sum, r) => sum + r.visits, 0);
    lines.push("");
    lines.push(`📍 ${cfg.site} (Visits: ${siteVisits})`);
    for (const r of siteRows) {
      const qualPart = r.qualified > 0 ? ` | Qualified ${r.qualified}` : "";
      lines.push(
        `* ${r.shortName}: Calls Out ${r.callsOutgoing}, In ${r.callsIncoming}${qualPart} | Disqualified ${r.disqualified} | Progress ${r.inProgress} | Visits ${r.visits}`,
      );
    }
  }

  lines.push("");
  lines.push(`🏆 Total (Visits: ${totalVisits})`);
  lines.push(`Calls Out ${totalOut}, In ${totalIn}`);

  return lines.join("\n");
}

export function todayIstDay(now = Date.now()): string {
  return istDay(now);
}
