import type { Env, User } from "../env";
import { requireRole } from "../auth";
import { HttpError } from "../http";

export async function deleteCall(env: Env, user: User, id: string) {
  requireRole(user, "owner");
  // The cleanup trigger removes dependent rows in the same transaction.
  await env.DB.prepare("DELETE FROM calls WHERE id = ? AND company_id = ?").bind(id, user.company_id).run();
  const deleted = await env.DB.prepare("SELECT recording_key FROM deleted_calls WHERE id = ? AND company_id = ?")
    .bind(id, user.company_id).first<{ recording_key: string | null }>();
  if (!deleted) throw new HttpError(404, "Call not found.");
  if (deleted.recording_key) {
    try {
      await env.RECORDINGS.delete(deleted.recording_key);
    } catch {
      return { ok: true, recording_cleanup_pending: true };
    }
  }
  return { ok: true, recording_cleanup_pending: false };
}

/** Retry recording cleanup and clear storage keys from completed tombstones. */
export async function purgeDeletedRecordings(env: Env): Promise<void> {
  const { results } = await env.DB.prepare(`SELECT id, recording_key, cleanup_after FROM deleted_calls
    WHERE recording_key IS NOT NULL AND cleanup_after <= ? ORDER BY cleanup_after LIMIT 20`)
    .bind(Date.now()).all<{ id: string; recording_key: string; cleanup_after: number }>();
  for (const { id, recording_key, cleanup_after } of results) {
    try {
      await env.RECORDINGS.delete(recording_key);
      await env.DB.prepare("UPDATE deleted_calls SET recording_key = NULL WHERE id = ? AND recording_key = ? AND cleanup_after = ?")
        .bind(id, recording_key, cleanup_after).run();
    } catch {
      await env.DB.prepare("UPDATE deleted_calls SET cleanup_after = ? WHERE id = ? AND recording_key = ? AND cleanup_after = ?")
        .bind(Date.now() + 300_000, id, recording_key, cleanup_after).run();
    }
  }
}
