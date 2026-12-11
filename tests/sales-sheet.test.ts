import { describe, expect, it, vi } from "vitest";
import { handleB2bLeadEventWebhook, handleInboundB2bEmail, handleSalesSheetTrigger, runDailySalesSheetPipeline } from "../worker/src/api/sales-sheet";
import type { Env } from "../worker/src/env";
import { googleSheetsMode, isGoogleSheetsConfigured, locateSiteSections } from "../worker/src/sales-sheet/google-sheets";
import {
  buildDailySalesRows,
  canonicalAgentName,
  formatWhatsAppSalesReport,
  inferSiteFromText,
  SITE_CONFIGS,
  type SalesReportRow,
} from "../worker/src/sales-sheet/report";
import { parseWhatsAppRecipients, sendWhatsAppSalesReport } from "../worker/src/sales-sheet/whatsapp";
import { extractXlsxAttachmentsFromMime, parseB2bBricksXlsx, parseB2bVisitDay } from "../worker/src/sales-sheet/xlsx";

const sqliteModule = "node:sqlite";
const fsModule = "node:fs";
const sqlite = await import(/* @vite-ignore */ sqliteModule).catch(() => null);
const fs = await import(/* @vite-ignore */ fsModule).catch(() => null);

/** Builds a valid stored-method ZIP (.xlsx) buffer in pure JS for testing without external deps. */
function buildStoredZip(files: Record<string, string>): ArrayBuffer {
  const enc = new TextEncoder();
  const localParts: Uint8Array[] = [];
  const centralParts: Uint8Array[] = [];
  let offset = 0;

  for (const [name, content] of Object.entries(files)) {
    const nameBytes = enc.encode(name);
    const dataBytes = enc.encode(content);
    const lh = new Uint8Array(30 + nameBytes.length + dataBytes.length);
    const ldv = new DataView(lh.buffer);
    ldv.setUint32(0, 0x04034b50, true);
    ldv.setUint16(4, 20, true);
    ldv.setUint16(8, 0, true); // stored
    ldv.setUint32(18, dataBytes.length, true);
    ldv.setUint32(22, dataBytes.length, true);
    ldv.setUint16(26, nameBytes.length, true);
    lh.set(nameBytes, 30);
    lh.set(dataBytes, 30 + nameBytes.length);
    localParts.push(lh);

    const ch = new Uint8Array(46 + nameBytes.length);
    const cdv = new DataView(ch.buffer);
    cdv.setUint32(0, 0x02014b50, true);
    cdv.setUint16(4, 20, true);
    cdv.setUint16(6, 20, true);
    cdv.setUint16(10, 0, true);
    cdv.setUint32(20, dataBytes.length, true);
    cdv.setUint32(24, dataBytes.length, true);
    cdv.setUint16(28, nameBytes.length, true);
    cdv.setUint32(42, offset, true);
    ch.set(nameBytes, 46);
    centralParts.push(ch);

    offset += lh.length;
  }

  const cdSize = centralParts.reduce((s, p) => s + p.length, 0);
  const eocd = new Uint8Array(22);
  const edv = new DataView(eocd.buffer);
  edv.setUint32(0, 0x06054b50, true);
  edv.setUint16(8, Object.keys(files).length, true);
  edv.setUint16(10, Object.keys(files).length, true);
  edv.setUint32(12, cdSize, true);
  edv.setUint32(16, offset, true);

  const total = offset + cdSize + eocd.length;
  const out = new Uint8Array(total);
  let pos = 0;
  for (const p of [...localParts, ...centralParts, eocd]) {
    out.set(p, pos);
    pos += p.length;
  }
  return out.buffer;
}

