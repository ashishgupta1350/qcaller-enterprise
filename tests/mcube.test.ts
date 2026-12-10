import { describe, expect, it, vi } from "vitest";
import * as gemini from "../worker/src/ai/gemini";
import { getMcubeCallRow, listMcubeCalls, mcubeCallView, retryMcubeCall } from "../worker/src/api/mcube";
import type { Env, User } from "../worker/src/env";
import { HttpError } from "../worker/src/http";
import { runJobs } from "../worker/src/jobs";
import {
  computeMcubeDuration, handleMcubeWebhook, ingestMcubeCall, isMcubeAnswered,
  normalizeMcubeRecord, parseMcubeDirection, parseMcubeTimestamp, parseMcubeWebhookBody,
  pollMcubeCalls, processMcubeCall,
} from "../worker/src/mcube";

const sqliteModule = "node:sqlite";
const fsModule = "node:fs";
const sqlite = await import(/* @vite-ignore */ sqliteModule).catch(() => null);
const fs = await import(/* @vite-ignore */ fsModule).catch(() => null);

function createD1Fixture() {
  const db = new sqlite.DatabaseSync(":memory:");
  for (const file of ["0001_init.sql", "0002_call_deletion.sql", "0003_mcube_calls.sql"]) {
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

  const kvStore = new Map<string, { bytes: ArrayBuffer; metadata: unknown }>();
  const RECORDINGS = {
    put: async (key: string, value: ArrayBuffer | ReadableStream, opts?: { metadata?: unknown }) => {
      const bytes = value instanceof ArrayBuffer
        ? value
        : await new Response(value).arrayBuffer();
      kvStore.set(key, { bytes, metadata: opts?.metadata });
    },
    getWithMetadata: async (key: string, type: "stream" | "arrayBuffer") => {
      const item = kvStore.get(key);
      if (!item) return { value: null, metadata: null };
      if (type === "arrayBuffer") return { value: item.bytes.slice(0), metadata: item.metadata };
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array(item.bytes.slice(0)));
          controller.close();
        },
      });
      return { value: stream, metadata: item.metadata };
    },
    delete: async (key: string) => { kvStore.delete(key); },
  } as unknown as KVNamespace;

  return { db, DB, RECORDINGS, kvStore };
}

