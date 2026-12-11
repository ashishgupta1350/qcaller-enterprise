#!/usr/bin/env node
/**
 * One-time setup helper using your installed Google Workspace CLI (`gws`).
 * Creates the "One Group — Sales Team Daily Report" Google Sheet matching your Dec 2026 layout
 * and optionally shares it with your Cloudflare Worker's Google Service Account so daily updates
 * run 100% unattended on the server without needing your laptop.
 *
 * Usage (Windows PowerShell):
 *   cmd /c "gws auth login -s sheets,drive"
 *   node scripts/create-sales-sheet-gws.mjs --month 2026-12 --share-with your-sa@project.iam.gserviceaccount.com
 *   node scripts/create-sales-sheet-gws.mjs --share-only <spreadsheetId> --share-with your-sa@project.iam.gserviceaccount.com
 */
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const getArg = (flag, fallback) => {
  const idx = args.indexOf(flag);
  return idx >= 0 && args[idx + 1] ? args[idx + 1] : fallback;
};

if (args.includes("--help") || args.includes("-h")) {
  console.log("Usage:");
  console.log("  node scripts/create-sales-sheet-gws.mjs [--month YYYY-MM] [--title \"Sheet Title\"] [--share-with sa@project.iam.gserviceaccount.com]");
  console.log("  node scripts/create-sales-sheet-gws.mjs --share-only <spreadsheetId> --share-with sa@project.iam.gserviceaccount.com");
  process.exit(0);
}

const monthArg = getArg("--month", new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 7));
const shareWith = getArg("--share-with", "");
const shareOnlyId = getArg("--share-only", "");
const titleArg = getArg("--title", "One Group — Sales Team Daily Report");

const [yearStr, monStr] = monthArg.split("-");
const monIdx = Math.max(0, Math.min(11, Number(monStr) - 1));
const MONTH_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const MONTH_UPPER = ["JANUARY", "FEBRUARY", "MARCH", "APRIL", "MAY", "JUNE", "JULY", "AUGUST", "SEPTEMBER", "OCTOBER", "NOVEMBER", "DECEMBER"];
const tabName = `${MONTH_SHORT[monIdx]} ${yearStr}`;
const bannerTitle = `SALES TEAM DAILY REPORT ${MONTH_UPPER[monIdx]} ${yearStr}`;

function resolveGwsRunner() {
  if (process.platform === "win32") {
    const appData = process.env.APPDATA || "";
    const entry = path.join(appData, "npm", "node_modules", "@googleworkspace", "cli", "run.js");
    if (existsSync(entry)) return { cmd: process.execPath, prefix: [entry] };
    return { cmd: "cmd.exe", prefix: ["/c", "gws"] };
  }
  return { cmd: "gws", prefix: [] };
}

function gws(cliArgs) {
  const { cmd, prefix } = resolveGwsRunner();
  const out = execFileSync(cmd, [...prefix, ...cliArgs], { encoding: "utf8" });
  const jsonStart = out.indexOf("{");
  if (jsonStart < 0) throw new Error(`Unexpected gws output:\n${out}`);
  return JSON.parse(out.slice(jsonStart));
}

function shareSpreadsheet(spreadsheetId, email) {
  console.log(`Sharing sheet ${spreadsheetId} with Service Account: ${email}...`);
  gws([
    "drive", "permissions", "create",
    "--params", JSON.stringify({ fileId: spreadsheetId, sendNotificationEmail: false }),
    "--json", JSON.stringify({ type: "user", role: "writer", emailAddress: email }),
  ]);
  console.log("Shared successfully (writer access).");
}

if (shareOnlyId) {
  if (!shareWith) {
    console.error("Error: --share-only requires --share-with <service-account-email>");
    process.exit(1);
  }
  shareSpreadsheet(shareOnlyId, shareWith);
  process.exit(0);
}

function rgb(hex) {
  const h = hex.replace("#", "");
  return { red: parseInt(h.slice(0, 2), 16) / 255, green: parseInt(h.slice(2, 4), 16) / 255, blue: parseInt(h.slice(4, 6), 16) / 255 };
}

