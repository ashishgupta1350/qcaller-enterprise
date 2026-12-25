import type { Env } from "./env";
import { newId } from "./http";
import { wakePhones } from "./push";

/** Queues a phone notification and wakes the person's paired phone to fetch it. Without push it waits for the next check (about every 15 minutes). */
export async function notify(
  env: Env, companyId: string, userId: string, kind: string, title: string, body: string,
  refs: { lead_id?: string | null; call_id?: string | null },
): Promise<void> {
  const callId = refs.call_id ?? null;
  const added = await env.DB.prepare(
    `INSERT INTO notifications (id, company_id, user_id, kind, title, body, lead_id, call_id, created_at)
     SELECT ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE ? IS NULL OR EXISTS (SELECT 1 FROM calls WHERE id = ? AND company_id = ?)`,
  ).bind(newId("nt"), companyId, userId, kind, title.slice(0, 120), body.slice(0, 1000), refs.lead_id ?? null, callId, Date.now(), callId, callId, companyId).run();
  if (added.meta.changes) await wakePhones(env, userId);
}
