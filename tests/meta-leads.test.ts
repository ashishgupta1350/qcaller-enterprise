import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { catchUpMetaLeads, handleMetaWebhook, metaVerifyToken, readGraphLead } from "../worker/src/api/meta-leads";
import { handleDevice } from "../worker/src/api/device";
import { addIntakeLeads, readSheetRow } from "../worker/src/api/lead-intake";
import { userForEmail } from "../worker/src/auth";
import type { Env, User } from "../worker/src/env";
import { sha256 } from "../worker/src/http";
import { pushConfig } from "../worker/src/push";

const sqliteModule = "node:sqlite";
const fsModule = "node:fs";
const cryptoModule = "node:crypto";
const sqlite = await import(/* @vite-ignore */ sqliteModule).catch(() => null);
const fs = await import(/* @vite-ignore */ fsModule);
const { createHmac, generateKeyPairSync } = await import(/* @vite-ignore */ cryptoModule);

const now = Date.parse("2026-12-23T12:00:00+05:30");
const graphLead = (id: string, phone = "+919812345210", created = "2026-12-23T05:00:00+0000") => ({
  id, created_time: created, platform: "ig", ad_name: "Video", campaign_name: "Dec",
  field_data: [{ name: "which_city?", values: ["Delhi", "Noida"] }, { name: "full_name", values: ["Asha"] }, { name: "phone_number", values: [phone] }],
});

it("reads a lead from Meta like a row of Meta's sheet", () => {
  expect(readGraphLead(graphLead("7"))).toEqual({
    externalId: "l:7", name: "Asha", phone: "+919812345210", email: null, source: "Meta ad (Instagram)", notes: "which city?: Delhi, Noida\nAd: Dec / Video",
    createdAt: Date.parse("2026-12-23T05:00:00Z"), formName: null,
  });
  expect(readGraphLead(graphLead("7"), "Invert | App Development").formName).toBe("Invert | App Development");
});

