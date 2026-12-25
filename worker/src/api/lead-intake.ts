// Leads from Meta ads: sent by a small script in the Google Sheet that Meta's own integration fills
// (scripts/meta-leads-apps-script.gs), or read from Meta directly (meta-leads.ts).
import { normalizePhone } from "../../../shared/domain";
import type { Env } from "../env";
import { HttpError, body, newId, sha256, str } from "../http";
import { notify } from "../notify";
import { addEvent } from "./leads";

const MAX_ROWS = 100;
type SheetRow = Record<string, unknown>;

const normalHeader = (header: string) => header.trim().toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, "_").replace(/^_+|_+$/g, "");
/** Meta's bookkeeping columns: not useful to the person calling. */
const HIDDEN = /^(id|created_time|ad_id|adset_id|campaign_id|form_id|is_organic|lead_status|adset_name|form_name|inbox_url)$/;
const NAME = /^(full_name|name|your_name|first_name|last_name)$/;
const PHONE = /^(phone_number|phone|mobile|mobile_number|contact_number|whatsapp_number|whatsapp|your_phone_number|work_phone_number)$/;

export interface IntakeLead {
  externalId: string | null; name: string; phone: string | null; email: string | null; source: string; notes: string | null; createdAt: number | null;
  /** The Meta lead form's name, e.g. "Invert | App Development". */
  formName: string | null;
}

/** Turns one sheet row (header → value) into a lead. The form's own questions become notes. */
export function readSheetRow(row: SheetRow): IntakeLead {
  const cells = Object.entries(row).map(([header, value]) => ({ header, key: normalHeader(header), value: str(value, 1000) }))
    .filter((c): c is { header: string; key: string; value: string } => !!c.value);
  const get = (key: string) => cells.find((c) => c.key === key)?.value ?? null;
  // Meta writes "p:+9198…" so that Sheets keeps the plus sign.
  const phone = cells.filter((c) => PHONE.test(c.key)).map((c) => normalizePhone(c.value.replace(/^p:/i, ""))).find(Boolean) ?? null;
  const name = get("full_name") ?? get("name") ?? get("your_name") ?? [get("first_name"), get("last_name")].filter(Boolean).join(" ");
  const answers = cells.filter((c) => !HIDDEN.test(c.key) && !NAME.test(c.key) && !PHONE.test(c.key) && !["email", "ad_name", "campaign_name", "platform"].includes(c.key));
  const platform = { fb: "Facebook", ig: "Instagram", wa: "WhatsApp" }[get("platform")?.toLowerCase() ?? ""];
  const notes = [
    ...answers.map((c) => `${c.header.replace(/_/g, " ").trim()}: ${c.value.replace(/_/g, " ")}`),
    get("campaign_name") || get("ad_name") ? `Ad: ${[get("campaign_name"), get("ad_name")].filter(Boolean).join(" / ")}` : "",
  ].filter(Boolean).join("\n");
  return {
    externalId: get("id"), name: name.slice(0, 120) || "Meta lead", phone, email: get("email"),
    source: platform ? `Meta ad (${platform})` : "Meta ad", notes: notes.slice(0, 4000) || null,
    createdAt: Date.parse(get("created_time") ?? "") || null, // when the form was sent, not when it reached the CRM
    formName: get("form_name")?.slice(0, 120) ?? null,
  };
}

export async function sameSecret(supplied: string, expected: string): Promise<boolean> {
  const [a, b] = await Promise.all([sha256(supplied), sha256(expected)]);
  let difference = 0;
  for (let i = 0; i < a.length; i++) difference |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return difference === 0;
}

