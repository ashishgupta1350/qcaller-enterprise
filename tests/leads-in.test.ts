import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mergeChat, parseWhatsAppChat } from "../shared/whatsapp-chat";
import { analyseChat, chatView, saveChat } from "../worker/src/api/chats";
import { handleDevice } from "../worker/src/api/device";
import { handleLeadIntake, readSheetRow } from "../worker/src/api/lead-intake";
import { userForEmail } from "../worker/src/auth";
import { reportDayDue } from "../worker/src/jobs";
import { generateJson } from "../worker/src/ai/gemini";
import type { Env, User } from "../worker/src/env";
import { sha256 } from "../worker/src/http";
import { charts } from "../worker/src/api/charts";
import { istDay, noAnswerFollowUp, NO_ANSWER_REASON, startOfIstDay } from "../shared/domain";
import { leadView } from "../worker/src/api/leads";

vi.mock("../worker/src/ai/gemini", async (original) => ({ ...(await original<object>()), generateJson: vi.fn() }));

const sqliteModule = "node:sqlite";
const fsModule = "node:fs";
const sqlite = await import(/* @vite-ignore */ sqliteModule).catch(() => null);
const fs = await import(/* @vite-ignore */ fsModule);
const now = Date.parse("2026-12-22T18:00:00+05:30");
const ist = (text: string) => Date.parse(`${text}+05:30`);

describe("reading pasted WhatsApp chats", () => {
  it("reads copied messages without a year, with multi-line text", () => {
    const chat = parseWhatsAppChat("[22/12, 10:05 am] Asha: Hi, I saw your ad\nWhat are the charges?\n[22/12, 1:07 pm] Invert Digital: Hello: 15,000 a month", now);
    expect(chat).toEqual([
      { at: ist("2026-12-22T10:05:00"), from: "Asha", text: "Hi, I saw your ad\nWhat are the charges?" },
      { at: ist("2026-12-22T13:07:00"), from: "Invert Digital", text: "Hello: 15,000 a month" },
    ]);
  });
  it("reads an exported chat and leaves out WhatsApp's notices", () => {
    const chat = parseWhatsAppChat("21/12/2026, 9:15\u202fpm - Messages and calls are end-to-end encrypted.\n21/12/2026, 9:15\u202fpm - +91 98123 45210: Hello", now);
    expect(chat).toEqual([{ at: ist("2026-12-21T21:15:00"), from: "+91 98123 45210", text: "Hello" }]);
  });
  it("reads iPhone copies, month-first dates and last year's messages", () => {
    expect(parseWhatsAppChat("[12/21/26, 10:05:33 AM] Asha: Hi", now)[0].at).toBe(ist("2026-12-21T10:05:00"));
    expect(parseWhatsAppChat("[28/12, 10:05] Asha: Hi", now)[0].at).toBe(ist("2025-12-28T10:05:00"));
  });
  it("keeps plain text as one message", () => {
    expect(parseWhatsAppChat("Need leads for my clinic", now)).toEqual([{ at: now, from: "", text: "Need leads for my clinic", untimed: true }]);
    expect(parseWhatsAppChat("  \n ", now)).toEqual([]);
  });
  it("adds only the new messages when the chat is pasted again", () => {
    const first = parseWhatsAppChat("[22/12, 10:05 am] Asha: ok\n[22/12, 10:05 am] Asha: ok", now);
    const again = parseWhatsAppChat("22/12/2026, 10:05 am - Asha: ok\n22/12/2026, 10:05 am - Asha: ok\n22/12/2026, 10:09 am - Asha: Call me", now);
    const merged = mergeChat(first, again);
    expect(merged.added).toBe(1);
    expect(merged.messages.map((m) => m.text)).toEqual(["ok", "ok", "Call me"]);
  });
});

