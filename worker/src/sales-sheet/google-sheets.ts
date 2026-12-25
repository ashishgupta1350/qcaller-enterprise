// Unattended Google Sheets REST API v4 client using Google Service Account RS256 JWT (Web Crypto).
// Runs natively in Cloudflare Workers — never expires after 7 days and needs no laptop/OAuth re-login.
import type { Env } from "../env";
import {
  canonicalAgentKey,
  formatDateDDMMYYYY,
  SITE_CONFIGS,
  sheetBannerTitleForDay,
  sheetTabNameForDay,
  type SalesReportRow,
  type SiteName,
} from "./report";

const SHEETS_BASE = "https://sheets.googleapis.com/v4/spreadsheets";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const SCOPE = "https://www.googleapis.com/auth/spreadsheets";

const HEADERS = ["Date", "Salesperson", "Calls outgoing", "Calls incoming", "Qualified", "Disqualified", "In Progress", "Visits"];

export interface ServiceAccountCreds {
  client_email: string;
  private_key: string;
}

export function parseServiceAccount(env: Env): ServiceAccountCreds | null {
  if (env.GOOGLE_SERVICE_ACCOUNT_JSON) {
    try {
      const parsed = JSON.parse(env.GOOGLE_SERVICE_ACCOUNT_JSON) as Partial<ServiceAccountCreds>;
      if (parsed.client_email && parsed.private_key) {
        return { client_email: parsed.client_email, private_key: parsed.private_key.replace(/\\n/g, "\n") };
      }
    } catch {
      return null;
    }
  }
  if (env.GOOGLE_SA_EMAIL && env.GOOGLE_SA_PRIVATE_KEY) {
    return { client_email: env.GOOGLE_SA_EMAIL, private_key: env.GOOGLE_SA_PRIVATE_KEY.replace(/\\n/g, "\n") };
  }
  return null;
}

export function isAppsScriptBridgeConfigured(env: Env): boolean {
  return !!env.GOOGLE_SHEETS_WEBAPP_URL?.trim();
}

export function isGoogleSheetsConfigured(env: Env): boolean {
  return isAppsScriptBridgeConfigured(env) || (!!env.GOOGLE_SHEETS_SPREADSHEET_ID && !!parseServiceAccount(env));
}

export function googleSheetsMode(env: Env): "apps_script" | "service_account" | null {
  if (isAppsScriptBridgeConfigured(env)) return "apps_script";
  if (env.GOOGLE_SHEETS_SPREADSHEET_ID && parseServiceAccount(env)) return "service_account";
  return null;
}

async function callAppsScriptBridge<T>(env: Env, payload: Record<string, unknown>): Promise<T> {
  const url = env.GOOGLE_SHEETS_WEBAPP_URL?.trim();
  if (!url) throw new Error("GOOGLE_SHEETS_WEBAPP_URL is not configured.");
  const secret = (env.GOOGLE_SHEETS_WEBAPP_SECRET || env.B2B_INGEST_SECRET || "").trim();
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...payload, secret }),
    redirect: "follow",
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  let data: (T & { ok?: boolean; error?: string }) | null = null;
  try {
    data = JSON.parse(text) as T & { ok?: boolean; error?: string };
  } catch {
    throw new Error(`Apps Script Web App returned non-JSON (${res.status}): ${text.slice(0, 220)}`);
  }
  if (!res.ok || data.ok === false) {
    throw new Error(`Apps Script Web App failed (${res.status}): ${data.error || text.slice(0, 220)}`);
  }
  return data;
}

