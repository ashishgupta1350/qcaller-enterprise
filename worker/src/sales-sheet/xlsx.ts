// Zero-dependency OOXML (.xlsx) + MIME attachment parser using standard Web Streams
// (`DecompressionStream('deflate-raw')`) so it runs natively inside Cloudflare Workers and Node 20+.
import { istDay } from "../../../shared/domain";
import { canonicalAgentName, inferSiteFromText, primarySiteForAgent, type SiteName } from "./report";

const decoder = new TextDecoder();

function decodeXmlEntities(s: string): string {
  return s
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number(dec)))
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

function colIndexFromRef(ref: string): number {
  const letters = ref.replace(/\d+$/, "").toUpperCase();
  let n = 0;
  for (let i = 0; i < letters.length; i++) {
    n = n * 26 + (letters.charCodeAt(i) - 64);
  }
  return Math.max(0, n - 1);
}

/** Reads ZIP entries from the Central Directory (handles standard & data-descriptor .xlsx files). */
async function unzipEntries(buffer: ArrayBuffer, wantedSuffixes: string[]): Promise<Record<string, string>> {
  const bytes = new Uint8Array(buffer);
  const dv = new DataView(buffer);

  // Locate End of Central Directory (PK\x05\x06) scanning backwards from the tail.
  let eocd = -1;
  const minPos = Math.max(0, bytes.length - 65_557);
  for (let pos = bytes.length - 22; pos >= minPos; pos--) {
    if (dv.getUint32(pos, true) === 0x06054b50) {
      eocd = pos;
      break;
    }
  }
  if (eocd < 0) throw new Error("Invalid .xlsx archive (missing ZIP directory).");

  const cdEntries = dv.getUint16(eocd + 10, true);
  let cdOff = dv.getUint32(eocd + 16, true);
  const out: Record<string, string> = {};

  for (let i = 0; i < cdEntries && cdOff + 46 <= bytes.length; i++) {
    if (dv.getUint32(cdOff, true) !== 0x02014b50) break;
    const method = dv.getUint16(cdOff + 10, true);
    const compSize = dv.getUint32(cdOff + 20, true);
    const nameLen = dv.getUint16(cdOff + 28, true);
    const extraLen = dv.getUint16(cdOff + 30, true);
    const commentLen = dv.getUint16(cdOff + 32, true);
    const localHeaderOff = dv.getUint32(cdOff + 42, true);
    const name = decoder.decode(bytes.subarray(cdOff + 46, cdOff + 46 + nameLen));
    cdOff += 46 + nameLen + extraLen + commentLen;

    if (!wantedSuffixes.some((s) => name.toLowerCase().endsWith(s.toLowerCase()))) continue;
    if (localHeaderOff + 30 > bytes.length || dv.getUint32(localHeaderOff, true) !== 0x04034b50) continue;
    const lhNameLen = dv.getUint16(localHeaderOff + 26, true);
    const lhExtraLen = dv.getUint16(localHeaderOff + 28, true);
    const dataStart = localHeaderOff + 30 + lhNameLen + lhExtraLen;
    const slice = bytes.subarray(dataStart, dataStart + compSize);

    if (method === 0) {
      out[name] = decoder.decode(slice);
    } else if (method === 8) {
      const ds = new DecompressionStream("deflate-raw");
      const writer = ds.writable.getWriter();
      const writePromise = writer.write(slice).then(() => writer.close());
      const [text] = await Promise.all([new Response(ds.readable).text(), writePromise]);
      out[name] = text;
    }
  }
  return out;
}

function parseSharedStrings(xml: string | undefined): string[] {
  if (!xml) return [];
  const strings: string[] = [];
  for (const si of xml.matchAll(/<(?:[\w-]+:)?si\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?si>/g)) {
    const parts: string[] = [];
    for (const t of si[1]!.matchAll(/<(?:[\w-]+:)?t\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?t>/g)) {
      parts.push(decodeXmlEntities(t[1]!));
    }
    strings.push(parts.join(""));
  }
  return strings;
}

/** Parses sheet1.xml into a 2D array of string values (supports both default and x: prefixed OpenXML). */
export async function parseXlsxRows(buffer: ArrayBuffer): Promise<string[][]> {
  const files = await unzipEntries(buffer, ["sharedStrings.xml", "sheet1.xml"]);
  const ss = parseSharedStrings(files["xl/sharedStrings.xml"]);
  const sheetKey = Object.keys(files).find((k) => /xl\/worksheets\/sheet1\.xml$/i.test(k));
  if (!sheetKey) throw new Error("Spreadsheet is missing xl/worksheets/sheet1.xml.");
  const sheetXml = files[sheetKey]!;

  const rows: string[][] = [];
  for (const rowMatch of sheetXml.matchAll(/<(?:[\w-]+:)?row\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?row>/g)) {
    const row: string[] = [];
    for (const cellMatch of rowMatch[1]!.matchAll(/<(?:[\w-]+:)?c\b([^>]*)>([\s\S]*?)<\/(?:[\w-]+:)?c>/g)) {
      const attrs = cellMatch[1]!;
      const inner = cellMatch[2]!;
      const ref = attrs.match(/\br="([A-Z]+\d+)"/i)?.[1];
      const type = attrs.match(/\bt="([^"]+)"/i)?.[1] || "";
      let value = "";
      if (type === "inlineStr") {
        value = [...inner.matchAll(/<(?:[\w-]+:)?t\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?t>/g)].map((m) => decodeXmlEntities(m[1]!)).join("");
      } else {
        const raw = inner.match(/<(?:[\w-]+:)?v\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?v>/)?.[1] ?? "";
        value = type === "s" ? (ss[Number(raw)] ?? raw) : decodeXmlEntities(raw);
      }
      const colIdx = ref ? colIndexFromRef(ref) : row.length;
      while (row.length < colIdx) row.push("");
      row[colIdx] = value.trim();
    }
    if (row.some((cell) => cell !== "")) rows.push(row);
  }
  return rows;
}