function makeSimpleXlsx(rows: (string | number)[][]): ArrayBuffer {
  const xmlRows = rows.map((r, rIdx) => {
    const cells = r.map((val, cIdx) => {
      const col = String.fromCharCode(65 + cIdx);
      const ref = `${col}${rIdx + 1}`;
      if (typeof val === "number") return `<c r="${ref}"><v>${val}</v></c>`;
      const esc = String(val).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
      return `<c r="${ref}" t="inlineStr"><is><t>${esc}</t></is></c>`;
    }).join("");
    return `<row r="${rIdx + 1}">${cells}</row>`;
  }).join("");
  return buildStoredZip({
    "xl/worksheets/sheet1.xml": `<?xml version="1.0" encoding="UTF-8"?><worksheet><sheetData>${xmlRows}</sheetData></worksheet>`,
  });
}

function createFixture() {
  const db = new sqlite.DatabaseSync(":memory:");
  for (const file of ["0001_init.sql", "0002_call_deletion.sql", "0003_mcube_calls.sql", "0004_agent_summary_and_actions.sql", "0005_sales_daily_sheet.sql"]) {
    const sqlUrl = new URL(`../migrations/${file}`, import.meta.url);
    db.exec(fs.readFileSync(sqlUrl, "utf8"));
  }
  const wrap = (sql: string, args: unknown[] = []) => ({
    bind: (...a: unknown[]) => wrap(sql, a),
    first: async <T = Record<string, unknown>>() => (db.prepare(sql).get(...args) as T | undefined) ?? null,
    all: async <T = Record<string, unknown>>() => ({ results: db.prepare(sql).all(...args) as T[] }),
    run: async () => ({ meta: { changes: Number(db.prepare(sql).run(...args).changes ?? 0) } }),
  });
  const DB = {
    prepare: (sql: string) => wrap(sql),
    batch: async (stmts: { run: () => Promise<{ meta: { changes: number } }> }[]) => {
      const out = [];
      for (const s of stmts) out.push(await s.run());
      return out;
    },
  } as unknown as D1Database;
  db.prepare("INSERT INTO companies (id, name, created_at) VALUES ('co_1', 'One Group', ?)").run(Date.now());
  return { db, DB };
}

