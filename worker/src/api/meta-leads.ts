// Leads straight from Meta (Facebook and Instagram lead forms). Meta calls the webhook within moments of a form being
// submitted; the background work (timer.ts) also reads the newest leads, so a missed call doesn't lose anyone.
import type { Env } from "../env";
import { HttpError, sha256 } from "../http";
import { notify } from "../notify";
import { addIntakeLeads, intakeOwner, readSheetRow, sameSecret } from "./lead-intake";

const GRAPH = "https://graph.facebook.com/v27.0";
const LEAD_FIELDS = "id,created_time,ad_name,campaign_name,platform,form_id,field_data";
/** Older leads on the Page's forms are left alone when it is first connected. */
const CATCH_UP_MS = 7 * 86_400_000;

interface GraphLead {
  id: string; created_time?: string; ad_name?: string; campaign_name?: string; platform?: string; form_id?: string;
  field_data?: { name: string; values?: unknown[] }[];
}
interface GraphForm { id: string; name?: string; leads?: { data?: GraphLead[] } }

class GraphError extends Error {
  constructor(message: string, public code: number, public subcode: number) { super(message); }
  /** The token expired or lost its access; only the owner can fix it. */
  get needsOwner() { return this.code === 190 || this.code === 10 || (this.code >= 200 && this.code < 300); }
}

async function graph<T>(env: Env, path: string): Promise<T> {
  const response = await fetch(`${GRAPH}/${path}`, {
    headers: { authorization: `Bearer ${env.META_PAGE_TOKEN}` }, signal: AbortSignal.timeout(15_000),
  });
  const data = await response.json().catch(() => ({})) as T & { error?: { message?: string; code?: number; error_subcode?: number } };
  if (!response.ok || data.error) {
    throw new GraphError(data.error?.message || `Meta answered ${response.status}`, data.error?.code ?? 0, data.error?.error_subcode ?? 0);
  }
  return data;
}

/** The same shape as a row of Meta's Google Sheet, id included, so a lead that arrives both ways is added once. */
export function readGraphLead(lead: GraphLead, formName?: string | null) {
  const row: Record<string, unknown> = {
    id: `l:${lead.id}`, created_time: lead.created_time, ad_name: lead.ad_name, campaign_name: lead.campaign_name, platform: lead.platform, form_name: formName,
  };
  for (const field of lead.field_data ?? []) row[field.name] = (field.values ?? []).join(", ");
  return readSheetRow(row);
}

/** The value Meta must repeat when the webhook is set up; made from the app secret, so there is no extra secret to keep. */
export const metaVerifyToken = (appSecret: string) => sha256(`qcaller-meta-verify:${appSecret}`);

async function signed(raw: string, header: string | null, appSecret: string): Promise<boolean> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(appSecret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(raw)));
  return sameSecret(header ?? "", `sha256=${[...mac].map((b) => b.toString(16).padStart(2, "0")).join("")}`);
}

export async function handleMetaWebhook(env: Env, request: Request, url: URL): Promise<Response> {
  if (!env.META_APP_SECRET || !env.META_PAGE_TOKEN || !env.META_PAGE_ID) throw new HttpError(503, "Meta is not connected.");
  if (request.method === "GET") {
    const query = url.searchParams;
    if (query.get("hub.mode") !== "subscribe" || !(await sameSecret(query.get("hub.verify_token") ?? "", await metaVerifyToken(env.META_APP_SECRET)))) {
      throw new HttpError(403, "Wrong verify token.");
    }
    return new Response(query.get("hub.challenge") ?? "", { headers: { "content-type": "text/plain" } });
  }
  if (request.method !== "POST") throw new HttpError(405, "Use POST.");
  const raw = await request.text();
  if (!(await signed(raw, request.headers.get("x-hub-signature-256"), env.META_APP_SECRET))) throw new HttpError(401, "Wrong signature.");

  let event: { object?: string; entry?: { id?: string; changes?: { field?: string; value?: { leadgen_id?: unknown } }[] }[] };
  try { event = JSON.parse(raw); } catch { throw new HttpError(400, "Expected a JSON body."); }
  const ids = (event.object === "page" ? event.entry ?? [] : [])
    .filter((entry) => String(entry.id) === env.META_PAGE_ID)
    .flatMap((entry) => entry.changes ?? [])
    .filter((change) => change.field === "leadgen")
    .map((change) => String(change.value?.leadgen_id ?? ""))
    .filter((id) => /^\d+$/.test(id));
  for (const id of new Set(ids)) {
    let lead: GraphLead;
    try {
      lead = await graph<GraphLead>(env, `${id}?fields=${LEAD_FIELDS}`);
    } catch (error) {
      // Code 100: no such lead, as in Meta's sample event. Anything else: an error answer makes Meta send it again.
      if (error instanceof GraphError && error.code === 100) continue;
      console.warn("Meta lead could not be read", (error as Error).message);
      throw new HttpError(502, "The lead could not be read from Meta.");
    }
    await addIntakeLeads(env, [readGraphLead(lead, await formName(env, lead.form_id))]);
  }
  return new Response("ok");
}