export interface ParsedB2bMetric {
  agentName: string;
  site: SiteName;
  qualified?: number;
  disqualified?: number;
  inProgress?: number;
  visits?: number;
  callsOutB2b?: number;
  callsInB2b?: number;
}

export interface ParsedB2bReport {
  reportKind: "crm_productivity" | "visit_summary" | "employee_summary" | "unknown";
  day: string;
  metrics: ParsedB2bMetric[];
  rowsParsed: number;
}

function toInt(val: string | undefined): number {
  const n = Number(String(val ?? "").replace(/[^\d.-]/g, ""));
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : 0;
}

/** Parses B2BBricks visit dates like "12/09/2026 4:30:00 PM" (M/D/YYYY), Excel serials, or ISO into YYYY-MM-DD (IST). */
export function parseB2bVisitDay(raw: string | undefined): string | null {
  const s = (raw || "").trim();
  if (!s) return null;
  // Excel serial date (days since 1899-12-30)
  if (/^\d{5}(?:\.\d+)?$/.test(s)) {
    const ms = Math.round((Number(s) - 25569) * 86_400_000);
    return Number.isFinite(ms) ? istDay(ms) : null;
  }
  // ISO YYYY-MM-DD...
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m) return `${m[1]}-${m[2]!.padStart(2, "0")}-${m[3]!.padStart(2, "0")}`;
  // US M/D/YYYY (observed in B2BBricks VISIT REPORT SUMMARY: "9/27/2026 4:30:00 PM")
  m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (m) {
    const a = Number(m[1]);
    const b = Number(m[2]);
    // If first part > 12 it must be DD/MM/YYYY, otherwise B2BBricks uses M/D/YYYY
    const month = a > 12 ? b : a;
    const day = a > 12 ? a : b;
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      return `${m[3]}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
    }
  }
  const parsed = Date.parse(s);
  return Number.isFinite(parsed) ? istDay(parsed) : null;
}

/** Detects which B2BBricks Excel report was uploaded/emailed and extracts normalized agent+site metrics. */
export async function parseB2bBricksXlsx(buffer: ArrayBuffer, targetDay: string): Promise<ParsedB2bReport> {
  const rows = await parseXlsxRows(buffer);
  if (rows.length < 2) return { reportKind: "unknown", day: targetDay, metrics: [], rowsParsed: 0 };

  const headers = rows[0]!.map((h) => h.trim().toUpperCase());
  const col = (...names: string[]) => {
    for (const name of names) {
      const idx = headers.indexOf(name.toUpperCase());
      if (idx >= 0) return idx;
    }
    return -1;
  };

  // 1. DAILY CRM PRODUCTIVITY REPORT (or combined custom daily report)
  if (col("INPROGRESS") >= 0 && col("QUALIFIED") >= 0 && col("DISQUALIFIED") >= 0) {
    const iName = col("NAME", "EMPLOYEE", "EXECUTIVE");
    const iInProg = col("INPROGRESS");
    const iQual = col("QUALIFIED");
    const iDisq = col("DISQUALIFIED");
    const iVisits = col("SITEVISITS", "SITE VISITS TODAY");
    const iIn = col("INCOMING CALLS TODAY", "INCOMING CALLS");
    const iOut = col("OUTGOING CALLS TODAY", "OUTGOING CALLS");
    const iMissed = col("MISSED CALLS TODAY", "MISSED CALLS");
    const metrics: ParsedB2bMetric[] = [];
    for (const r of rows.slice(1)) {
      const canonical = canonicalAgentName(r[iName]);
      if (!canonical) continue;
      metrics.push({
        agentName: canonical,
        site: primarySiteForAgent(canonical),
        qualified: toInt(r[iQual]),
        disqualified: toInt(r[iDisq]),
        inProgress: toInt(r[iInProg]),
        ...(iVisits >= 0 ? { visits: toInt(r[iVisits]) } : {}),
        ...(iIn >= 0 ? { callsInB2b: toInt(r[iIn]) + (iMissed >= 0 ? toInt(r[iMissed]) : 0) } : {}),
        ...(iOut >= 0 ? { callsOutB2b: toInt(r[iOut]) } : {}),
      });
    }
    return { reportKind: "crm_productivity", day: targetDay, metrics, rowsParsed: rows.length - 1 };
  }

  // 2. VISIT REPORT SUMMARY (routes every Completed visit on targetDay to exact SiteName!)
  if (col("VISITSTARTTIME") >= 0 && col("EMPLOYEENAME") >= 0) {
    const iStart = col("VISITSTARTTIME", "CREATEDDATE");
    const iStatus = col("VISITSTATUSTEXT");
    const iSiteName = col("SITENAME");
    const iSiteAddr = col("SITEADDRESS");
    const iRemark = col("REMARK");
    const iEmp = col("EMPLOYEENAME", "SUBMITTEDBYNAME");

    const counts = new Map<string, ParsedB2bMetric>();
    let matched = 0;
    for (const r of rows.slice(1)) {
      const status = (r[iStatus] || "").toLowerCase();
      if (status && status.includes("cancel")) continue;
      const visitDay = parseB2bVisitDay(r[iStart]);
      if (visitDay !== targetDay) continue;
      const canonical = canonicalAgentName(r[iEmp]);
      if (!canonical) continue;
      const site =
        inferSiteFromText(`${r[iSiteName] || ""} ${r[iSiteAddr] || ""} ${r[iRemark] || ""}`)
        || primarySiteForAgent(canonical);
      const key = `${canonical}:${site}`;
      const entry = counts.get(key) || { agentName: canonical, site, visits: 0 };
      entry.visits = (entry.visits || 0) + 1;
      counts.set(key, entry);
      matched++;
    }
    return { reportKind: "visit_summary", day: targetDay, metrics: [...counts.values()], rowsParsed: matched };
  }

  // 3. DAILY EMPLOYEE SUMMARY REPORTS / DAILY EMPLOYEE CALL STATUS REPORTS
  if (col("INCOMING CALLS TODAY", "INCOMING CALLS") >= 0 && col("OUTGOING CALLS TODAY", "OUTGOING CALLS") >= 0) {
    const iName = col("NAME", "EXECUTIVE");
    const iIn = col("INCOMING CALLS TODAY", "INCOMING CALLS");
    const iOut = col("OUTGOING CALLS TODAY", "OUTGOING CALLS");
    const iMissed = col("MISSED CALLS TODAY", "MISSED CALLS");
    const iVisits = col("SITE VISITS TODAY");
    const metrics: ParsedB2bMetric[] = [];
    for (const r of rows.slice(1)) {
      const canonical = canonicalAgentName(r[iName]);
      if (!canonical) continue;
      metrics.push({
        agentName: canonical,
        site: primarySiteForAgent(canonical),
        callsInB2b: toInt(r[iIn]) + (iMissed >= 0 ? toInt(r[iMissed]) : 0),
        callsOutB2b: toInt(r[iOut]),
        ...(iVisits >= 0 ? { visits: toInt(r[iVisits]) } : {}),
      });
    }
    return { reportKind: "employee_summary", day: targetDay, metrics, rowsParsed: rows.length - 1 };
  }

  return { reportKind: "unknown", day: targetDay, metrics: [], rowsParsed: rows.length - 1 };
}

/** Extracts .xlsx attachments from a raw RFC-2822 MIME email (for Cloudflare Email Workers). */
export function extractXlsxAttachmentsFromMime(rawEmail: string): { filename: string; bytes: ArrayBuffer }[] {
  const boundaryMatch = rawEmail.match(/boundary="?([^"\r\n;]+)"?/i);
  if (!boundaryMatch) return [];
  const boundary = boundaryMatch[1]!;
  const parts = rawEmail.split(`--${boundary}`);
  const out: { filename: string; bytes: ArrayBuffer }[] = [];

  for (const part of parts) {
    const splitIdx = part.indexOf("\r\n\r\n") >= 0 ? part.indexOf("\r\n\r\n") : part.indexOf("\n\n");
    if (splitIdx < 0) continue;
    const headers = part.slice(0, splitIdx);
    const sepLen = part.slice(splitIdx, splitIdx + 4) === "\r\n\r\n" ? 4 : 2;
    const body = part.slice(splitIdx + sepLen).trim();
    const isXlsx = /\.xlsx/i.test(headers) || /spreadsheetml|ms-excel/i.test(headers);
    if (!isXlsx || !/content-transfer-encoding:\s*base64/i.test(headers)) continue;

    const filename =
      headers.match(/filename="?([^"\r\n;]+)"?/i)?.[1]
      || headers.match(/name="?([^"\r\n;]+)"?/i)?.[1]
      || "report.xlsx";
    const cleaned = body.replace(/\s+/g, "");
    try {
      const binary = atob(cleaned);
      const u8 = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) u8[i] = binary.charCodeAt(i);
      out.push({ filename, bytes: u8.buffer });
    } catch {
      // Skip malformed attachment part
    }
  }
  return out;
}