describe("reading a row from Meta's sheet", () => {
  it("uses Meta's columns and keeps the form's questions as notes", () => {
    expect(readSheetRow({
      id: "l:123", created_time: "2026-12-22T10:00:00+05:30", ad_name: "Clinic video", campaign_name: "Dec", form_name: "Form", platform: "ig",
      "What is your monthly budget?": "₹20,000_-_₹50,000", full_name: "Asha Verma", phone_number: "p:+919812345210", email: "a@example.com", lead_status: "CREATED",
    })).toEqual({
      externalId: "l:123", name: "Asha Verma", phone: "+919812345210", email: "a@example.com", source: "Meta ad (Instagram)",
      notes: "What is your monthly budget?: ₹20,000 - ₹50,000\nAd: Dec / Clinic video", createdAt: Date.parse("2026-12-22T04:30:00Z"),
      formName: "Form",
    });
  });
});

function database() {
  const db = new sqlite.DatabaseSync(":memory:");
  const folder = new URL("../migrations/", import.meta.url);
  for (const file of fs.readdirSync(folder).sort()) db.exec(fs.readFileSync(new URL(file, folder), "utf8"));
  const prepare = (sql: string, args: unknown[] = []): unknown => ({
    bind: (...values: unknown[]) => prepare(sql, values),
    first: async () => db.prepare(sql).get(...args) ?? null,
    all: async () => ({ results: db.prepare(sql).all(...args) }),
    run: async () => ({ meta: { changes: Number(db.prepare(sql).run(...args).changes) } }),
  });
  const DB = { prepare, batch: async (list: { run: () => unknown }[]) => { const out = []; for (const s of list) out.push(await s.run()); return out; } };
  return { db, env: { DB, OWNER_EMAIL: "owner@example.com", COMPANY_NAME: "Agency", BUSINESS_TYPE: "agency", LEAD_INTAKE_SECRET: "test-secret" } as unknown as Env };
}