function base64Url(input: ArrayBuffer | Uint8Array | string): string {
  const bytes = typeof input === "string"
    ? new TextEncoder().encode(input)
    : input instanceof Uint8Array
      ? input
      : new Uint8Array(input);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function pemToArrayBuffer(pem: string): ArrayBuffer {
  const clean = pem
    .replace(/-----BEGIN [^-]+-----/g, "")
    .replace(/-----END [^-]+-----/g, "")
    .replace(/\s+/g, "");
  const binary = atob(clean);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes.buffer;
}

const cachedTokens = new Map<string, { token: string; exp: number }>();

/** Exchanges a signed RS256 Service Account JWT for a short-lived Google OAuth2 access token. */
export async function getGoogleAccessToken(creds: ServiceAccountCreds, scope = SCOPE): Promise<string> {
  const nowSec = Math.floor(Date.now() / 1000);
  const cacheKey = `${creds.client_email} ${scope}`;
  const cached = cachedTokens.get(cacheKey);
  if (cached && cached.exp > nowSec + 60) return cached.token;

  const header = base64Url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claim = base64Url(JSON.stringify({
    iss: creds.client_email,
    scope,
    aud: TOKEN_URL,
    iat: nowSec,
    exp: nowSec + 3600,
  }));
  const signingInput = `${header}.${claim}`;

  const cryptoKey = await crypto.subtle.importKey(
    "pkcs8",
    pemToArrayBuffer(creds.private_key),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    cryptoKey,
    new TextEncoder().encode(signingInput),
  );
  const assertion = `${signingInput}.${base64Url(signature)}`;

  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion,
    }),
    signal: AbortSignal.timeout(15_000),
  });
  const data = (await res.json().catch(() => ({}))) as { access_token?: string; expires_in?: number; error_description?: string; error?: string };
  if (!res.ok || !data.access_token) {
    throw new Error(`Google OAuth token failed (${res.status}): ${data.error_description || data.error || "unknown"}`);
  }
  cachedTokens.set(cacheKey, { token: data.access_token, exp: nowSec + (data.expires_in || 3600) });
  return data.access_token;
}

function hexToRgb(hex: string): { red: number; green: number; blue: number } {
  const clean = hex.replace(/^#/, "");
  return {
    red: parseInt(clean.slice(0, 2), 16) / 255,
    green: parseInt(clean.slice(2, 4), 16) / 255,
    blue: parseInt(clean.slice(4, 6), 16) / 255,
  };
}

async function sheetsFetch<T>(token: string, url: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      ...(init.headers || {}),
    },
    signal: AbortSignal.timeout(25_000),
  });
  const data = (await res.json().catch(() => ({}))) as { error?: { message?: string } };
  if (!res.ok) {
    throw new Error(`Google Sheets HTTP ${res.status}: ${data.error?.message || "request failed"}`);
  }
  return data as T;
}

interface SpreadsheetMeta {
  sheets: { properties: { sheetId: number; title: string } }[];
}

