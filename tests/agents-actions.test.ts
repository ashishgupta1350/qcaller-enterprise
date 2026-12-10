import { describe, expect, it, vi } from "vitest";
import { fallbackExtractActions, parseActionDueMs, parseCallActions, saveCallActions } from "../worker/src/ai/actions";
import * as gemini from "../worker/src/ai/gemini";
import { backfillActions, createManualAction, generateAgentOverview, getAgentsSummary, listActions, updateAction } from "../worker/src/api/agents";
import type { Env, User } from "../worker/src/env";
import { HttpError } from "../worker/src/http";

const sqliteModule = "node:sqlite";
const fsModule = "node:fs";
const sqlite = await import(/* @vite-ignore */ sqliteModule).catch(() => null);
const fs = await import(/* @vite-ignore */ fsModule).catch(() => null);

function createFixture() {
  const db = new sqlite.DatabaseSync(":memory:");
  for (const file of ["0001_init.sql", "0002_call_deletion.sql", "0003_mcube_calls.sql", "0004_agent_summary_and_actions.sql"]) {
    const sqlUrl = new URL(`../migrations/${file}`, import.meta.url);
    db.exec(fs.readFileSync(sqlUrl, "utf8"));
  }

  const wrapStatement = (sql: string, boundArgs: unknown[] = []) => ({
    bind: (...args: unknown[]) => wrapStatement(sql, args),
    first: async <T = Record<string, unknown>>() => (db.prepare(sql).get(...boundArgs) as T | undefined) ?? null,
    all: async <T = Record<string, unknown>>() => ({ results: db.prepare(sql).all(...boundArgs) as T[] }),
    run: async () => {
      const info = db.prepare(sql).run(...boundArgs);
      return { meta: { changes: Number(info.changes ?? 0) } };
    },
  });

  const DB = {
    prepare: (sql: string) => wrapStatement(sql),
    batch: async (stmts: { run: () => Promise<{ meta: { changes: number } }> }[]) => {
      const out = [];
      for (const s of stmts) out.push(await s.run());
      return out;
    },
  } as unknown as D1Database;

  const now = Date.parse("2026-12-10T15:00:00+05:30");
  db.prepare("INSERT INTO companies (id, name, created_at) VALUES (?, ?, ?)").run("co_1", "One Group", now);
  db.prepare("INSERT INTO users (id, company_id, email, name, role, active, created_at) VALUES (?, ?, ?, ?, ?, 1, ?)")
    .run("u_owner", "co_1", "owner@test.com", "Owner", "owner", now);
  db.prepare("INSERT INTO users (id, company_id, email, name, role, active, created_at) VALUES (?, ?, ?, ?, ?, 1, ?)")
    .run("u_rep", "co_1", "amit@test.com", "Amit Kumar", "rep", now);

  const owner: User = { id: "u_owner", company_id: "co_1", email: "owner@test.com", name: "Owner", role: "owner", manager_id: null, active: 1 };
  const rep: User = { id: "u_rep", company_id: "co_1", email: "amit@test.com", name: "Amit Kumar", role: "rep", manager_id: null, active: 1 };
  const env = { DB, GEMINI_API_KEY: "test-key" } as unknown as Env;

  return { db, env, owner, rep, now };
}