/** The form's name for the lead's tag; a lead without it is still added. */
async function formName(env: Env, formId: string | undefined): Promise<string | null> {
  if (!formId || !/^\d+$/.test(formId)) return null;
  try {
    return (await graph<{ name?: string }>(env, `${formId}?fields=name`)).name ?? null;
  } catch (error) {
    console.warn("Meta form name could not be read", (error as Error).message);
    return null;
  }
}

/** Adds the Page's newest leads that aren't in the CRM yet, from every form. */
export async function catchUpMetaLeads(env: Env): Promise<void> {
  if (!env.META_PAGE_TOKEN || !env.META_PAGE_ID) return;
  try {
    const forms = await graph<{ data?: GraphForm[] }>(
      env, `${env.META_PAGE_ID}/leadgen_forms?limit=50&fields=${encodeURIComponent(`id,name,leads.limit(50){${LEAD_FIELDS}}`)}`,
    );
    const since = Date.now() - CATCH_UP_MS;
    const owner = await intakeOwner(env);
    const known = await env.DB.prepare(
      "SELECT i.external_id, l.form_name FROM lead_intake i LEFT JOIN leads l ON l.id = i.lead_id WHERE i.company_id = ? AND i.created_at > ?",
    ).bind(owner.company_id, since).all<{ external_id: string; form_name: string | null }>();
    const ids = new Set(known.results.map((row) => row.external_id));
    const untagged = new Set(known.results.filter((row) => !row.form_name).map((row) => row.external_id));
    const all = (forms.data ?? []).flatMap((form) => (form.leads?.data ?? []).map((lead) => ({ lead, form: form.name ?? null })))
      .filter(({ lead }) => Date.parse(lead.created_time ?? "") > since);
    const recent = all.filter(({ lead }) => !ids.has(`l:${lead.id}`))
      .sort((a, b) => Date.parse(a.lead.created_time!) - Date.parse(b.lead.created_time!));
    if (recent.length) await addIntakeLeads(env, recent.map(({ lead, form }) => readGraphLead(lead, form)));
    // Leads that arrived before forms were tracked get their form's name once.
    for (const { lead, form } of all) {
      if (!form || !untagged.has(`l:${lead.id}`)) continue;
      await env.DB.prepare(
        "UPDATE leads SET form_name = ? WHERE form_name IS NULL AND id = (SELECT lead_id FROM lead_intake WHERE company_id = ? AND external_id = ?)",
      ).bind(form.slice(0, 120), owner.company_id, `l:${lead.id}`).run();
    }
  } catch (error) {
    console.warn("Meta leads could not be checked", (error as Error).message);
    if (error instanceof GraphError && error.needsOwner) await tellOwner(env);
  }
}

/** Once a day while Meta refuses access, so leads never stop silently. */
async function tellOwner(env: Env) {
  const owner = await intakeOwner(env);
  const told = await env.DB.prepare("SELECT 1 FROM notifications WHERE user_id = ? AND kind = 'meta_error' AND created_at > ?")
    .bind(owner.id, Date.now() - 86_400_000).first();
  if (!told) {
    await notify(env, owner.company_id, owner.id, "meta_error", "Meta leads have stopped",
      "Meta refused QCaller's access to your lead forms. Connect Meta again to get new leads.", {});
  }
}