describe.skipIf(!sqlite)("leads and chats in the CRM", () => {
  let db: any;
  let env: Env;
  let user: User;
  beforeEach(async () => {
    vi.useFakeTimers({ now, toFake: ["Date"] });
    ({ db, env } = database());
    user = await userForEmail(env, "owner@example.com", "Owner");
    vi.mocked(generateJson).mockReset();
  });
  afterEach(() => { vi.useRealTimers(); db.close(); });

  const send = (rows: unknown, secret = "test-secret") => handleLeadIntake(env, new Request("https://crm.test/api/integrations/leads", {
    method: "POST", headers: { authorization: `Bearer ${secret}` }, body: JSON.stringify({ rows }),
  }));
  const device = async (method: string, path: string, body?: unknown) => {
    db.prepare("INSERT OR IGNORE INTO devices (id, token_hash, user_id, company_id, created_at) VALUES ('d', ?, ?, ?, 0)").run(await sha256("t"), user.id, user.company_id);
    const url = new URL(`https://crm.test/api/device${path}`);
    const response = await handleDevice(env, new Request(url, { method, headers: { authorization: "Bearer t" }, body: body ? JSON.stringify(body) : undefined }), url.pathname, url);
    return response.json() as Promise<any>;
  };

  it("starts an agency without One Group's projects and with its own stage names", () => {
    expect(db.prepare("SELECT COUNT(*) AS n FROM projects").get().n).toBe(0);
    expect(JSON.parse(db.prepare("SELECT stage_labels FROM settings").get().stage_labels).booked).toBe("Won");
  });

  it("adds each Meta lead once, tells the owner, and logs a repeat enquiry", async () => {
    const row = { id: "l:1", full_name: "Asha", phone_number: "p:+919812345210", platform: "fb" };
    expect(await send([row, { id: "l:2", full_name: "Test", phone_number: "<test lead: dummy data for phone_number>" }])).toEqual({ created: 1, repeated: 0, already: 0, skipped: 1 });
    expect(await send([row])).toEqual({ created: 0, repeated: 0, already: 1, skipped: 0 });
    expect(await send([{ ...row, id: "l:3" }])).toEqual({ created: 0, repeated: 1, already: 0, skipped: 0 });
    expect(db.prepare("SELECT name, stage, assigned_to, source FROM leads").all()).toEqual([{ name: "Asha", stage: "new", assigned_to: user.id, source: "Meta ad (Facebook)" }]);
    expect(db.prepare("SELECT title FROM notifications ORDER BY rowid").all().map((n: { title: string }) => n.title)).toEqual(["New lead from your ad", "A lead enquired again"]);
  });

  it("keeps the form a lead came from, the latest one for a repeat enquiry", async () => {
    await send([{ id: "l:1", full_name: "Asha", phone_number: "p:+919812345210", form_name: "Invert | App Development" }]);
    expect(db.prepare("SELECT form_name FROM leads").get().form_name).toBe("Invert | App Development");
    await send([{ id: "l:2", full_name: "Asha", phone_number: "p:+919812345210", form_name: "Invert | Performance Marketing" }]);
    expect(db.prepare("SELECT form_name FROM leads").get().form_name).toBe("Invert | Performance Marketing");
  });

  it("shows reps the full number", () => {
    const row = { id: "ld", company_id: "co", phone: "+919812345210", name: "Asha", archived_at: null } as unknown as Parameters<typeof leadView>[0];
    expect(leadView(row, { ...user, role: "rep" })).toMatchObject({ phone: "+919812345210" });
  });

  it("refuses a wrong secret and does nothing", async () => {
    await expect(send([{ phone: "9812345210" }], "wrong")).rejects.toMatchObject({ status: 401 });
    expect(db.prepare("SELECT COUNT(*) AS n FROM leads").get().n).toBe(0);
  });

  it("saves a pasted chat from the phone, analyses it, and fills only empty lead details", async () => {
    const created = await device("POST", "/leads", { name: "Asha", phone: "98123 45210", source: "WhatsApp ad", budget: "20,000" });
    const id = created.lead.id;
    expect(created.chat).toBeNull();
    const text = "[22/12, 10:05 am] Asha: I run a clinic in Rohtak, need more patients\n[22/12, 10:07 am] Me: Shall we talk tomorrow at 11?";
    expect(await device("PUT", `/leads/${id}/chat`, { text })).toMatchObject({ added: 2, chat: { status: "queued", message_count: 2 } });
    vi.mocked(generateJson).mockResolvedValue({
      sales_call: true, rep_speaker: "S2", summary: "Clinic owner wants more patients.", needs: { budget: "50,000", purpose: "Clinic, Rohtak" }, buyer_potential: 8, next_step: "Call tomorrow",
      interest: { visit: { bucket: "requested", reason: "Wants to meet.", customer_quote: "need more patients" } },
    });
    await analyseChat(env, db.prepare("SELECT ref FROM jobs WHERE kind = 'analyse_chat'").get().ref);
    const prompt = String(vi.mocked(generateJson).mock.calls[0][3]);
    expect(prompt).toContain("[2026-12-22 10:05] S1: I run a clinic");
    expect(String(vi.mocked(generateJson).mock.calls[0][2])).toContain("digital-marketing agency");
    const detail = await device("GET", `/leads/${id}`);
    expect(detail.chat).toMatchObject({ status: "ready", summary: "Clinic owner wants more patients." });
    expect(detail.lead).toMatchObject({ budget: "20,000", purpose: "Clinic, Rohtak", buyer_potential: 8, next_call_reason: "AI · Call to arrange a meeting" });
    // Pasting the same text again neither repeats messages nor pays for another analysis.
    expect(await device("PUT", `/leads/${id}/chat`, { text })).toMatchObject({ added: 0, chat: { status: "ready" } });
  });

  it("keeps the newer paste when the chat grows during an analysis", async () => {
    const { lead } = await device("POST", "/leads", { name: "Asha", phone: "9812345210" });
    await saveChat(env, user, lead.id, { text: "[22/12, 10:05 am] Asha: Hi" });
    vi.mocked(generateJson).mockImplementation(async () => {
      await saveChat(env, user, lead.id, { text: "[22/12, 10:06 am] Asha: Price?" });
      return { summary: "Old", needs: {}, buyer_potential: 5 } as never;
    });
    await analyseChat(env, db.prepare("SELECT id FROM chats").get().id);
    expect(await chatView(env, lead.id)).toMatchObject({ status: "queued", message_count: 2, summary: null });
  });

  it("sends the daily report once a day from 20:00 IST, even when late", () => {
    const at = Date.UTC(2026, 11, 23, 14, 30);
    expect(reportDayDue(at - 60_000, "2026-12-22")).toBeNull();
    expect(reportDayDue(at, "2026-12-22")).toBe("2026-12-23");
    expect(reportDayDue(at + 25 * 60_000, undefined)).toBe("2026-12-23");
    expect(reportDayDue(at + 25 * 60_000, "2026-12-23")).toBeNull();
    expect(reportDayDue(at + 5 * 3_600_000, "2026-12-23")).toBeNull(); // 01:00 the next day
  });

  it("tells the phone it's an agency and logs WhatsApp apart from calls", async () => {
    const { lead } = await device("POST", "/leads", { name: "Asha", phone: "9812345210" });
    expect((await device("GET", "/me")).settings.business_type).toBe("agency");
    expect((await device("GET", `/leads/${lead.id}/dial?for=whatsapp`)).phone).toBe("+919812345210");
    await device("GET", `/leads/${lead.id}/dial`);
    const opened = db.prepare("SELECT created_at FROM lead_events WHERE kind = 'whatsapp'").get().created_at;
    expect((await device("GET", "/leads?page=1")).items[0]).toMatchObject({ last_whatsapp_at: opened, last_call_at: null, phone: "+919812345210" });
    db.prepare("UPDATE leads SET assigned_to = ?").run(user.id);
    expect((await device("GET", "/today")).items[0].last_whatsapp_at).toBe(opened);
    expect(db.prepare("SELECT kind FROM lead_events WHERE kind IN ('dial', 'whatsapp') ORDER BY rowid").all().map((e: { kind: string }) => e.kind)).toEqual(["whatsapp", "dial"]);
  });

  it("archives a lead, restores it, and brings it back when the person enquires again", async () => {
    const row = { id: "l:9", full_name: "Asha", phone_number: "p:+919812345210", platform: "ig" };
    await send([row, { ...row, id: "l:10", full_name: "Dev", phone_number: "p:+919812345211" }]);
    const id = db.prepare("SELECT id FROM leads WHERE name = 'Asha'").get().id;
    const names = async (path: string) => (await device("GET", path)).items.map((l: { name: string }) => l.name);
    await device("POST", `/leads/${id}/followup`, { at: now + 1_800_000 });
    expect((await device("POST", `/leads/${id}/archive`, { archived: true })).archived_at).toBe(now);
    expect(await names("/leads?page=1")).toEqual(["Dev"]);
    expect(await names("/leads?page=1&archived=1")).toEqual(["Asha"]);
    expect(await names("/today")).toEqual(["Dev"]);
    expect(await names("/followups")).toEqual([]);
    expect(await device("GET", "/dashboard")).toMatchObject({ pipeline: [{ stage: "new", n: 1 }], charts: { open: 1, not_called: 1 } });
    expect((await device("GET", `/leads/${id}`)).lead.name).toBe("Asha");
    expect(await names("/lead-keys")).toHaveLength(2); // Their calls still show the name.
    await send([row]); // The same enquiry, checked again.
    expect(await names("/leads?page=1")).toEqual(["Dev"]);

    await device("POST", `/leads/${id}/archive`, { archived: false });
    expect((await names("/leads?page=1")).sort()).toEqual(["Asha", "Dev"]);
    await device("POST", `/leads/${id}/archive`, { archived: true });
    await send([{ ...row, id: "l:11" }]);
    expect((await names("/leads?page=1")).sort()).toEqual(["Asha", "Dev"]);

    db.prepare("UPDATE users SET role = 'rep'").run();
    expect((await device("POST", `/leads/${id}/archive`, { archived: true }).catch((error) => error)).status).toBe(403);
  });

  it("counts leads and calls for the home screen's charts", async () => {
    await device("POST", "/leads", { name: "Asha", phone: "9812345210", source: "Meta ad (Instagram)", notes: "Budget: 1\nAd: Dec / Clinic video" });
    await device("POST", "/leads", { name: "Dev", phone: "9812345211", source: "Meta ad (Facebook)" });
    const day = istDay(now);
    const start = Date.parse(`${day}T00:00:00+05:30`);
    db.prepare("UPDATE leads SET created_at = ?").run(start + 3_600_000);
    const call = { id: "c-1-1", phone: "9812345210", direction: "out", started_at: start + 3_600_000 + 20 * 60_000, duration_sec: 60, answered: true };
    await device("POST", "/calls", call);
    await device("POST", "/calls", { ...call, id: "c-2-2", started_at: start + 3 * 3_600_000, duration_sec: 0, answered: false });
    await device("POST", "/calls", { ...call, id: "c-3-3", direction: "in" });
    const result = await charts(env, user, start);
    expect(result).toMatchObject({ open: 2, not_called: 1, first_call_minutes: 20 });
    expect(result.arrivals).toHaveLength(2);
    expect(result.arrivals).toContainEqual({ at: start + 3_600_000, source: "Meta ad (Instagram)", ad: "Dec / Clinic video", stage: "contacted", called: true, archived: false });
    expect(result.calls).toHaveLength(7);
    expect(result.calls[6]).toEqual({ day: start, made: 2, connected: 1 });
    expect(result.calls[5]).toEqual({ day: start - 86_400_000, made: 0, connected: 0 });
    expect(await charts(env, user, start - 40 * 86_400_000)).toMatchObject({ arrivals: [], first_call_minutes: null });
  });

  it("keeps a follow-up set during the call and never repeats or loses the call's note", async () => {
    const { lead } = await device("POST", "/leads", { name: "Asha", phone: "9812345210" });
    const call = { id: "c-1-1", phone: "9812345210", direction: "out", started_at: now - 600_000, duration_sec: 60, answered: true };
    await device("POST", `/leads/${lead.id}/followup`, { at: now + 1_800_000 });
    await device("POST", "/calls", call);
    await device("POST", "/calls", { ...call, note: "Call after 6" });
    await device("POST", `/leads/${lead.id}/note`, { text: "Call after 6", call_id: "c-1-1" });
    const detail = await device("GET", `/leads/${lead.id}`);
    expect(detail.lead.next_call_at).toBe(now + 1_800_000);
    expect(detail.events.filter((e: { kind: string }) => e.kind === "note")).toHaveLength(1);
    // A follow-up that was already due before the call is fulfilled by it.
    db.prepare("DELETE FROM lead_events WHERE kind = 'followup'").run();
    await device("POST", "/calls", { ...call, id: "c-2-2" });
    expect((await device("GET", `/leads/${lead.id}`)).lead.next_call_at).toBeNull();
  });

  it("books the next try by itself when a lead doesn't answer, but keeps a later follow-up", async () => {
    const { lead } = await device("POST", "/leads", { name: "Asha", phone: "9812345210" });
    const missed = { id: "c-3-3", phone: "9812345210", direction: "out", started_at: now - 120_000, duration_sec: 0, answered: false };
    await device("POST", "/calls", missed);
    let detail = await device("GET", `/leads/${lead.id}`);
    expect(detail.lead).toMatchObject({ next_call_at: now - 120_000 + 3_600_000, next_call_reason: NO_ANSWER_REASON, attempts: 1 });
    expect(detail.events.some((e: { kind: string }) => e.kind === "followup")).toBe(true);
    // A follow-up the owner set for later stays.
    await device("POST", `/leads/${lead.id}/followup`, { at: now + 2 * 86_400_000 });
    await device("POST", "/calls", { ...missed, id: "c-4-4", started_at: now - 60_000 });
    expect((await device("GET", `/leads/${lead.id}`)).lead.next_call_at).toBe(now + 2 * 86_400_000);
    // From the fourth try on, the next morning at 10.
    db.prepare("UPDATE leads SET attempts = 3, next_call_at = NULL").run();
    await device("POST", "/calls", { ...missed, id: "c-5-5", started_at: now - 30_000 });
    detail = await device("GET", `/leads/${lead.id}`);
    expect(detail.lead.next_call_at).toBe(noAnswerFollowUp(4, now - 30_000));
    expect(detail.lead.next_call_at).toBe(startOfIstDay(now - 30_000) + 34 * 3_600_000);
  });
});
