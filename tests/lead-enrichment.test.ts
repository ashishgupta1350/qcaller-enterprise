import { describe, expect, it } from "vitest";
import type { Env } from "../worker/src/env";
import { leadEnrichment } from "../worker/src/ai/lead-enrichment";
import { planAiFollowup } from "../worker/src/ai/interest";

// The SQLite integration assertions also run on Worker projects with Node's built-in SQLite.
const sqliteModule = "node:sqlite";
const sqlite = await import(/* @vite-ignore */ sqliteModule).catch(() => null);
const call = { id: "call", lead_id: "lead", company_id: "company", project_id: "project", started_at: Date.parse("2026-12-08T12:00:00+05:30") };
const now = call.started_at + 60_000;
const needs = { configuration: "3 BHK", budget: "1.5 crore" };
const analysis = { summary: "Buyer asked about an apartment.", buyer_potential: 7, needs };
const followup = { at: now + 86_400_000, reason: "AI · Call to arrange a site visit" };

function fixture() {
  const database = new sqlite.DatabaseSync(":memory:");
  database.exec(`
    CREATE TABLE leads (
      id TEXT, company_id TEXT, stage TEXT, budget TEXT, configuration TEXT, purpose TEXT, buyer_potential INTEGER,
      last_call_at INTEGER, next_call_at INTEGER, next_call_reason TEXT, updated_at INTEGER, project_id TEXT
    );
    CREATE TABLE lead_events (lead_id TEXT, company_id TEXT, user_id TEXT, kind TEXT, created_at INTEGER);
    CREATE TABLE calls (id TEXT, company_id TEXT);
    INSERT INTO calls VALUES ('call', 'company');
  `);
  database.prepare("INSERT INTO leads (id, company_id, project_id, stage, last_call_at) VALUES (?, ?, ?, 'contacted', ?)")
    .run(call.lead_id, call.company_id, call.project_id, call.started_at);
  const env = { DB: { prepare: (sql: string) => ({ bind: (...args: unknown[]) => () => database.prepare(sql).run(...args) }) } } as unknown as Env;
  const enrich = () => leadEnrichment(env, call, analysis, now, followup).forEach(statement => {
    (statement as unknown as () => void)();
  });
  const lead = () => database.prepare("SELECT budget, configuration, next_call_at, next_call_reason FROM leads").get();
  return { database, enrich, lead };
}

describe.skipIf(!sqlite)("AI fills empty lead fields", () => {
  it("fills a missing budget and configuration and creates an internal follow-up", () => {
    const { database, enrich, lead } = fixture();
    try {
      database.exec("UPDATE leads SET budget = '   '");
      enrich();
      expect(lead()).toEqual({ budget: "1.5 crore", configuration: "3 BHK", next_call_at: followup.at, next_call_reason: followup.reason });
    } finally { database.close(); }
  });

  it("preserves the rep's budget and scheduled visit while filling only the blank configuration", () => {
    const { database, enrich, lead } = fixture();
    try {
      const scheduled = now + 120_000;
      database.prepare("UPDATE leads SET budget = '2 crore', next_call_at = ?, next_call_reason = 'Rep · Site visit scheduled'").run(scheduled);
      enrich();
      expect(lead()).toEqual({ budget: "2 crore", configuration: "3 BHK", next_call_at: scheduled, next_call_reason: "Rep · Site visit scheduled" });
    } finally { database.close(); }
  });

  it("respects a manual clearing after this call and skips rescheduling from older calls", () => {
    const { database, enrich, lead } = fixture();
    try {
      database.prepare("INSERT INTO lead_events VALUES (?, ?, 'user', 'followup', ?)").run(call.lead_id, call.company_id, now);
      enrich();
      expect(lead()?.next_call_at).toBeNull();
      database.exec("DELETE FROM lead_events; UPDATE leads SET last_call_at = last_call_at + 1;");
      enrich();
      expect(lead()?.next_call_at).toBeNull();
    } finally { database.close(); }
  });
});

describe("visit follow-up planning", () => {
  it("creates an internal reminder for a proposed visit without treating the time as agreed", () => {
    expect(planAiFollowup(undefined, { bucket: "planned", reason: "Asked about Sunday." }, [], call.started_at, now))
      .toEqual({ at: Date.parse("2026-12-09T10:00:00+05:30"), reason: "AI · Call to arrange a site visit" });
  });

  it("uses an agreed time only when both sides confirmed it", () => {
    const at = "2026-12-08T16:30:00+05:30";
    const evidence = { kind: "visit", at, customer_quote: "I can come at four thirty", rep_quote: "I will see you at four thirty" };
    const lines = [{ speaker: "Customer", text: evidence.customer_quote }, { speaker: "Rep", text: evidence.rep_quote }];
    const visit = { bucket: "agreed", reason: "Both speakers agreed to the visit." } as const;
    expect(planAiFollowup(evidence, visit, lines, call.started_at, now)?.at).toBe(Date.parse(at));
    expect(planAiFollowup(evidence, visit, lines.slice(0, 1), call.started_at, now)?.reason).toBe("AI · Confirm the site visit time");
    expect(planAiFollowup(evidence, visit, lines, call.started_at, now + 86_400_000)).toBeUndefined();
  });
});
