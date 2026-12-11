/**
 * One Group — Daily Sales Sheet Bridge & B2BBricks Gmail Auto-Forwarder
 * Host inside: "One Group — Sales Team Daily Report" (Extensions -> Apps Script) under owner@example.com.
 * Runs 100% on Google's servers 24/7 — no Google Cloud Console, no 2SV change, no laptop required.
 *
 * Script Properties (Project Settings -> Script Properties):
 *   WORKER_URL    = https://onecity-sales-report.nakul-149.workers.dev
 *   BRIDGE_SECRET = <same value as B2B_INGEST_SECRET / GOOGLE_SHEETS_WEBAPP_SECRET in Cloudflare>
 */

var HEADERS = ["Date", "Salesperson", "Calls outgoing", "Calls incoming", "Qualified", "Disqualified", "In Progress", "Visits"];

var SITE_STYLES = {
  Mohali:      { title: "MOHALI",      bannerHex: "#9FC5E8", fillHex: "#E8F1FA" },
  Rohtak:      { title: "ROHTAK",      bannerHex: "#B6D7A8", fillHex: "#EAF4E4" },
  Bahadurgarh: { title: "BAHADURGARH", bannerHex: "#F9CB9C", fillHex: "#FDF0E2" },
  Gurugram:    { title: "GURUGRAM",    bannerHex: "#B4A7D6", fillHex: "#EFEBF7" },
};

var AGENT_ALIASES = {
  "tarun": "tarun chauhan",
  "tarun chauhan": "tarun chauhan",
  "komal": "komal thakur",
  "komal thakur": "komal thakur",
  "manmohan": "manmohan",
  "manmohan jha": "manmohan",
  "amit": "amit kumar",
  "amit kumar": "amit kumar",
  "devender": "devender",
  "devendra": "devender",
  "devender kumar": "devender",
  "devendra kumar": "devender",
};

function getConfig_() {
  var props = PropertiesService.getScriptProperties();
  return {
    workerUrl: (props.getProperty("WORKER_URL") || "").replace(/\/+$/, ""),
    secret: (props.getProperty("BRIDGE_SECRET") || "").trim(),
  };
}

function canonicalAgentKey_(raw) {
  var clean = String(raw || "").trim().toLowerCase().replace(/\s+/g, " ");
  if (!clean) return "";
  return AGENT_ALIASES[clean] || clean;
}

function toInt_(v) {
  var n = Number(String(v == null ? "" : v).replace(/[^\d.-]/g, ""));
  return isFinite(n) && n >= 0 ? Math.round(n) : 0;
}

function jsonOut_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

function doGet() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  return jsonOut_({
    ok: true,
    service: "onecity-sales-sheet-bridge",
    spreadsheetId: ss.getId(),
    name: ss.getName(),
  });
}

function doPost(e) {
  try {
    var cfg = getConfig_();
    var body = JSON.parse((e && e.postData && e.postData.contents) || "{}");
    if (!cfg.secret || String(body.secret || "").trim() !== cfg.secret) {
      return jsonOut_({ ok: false, error: "Unauthorized" });
    }
    if (body.action === "sync") {
      return jsonOut_(handleSync_(body));
    }
    if (body.action === "read") {
      return jsonOut_(handleRead_(body));
    }
    return jsonOut_({ ok: false, error: "Unknown action: " + String(body.action || "") });
  } catch (err) {
    return jsonOut_({ ok: false, error: err && err.message ? err.message : String(err) });
  }
}

function ensureMonthlySheet_(ss, tabName, bannerTitle) {
  var sheet = ss.getSheetByName(tabName);
  if (!sheet) {
    sheet = ss.insertSheet(tabName, 0);
    setupMonthlyTemplate_(sheet, bannerTitle);
    // Clean up untouched default "Sheet1" if present
    var def = ss.getSheetByName("Sheet1");
    if (def && ss.getSheets().length > 1 && def.getLastRow() <= 1 && !def.getRange("A1").getValue()) {
      ss.deleteSheet(def);
    }
  } else {
    var vals = sheet.getRange(1, 1, Math.max(1, sheet.getLastRow()), 8).getDisplayValues();
    if (locateSections_(vals).length === 0) {
      sheet.clear();
      setupMonthlyTemplate_(sheet, bannerTitle);
    }
  }
  return sheet;
}