/** Ensures the monthly tab (e.g. "Dec 2026") exists with the exact 4-site layout & color fills. */
async function ensureMonthlyTab(
  token: string,
  spreadsheetId: string,
  day: string,
): Promise<{ sheetId: number; tabName: string; created: boolean }> {
  const tabName = sheetTabNameForDay(day);
  const meta = await sheetsFetch<SpreadsheetMeta>(
    token,
    `${SHEETS_BASE}/${encodeURIComponent(spreadsheetId)}?fields=sheets.properties(sheetId,title)`,
  );
  const existing = meta.sheets?.find((s) => s.properties.title.toLowerCase() === tabName.toLowerCase());
  if (existing) {
    return { sheetId: existing.properties.sheetId, tabName: existing.properties.title, created: false };
  }

  // Create new tab with frozen row 1.
  const addRes = await sheetsFetch<{ replies: { addSheet: { properties: { sheetId: number } } }[] }>(
    token,
    `${SHEETS_BASE}/${encodeURIComponent(spreadsheetId)}:batchUpdate`,
    {
      method: "POST",
      body: JSON.stringify({
        requests: [{
          addSheet: {
            properties: {
              title: tabName,
              gridProperties: { rowCount: 250, columnCount: 8, frozenRowCount: 1 },
            },
          },
        }],
      }),
    },
  );
  const sheetId = addRes.replies[0]!.addSheet.properties.sheetId;

  // Populate title banner + 4 empty site sections (rows: 1 banner, 2 blank, 3 MOHALI, 4 headers, 5 blank, 6 ROHTAK, 7 headers, ...)
  const initialValues: (string | number)[][] = [
    [sheetBannerTitleForDay(day), "", "", "", "", "", "", ""],
    [],
  ];
  const requests: Record<string, unknown>[] = [
    {
      mergeCells: {
        range: { sheetId, startRowIndex: 0, endRowIndex: 1, startColumnIndex: 0, endColumnIndex: 8 },
        mergeType: "MERGE_ALL",
      },
    },
    {
      repeatCell: {
        range: { sheetId, startRowIndex: 0, endRowIndex: 1, startColumnIndex: 0, endColumnIndex: 8 },
        cell: {
          userEnteredFormat: {
            horizontalAlignment: "CENTER",
            textFormat: { bold: true, fontSize: 13 },
          },
        },
        fields: "userEnteredFormat(horizontalAlignment,textFormat)",
      },
    },
  ];

  let rowIdx = 2; // 0-based (Row 3 in sheet)
  for (const cfg of SITE_CONFIGS) {
    initialValues.push([cfg.headerTitle, "", "", "", "", "", "", ""]);
    initialValues.push([...HEADERS]);
    initialValues.push([]); // spacer row before next site

    requests.push(
      {
        mergeCells: {
          range: { sheetId, startRowIndex: rowIdx, endRowIndex: rowIdx + 1, startColumnIndex: 0, endColumnIndex: 8 },
          mergeType: "MERGE_ALL",
        },
      },
      {
        repeatCell: {
          range: { sheetId, startRowIndex: rowIdx, endRowIndex: rowIdx + 1, startColumnIndex: 0, endColumnIndex: 8 },
          cell: {
            userEnteredFormat: {
              backgroundColor: hexToRgb(cfg.fillHex),
              horizontalAlignment: "CENTER",
              textFormat: { bold: true, fontSize: 11 },
            },
          },
          fields: "userEnteredFormat(backgroundColor,horizontalAlignment,textFormat)",
        },
      },
      {
        repeatCell: {
          range: { sheetId, startRowIndex: rowIdx + 1, endRowIndex: rowIdx + 2, startColumnIndex: 0, endColumnIndex: 8 },
          cell: {
            userEnteredFormat: {
              backgroundColor: { red: 1, green: 1, blue: 1 },
              textFormat: { bold: true },
            },
          },
          fields: "userEnteredFormat(backgroundColor,textFormat)",
        },
      },
    );
    rowIdx += 3;
  }

  await sheetsFetch(
    token,
    `${SHEETS_BASE}/${encodeURIComponent(spreadsheetId)}/values/${encodeURIComponent(`'${tabName}'!A1:H${initialValues.length}`)}?valueInputOption=USER_ENTERED`,
    { method: "PUT", body: JSON.stringify({ values: initialValues }) },
  );
  await sheetsFetch(
    token,
    `${SHEETS_BASE}/${encodeURIComponent(spreadsheetId)}:batchUpdate`,
    { method: "POST", body: JSON.stringify({ requests }) },
  );

  return { sheetId, tabName, created: true };
}

interface SectionBounds {
  site: SiteName;
  fillHex: string;
  bannerRow: number;   // 0-based
  headerRow: number;   // 0-based
  dataStartRow: number; // 0-based
  dataEndRow: number;   // 0-based exclusive (stops before blank spacer / next section banner)
}

/** Locates MOHALI / ROHTAK / BAHADURGARH / GURUGRAM sections dynamically in the tab's grid. */
export function locateSiteSections(values: string[][]): SectionBounds[] {
  const markers: { site: SiteName; fillHex: string; bannerRow: number }[] = [];
  for (let r = 0; r < values.length; r++) {
    const first = String(values[r]?.[0] || "").trim().toUpperCase();
    const cfg = SITE_CONFIGS.find((c) => c.headerTitle === first);
    if (cfg) markers.push({ site: cfg.site, fillHex: cfg.fillHex, bannerRow: r });
  }
  return markers.map((m, idx) => {
    const nextBanner = markers[idx + 1]?.bannerRow ?? values.length;
    const headerRow = m.bannerRow + 1;
    const dataStartRow = m.bannerRow + 2;
    let dataEndRow = nextBanner;
    // Trim trailing empty spacer rows before the next banner
    while (dataEndRow > dataStartRow && !(values[dataEndRow - 1] || []).some((c) => String(c || "").trim() !== "")) {
      dataEndRow--;
    }
    return {
      site: m.site,
      fillHex: m.fillHex,
      bannerRow: m.bannerRow,
      headerRow,
      dataStartRow,
      dataEndRow,
    };
  });
}