describe("Action parsing and multi-item extraction", () => {
  const callAt = Date.parse("2026-12-10T14:00:00+05:30"); // Thursday 2:00 PM IST

  it("resolves relative schedules and ISO timestamps accurately in IST", () => {
    expect(parseActionDueMs(undefined, "In 20 minutes", callAt)).toBe(callAt + 20 * 60_000);
    expect(parseActionDueMs(undefined, "Within 2 hours", callAt)).toBe(callAt + 2 * 3_600_000);
    expect(parseActionDueMs("2026-12-13T10:00:00+05:30", "Sun 10 am", callAt)).toBe(Date.parse("2026-12-13T10:00:00+05:30"));
    expect(parseActionDueMs(undefined, "Tomorrow 11:30 am", callAt)).toBe(Date.parse("2026-12-11T11:30:00+05:30"));
    expect(parseActionDueMs(undefined, "Sunday 10 am", callAt)).toBe(Date.parse("2026-12-13T10:00:00+05:30"));
    expect(parseActionDueMs("2026-12-11T10:00:00+05:30", "Sunday (2026-12-13) between 10:00 AM and 11:00 AM", callAt)).toBe(Date.parse("2026-12-13T10:00:00+05:30"));
  });

  it("splits brochure + site location + 20-minute callback into three discrete actions", () => {
    const actions = fallbackExtractActions({
      startedAt: callAt,
      summary: "Customer Harpreet asked for the project brochure and current site location on WhatsApp. The rep agreed to call back within 20 minutes to confirm.",
      analysis: {
        summary: "Customer Harpreet asked for brochure and site location, callback in 20 minutes.",
        sales_call: true,
        needs: {},
        buyer_potential: 8,
        next_step: "Send brochure and site location on WhatsApp, then call back within 20 minutes to confirm.",
      },
      transcript: [
        { sec: 10, speaker: "Customer", text: "Please send me the brochure and current site location on WhatsApp." },
        { sec: 22, speaker: "Rep", text: "Sure Harpreet ji, I will send both now and call you back in 20 minutes to confirm." },
      ],
    });

    const kinds = actions.map((a) => a.kind);
    expect(kinds).toContain("send_brochure");
    expect(kinds).toContain("send_location");
    expect(kinds).toContain("callback");
    expect(actions.length).toBe(3);

    const cb = actions.find((a) => a.kind === "callback")!;
    expect(cb.client_name).toBe("Harpreet");
    expect(Date.parse(cb.due_at!)).toBe(callAt + 20 * 60_000);
  });

  it("ignores non-sales calls and deduplicates identical action drafts", () => {
    expect(fallbackExtractActions({
      startedAt: callAt,
      summary: "Wrong number",
      analysis: { summary: "Wrong number", sales_call: false, needs: {}, buyer_potential: 1, next_step: "Send brochure" },
    })).toEqual([]);

    const parsed = parseCallActions([
      { kind: "brochure", title: "Send brochure", due_label: "Send ASAP" },
      { kind: "send_brochure", title: "Send brochure", due_label: "Now" },
      { kind: "roadmap", title: "Share site roadmap", due_label: "Send ASAP", client_name: "Not specified" },
      { kind: "callback", title: "Call back in 20 min", due_label: "In 20 min" },
    ], callAt);
    expect(parsed.map((a) => a.kind)).toEqual(["send_brochure", "send_location", "callback"]);
    expect(parsed[1]!.client_name).toBeUndefined();
  });
});