describe("Daily Sales Sheet formatting & helpers", () => {
  it("formats the exact 09 Dec WhatsApp Sales Report template character-for-character", () => {
    const rows: SalesReportRow[] = [
      { day: "2026-12-09", dateDisplay: "09/12/2026", site: "Mohali", salesperson: "Tarun Chauhan", shortName: "Tarun", agentKey: "tarun chauhan", callsOutgoing: 5, callsIncoming: 5, qualified: 0, disqualified: 6, inProgress: 4, visits: 0 },
      { day: "2026-12-09", dateDisplay: "09/12/2026", site: "Mohali", salesperson: "Komal Thakur", shortName: "Komal", agentKey: "komal thakur", callsOutgoing: 4, callsIncoming: 2, qualified: 0, disqualified: 5, inProgress: 4, visits: 0 },
      { day: "2026-12-09", dateDisplay: "09/12/2026", site: "Mohali", salesperson: "Manmohan", shortName: "Manmohan", agentKey: "manmohan", callsOutgoing: 43, callsIncoming: 0, qualified: 0, disqualified: 26, inProgress: 5, visits: 0 },
      { day: "2026-12-09", dateDisplay: "09/12/2026", site: "Rohtak", salesperson: "Amit Kumar", shortName: "Amit", agentKey: "amit kumar", callsOutgoing: 26, callsIncoming: 5, qualified: 0, disqualified: 2, inProgress: 18, visits: 3 },
      { day: "2026-12-09", dateDisplay: "09/12/2026", site: "Rohtak", salesperson: "Devender", shortName: "Devender", agentKey: "devender", callsOutgoing: 0, callsIncoming: 0, qualified: 0, disqualified: 0, inProgress: 0, visits: 0 },
      { day: "2026-12-09", dateDisplay: "09/12/2026", site: "Bahadurgarh", salesperson: "Devender", shortName: "Devender", agentKey: "devender", callsOutgoing: 15, callsIncoming: 1, qualified: 0, disqualified: 7, inProgress: 9, visits: 0 },
      { day: "2026-12-09", dateDisplay: "09/12/2026", site: "Gurugram", salesperson: "Manmohan", shortName: "Manmohan", agentKey: "manmohan", callsOutgoing: 0, callsIncoming: 0, qualified: 0, disqualified: 0, inProgress: 0, visits: 0 },
    ];

    const expected = [
      "📊 Sales Report | 09 Dec",
      "🏠🔥 SITE VISITS TODAY: 3 🔥",
      "✅ Amit Kumar (Rohtak): 3",
      "",
      "📍 Mohali (Visits: 0)",
      "* Tarun: Calls Out 5, In 5 | Disqualified 6 | Progress 4 | Visits 0",
      "* Komal: Calls Out 4, In 2 | Disqualified 5 | Progress 4 | Visits 0",
      "* Manmohan: Calls Out 43, In 0 | Disqualified 26 | Progress 5 | Visits 0",
      "",
      "📍 Rohtak (Visits: 3)",
      "* Amit: Calls Out 26, In 5 | Disqualified 2 | Progress 18 | Visits 3",
      "* Devender: Calls Out 0, In 0 | Disqualified 0 | Progress 0 | Visits 0",
      "",
      "📍 Bahadurgarh (Visits: 0)",
      "* Devender: Calls Out 15, In 1 | Disqualified 7 | Progress 9 | Visits 0",
      "",
      "📍 Gurugram (Visits: 0)",
      "* Manmohan: Calls Out 0, In 0 | Disqualified 0 | Progress 0 | Visits 0",
      "",
      "🏆 Total (Visits: 3)",
      "Calls Out 93, In 13",
    ].join("\n");

    expect(formatWhatsAppSalesReport("2026-12-09", rows)).toBe(expected);
  });

  it("normalizes agent aliases, infers One Group sites, parses B2B dates, and locates sheet sections", () => {
    expect(canonicalAgentName("Devendra")).toBe("Devender");
    expect(canonicalAgentName("Komal")).toBe("Komal Thakur");
    expect(canonicalAgentName("manmohan jha")).toBe("Manmohan");
    expect(inferSiteFromText("The Clermont, Sector 98")).toBe("Mohali");
    expect(inferSiteFromText("One City Sector 27A Rohtak")).toBe("Rohtak");
    expect(inferSiteFromText("One City Sector 42 Bahadurgarh")).toBe("Bahadurgarh");
    expect(inferSiteFromText("The Saavira Sector 48-Gurgaon")).toBe("Gurugram");
    expect(parseB2bVisitDay("9/27/2026 4:30:00 PM")).toBe("2026-09-27");
    expect(parseB2bVisitDay("12/09/2026 10:15:00 AM")).toBe("2026-12-09");
    expect(parseWhatsAppRecipients("+91 98123-45678, 9310592156")).toEqual(["919812345678", "919310592156"]);

    const grid: string[][] = [
      ["SALES TEAM DAILY REPORT DECEMBER 2026"],
      [],
      ["MOHALI"],
      ["Date", "Salesperson"],
      ["09/12/2026", "Tarun Chauhan"],
      [],
      ["ROHTAK"],
      ["Date", "Salesperson"],
      ["09/12/2026", "Amit Kumar"],
    ];
    const secs = locateSiteSections(grid);
    expect(secs).toHaveLength(2);
    expect(secs[0]).toMatchObject({ site: "Mohali", dataStartRow: 4, dataEndRow: 5 });
    expect(secs[1]).toMatchObject({ site: "Rohtak", dataStartRow: 8, dataEndRow: 9 });
    expect(SITE_CONFIGS.map((s) => s.site)).toEqual(["Mohali", "Rohtak", "Bahadurgarh", "Gurugram"]);
  });
});