function rowValuesForSheet(r: SalesReportRow): (string | number)[] {
  return [
    r.dateDisplay,
    r.salesperson,
    r.callsOutgoing,
    r.callsIncoming,
    r.qualified,
    r.disqualified,
    r.inProgress,
    r.visits,
  ];
}

/**
 * Idempotently upserts today's 4-site rows into the monthly Google Sheet tab.
 * Updates existing rows for `day` in place; otherwise inserts new rows at the end of each site section
 * with matching site fill color (alternating shaded/white day bands like the uploaded Dec 2026 sheet).
 */
export async function syncDailySalesSheet(
  env: Env,
  day: string,
  rows: SalesReportRow[],
): Promise<{ spreadsheetId: string; tabName: string; updated: number; inserted: number }> {
  if (isAppsScriptBridgeConfigured(env)) {
    const tabName = sheetTabNameForDay(day);
    const bannerTitle = sheetBannerTitleForDay(day);
    const dateDisplay = formatDateDDMMYYYY(day);
    const res = await callAppsScriptBridge<{
      spreadsheetId?: string;
      tabName?: string;
      updated?: number;
      inserted?: number;
    }>(env, {
      action: "sync",
      day,
      tabName,
      bannerTitle,
      dateDisplay,
      siteConfigs: SITE_CONFIGS,
      rows,
    });
    return {
      spreadsheetId: res.spreadsheetId || env.GOOGLE_SHEETS_SPREADSHEET_ID || "",
      tabName: res.tabName || tabName,
      updated: Number(res.updated || 0),
      inserted: Number(res.inserted || 0),
    };
  }

  const spreadsheetId = env.GOOGLE_SHEETS_SPREADSHEET_ID;
  const creds = parseServiceAccount(env);
  if (!spreadsheetId || !creds) {
    throw new Error("Google Sheets is not configured (set GOOGLE_SHEETS_WEBAPP_URL or GOOGLE_SERVICE_ACCOUNT_JSON).");
  }

  const token = await getGoogleAccessToken(creds);
  const { sheetId, tabName } = await ensureMonthlyTab(token, spreadsheetId, day);
  const readRes = await sheetsFetch<{ values?: string[][] }>(
    token,
    `${SHEETS_BASE}/${encodeURIComponent(spreadsheetId)}/values/${encodeURIComponent(`'${tabName}'!A1:H500`)}?valueRenderOption=FORMATTED_VALUE`,
  );
  const values = readRes.values || [];
  const sections = locateSiteSections(values);
  const dateDisplay = formatDateDDMMYYYY(day);
  const dayNum = Number(day.split("-")[2] || "1");

  let updated = 0;
  let inserted = 0;
  // Process sections from BOTTOM to TOP so inserting rows in lower sections doesn't shift upper row indices!
  const reversed = [...sections].sort((a, b) => b.bannerRow - a.bannerRow);
  const valueUpdates: { range: string; values: (string | number)[][] }[] = [];
  const styleRequests: Record<string, unknown>[] = [];

  // Track cumulative row shifts for valueUpdates if we insert rows (we run inserts first bottom-to-top!).
  const insertOps: { section: SectionBounds; toInsert: SalesReportRow[] }[] = [];
  const existingUpdates: { rowIdx: number; row: SalesReportRow; section: SectionBounds }[] = [];

  for (const sec of sections) {
    const siteRows = rows.filter((r) => r.site === sec.site);
    const toInsert: SalesReportRow[] = [];
    for (const r of siteRows) {
      let foundRow = -1;
      for (let i = sec.dataStartRow; i < sec.dataEndRow; i++) {
        const cellDate = String(values[i]?.[0] || "").trim();
        const cellAgent = canonicalAgentKey(values[i]?.[1]);
        if (cellDate === dateDisplay && cellAgent === r.agentKey) {
          foundRow = i;
          break;
        }
      }
      if (foundRow >= 0) {
        existingUpdates.push({ rowIdx: foundRow, row: r, section: sec });
      } else {
        toInsert.push(r);
      }
    }
    if (toInsert.length > 0) insertOps.push({ section: sec, toInsert });
  }

  // First execute all row insertions bottom-to-top so indices stay exact.
  if (insertOps.length > 0) {
    const insertRequests: Record<string, unknown>[] = [];
    for (const sec of reversed) {
      const op = insertOps.find((o) => o.section.site === sec.site);
      if (!op) continue;
      insertRequests.push({
        insertDimension: {
          range: {
            sheetId,
            dimension: "ROWS",
            startIndex: sec.dataEndRow,
            endIndex: sec.dataEndRow + op.toInsert.length,
          },
          inheritFromBefore: false,
        },
      });
    }
    await sheetsFetch(
      token,
      `${SHEETS_BASE}/${encodeURIComponent(spreadsheetId)}:batchUpdate`,
      { method: "POST", body: JSON.stringify({ requests: insertRequests }) },
    );

    // Re-read grid to get exact post-insert row coordinates cleanly.
    const postRead = await sheetsFetch<{ values?: string[][] }>(
      token,
      `${SHEETS_BASE}/${encodeURIComponent(spreadsheetId)}/values/${encodeURIComponent(`'${tabName}'!A1:H500`)}?valueRenderOption=FORMATTED_VALUE`,
    );
    const postValues = postRead.values || [];
    const postSections = locateSiteSections(postValues);

    for (const sec of postSections) {
      const op = insertOps.find((o) => o.section.site === sec.site);
      if (!op) continue;
      // Newly inserted blank rows sit immediately at sec.dataEndRow
      const startRow = sec.dataEndRow;
      const start1 = startRow + 1;
      const end1 = startRow + op.toInsert.length;
      valueUpdates.push({
        range: `'${tabName}'!A${start1}:H${end1}`,
        values: op.toInsert.map(rowValuesForSheet),
      });
      const fill = dayNum % 2 === 1 ? hexToRgb(sec.fillHex) : { red: 1, green: 1, blue: 1 };
      styleRequests.push({
        repeatCell: {
          range: { sheetId, startRowIndex: startRow, endRowIndex: end1, startColumnIndex: 0, endColumnIndex: 8 },
          cell: {
            userEnteredFormat: {
              backgroundColor: fill,
              textFormat: { bold: false },
            },
          },
          fields: "userEnteredFormat(backgroundColor,textFormat)",
        },
      });
      inserted += op.toInsert.length;
    }

    // Re-locate existing updates after shifts
    for (const u of existingUpdates) {
      const postSec = postSections.find((s) => s.site === u.section.site);
      if (!postSec) continue;
      for (let i = postSec.dataStartRow; i < postSec.dataEndRow; i++) {
        if (String(postValues[i]?.[0] || "").trim() === dateDisplay && canonicalAgentKey(postValues[i]?.[1]) === u.row.agentKey) {
          valueUpdates.push({
            range: `'${tabName}'!A${i + 1}:H${i + 1}`,
            values: [rowValuesForSheet(u.row)],
          });
          updated++;
          break;
        }
      }
    }
  } else {
    for (const u of existingUpdates) {
      valueUpdates.push({
        range: `'${tabName}'!A${u.rowIdx + 1}:H${u.rowIdx + 1}`,
        values: [rowValuesForSheet(u.row)],
      });
      updated++;
    }
  }

  if (valueUpdates.length > 0) {
    await sheetsFetch(
      token,
      `${SHEETS_BASE}/${encodeURIComponent(spreadsheetId)}/values:batchUpdate`,
      {
        method: "POST",
        body: JSON.stringify({ valueInputOption: "USER_ENTERED", data: valueUpdates }),
      },
    );
  }
  if (styleRequests.length > 0) {
    await sheetsFetch(
      token,
      `${SHEETS_BASE}/${encodeURIComponent(spreadsheetId)}:batchUpdate`,
      { method: "POST", body: JSON.stringify({ requests: styleRequests }) },
    );
  }

  return { spreadsheetId, tabName, updated, inserted };
}