console.log(`Creating Google Sheet "${titleArg}" with tab "${tabName}" via gws CLI...`);
const created = gws([
  "sheets", "spreadsheets", "create",
  "--json", JSON.stringify({
    properties: { title: titleArg, timeZone: "Asia/Kolkata", locale: "en_GB" },
    sheets: [{ properties: { title: tabName, gridProperties: { rowCount: 250, columnCount: 8, frozenRowCount: 1 } } }],
  }),
]);

const spreadsheetId = created.spreadsheetId;
const sheetId = created.sheets?.[0]?.properties?.sheetId ?? 0;
console.log(`Created spreadsheetId: ${spreadsheetId}`);
console.log(`URL: https://docs.google.com/spreadsheets/d/${spreadsheetId}/edit`);

const SITES = [
  { title: "MOHALI", hex: "#9FC5E8" },
  { title: "ROHTAK", hex: "#B6D7A8" },
  { title: "BAHADURGARH", hex: "#F9CB9C" },
  { title: "GURUGRAM", hex: "#B4A7D6" },
];
const HEADERS = ["Date", "Salesperson", "Calls outgoing", "Calls incoming", "Qualified", "Disqualified", "In Progress", "Visits"];

const values = [[bannerTitle, "", "", "", "", "", "", ""], []];
const requests = [
  { mergeCells: { range: { sheetId, startRowIndex: 0, endRowIndex: 1, startColumnIndex: 0, endColumnIndex: 8 }, mergeType: "MERGE_ALL" } },
  {
    repeatCell: {
      range: { sheetId, startRowIndex: 0, endRowIndex: 1, startColumnIndex: 0, endColumnIndex: 8 },
      cell: { userEnteredFormat: { horizontalAlignment: "CENTER", textFormat: { bold: true, fontSize: 13 } } },
      fields: "userEnteredFormat(horizontalAlignment,textFormat)",
    },
  },
];

let row = 2;
for (const s of SITES) {
  values.push([s.title, "", "", "", "", "", "", ""]);
  values.push([...HEADERS]);
  values.push([]);
  requests.push(
    { mergeCells: { range: { sheetId, startRowIndex: row, endRowIndex: row + 1, startColumnIndex: 0, endColumnIndex: 8 }, mergeType: "MERGE_ALL" } },
    {
      repeatCell: {
        range: { sheetId, startRowIndex: row, endRowIndex: row + 1, startColumnIndex: 0, endColumnIndex: 8 },
        cell: { userEnteredFormat: { backgroundColor: rgb(s.hex), horizontalAlignment: "CENTER", textFormat: { bold: true, fontSize: 11 } } },
        fields: "userEnteredFormat(backgroundColor,horizontalAlignment,textFormat)",
      },
    },
    {
      repeatCell: {
        range: { sheetId, startRowIndex: row + 1, endRowIndex: row + 2, startColumnIndex: 0, endColumnIndex: 8 },
        cell: { userEnteredFormat: { backgroundColor: { red: 1, green: 1, blue: 1 }, textFormat: { bold: true } } },
        fields: "userEnteredFormat(backgroundColor,textFormat)",
      },
    },
  );
  row += 3;
}

gws([
  "sheets", "spreadsheets", "values", "update",
  "--params", JSON.stringify({ spreadsheetId, range: `'${tabName}'!A1:H${values.length}`, valueInputOption: "USER_ENTERED" }),
  "--json", JSON.stringify({ values }),
]);

gws([
  "sheets", "spreadsheets", "batchUpdate",
  "--params", JSON.stringify({ spreadsheetId }),
  "--json", JSON.stringify({ requests }),
]);

if (shareWith) {
  shareSpreadsheet(spreadsheetId, shareWith);
}

console.log("\nDone! Next step: set Wrangler secret GOOGLE_SHEETS_SPREADSHEET_ID to:", spreadsheetId);