describe.skipIf(!sqlite)("leads straight from Meta", () => {
  let db: any;
  let env: Env;
  let user: User;
  let answer: (url: string, init?: any) => { status?: number; body: unknown };
  const calls: { url: string; init?: any }[] = [];

  beforeEach(async () => {
    vi.useFakeTimers({ now, toFake: ["Date"] });
    db = new sqlite.DatabaseSync(":memory:");
    const folder = new URL("../migrations/", import.meta.url);
    for (const file of fs.readdirSync(folder).sort()) db.exec(fs.readFileSync(new URL(file, folder), "utf8"));
    const prepare = (sql: string, args: unknown[] = []): unknown => ({
      bind: (...values: unknown[]) => prepare(sql, values),
      first: async () => db.prepare(sql).get(...args) ?? null,
      all: async () => ({ results: db.prepare(sql).all(...args) }),
      run: async () => ({ meta: { changes: Number(db.prepare(sql).run(...args).changes) } }),
    });
    const DB = { prepare, batch: async (list: { run: () => unknown }[]) => { const out = []; for (const s of list) out.push(await s.run()); return out; } };
    env = { DB, OWNER_EMAIL: "owner@example.com", BUSINESS_TYPE: "agency", META_PAGE_ID: "55", META_PAGE_TOKEN: "page-token", META_APP_SECRET: "app-secret" } as unknown as Env;
    user = await userForEmail(env, "owner@example.com", "Owner");
    calls.length = 0;
    vi.stubGlobal("fetch", async (url: string, init?: any) => {
      calls.push({ url: String(url), init });
      const { status = 200, body } = answer(String(url), init);
      return new Response(JSON.stringify(body), { status });
    });
  });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); db.close(); });

  const leads = () => db.prepare("SELECT name FROM leads").all().length;
  const post = (body: unknown, secret = "app-secret") => {
    const raw = JSON.stringify(body);
    const url = new URL("https://crm.test/api/integrations/meta");
    return handleMetaWebhook(env, new Request(url, {
      method: "POST", body: raw, headers: { "x-hub-signature-256": `sha256=${createHmac("sha256", secret).update(raw).digest("hex")}` },
    }), url);
  };
  const event = (id: string, page = "55") => ({ object: "page", entry: [{ id: page, changes: [{ field: "leadgen", value: { leadgen_id: id, page_id: page } }] }] });

  it("answers Meta's check only with the right verify token", async () => {
    const ask = async (token: string) => {
      const url = new URL(`https://crm.test/api/integrations/meta?hub.mode=subscribe&hub.challenge=42&hub.verify_token=${token}`);
      return handleMetaWebhook(env, new Request(url), url);
    };
    expect(await (await ask(await metaVerifyToken("app-secret"))).text()).toBe("42");
    await expect(ask("wrong")).rejects.toMatchObject({ status: 403 });
  });

  it("adds a lead Meta announces, once, however it arrives", async () => {
    answer = () => ({ body: graphLead("7") });
    expect((await post(event("7"))).status).toBe(200);
    expect(calls[0].url).toContain("/7?fields=");
    expect(calls[0].url).not.toContain("page-token");
    await post(event("7"));
    await addIntakeLeads(env, [readSheetRow({ id: "l:7", full_name: "Asha", phone_number: "p:+919812345210" })]);
    expect(leads()).toBe(1);
    expect(db.prepare("SELECT title FROM notifications").all()).toHaveLength(1);
  });

  it("keeps the name of the form a webhook lead came from", async () => {
    answer = (url) => ({ body: url.includes("/99?") ? { name: "Invert | App Development" } : { ...graphLead("7"), form_id: "99" } });
    await post(event("7"));
    expect(db.prepare("SELECT form_name FROM leads").get().form_name).toBe("Invert | App Development");
  });

  it("refuses forged events and ignores other Pages", async () => {
    answer = () => ({ body: graphLead("7") });
    await expect(post(event("7"), "forged")).rejects.toMatchObject({ status: 401 });
    expect((await post(event("7", "99"))).status).toBe(200);
    expect(calls).toHaveLength(0);
    expect(leads()).toBe(0);
  });

  it("asks Meta to try again when the lead can't be read, but not for Meta's sample event", async () => {
    answer = () => ({ status: 400, body: { error: { code: 100, message: "does not exist" } } });
    expect((await post(event("444"))).status).toBe(200);
    answer = () => ({ status: 500, body: {} });
    await expect(post(event("7"))).rejects.toMatchObject({ status: 502 });
  });

  it("finds missed leads from every form, but not old ones", async () => {
    answer = () => ({ body: { data: [{ id: "f1", leads: { data: [graphLead("7"), graphLead("8", "+919812345211", "2026-12-01T05:00:00+0000")] } }, { id: "f2" }, { id: "f3", leads: { data: [graphLead("9", "+919812345212")] } }] } });
    await catchUpMetaLeads(env);
    await catchUpMetaLeads(env);
    expect(db.prepare("SELECT external_id FROM lead_intake ORDER BY external_id").all().map((r: any) => r.external_id)).toEqual(["l:7", "l:9"]);
    expect(db.prepare("SELECT id FROM notifications").all()).toHaveLength(2);
    // The lead's age counts from when the form was sent.
    expect(db.prepare("SELECT created_at FROM leads LIMIT 1").get().created_at).toBe(Date.parse(graphLead("7").created_time));
  });

  it("tags leads with their form, including leads that came before forms were tracked", async () => {
    await addIntakeLeads(env, [readGraphLead(graphLead("7"))]);
    answer = () => ({ body: { data: [
      { id: "f1", name: "Invert | Performance Marketing", leads: { data: [graphLead("7")] } },
      { id: "f2", name: "Invert | App Development", leads: { data: [graphLead("9", "+919812345212")] } },
    ] } });
    await catchUpMetaLeads(env);
    expect(db.prepare("SELECT phone, form_name FROM leads ORDER BY phone").all()).toEqual([
      { phone: "+919812345210", form_name: "Invert | Performance Marketing" },
      { phone: "+919812345212", form_name: "Invert | App Development" },
    ]);
  });

  it("tells the owner once a day when Meta refuses access", async () => {
    answer = () => ({ status: 400, body: { error: { code: 190, message: "expired" } } });
    await catchUpMetaLeads(env);
    await catchUpMetaLeads(env);
    expect(db.prepare("SELECT title FROM notifications").all()).toEqual([{ title: "Meta leads have stopped" }]);
    answer = () => ({ status: 500, body: {} });
    vi.setSystemTime(now + 2 * 86_400_000);
    await catchUpMetaLeads(env); // a passing fault on Meta's side
    expect(db.prepare("SELECT title FROM notifications").all()).toHaveLength(1);
  });

  it("wakes the owner's phone without sending lead details, and forgets a dead push token", async () => {
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });
    env.FIREBASE_SERVICE_ACCOUNT_JSON = JSON.stringify({ project_id: "fire", client_email: "push@test", private_key: privateKey });
    db.prepare("INSERT INTO devices (id, token_hash, user_id, company_id, created_at) VALUES ('d', ?, ?, ?, 0)").run(await sha256("t"), user.id, user.company_id);
    const url = new URL("https://crm.test/api/device/push");
    await handleDevice(env, new Request(url, { method: "PUT", headers: { authorization: "Bearer t" }, body: JSON.stringify({ token: "phone-token" }) }), url.pathname, url);
    let status = 200;
    answer = (to) => to.includes("oauth2") ? { body: { access_token: "google" } } : { status, body: {} };
    await addIntakeLeads(env, [readGraphLead(graphLead("7"))]);
    const push = calls.find((c) => c.url.includes("fcm.googleapis.com"))!;
    expect(push.url).toContain("/projects/fire/");
    expect(JSON.parse(push.init.body).message).toEqual({ token: "phone-token", data: { kind: "check" }, android: { priority: "HIGH", ttl: "3600s" } });
    status = 404;
    await addIntakeLeads(env, [readGraphLead(graphLead("8", "+919812345211"))]);
    expect(db.prepare("SELECT fcm_token FROM devices").get().fcm_token).toBeNull();
    expect(leads()).toBe(2);
  });

  it("gives the phone its Firebase settings only when they are complete", () => {
    expect(pushConfig(env)).toBeNull();
    env.FIREBASE_ANDROID_CONFIG = JSON.stringify({ project_info: { project_id: "fire", project_number: "1" }, client: [
      { client_info: { mobilesdk_app_id: "other", android_client_info: { package_name: "x" } }, api_key: [{ current_key: "k0" }] },
      { client_info: { mobilesdk_app_id: "app", android_client_info: { package_name: "com.callarchive.phone" } }, api_key: [{ current_key: "k" }] }] });
    expect(pushConfig(env)).toEqual({ project_id: "fire", sender_id: "1", app_id: "app", api_key: "k" });
  });
});