describe.skipIf(!sqlite)("B2BBricks XLSX parsing, email ingest, MCube merge, and WhatsApp send", () => {
  it("parses B2BBricks CRM Productivity & Visit Summary .xlsx files via MIME email and merges with ALL MCube calls", async () => {
    const { db, DB } = createFixture();
    const env = { DB, B2B_INGEST_SECRET: "sec123" } as unknown as Env;
    const day = "2026-12-10";
    const callTs = Date.parse("2026-12-10T11:30:00+05:30");

    // Seed MCube calls: include BOTH ANSWER and BUSY/CANCEL to confirm ALL calls are counted
    const insertCall = (id: string, agent: string, dir: "in" | "out", dial: string, summary = "") => {
      db.prepare(
        `INSERT INTO mcube_calls (
           id, company_id, mcube_call_id, direction, dialstatus, agent_name,
           customer_phone_raw, started_at, duration_sec, ingest_source, status, summary, created_at, updated_at
         ) VALUES (?, 'co_1', ?, ?, ?, ?, '9876543210', ?, 30, 'poll', 'done', ?, ?, ?)`,
      ).run(id, `mc_${id}`, dir, dial, agent, callTs, summary, callTs, callTs);
    };

    insertCall("c1", "Amit Kumar", "out", "ANSWER");
    insertCall("c2", "Amit Kumar", "out", "BUSY");
    insertCall("c3", "Amit Kumar", "in", "CANCEL");
    insertCall("c4", "Devender", "out", "ANSWER", "One City Sector 42 Bahadurgarh plots");
    insertCall("c5", "Devender", "in", "ANSWER", "Shop rates in Sector 27A Rohtak");
    insertCall("c6", "manmohan jha", "out", "BUSY");

    // Build two real B2BBricks .xlsx files
    const prodXlsx = makeSimpleXlsx([
      ["NAME", "TOTAL", "INPROGRESS", "NEW", "QUALIFIED", "DISQUALIFIED", "SITEVISITS", "CALLS"],
      ["Amit Kumar", 10, 12, 0, 1, 2, 0, 15],
      ["Devendra", 8, 9, 0, 0, 7, 0, 11],
      ["Manmohan Jha", 5, 5, 0, 0, 26, 0, 17],
    ]);
    const visitXlsx = makeSimpleXlsx([
      ["FullName", "VisitStartTime", "VisitStatusText", "SiteName", "SiteAddress", "EmployeeName"],
      ["Buyer A", "12/10/2026 11:00:00 AM", "Completed", "One City Sector 27A Rohtak", "Rohtak", "Amit Kumar"],
      ["Buyer B", "12/10/2026 2:30:00 PM", "Completed", "The Clermont", "Sector 98 Mohali", "Tarun Chauhan"],
      ["Buyer C", "12/09/2026 4:00:00 PM", "Completed", "The Clermont", "Sector 98 Mohali", "Tarun Chauhan"], // yesterday -> ignored
    ]);

    const parsedProd = await parseB2bBricksXlsx(prodXlsx, day);
    expect(parsedProd.reportKind).toBe("crm_productivity");
    const parsedVisits = await parseB2bBricksXlsx(visitXlsx, day);
    expect(parsedVisits.reportKind).toBe("visit_summary");
    expect(parsedVisits.metrics).toHaveLength(2);

    // Wrap both inside a raw MIME email and test Cloudflare Email Worker ingestion
    const toB64 = (buf: ArrayBuffer) => Buffer.from(buf).toString("base64");
    const mime = [
      'Content-Type: multipart/mixed; boundary="BOUND123"',
      "",
      "--BOUND123",
      'Content-Type: application/vnd.openxmlformats-officedocument.spreadsheetml.sheet; name="DAILY_CRM_PRODUCTIVITY.xlsx"',
      "Content-Transfer-Encoding: base64",
      'Content-Disposition: attachment; filename="DAILY_CRM_PRODUCTIVITY.xlsx"',
      "",
      toB64(prodXlsx),
      "--BOUND123",
      'Content-Type: application/vnd.openxmlformats-officedocument.spreadsheetml.sheet; name="VISIT_REPORT_SUMMARY.xlsx"',
      "Content-Transfer-Encoding: base64",
      'Content-Disposition: attachment; filename="VISIT_REPORT_SUMMARY.xlsx"',
      "",
      toB64(visitXlsx),
      "--BOUND123--",
    ].join("\r\n");

    expect(extractXlsxAttachmentsFromMime(mime)).toHaveLength(2);
    // Run via pipeline ingest using explicit date helper
    const { upsertB2bMetrics } = await import("../worker/src/sales-sheet/report");
    await upsertB2bMetrics(env, "co_1", day, parsedProd.metrics, "email_xlsx");
    await upsertB2bMetrics(env, "co_1", day, parsedVisits.metrics, "email_xlsx");

    const built = await buildDailySalesRows(env, "co_1", day);
    expect(built.b2bSynced).toBe(true);
    const amit = built.rows.find((r) => r.site === "Rohtak" && r.agentKey === "amit kumar")!;
    expect(amit.callsOutgoing).toBe(2); // ANSWER + BUSY both counted!
    expect(amit.callsIncoming).toBe(1); // CANCEL also counted!
    expect(amit.qualified).toBe(1);
    expect(amit.disqualified).toBe(2);
    expect(amit.inProgress).toBe(12);
    expect(amit.visits).toBe(1); // From VISIT REPORT SUMMARY

    const devBah = built.rows.find((r) => r.site === "Bahadurgarh" && r.agentKey === "devender")!;
    const devRoh = built.rows.find((r) => r.site === "Rohtak" && r.agentKey === "devender")!;
    expect(devBah.callsOutgoing).toBe(1);
    expect(devRoh.callsIncoming).toBe(1); // Routed to Rohtak from Sector 27A summary!
    expect(devBah.disqualified).toBe(7);

    const tarun = built.rows.find((r) => r.site === "Mohali" && r.agentKey === "tarun chauhan")!;
    expect(tarun.visits).toBe(1); // Only 12/10 visit counted, 12/09 ignored

    // Verify B2BBricks Conversation API webhook increments counts too
    const req = new Request("https://x/api/integrations/b2bbricks/lead-event?token=sec123", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ EmployeeName: "Komal", FollowUpStatusText: "Disqualified", ProjectName: "The Clermont" }),
    });
    const wh = await handleB2bLeadEventWebhook(env, req, new URL(req.url));
    expect(wh).toMatchObject({ ok: true, agent: "Komal Thakur", site: "Mohali", incremented: "disqualified" });

    // Confirm handleInboundB2bEmail runs cleanly end-to-end
    const mailRes = await handleInboundB2bEmail(mime, env);
    expect(mailRes.attachments).toBe(2);
  });

  it("sends official Meta WhatsApp Cloud API messages to individual recipients and persists audit run", async () => {
    const { DB } = createFixture();
    const env = {
      DB,
      WA_ACCESS_TOKEN: "wa_test_tok",
      WA_PHONE_NUMBER_ID: "123456789",
      WA_REPORT_RECIPIENTS: "9812345678, +919310592156",
    } as unknown as Env;

    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      new Response(JSON.stringify({ messages: [{ id: "wamid.test1" }] }), { status: 200 }),
    );

    const sent = await sendWhatsAppSalesReport(env, "📊 Sales Report | 10 Dec");
    expect(sent.sent).toBe(2);
    expect(sent.failed).toBe(0);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const firstCallUrl = String(fetchMock.mock.calls[0]?.[0]);
    expect(firstCallUrl).toContain("https://graph.facebook.com/v21.0/123456789/messages");

    const run = await runDailySalesSheetPipeline(env, "co_1", "2026-12-10", { syncSheet: false, sendWhatsApp: true });
    expect(run.whatsapp.sent).toBe(2);
    expect(run.whatsapp_text).toContain("📊 Sales Report | 10 Dec");
    fetchMock.mockRestore();
  });

  it("syncs and reads back via Google Apps Script Web App bridge and drafts WhatsApp from live Sheet values", async () => {
    const { DB } = createFixture();
    const env = {
      DB,
      B2B_INGEST_SECRET: "bridge_sec",
      GOOGLE_SHEETS_SPREADSHEET_ID: "sheet_123",
      GOOGLE_SHEETS_WEBAPP_URL: "https://script.google.com/macros/s/demo/exec",
    } as unknown as Env;

    expect(isGoogleSheetsConfigured(env)).toBe(true);
    expect(googleSheetsMode(env)).toBe("apps_script");

    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      const payload = JSON.parse(String(init?.body || "{}")) as { action: string; secret: string };
      expect(payload.secret).toBe("bridge_sec");
      if (payload.action === "sync") {
        return new Response(JSON.stringify({ ok: true, spreadsheetId: "sheet_123", tabName: "Dec 2026", updated: 0, inserted: 7 }), { status: 200 });
      }
      // Simulate manager manually adjusting Amit Kumar's visits to 4 directly inside Google Sheets
      return new Response(JSON.stringify({
        ok: true,
        matched: true,
        rows: [
          { day: "2026-12-10", dateDisplay: "10/12/2026", site: "Rohtak", salesperson: "Amit Kumar", shortName: "Amit", agentKey: "amit kumar", callsOutgoing: 12, callsIncoming: 3, qualified: 1, disqualified: 2, inProgress: 8, visits: 4 },
        ],
      }), { status: 200 });
    });

    const req = new Request("https://x/api/integrations/sales-sheet/run?secret=bridge_sec", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ day: "2026-12-10", sync_sheet: true, send_whatsapp: false }),
    });
    const out = await handleSalesSheetTrigger(env, req, new URL(req.url));
    expect(out.sheet.synced).toBe(true);
    expect(out.data_source).toBe("google_sheet");
    expect(out.whatsapp_text).toContain("🏠🔥 SITE VISITS TODAY: 4 🔥");
    expect(out.whatsapp_text).toContain("✅ Amit Kumar (Rohtak): 4");
    expect(out.config.google_sheets_mode).toBe("apps_script");
    fetchMock.mockRestore();
  });

  it("parses B2BBricks x:-prefixed OpenXML worksheets and includes Missed Calls Today", async () => {
    const xml = `<?xml version="1.0" encoding="utf-8"?><x:worksheet xmlns:x="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><x:sheetData><x:row r="1"><x:c r="A1" t="str"><x:v>Name</x:v></x:c><x:c r="B1" t="str"><x:v>Incoming Calls Today</x:v></x:c><x:c r="C1" t="str"><x:v>Outgoing Calls Today</x:v></x:c><x:c r="D1" t="str"><x:v>Missed Calls Today</x:v></x:c><x:c r="E1" t="str"><x:v>Site Visits Today</x:v></x:c></x:row><x:row r="2"><x:c r="A2" t="str"><x:v>Devendra</x:v></x:c><x:c r="B2" t="str"><x:v>3</x:v></x:c><x:c r="C2" t="str"><x:v>8</x:v></x:c><x:c r="D2" t="str"><x:v>1</x:v></x:c><x:c r="E2" t="str"><x:v>0</x:v></x:c></x:row></x:sheetData></x:worksheet>`;
    const buf = buildStoredZip({ "xl/worksheets/sheet1.xml": xml });
    const parsed = await parseB2bBricksXlsx(buf, "2026-12-11");
    expect(parsed.reportKind).toBe("employee_summary");
    expect(parsed.metrics).toHaveLength(1);
    expect(parsed.metrics[0]).toMatchObject({ agentName: "Devender", callsInB2b: 4, callsOutB2b: 8 });
  });
});
