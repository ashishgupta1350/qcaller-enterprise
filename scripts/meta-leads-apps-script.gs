/**
 * Sends new Meta ad leads from this Google Sheet to QCaller. Meta's own Google Sheets integration adds the rows.
 * Runs on Google's servers every minute; no computer has to be on. It only reads the sheet and never changes it.
 *
 * Setup (Extensions -> Apps Script, inside the sheet):
 *   1. Paste this file and save.
 *   2. Project Settings -> Script Properties:
 *        CRM_URL       = the CRM's address, for example https://example.workers.dev
 *        INTAKE_SECRET = the same value as LEAD_INTAKE_SECRET on the CRM
 *        SHEET_NAME    = read only this tab (optional; otherwise every tab Meta fills is read, one per form)
 *   3. Run "setup" once and allow access.
 */

var BATCH = 50;

function setup() {
  ScriptApp.getProjectTriggers().forEach(function (trigger) {
    if (trigger.getHandlerFunction() === "sendNewLeads") ScriptApp.deleteTrigger(trigger);
  });
  ScriptApp.newTrigger("sendNewLeads").timeBased().everyMinutes(1).create();
  sendNewLeads();
}

function sendNewLeads() {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(1000)) return; // the previous run is still busy
  try {
    var props = PropertiesService.getScriptProperties();
    var url = (props.getProperty("CRM_URL") || "").replace(/\/+$/, "");
    var secret = (props.getProperty("INTAKE_SECRET") || "").trim();
    if (!/^https:\/\//.test(url) || !secret) throw new Error("Set CRM_URL and INTAKE_SECRET in Script Properties.");
    var book = SpreadsheetApp.getActiveSpreadsheet();
    var name = props.getProperty("SHEET_NAME");
    var sheets = name ? [book.getSheetByName(name)] : book.getSheets().filter(isLeadTab);
    if (!sheets.length || !sheets[0]) throw new Error(name ? "There is no tab named " + name + "." : "No tab has Meta leads yet.");
    var started = Date.now();
    sheets.forEach(function (sheet) { sendTab(sheet, props, url, secret, started); });
  } finally {
    lock.releaseLock();
  }
}

/** Meta's tabs have these columns; the person's own tabs are left alone. */
function isLeadTab(sheet) {
  if (!sheet.getLastColumn()) return false;
  var headers = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getDisplayValues()[0];
  return ["id", "created_time", "form_id"].every(function (header) { return headers.indexOf(header) !== -1; });
}

function sendTab(sheet, props, url, secret, started) {
  var lastRow = sheet.getLastRow();
  var lastColumn = sheet.getLastColumn();
  if (lastRow < 2 || !lastColumn) return;
  var key = "SENT_ROWS_" + sheet.getSheetId();
  var sent = Number(props.getProperty(key)) || 1; // row 1 holds the headers
  // Rows were deleted: send all of them again. The CRM adds each lead only once.
  if (sent > lastRow) sent = 1;
  var headers = sheet.getRange(1, 1, 1, lastColumn).getDisplayValues()[0];
  while (sent < lastRow && Date.now() - started < 40000) {
    var count = Math.min(BATCH, lastRow - sent);
    var rows = sheet.getRange(sent + 1, 1, count, lastColumn).getDisplayValues().map(function (values) {
      var row = {};
      headers.forEach(function (header, i) { if (header && values[i]) row[header] = values[i]; });
      return row;
    });
    var response = UrlFetchApp.fetch(url + "/api/integrations/leads", {
      method: "post",
      contentType: "application/json",
      headers: { Authorization: "Bearer " + secret },
      payload: JSON.stringify({ rows: rows }),
      muteHttpExceptions: true,
    });
    // Not marked as sent, so the next run tries these rows again.
    if (response.getResponseCode() !== 200) {
      throw new Error("CRM answered " + response.getResponseCode() + ": " + response.getContentText().slice(0, 200));
    }
    sent += count;
    props.setProperty(key, String(sent));
    console.log(response.getContentText());
  }
}