describe("MCube parsing helpers", () => {
  it("parses IST timestamps, DD-MM-YYYY timestamps, epoch and invalid strings", () => {
    expect(parseMcubeTimestamp("2026-12-10 14:30:15")).toBe(Date.parse("2026-12-10T14:30:15+05:30"));
    expect(parseMcubeTimestamp("10-12-2026 09:05:00")).toBe(Date.parse("2026-12-10T09:05:00+05:30"));
    expect(parseMcubeTimestamp("0000-00-00 00:00:00")).toBeNull();
    expect(parseMcubeTimestamp(1765350000)).toBe(1765350000 * 1000);
    expect(parseMcubeTimestamp("2026-12-10T09:00:00Z")).toBe(Date.parse("2026-12-10T09:00:00Z"));
  });

  it("normalizes direction, dialstatus, duration and recording URL", () => {
    expect(parseMcubeDirection("Outbound")).toBe("out");
    expect(parseMcubeDirection("inbound")).toBe("in");
    expect(isMcubeAnswered("ANSWER")).toBe(true);
    expect(isMcubeAnswered("Executive Busy")).toBe(false);
    expect(isMcubeAnswered("CANCEL")).toBe(false);

    const start = Date.parse("2026-12-10T14:00:00+05:30");
    const ans = Date.parse("2026-12-10T14:00:12+05:30");
    const end = Date.parse("2026-12-10T14:02:42+05:30");
    expect(computeMcubeDuration({}, start, ans, end, true)).toBe(150);
    expect(computeMcubeDuration({ answeredtime: "00:01:45" }, start, null, null, true)).toBe(105);

    const rec = normalizeMcubeRecord({
      callid: "887312345",
      direction: "Outbound",
      dialstatus: "ANSWER",
      agentname: "Rahul",
      emp_phone: "9811100022",
      clicktocalldid: "8071437252",
      callto: "9876543210",
      groupname: "Call Back",
      starttime: "2026-12-10 14:00:00",
      answeredtime: "2026-12-10 14:00:10",
      endtime: "2026-12-10 14:03:10",
      disconnectedby: "Customer",
      filename: "https://recordings.mcube.com/mcubefiles110/appmcube/2026/12/8873/887312345.wav",
    });
    expect(rec).toMatchObject({
      mcubeCallId: "887312345",
      direction: "out",
      dialstatus: "ANSWER",
      agentName: "Rahul",
      empPhone: "+919811100022",
      customerPhone: "+919876543210",
      durationSec: 180,
      recordingUrl: "https://recordings.mcube.com/mcubefiles110/appmcube/2026/12/8873/887312345.wav",
    });

    // Real MCube clicktoconnect-list shape: duration="0", answeredtime="HH:MM:SS", agi_*_disconnect, landingnumber, BUSY with filename
    const realAnswered = normalizeMcubeRecord({
      callid: "95825709121796895712",
      direction: "inbound",
      dialstatus: "ANSWER",
      agentname: "Devender",
      emp_phone: "9050360059",
      clicktocalldid: "8045741948",
      landingnumber: "9217128999",
      callfrom: "520",
      callto: "9582570912",
      groupname: "9217128999",
      starttime: "2026-12-10 15:11:52",
      endtime: "2026-12-10 15:13:15",
      answeredtime: "00:00:47",
      duration: "0",
      disconnectedBy: null,
      agi_cust_disconnect: "1",
      agi_exe_disconnect: "0",
      onhangupRequest: "secret-hook-url",
      filename: "https://recordings.mcube.com/mcubefiles110/appmcube/2026/12/8873/95825709121796895712.wav",
    });
    expect(realAnswered).toMatchObject({
      direction: "in",
      did: "9217128999",
      customerPhone: "+919582570912",
      durationSec: 47,
      disconnectedBy: "Customer",
    });
    expect(realAnswered?.rawPayload).not.toContain("secret-hook-url");

    const realBusy = normalizeMcubeRecord({
      callid: "83839470321796895832",
      direction: "Outbound",
      dialstatus: "BUSY",
      callto: "8847386969",
      starttime: "2026-12-10 15:13:54",
      endtime: "2026-12-10 15:14:05",
      answeredtime: "00:00:00",
      duration: "0",
      filename: "https://recordings.mcube.com/mcubefiles110/appmcube/2026/12/8873/83839470321796895832.wav",
    });
    expect(realBusy?.durationSec).toBe(0);
    expect(realBusy?.recordingUrl).toBeNull();
  });

  it("parses JSON, form-urlencoded, and wrapped data webhook bodies", async () => {
    const jsonBytes = new TextEncoder().encode(JSON.stringify({ callid: "c1", dialstatus: "ANSWER" }));
    expect(await parseMcubeWebhookBody(jsonBytes.buffer, "application/json")).toEqual({ callid: "c1", dialstatus: "ANSWER" });

    const formBytes = new TextEncoder().encode("callid=c2&dialstatus=BUSY&callto=9876543210");
    expect(await parseMcubeWebhookBody(formBytes.buffer, "application/x-www-form-urlencoded")).toEqual({
      callid: "c2", dialstatus: "BUSY", callto: "9876543210",
    });

    const wrappedForm = new TextEncoder().encode("data=" + encodeURIComponent(JSON.stringify({ callid: "c3", dialstatus: "CANCEL" })));
    expect(await parseMcubeWebhookBody(wrappedForm.buffer, "application/x-www-form-urlencoded")).toEqual({
      callid: "c3", dialstatus: "CANCEL",
    });
  });

  it("defaults Gemini transcribe language_codes to hi-IN to avoid dropping Hindi on English-opening calls", () => {
    expect(gemini.transcribeLanguageCodes({} as Env)).toEqual(["hi-IN"]);
    expect(gemini.transcribeLanguageCodes({ TRANSCRIBE_LANGUAGES: "auto" } as Env)).toBeUndefined();
    expect(gemini.transcribeLanguageCodes({ TRANSCRIBE_LANGUAGES: "hi-IN, en-IN" } as Env)).toEqual(["hi-IN", "en-IN"]);
  });
});