/** POST { rows: [{ header: value }] }. Safe to repeat: a lead id is used once, and a known number becomes a repeat enquiry. */
export async function handleLeadIntake(env: Env, request: Request) {
  if (request.method !== "POST") throw new HttpError(405, "Use POST.");
  if (!env.LEAD_INTAKE_SECRET) throw new HttpError(503, "Lead intake is not set up on the server.");
  const supplied = (request.headers.get("authorization") || "").replace(/^bearer\s+/i, "").trim();
  if (!supplied || !(await sameSecret(supplied, env.LEAD_INTAKE_SECRET))) throw new HttpError(401, "Wrong intake secret.");
  const { rows } = await body<{ rows?: unknown }>(request);
  if (!Array.isArray(rows) || rows.length > MAX_ROWS) throw new HttpError(400, `Send up to ${MAX_ROWS} rows.`);
  return addIntakeLeads(env, rows.map((raw) => ({ ...readSheetRow(raw && typeof raw === "object" ? raw as SheetRow : {}), raw })));
}

/** This deployment serves one company; its first owner gets the leads. */
export async function intakeOwner(env: Env) {
  const owner = await env.DB.prepare(
    `SELECT u.id, u.company_id FROM users u WHERE u.role = 'owner' AND u.active = 1
       AND u.company_id = (SELECT id FROM companies ORDER BY created_at LIMIT 1) ORDER BY u.created_at LIMIT 1`,
  ).first<{ id: string; company_id: string }>();
  if (!owner) throw new HttpError(503, "Sign in to the CRM once before sending leads.");
  return owner;
}

/** Safe to repeat: a lead id is used once, and a known number becomes a repeat enquiry. */
export async function addIntakeLeads(env: Env, leads: (IntakeLead & { raw?: unknown })[]) {
  const owner = await intakeOwner(env);
  const result = { created: 0, repeated: 0, already: 0, skipped: 0 };
  for (const lead of leads) {
    if (!lead.phone) { result.skipped++; continue; } // includes Meta's "<test lead: dummy data …>" rows
    const externalId = lead.externalId ?? `row-${await sha256(JSON.stringify(lead.raw ?? lead))}`;
    if (await env.DB.prepare("SELECT 1 FROM lead_intake WHERE company_id = ? AND external_id = ?").bind(owner.company_id, externalId).first()) {
      result.already++;
      continue;
    }
    const now = Date.now();
    const id = newId("ld");
    const inserted = await env.DB.prepare(
      `INSERT OR IGNORE INTO leads (id, company_id, name, phone, email, source, form_name, stage, assigned_to, notes, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'new', ?, ?, ?, ?, ?)`,
    ).bind(id, owner.company_id, lead.name, lead.phone, lead.email, lead.source, lead.formName, owner.id, lead.notes, owner.id, Math.min(lead.createdAt ?? now, now), now).run();
    const saved = await env.DB.prepare("SELECT id, company_id, name, assigned_to FROM leads WHERE company_id = ? AND phone = ?")
      .bind(owner.company_id, lead.phone).first<{ id: string; company_id: string; name: string; assigned_to: string | null }>();
    if (!saved) throw new HttpError(500, "Could not save a lead.");
    const receipt = await env.DB.prepare("INSERT OR IGNORE INTO lead_intake (company_id, external_id, lead_id, created_at) VALUES (?, ?, ?, ?)")
      .bind(owner.company_id, externalId, saved.id, now).run();
    if (!receipt.meta.changes) { result.already++; continue; }
    const isNew = !!inserted.meta.changes;
    if (isNew) result.created++; else {
      result.repeated++;
      // Someone who asks again is worth seeing again, so an archived lead comes back.
      // The tag shows the form they used most recently.
      await env.DB.prepare("UPDATE leads SET updated_at = ?, archived_at = NULL, form_name = COALESCE(?, form_name) WHERE id = ?").bind(now, lead.formName, saved.id).run();
    }
    await addEvent(env, saved, null, isNew ? "created" : "enquiry", isNew ? { source: lead.source } : { source: lead.source, notes: lead.notes });
    await notify(env, owner.company_id, saved.assigned_to ?? owner.id, "lead_assigned", isNew ? "New lead from your ad" : "A lead enquired again",
      `${saved.name} · ${lead.source}`, { lead_id: saved.id });
  }
  return result;
}