function setupMonthlyTemplate_(sheet, bannerTitle) {
  sheet.setFrozenRows(1);
  sheet.getRange(1, 1, 1, 8).merge()
    .setValue(bannerTitle)
    .setHorizontalAlignment("center")
    .setVerticalAlignment("middle")
    .setFontWeight("bold")
    .setFontSize(13)
    .setBackground("#F3F4F6");
  sheet.setRowHeight(1, 34);

  var sites = ["Mohali", "Rohtak", "Bahadurgarh", "Gurugram"];
  var row = 3; // 1-indexed (row 2 is blank spacer)
  for (var i = 0; i < sites.length; i++) {
    var style = SITE_STYLES[sites[i]];
    sheet.getRange(row, 1, 1, 8).merge()
      .setValue(style.title)
      .setHorizontalAlignment("center")
      .setVerticalAlignment("middle")
      .setFontWeight("bold")
      .setFontSize(11)
      .setBackground(style.bannerHex);
    sheet.setRowHeight(row, 26);

    sheet.getRange(row + 1, 1, 1, 8)
      .setValues([HEADERS])
      .setFontWeight("bold")
      .setBackground("#FFFFFF")
      .setBorder(false, false, true, false, false, false, "#CBD5E1", SpreadsheetApp.BorderStyle.SOLID);
    sheet.getRange(row + 1, 3, 1, 6).setHorizontalAlignment("right");
    row += 3; // banner + header + 1 spacer row
  }

  var widths = [110, 165, 115, 115, 95, 105, 105, 85];
  for (var c = 0; c < widths.length; c++) {
    sheet.setColumnWidth(c + 1, widths[c]);
  }
}

function locateSections_(values) {
  var titleToSite = {
    "MOHALI": "Mohali",
    "ROHTAK": "Rohtak",
    "BAHADURGARH": "Bahadurgarh",
    "GURUGRAM": "Gurugram",
  };
  var banners = [];
  for (var i = 0; i < values.length; i++) {
    var cell = String((values[i] && values[i][0]) || "").trim().toUpperCase();
    if (titleToSite[cell]) {
      banners.push({ site: titleToSite[cell], bannerIdx: i });
    }
  }
  var sections = [];
  for (var j = 0; j < banners.length; j++) {
    var b = banners[j];
    var nextBanner = j + 1 < banners.length ? banners[j + 1].bannerIdx : values.length;
    var headerIdx = b.bannerIdx + 1;
    var dataStartIdx = headerIdx + 1;
    // Last non-empty row inside this section (exclusive end index)
    var dataEndIdx = dataStartIdx;
    for (var r = dataStartIdx; r < nextBanner; r++) {
      var row = values[r] || [];
      if (String(row[0] || "").trim() || String(row[1] || "").trim()) {
        dataEndIdx = r + 1;
      }
    }
    sections.push({
      site: b.site,
      bannerIdx: b.bannerIdx,
      headerIdx: headerIdx,
      dataStartIdx: dataStartIdx,
      dataEndIdx: dataEndIdx,
      nextBannerIdx: nextBanner,
    });
  }
  return sections;
}