describe.skipIf(!sqlite)("MCube ingest, polling, AI pipeline, and privacy", () => {
  function seedCompany(db: InstanceType<typeof sqlite.DatabaseSync>) {
    const now = Date.now();
    db.prepare("INSERT INTO companies (id, name, created_at) VALUES ('co_1', 'One Group', ?)").run(now);
    db.prepare("INSERT INTO users (id, company_id, email, name, role, active, created_at) VALUES ('u_owner', 'co_1', 'owner@test.com', 'Owner', 'owner', 1, ?)").run(now);
    db.prepare("INSERT INTO users (id, company_id, email, name, role, active, created_at) VALUES ('u_rep', 'co_1', 'rep@test.com', 'Asha', 'rep', 1, ?)").run(now);
    db.prepare("INSERT INTO users (id, company_id, email, name, role, active, created_at) VALUES ('u_other', 'co_1', 'other@test.com', 'Ravi', 'rep', 1, ?)").run(now);
    db.prepare("INSERT INTO projects (id, company_id, name, city, status, learning, created_at) VALUES ('pr_1', 'co_1', 'The Clermont', 'Mohali', 'active', 1, ?)").run(now);
    db.prepare("INSERT INTO leads (id, company_id, project_id, name, phone, source, stage, assigned_to, created_at, updated_at) VALUES ('ld_1', 'co_1', 'pr_1', 'Navneet', '+919876543210', 'manual', 'new', 'u_rep', ?, ?)").run(now, now);
    db.prepare("INSERT INTO leads (id, company_id, project_id, name, phone, source, stage, assigned_to, created_at, updated_at) VALUES ('ld_2', 'co_1', 'pr_1', 'Kabir', '+919999888877', 'manual', 'new', 'u_other', ?, ?)").run(now, now);
  }

  it("validates webhook secret, deduplicates by callid, skips unanswered, and forwards payload", async () => {
    const { db, DB, RECORDINGS } = createD1Fixture();
    try {
      seedCompany(db);
      const env = {
        DB,
        RECORDINGS,
        MCUBE_WEBHOOK_SECRET: "hook-secret-123",
        MCUBE_FORWARD_WEBHOOK_URL: "https://connector.b2bbricks.com/api/Integration/hook/test",
      } as unknown as Env;

      const waitPromises: Promise<unknown>[] = [];
      const ctx = { waitUntil: (p: Promise<unknown>) => waitPromises.push(p) } as unknown as ExecutionContext;

      const badReq = new Request("https://crm.test/api/integrations/mcube/hangup?token=wrong", { method: "POST", body: "{}" });
      await expect(handleMcubeWebhook(env, badReq, new URL(badReq.url), ctx)).rejects.toThrow(HttpError);

      const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("ok", { status: 200 }));
      try {
        const answeredPayload = {
          callid: "mc_1001",
          direction: "inbound",
          dialstatus: "ANSWER",
          agentname: "Asha",
          emp_phone: "9811122233",
          clicktocalldid: "9779771131",
          callto: "09876543210",
          groupname: "Inbound Sales",
          starttime: "2026-12-10 12:00:00",
          answeredtime: "2026-12-10 12:00:05",
          endtime: "2026-12-10 12:02:05",
          disconnectedby: "Customer",
          filename: "https://recordings.mcube.com/mcubefiles110/appmcube/2026/12/8873/mc_1001.wav",
        };
        const req1 = new Request("https://crm.test/api/integrations/mcube/hangup?token=hook-secret-123", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(answeredPayload),
        });
        const res1 = await handleMcubeWebhook(env, req1, new URL(req1.url), ctx);
        expect(res1.action).toBe("inserted");
        expect(res1.queued).toBe(true);
        await Promise.all(waitPromises);
        expect(fetchSpy).toHaveBeenCalledWith("https://connector.b2bbricks.com/api/Integration/hook/test", expect.objectContaining({ method: "POST" }));

        // Duplicate webhook should update without creating a second row or duplicate job
        const req2 = new Request("https://crm.test/api/integrations/mcube/hangup", {
          method: "POST",
          headers: { "content-type": "application/json", "x-mcube-secret": "hook-secret-123" },
          body: JSON.stringify(answeredPayload),
        });
        const res2 = await handleMcubeWebhook(env, req2, new URL(req2.url), ctx);
        expect(res2.id).toBe(res1.id);
        expect(res2.action).toBe("updated");
        expect(res2.queued).toBe(false);

        // Unanswered BUSY call is stored as no_recording and NOT queued
        const busyReq = new Request("https://crm.test/api/integrations/mcube/hangup?token=hook-secret-123", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ...answeredPayload, callid: "mc_1002", dialstatus: "BUSY", filename: "" }),
        });
        const resBusy = await handleMcubeWebhook(env, busyReq, new URL(busyReq.url), ctx);
        expect(resBusy.queued).toBe(false);

        const rows = db.prepare("SELECT mcube_call_id, lead_id, status FROM mcube_calls ORDER BY mcube_call_id").all();
        expect(rows).toEqual([
          { mcube_call_id: "mc_1001", lead_id: "ld_1", status: "queued" },
          { mcube_call_id: "mc_1002", lead_id: "ld_1", status: "no_recording" },
        ]);
        const jobs = db.prepare("SELECT kind, ref, status FROM jobs").all();
        expect(jobs).toEqual([{ kind: "process_mcube_call", ref: res1.id, status: "queued" }]);
      } finally {
        fetchSpy.mockRestore();
      }
    } finally {
      db.close();
    }
  });

  it("polls MCube clicktoconnect-list, downloads recording, and runs Gemini pipeline", async () => {
    const { db, DB, RECORDINGS } = createD1Fixture();
    try {
      seedCompany(db);
      const env = { DB, RECORDINGS, MCUBE_API_TOKEN: "jwt-token-xyz", GEMINI_API_KEY: "gem-key" } as unknown as Env;

      const wavBytes = new Uint8Array([82, 73, 70, 70, 36, 0, 0, 0, 87, 65, 86, 69]).buffer;
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
        const url = String(input);
        if (url.includes("clicktoconnect-list")) {
          return new Response(JSON.stringify({
            clicktocall: [
              {
                callid: "mc_poll_1",
                direction: "Outbound",
                dialstatus: "ANSWER",
                agentname: "Asha",
                emp_phone: "9811122233",
                clicktocalldid: "8071437252",
                callto: "9876543210",
                groupname: "Call Back",
                starttime: "2026-12-10 13:00:00",
                answeredtime: "2026-12-10 13:00:08",
                endtime: "2026-12-10 13:03:08",
                disconnectedby: "Agent",
                filename: "https://recordings.mcube.com/mcubefiles110/appmcube/2026/12/8873/mc_poll_1.wav",
              },
              {
                callid: "mc_poll_2",
                direction: "inbound",
                dialstatus: "CANCEL",
                agentname: "Ravi",
                emp_phone: "9811199988",
                clicktocalldid: "9217128999",
                callto: "9999888877",
                groupname: "Inbound",
                starttime: "2026-12-10 13:05:00",
                endtime: "2026-12-10 13:05:15",
                filename: "",
              },
            ],
          }), { status: 200, headers: { "content-type": "application/json" } });
        }
        if (url.includes("mc_poll_1.wav")) {
          return new Response(wavBytes, { status: 200, headers: { "content-type": "audio/wav" } });
        }
        throw new Error(`Unexpected fetch: ${url}`);
      });

      const uploadSpy = vi.spyOn(gemini, "uploadAudio").mockResolvedValue({ name: "files/1", uri: "https://gemini.test/files/1", mimeType: "audio/wav" });
      const transcribeSpy = vi.spyOn(gemini, "transcribe").mockResolvedValue({
        model: "models/gemini-3.5-transcribe",
        lines: [
          { sec: 2, speaker: "S1", text: "Hello Navneet ji, calling from One Group regarding The Clermont." },
          { sec: 10, speaker: "S2", text: "Yes, please share 3 BHK pricing around 1.5 crore." },
        ],
      });
      const deleteSpy = vi.spyOn(gemini, "deleteFile").mockResolvedValue();
      const jsonSpy = vi.spyOn(gemini, "generateJson").mockResolvedValue({
        sales_call: true,
        rep_speaker: "S1",
        summary: "Asha called Navneet about The Clermont. The buyer is looking for a 3 BHK around 1.5 crore.",
        needs: { budget: "1.5 crore", configuration: "3 BHK" },
        buyer_potential: 8,
        suggested_stage: "interested",
        interest: {
          purchase: {
            bucket: "evaluating",
            reason: "The buyer asked for 3 BHK pricing.",
            customer_quote: "please share 3 BHK pricing around 1.5 crore",
          },
        },
        next_step: "Send 3 BHK price sheet on WhatsApp.",
      });

      try {
        const poll = await pollMcubeCalls(env);
        expect(poll).toMatchObject({ polled: true, fetched: 2, inserted: 2, queued: 1, error: null });

        const processed = await runJobs(env, 60_000);
        expect(processed).toBe(1);

        const owner: User = { id: "u_owner", company_id: "co_1", email: "owner@test.com", name: "Owner", role: "owner", manager_id: null, active: 1 };
        const rep: User = { id: "u_rep", company_id: "co_1", email: "rep@test.com", name: "Asha", role: "rep", manager_id: null, active: 1 };

        // Owner sees answered calls by default (unanswered CANCEL hidden), with unmasked numbers
        const ownerList = await listMcubeCalls(env, owner, new URL("https://crm.test/api/mcube/calls"), true);
        expect(ownerList.items).toHaveLength(1);
        const doneCall = ownerList.items[0]!;
        expect(doneCall.mcube_call_id).toBe("mc_poll_1");
        expect(doneCall.status).toBe("done");
        expect(doneCall.customer_phone).toBe("+919876543210");
        expect(doneCall.lead_name).toBe("Navneet");
        expect(doneCall.summary).toContain("3 BHK");

        const allOwnerList = await listMcubeCalls(env, owner, new URL("https://crm.test/api/mcube/calls?include_unanswered=1"), true);
        expect(allOwnerList.items).toHaveLength(2);

        const detail = mcubeCallView(await getMcubeCallRow(env, owner, doneCall.id), owner, true, true);
        expect(detail.transcript).toEqual([
          { sec: 2, speaker: "Rep", text: "Hello Navneet ji, calling from One Group regarding The Clermont." },
          { sec: 10, speaker: "Customer", text: "Yes, please share 3 BHK pricing around 1.5 crore." },
        ]);

        // Rep sees only calls for their assigned lead, with masked phone numbers
        const repList = await listMcubeCalls(env, rep, new URL("https://crm.test/api/mcube/calls"), true);
        expect(repList.items).toHaveLength(1);
        expect(repList.items[0]!.customer_phone).toBeNull();
        expect(repList.items[0]!.customer_phone_masked).toBe("98XXXXX210");
        expect(repList.items[0]!.emp_phone).toBeNull();
      } finally {
        fetchSpy.mockRestore();
        uploadSpy.mockRestore();
        transcribeSpy.mockRestore();
        deleteSpy.mockRestore();
        jsonSpy.mockRestore();
      }
    } finally {
      db.close();
    }
  });

  it("records failed status on non-retryable download error and supports retry", async () => {
    const { db, DB, RECORDINGS } = createD1Fixture();
    try {
      seedCompany(db);
      const env = { DB, RECORDINGS } as unknown as Env;
      const { id } = await ingestMcubeCall(env, "co_1", {
        callid: "mc_fail_1",
        direction: "inbound",
        dialstatus: "ANSWER",
        callto: "9876543210",
        filename: "https://recordings.mcube.com/bad.wav",
        starttime: "2026-12-10 14:00:00",
      }, "poll");
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("bad", { status: 403 }));
      try {
        await runJobs(env, 60_000);
        const row = db.prepare("SELECT status, error FROM mcube_calls WHERE id = ?").get(id) as { status: string; error: string };
        expect(row.status).toBe("failed");
        expect(row.error).toContain("403");

        const owner: User = { id: "u_owner", company_id: "co_1", email: "owner@test.com", name: "Owner", role: "owner", manager_id: null, active: 1 };
        await retryMcubeCall(env, owner, id);
        const retried = db.prepare("SELECT status, error FROM mcube_calls WHERE id = ?").get(id) as { status: string; error: string | null };
        expect(retried).toEqual({ status: "queued", error: null });
      } finally {
        fetchSpy.mockRestore();
      }
    } finally {
      db.close();
    }
  });

  it("transitions an existing no_recording call to queued if a later sync brings a recording URL", async () => {
    const { db, DB, RECORDINGS } = createD1Fixture();
    try {
      seedCompany(db);
      const env = { DB, RECORDINGS } as unknown as Env;
      const first = await ingestMcubeCall(env, "co_1", {
        callid: "mc_late_rec",
        direction: "inbound",
        dialstatus: "ANSWER",
        callto: "9876543210",
        filename: "",
        starttime: "2026-12-10 15:00:00",
      }, "webhook");
      expect(first.queued).toBe(false);

      const second = await ingestMcubeCall(env, "co_1", {
        callid: "mc_late_rec",
        direction: "inbound",
        dialstatus: "ANSWER",
        callto: "9876543210",
        filename: "https://recordings.mcube.com/mcubefiles110/appmcube/2026/12/8873/mc_late_rec.wav",
        starttime: "2026-12-10 15:00:00",
      }, "poll");
      expect(second).toMatchObject({ id: first.id, action: "queued", queued: true });
    } finally {
      db.close();
    }
  });

  it("does not fail processMcubeCall if recording_key is already cached in KV", async () => {
    const { db, DB, RECORDINGS, kvStore } = createD1Fixture();
    try {
      seedCompany(db);
      const env = { DB, RECORDINGS, GEMINI_API_KEY: "gem-key" } as unknown as Env;
      const { id } = await ingestMcubeCall(env, "co_1", {
        callid: "mc_cached",
        direction: "inbound",
        dialstatus: "ANSWER",
        callto: "9876543210",
        filename: "https://recordings.mcube.com/mcubefiles110/appmcube/2026/12/8873/mc_cached.wav",
        starttime: "2026-12-10 15:10:00",
      }, "poll");
      const key = `mcube/co_1/${id}.wav`;
      kvStore.set(key, { bytes: new Uint8Array([1, 2, 3, 4]).buffer, metadata: { type: "audio/wav", size: 4 } });
      db.prepare("UPDATE mcube_calls SET recording_key = ?, recording_mime = 'audio/wav', recording_bytes = 4 WHERE id = ?").run(key, id);

      const fetchSpy = vi.spyOn(globalThis, "fetch");
      const uploadSpy = vi.spyOn(gemini, "uploadAudio").mockResolvedValue({ name: "files/2", uri: "https://gemini.test/files/2", mimeType: "audio/wav" });
      const transcribeSpy = vi.spyOn(gemini, "transcribe").mockResolvedValue({ model: "models/gemini-3.5-transcribe", lines: [] });
      const deleteSpy = vi.spyOn(gemini, "deleteFile").mockResolvedValue();

      try {
        await processMcubeCall(env, id);
        expect(fetchSpy).not.toHaveBeenCalled();
        const row = db.prepare("SELECT status, summary FROM mcube_calls WHERE id = ?").get(id) as { status: string; summary: string };
        expect(row).toEqual({ status: "done", summary: "No speech was heard in this recording." });
      } finally {
        fetchSpy.mockRestore();
        uploadSpy.mockRestore();
        transcribeSpy.mockRestore();
        deleteSpy.mockRestore();
      }
    } finally {
      db.close();
    }
  });
});
