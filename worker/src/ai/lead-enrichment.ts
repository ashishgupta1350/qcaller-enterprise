import type { CallAnalysis } from "../../../shared/domain";
import type { Env } from "../env";
import { str } from "../http";

interface LeadCallContext {
  id: string;
  lead_id: string;
  company_id: string;
  project_id: string | null;
  started_at: number;
}

export function leadEnrichment(
  env: Env, call: LeadCallContext, analysis: CallAnalysis, now: number, followup?: { at: number; reason: string },
) {
  const changes = [
    env.DB.prepare(
      `UPDATE leads SET buyer_potential = ?,
         budget = CASE WHEN NULLIF(TRIM(budget), '') IS NULL THEN COALESCE(?, budget) ELSE budget END,
         configuration = CASE WHEN NULLIF(TRIM(configuration), '') IS NULL THEN COALESCE(?, configuration) ELSE configuration END,
         purpose = CASE WHEN NULLIF(TRIM(purpose), '') IS NULL THEN COALESCE(?, purpose) ELSE purpose END,
         updated_at = ? WHERE id = ? AND company_id = ? AND project_id IS ?
           AND EXISTS (SELECT 1 FROM calls WHERE id = ? AND company_id = leads.company_id)`,
    ).bind(analysis.buyer_potential, str(analysis.needs.budget, 120), str(analysis.needs.configuration, 120),
      str(analysis.needs.purpose, 120), now, call.lead_id, call.company_id, call.project_id, call.id),
  ];
  if (followup) {
    changes.push(env.DB.prepare(
      `UPDATE leads SET next_call_at = ?, next_call_reason = ?, updated_at = ?
       WHERE id = ? AND company_id = ? AND project_id IS ? AND last_call_at = ?
         AND next_call_at IS NULL AND stage NOT IN ('booked', 'lost')
         AND EXISTS (SELECT 1 FROM calls WHERE id = ? AND company_id = leads.company_id)
         AND NOT EXISTS (SELECT 1 FROM lead_events e
           WHERE e.lead_id = leads.id AND e.company_id = leads.company_id AND e.user_id IS NOT NULL
             AND e.kind = 'followup' AND e.created_at >= ?)`,
    ).bind(followup.at, followup.reason, now, call.lead_id, call.company_id, call.project_id, call.started_at, call.id, call.started_at));
  }
  return changes;
}