function handleSync_(body) {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var tabName = String(body.tabName || "").trim();
  var bannerTitle = String(body.bannerTitle || "").trim();
  var dateDisplay = String(body.dateDisplay || "").trim();
  var dayNum = Number(String(body.day || "2026-12-01").split("-")[2] || "1");
  var rows = Array.isArray(body.rows) ? body.rows : [];

  var sheet = ensureMonthlySheet_(ss, tabName, bannerTitle);
  var lastRow = Math.max(sheet.getLastRow(), 20);
  var values = sheet.getRange(1, 1, lastRow, 8).getDisplayValues();
  var sections = locateSections_(values);

  var updated = 0;
  var inserted = 0;

  // Process bottom-to-top so row insertions in lower sections never shift higher sections
  sections.sort(function (a, b) { return b.bannerIdx - a.bannerIdx; });

  for (var s = 0; s < sections.length; s++) {
    var sec = sections[s];
    var siteRows = rows.filter(function (r) { return r.site === sec.site; });
    var style = SITE_STYLES[sec.site] || { fillHex: "#F8FAFC" };
    var bandHex = (dayNum % 2 === 1) ? style.fillHex : "#FFFFFF";
    var toInsert = [];

    for (var k = 0; k < siteRows.length; k++) {
      var item = siteRows[k];
      var targetKey = canonicalAgentKey_(item.agentKey || item.salesperson);
      var foundIdx = -1;
      for (var r = sec.dataStartIdx; r < sec.dataEndIdx; r++) {
        if (String(values[r][0] || "").trim() === dateDisplay && canonicalAgentKey_(values[r][1]) === targetKey) {
          foundIdx = r;
          break;
        }
      }
      var rowVals = [
        dateDisplay,
        String(item.salesperson || ""),
        toInt_(item.callsOutgoing),
        toInt_(item.callsIncoming),
        toInt_(item.qualified),
        toInt_(item.disqualified),
        toInt_(item.inProgress),
        toInt_(item.visits),
      ];
      if (foundIdx >= 0) {
        var updRange = sheet.getRange(foundIdx + 1, 1, 1, 8);
        updRange.setValues([rowVals]).setFontWeight("normal").setBackground(bandHex);
        sheet.getRange(foundIdx + 1, 3, 1, 6).setHorizontalAlignment("right");
        updated++;
      } else {
        toInsert.push(rowVals);
      }
    }

    if (toInsert.length > 0) {
      // 1-indexed row where new data begins
      var insertAtRow = sec.dataEndIdx + 1;
      sheet.insertRowsBefore(insertAtRow, toInsert.length);
      var insRange = sheet.getRange(insertAtRow, 1, toInsert.length, 8);
      insRange.setValues(toInsert).setFontWeight("normal").setBackground(bandHex);
      sheet.getRange(insertAtRow, 1, toInsert.length, 2).setHorizontalAlignment("left");
      sheet.getRange(insertAtRow, 3, toInsert.length, 6).setHorizontalAlignment("right");
      inserted += toInsert.length;
    }
  }

  SpreadsheetApp.flush();
  return {
    ok: true,
    spreadsheetId: ss.getId(),
    tabName: tabName,
    updated: updated,
    inserted: inserted,
  };
}

function handleRead_(body) {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var tabName = String(body.tabName || "").trim();
  var dateDisplay = String(body.dateDisplay || "").trim();
  var day = String(body.day || "").trim();
  var siteConfigs = Array.isArray(body.siteConfigs) ? body.siteConfigs : [];

  var sheet = ss.getSheetByName(tabName);
  if (!sheet) return { ok: true, matched: false, rows: [] };

  var lastRow = Math.max(1, sheet.getLastRow());
  var values = sheet.getRange(1, 1, Math.min(lastRow, 500), 8).getDisplayValues();
  var sections = locateSections_(values);
  if (!sections.length) return { ok: true, matched: false, rows: [] };

  var out = [];
  var matchedAny = false;

  for (var i = 0; i < siteConfigs.length; i++) {
    var sc = siteConfigs[i];
    var sec = null;
    for (var j = 0; j < sections.length; j++) {
      if (sections[j].site === sc.site) { sec = sections[j]; break; }
    }
    var agents = Array.isArray(sc.agents) ? sc.agents : [];
    for (var a = 0; a < agents.length; a++) {
      var ag = agents[a];
      var found = null;
      if (sec) {
        for (var r = sec.dataStartIdx; r < sec.dataEndIdx; r++) {
          var row = values[r] || [];
          if (String(row[0] || "").trim() === dateDisplay && canonicalAgentKey_(row[1]) === ag.agentKey) {
            found = row;
            matchedAny = true;
            break;
          }
        }
      }
      out.push({
        day: day,
        dateDisplay: dateDisplay,
        site: sc.site,
        salesperson: ag.fullName,
        shortName: ag.shortName,
        agentKey: ag.agentKey,
        callsOutgoing: found ? toInt_(found[2]) : 0,
        callsIncoming: found ? toInt_(found[3]) : 0,
        qualified: found ? toInt_(found[4]) : 0,
        disqualified: found ? toInt_(found[5]) : 0,
        inProgress: found ? toInt_(found[6]) : 0,
        visits: found ? toInt_(found[7]) : 0,
      });
    }
  }

  return { ok: true, matched: matchedAny, rows: out };
}