function toNum(v: string | undefined): number {
  const n = Number(String(v ?? "").replace(/[^\d.-]/g, ""));
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : 0;
}

/**
 * Reads back `day`'s rows directly from the Google Sheet so the WhatsApp report is always drafted
 * from the exact sheet data (preserving any manual manager adjustments made in Google Sheets!).
 */
export async function readDayRowsFromSheet(env: Env, day: string): Promise<SalesReportRow[] | null> {
  if (isAppsScriptBridgeConfigured(env)) {
    const tabName = sheetTabNameForDay(day);
    const dateDisplay = formatDateDDMMYYYY(day);
    const res = await callAppsScriptBridge<{ matched?: boolean; rows?: SalesReportRow[] }>(env, {
      action: "read",
      day,
      tabName,
      dateDisplay,
      siteConfigs: SITE_CONFIGS,
    });
    if (!res.matched || !Array.isArray(res.rows) || res.rows.length === 0) return null;
    return res.rows.map((r) => ({
      day,
      dateDisplay,
      site: r.site,
      salesperson: r.salesperson,
      shortName: r.shortName,
      agentKey: r.agentKey,
      callsOutgoing: toNum(String(r.callsOutgoing ?? 0)),
      callsIncoming: toNum(String(r.callsIncoming ?? 0)),
      qualified: toNum(String(r.qualified ?? 0)),
      disqualified: toNum(String(r.disqualified ?? 0)),
      inProgress: toNum(String(r.inProgress ?? 0)),
      visits: toNum(String(r.visits ?? 0)),
    }));
  }

  const spreadsheetId = env.GOOGLE_SHEETS_SPREADSHEET_ID;
  const creds = parseServiceAccount(env);
  if (!spreadsheetId || !creds) return null;

  const token = await getGoogleAccessToken(creds);
  const tabName = sheetTabNameForDay(day);
  let values: string[][];
  try {
    const res = await sheetsFetch<{ values?: string[][] }>(
      token,
      `${SHEETS_BASE}/${encodeURIComponent(spreadsheetId)}/values/${encodeURIComponent(`'${tabName}'!A1:H500`)}?valueRenderOption=FORMATTED_VALUE`,
    );
    values = res.values || [];
  } catch {
    return null;
  }

  const sections = locateSiteSections(values);
  if (!sections.length) return null;
  const dateDisplay = formatDateDDMMYYYY(day);
  const out: SalesReportRow[] = [];
  let matchedAny = false;

  for (const cfg of SITE_CONFIGS) {
    const sec = sections.find((s) => s.site === cfg.site);
    for (const ag of cfg.agents) {
      let matched: string[] | null = null;
      if (sec) {
        for (let i = sec.dataStartRow; i < sec.dataEndRow; i++) {
          const r = values[i] || [];
          if (String(r[0] || "").trim() === dateDisplay && canonicalAgentKey(r[1]) === ag.agentKey) {
            matched = r;
            matchedAny = true;
            break;
          }
        }
      }
      out.push({
        day,
        dateDisplay,
        site: cfg.site,
        salesperson: ag.fullName,
        shortName: ag.shortName,
        agentKey: ag.agentKey,
        callsOutgoing: matched ? toNum(matched[2]) : 0,
        callsIncoming: matched ? toNum(matched[3]) : 0,
        qualified: matched ? toNum(matched[4]) : 0,
        disqualified: matched ? toNum(matched[5]) : 0,
        inProgress: matched ? toNum(matched[6]) : 0,
        visits: matched ? toNum(matched[7]) : 0,
      });
    }
  }

  return matchedAny ? out : null;
}