describe.skipIf(!sqlite)("Agent Summary and Action Tracker APIs", () => {
  it("computes daily, weekly, and monthly completed calls and owner properties per agent", async () => {
    const { db, env, owner, rep, now } = createFixture();
    const DAY = 86_400_000;

    const insertMcube = (id: string, agent: string, offsetMs: number, dialstatus: string, durationSec: number, analysis: unknown) => {
      db.prepare(
        `INSERT INTO mcube_calls (
           id, company_id, mcube_call_id, direction, dialstatus, agent_name, emp_phone, group_name,
           customer_phone, customer_phone_raw, disconnected_by, started_at, duration_sec,
           ingest_source, status, summary, analysis, created_at, updated_at
         ) VALUES (?, 'co_1', ?, 'out', ?, ?, '+919811111111', 'Call Back', '+919876543210', '9876543210',
                   'Customer', ?, ?, 'poll', ?, ?, ?, ?, ?)`,
      ).run(
        id,
        `call_${id}`,
        dialstatus,
        agent,
        now + offsetMs,
        durationSec,
        dialstatus === "ANSWER" ? "done" : "no_recording",
        analysis ? (analysis as { summary?: string }).summary || null : null,
        analysis ? JSON.stringify(analysis) : null,
        now,
        now,
      );
    };

    // Amit Kumar: 2 answered today (+1 BUSY today), 1 answered 3 days ago (week+month), 1 answered 15 days ago (month only), 1 answered 40 days ago (excluded)
    insertMcube("m1", "Amit Kumar", -3_600_000, "ANSWER", 185, {
      summary: "Deep call about 150 gaj plots at One City.", sales_call: true, buyer_potential: 8,
      suggested_stage: "visit_booked", interest: { visit: { bucket: "agreed", reason: "Sunday 10 am" } },
      next_step: "Send brochure and call back in 20 minutes",
    });
    insertMcube("m2", "Amit Kumar", -1_800_000, "ANSWER", 20, {
      summary: "Voicemail reached.", sales_call: false, buyer_potential: 1,
    });
    insertMcube("m3", "Amit Kumar", -900_000, "BUSY", 0, null);
    insertMcube("m4", "Amit Kumar", -3 * DAY, "ANSWER", 95, {
      summary: "Follow-up about Rohtak shops.", sales_call: true, buyer_potential: 6, suggested_stage: "interested",
    });
    insertMcube("m5", "Amit Kumar", -15 * DAY, "ANSWER", 140, {
      summary: "Discussed Bahadurgarh plots.", sales_call: true, buyer_potential: 7, suggested_stage: "contacted",
    });
    insertMcube("m6", "Amit Kumar", -40 * DAY, "ANSWER", 120, {
      summary: "Old call outside 30-day window.", sales_call: true, buyer_potential: 7,
    });

    // Lowercase agent name normalized cleanly
    insertMcube("m7", "manmohan jha", -2_000_000, "ANSWER", 45, {
      summary: "Wrong number.", sales_call: false, buyer_potential: 1,
    });

    await saveCallActions(env, {
      companyId: "co_1",
      callSource: "mcube",
      callId: "m1",
      leadId: null,
      agentName: "Amit Kumar",
      clientPhone: "+919876543210",
      clientPhoneRaw: "9876543210",
      startedAt: now - 3_600_000,
      actions: [
        { kind: "send_brochure", title: "Send One City brochure", due_label: "Send ASAP" },
        { kind: "callback", title: "Call back in 20 min", due_label: "In 20 min" },
      ],
      now,
    });

    // Rep cannot access owner summary
    await expect(getAgentsSummary(env, rep, new URL("https://x/api/agents/summary"), now)).rejects.toBeInstanceOf(HttpError);

    const resDay = await getAgentsSummary(env, owner, new URL("https://x/api/agents/summary?agent=Amit+Kumar&period=day"), now);
    expect(resDay.agents.map((a) => a.agent_name)).toEqual(["Amit Kumar", "Manmohan Jha"]);
    expect(resDay.selected?.agent_name).toBe("Amit Kumar");
    expect(resDay.selected?.completed).toEqual({ day: 2, week: 3, month: 4 });
    expect(resDay.selected?.attempts).toEqual({ day: 3, week: 4, month: 5 });
    expect(resDay.selected?.properties.connect_rate).toBe(67);
    expect(resDay.selected?.properties.duration_buckets).toEqual({ short_under_30s: 1, medium_30s_to_2m: 0, deep_over_2m: 1 });
    expect(resDay.selected?.properties.sales_calls).toBe(1);
    expect(resDay.selected?.properties.non_sales_calls).toBe(1);
    expect(resDay.selected?.properties.hot_prospects).toBe(1);
    expect(resDay.selected?.properties.visits_planned_or_agreed).toBe(1);
    expect(resDay.selected?.properties.actions_summary.pending).toBe(2);
    expect(resDay.selected?.properties.actions_summary.callbacks).toBe(1);
    expect(resDay.selected?.general_summary).toContain("Amit Kumar completed 2 of 3 calls today");

    // Monthly period includes all 4 completed calls inside 30d (excluding 40d call)
    const resMonth = await getAgentsSummary(env, owner, new URL("https://x/api/agents/summary?agent=Amit+Kumar&period=month"), now);
    expect(resMonth.selected?.properties.completed_calls).toBe(4);
    expect(resMonth.selected?.properties.hot_prospects).toBe(2);
    expect(resMonth.selected?.properties.daily_trend).toHaveLength(14);
  });

  it("generates and caches AI agent overview, with graceful heuristic fallback", async () => {
    const { db, env, owner, now } = createFixture();
    db.prepare(
      `INSERT INTO mcube_calls (
         id, company_id, mcube_call_id, direction, dialstatus, agent_name, customer_phone, customer_phone_raw,
         started_at, duration_sec, ingest_source, status, summary, analysis, created_at, updated_at
       ) VALUES ('m1', 'co_1', 'c1', 'out', 'ANSWER', 'Devender', '+919685281211', '9685281211',
                 ?, 115, 'poll', 'done', 'Buyer asked for Bahadurgarh brochure.', ?, ?, ?)`,
    ).run(now - 1000, JSON.stringify({ summary: "Buyer asked for Bahadurgarh brochure.", sales_call: true, buyer_potential: 7 }), now, now);

    const spy = vi.spyOn(gemini, "generateJson").mockResolvedValueOnce({
      headline: "Devender is converting Bahadurgarh inquiries well.",
      summary: "Strong product clarity on Sector 42 DDJAY plots.",
      strengths: ["Clear plot size and rate explanation on 9685281211"],
      gaps: ["Did not lock an exact visit slot"],
      coaching: ["Propose two weekend visit times before ending the call"],
      themes: ["Bahadurgarh Sec 42", "DDJAY plots"],
      hot_prospects: ["9685281211 (7/10)"],
    });

    const gen = await generateAgentOverview(env, owner, { agent: "Devender", period: "day" }, now);
    expect(gen.fallback).toBe(false);
    expect(gen.overview.headline).toContain("Devender");

    const summary = await getAgentsSummary(env, owner, new URL("https://x/api/agents/summary?agent=Devender&period=day"), now);
    expect(summary.selected?.ai_overview?.overview.headline).toBe(gen.overview.headline);
    expect(summary.selected?.ai_overview?.stale).toBe(false);

    // Now test graceful fallback if Gemini rejects (e.g. 429 quota)
    spy.mockRejectedValueOnce(new Error("Gemini HTTP 429"));
    const fb = await generateAgentOverview(env, owner, { agent: "Devender", period: "week" }, now);
    expect(fb.fallback).toBe(true);
    expect(fb.overview.generated_by).toBe("heuristic");
    expect(fb.overview.coaching.length).toBeGreaterThan(0);

    spy.mockRestore();
  });

  it("backfills multi-item actions from stored calls, supports filters, manual add, and status updates", async () => {
    const { db, env, owner, now } = createFixture();
    // 1 real sales call with 3 commitments, 1 non-sales call that should be ignored
    db.prepare(
      `INSERT INTO mcube_calls (
         id, company_id, mcube_call_id, direction, dialstatus, agent_name, customer_phone, customer_phone_raw,
         started_at, duration_sec, ingest_source, status, summary, analysis, transcript, created_at, updated_at
       ) VALUES ('m_sales', 'co_1', 'c_sales', 'in', 'ANSWER', 'Tarun Chauhan', '+917578964224', '7578964224',
                 ?, 143, 'poll', 'done', ?, ?, ?, ?, ?)`,
    ).run(
      now - 1_800_000,
      "Customer Harpreet asked for brochure and site location; rep agreed to call back in 20 minutes.",
      JSON.stringify({ summary: "Harpreet asked for brochure and location.", sales_call: true, buyer_potential: 7, next_step: "Send brochure and office location, call back in 20 min" }),
      JSON.stringify([{ sec: 5, speaker: "Customer", text: "Send brochure and office location, call me back in 20 minutes." }]),
      now,
      now,
    );
    db.prepare(
      `INSERT INTO mcube_calls (
         id, company_id, mcube_call_id, direction, dialstatus, agent_name, customer_phone, customer_phone_raw,
         started_at, duration_sec, ingest_source, status, summary, analysis, transcript, created_at, updated_at
       ) VALUES ('m_junk', 'co_1', 'c_junk', 'out', 'ANSWER', 'manmohan jha', '+918053249831', '8053249831',
                 ?, 12, 'poll', 'done', 'Wrong number.', ?, '[]', ?, ?)`,
    ).run(now - 900_000, JSON.stringify({ summary: "Wrong number", sales_call: false, buyer_potential: 1 }), now, now);

    // Mock Gemini returning 3 discrete actions
    const spy = vi.spyOn(gemini, "generateJson").mockResolvedValueOnce({
      actions: [
        { kind: "send_brochure", title: "Send Hamlet brochure on WhatsApp", due_label: "Send ASAP", client_name: "Harpreet" },
        { kind: "send_location", title: "Share office location pin", due_label: "Send ASAP", client_name: "Harpreet" },
        { kind: "callback", title: "Call back in 20 min to confirm", due_label: "In 20 minutes", client_name: "Harpreet" },
      ],
    });

    const before = await listActions(env, owner, new URL("https://x/api/actions"), now);
    expect(before.unscanned_calls).toBe(1);

    const bf = await backfillActions(env, owner, {});
    expect(bf.scanned).toBe(1);
    expect(bf.created).toBe(3);

    const listed = await listActions(env, owner, new URL("https://x/api/actions?status=pending"), now);
    expect(listed.unscanned_calls).toBe(0);
    expect(listed.items).toHaveLength(3);
    expect(listed.counts.pending).toBe(3);
    expect(listed.counts.callbacks).toBe(1);
    expect(listed.counts.materials).toBe(2);
    expect(listed.items[0]!.client_phone).toBe("+917578964224");

    // Mark callback done
    const cb = listed.items.find((i) => i.kind === "callback")!;
    const updated = await updateAction(env, owner, cb.id, { status: "done" });
    expect(updated.status).toBe("done");

    const afterDone = await listActions(env, owner, new URL("https://x/api/actions?status=pending"), now);
    expect(afterDone.counts.pending).toBe(2);
    expect(afterDone.counts.done).toBe(1);

    // Manual action creation
    const manual = await createManualAction(env, owner, {
      agent_name: "Amit Kumar",
      kind: "send_photos",
      client_name: "Suresh",
      client_phone: "9812345678",
      title: "Send Sector 27A site photos",
      due_label: "Today evening",
    });
    expect(manual.kind).toBe("send_photos");
    expect(manual.client_phone).toBe("+919812345678");

    spy.mockRestore();
  });
});