/**
 * Automated Gmail -> Cloudflare Worker forwarder for B2BBricks scheduled daily .xlsx emails.
 * Runs unattended every 15 minutes on Google's cloud servers once installGmailTrigger() is run.
 */
function forwardB2bBricksReports() {
  var cfg = getConfig_();
  if (!cfg.workerUrl || !cfg.secret) {
    throw new Error("Set Script Properties WORKER_URL and BRIDGE_SECRET first.");
  }
  var labelName = "QCaller-Synced";
  var label = GmailApp.getUserLabelByName(labelName) || GmailApp.createLabel(labelName);
  var threads = GmailApp.search("has:attachment filename:xlsx -label:" + labelName + " newer_than:2d", 0, 20);
  var istDay = Utilities.formatDate(new Date(), "Asia/Kolkata", "yyyy-MM-dd");
  var forwarded = 0;

  for (var t = 0; t < threads.length; t++) {
    var msgs = threads[t].getMessages();
    var threadHandled = false;
    for (var m = 0; m < msgs.length; m++) {
      var msg = msgs[m];
      var subj = String(msg.getSubject() || "");
      var from = String(msg.getFrom() || "");
      var attachments = msg.getAttachments();
      for (var a = 0; a < attachments.length; a++) {
        var att = attachments[a];
        var name = String(att.getName() || "");
        if (!/\.xlsx$/i.test(name)) continue;
        if (!/b2bbricks|productivity|visit|summary|crm|report/i.test(subj + " " + from + " " + name)) continue;

        var b64 = Utilities.base64Encode(att.getBytes());
        var res = UrlFetchApp.fetch(
          cfg.workerUrl + "/api/integrations/b2bbricks/report?secret=" + encodeURIComponent(cfg.secret),
          {
            method: "post",
            contentType: "application/json",
            payload: JSON.stringify({ day: istDay, filename: name, base64: b64 }),
            muteHttpExceptions: true,
          }
        );
        if (res.getResponseCode() >= 200 && res.getResponseCode() < 300) {
          forwarded++;
          threadHandled = true;
        }
      }
    }
    if (threadHandled) {
      threads[t].addLabel(label);
    }
  }
  Logger.log("forwardB2bBricksReports complete: forwarded=" + forwarded);
  return forwarded;
}

/** One-click helper to install the 15-minute unattended Gmail forwarder trigger. */
function installGmailTrigger() {
  var existing = ScriptApp.getProjectTriggers();
  for (var i = 0; i < existing.length; i++) {
    if (existing[i].getHandlerFunction() === "forwardB2bBricksReports") {
      ScriptApp.deleteTrigger(existing[i]);
    }
  }
  ScriptApp.newTrigger("forwardB2bBricksReports").timeBased().everyMinutes(15).create();
  Logger.log("Installed 15-minute trigger for forwardB2bBricksReports.");
}

function triggerTodaySyncFromMenu() {
  var cfg = getConfig_();
  var istDay = Utilities.formatDate(new Date(), "Asia/Kolkata", "yyyy-MM-dd");
  var res = UrlFetchApp.fetch(
    cfg.workerUrl + "/api/integrations/sales-sheet/run?secret=" + encodeURIComponent(cfg.secret),
    {
      method: "post",
      contentType: "application/json",
      payload: JSON.stringify({ day: istDay, sync_sheet: true, send_whatsapp: false }),
      muteHttpExceptions: true,
    }
  );
  SpreadsheetApp.getUi().alert("Sync status (" + res.getResponseCode() + "):\n" + res.getContentText().slice(0, 500));
}

function onOpen() {
  SpreadsheetApp.getUi()
    .createMenu("One Group")
    .addItem("Sync B2BBricks Emails Now", "forwardB2bBricksReports")
    .addItem("Sync Today's Sheet from Worker", "triggerTodaySyncFromMenu")
    .addItem("Install 15-min Auto Gmail Trigger", "installGmailTrigger")
    .addToUi();
}
