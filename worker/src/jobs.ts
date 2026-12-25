import type { Env } from "./env";
import { newId } from "./http";
import { GeminiError } from "./ai/gemini";
import { classifyStoredCall } from "./ai/interest";
import { analyseChat } from "./api/chats";
import { buildDailyReports, buildPlaybook, processCall } from "./ai/pipeline";
import { McubeError, processMcubeCall } from "./mcube";
import { istDay } from "../../shared/domain";

export type JobKind = "process_call" | "build_playbook" | "classify_interest" | "process_mcube_call" | "analyse_chat";
const MAX_ATTEMPTS = 5;

export async function enqueue(env: Env, companyId: string, kind: JobKind, ref: string, priority = false): Promise<void> {
  const now = Date.now();
  const runAfter = priority ? 0 : now;
  await env.DB.prepare("DELETE FROM jobs WHERE kind = ? AND ref = ? AND status IN ('queued', 'failed')").bind(kind, ref).run();
  await env.DB.prepare(`INSERT INTO jobs (id, company_id, kind, ref, status, attempts, run_after, updated_at)
    SELECT ?, ?, ?, ?, 'queued', 0, ?, ?
    WHERE (? != 'process_call' OR EXISTS (SELECT 1 FROM calls WHERE id = ? AND company_id = ?))
      AND (? != 'process_mcube_call' OR EXISTS (SELECT 1 FROM mcube_calls WHERE id = ? AND company_id = ?))`)
    .bind(newId("job"), companyId, kind, ref, runAfter, now, kind, ref, companyId, kind, ref, companyId).run();
}

/** Runs due jobs one at a time until the time budget is spent. Called by the every-minute cron. */
export async function runJobs(env: Env, budgetMs = 10 * 60_000): Promise<number> {
  const started = Date.now();
  // A job "running" for 20 minutes was cut off; let it run again.
  await env.DB.prepare("UPDATE jobs SET status = 'queued' WHERE status = 'running' AND updated_at < ?").bind(started - 20 * 60_000).run();
  let done = 0;
  while (Date.now() - started < budgetMs) {
    const job = await env.DB.prepare("SELECT * FROM jobs WHERE status = 'queued' AND run_after <= ? ORDER BY run_after LIMIT 1")
      .bind(Date.now()).first<{ id: string; kind: JobKind; ref: string; attempts: number }>();
    if (!job) break;
    const claimed = await env.DB.prepare("UPDATE jobs SET status = 'running', attempts = attempts + 1, updated_at = ? WHERE id = ? AND status = 'queued'")
      .bind(Date.now(), job.id).run();
    if (!claimed.meta.changes) continue;
    try {
      if (job.kind === "process_call") await processCall(env, job.ref);
      else if (job.kind === "build_playbook") await buildPlaybook(env, job.ref);
      else if (job.kind === "classify_interest") await classifyStoredCall(env, job.ref);
      else if (job.kind === "analyse_chat") await analyseChat(env, job.ref);
      else if (job.kind === "process_mcube_call") await processMcubeCall(env, job.ref);
      await env.DB.prepare("UPDATE jobs SET status = 'done', error = NULL, updated_at = ? WHERE id = ?").bind(Date.now(), job.id).run();
      done++;
    } catch (error) {
      const message = (error as Error).message.slice(0, 500);
      const retryable = error instanceof GeminiError || error instanceof McubeError ? error.retryable : true;
      const retry = retryable && job.attempts + 1 < MAX_ATTEMPTS;
      const backoff = 60_000 * 2 ** job.attempts; // 1, 2, 4, 8 minutes
      await env.DB.prepare("UPDATE jobs SET status = ?, error = ?, run_after = ?, updated_at = ? WHERE id = ?")
        .bind(retry ? "queued" : "failed", message, Date.now() + backoff, Date.now(), job.id).run();
      if (!retry && job.kind === "process_call") {
        await env.DB.prepare("UPDATE calls SET status = 'failed', error = ?, updated_at = ? WHERE id = ?").bind(message, Date.now(), job.ref).run();
      } else if (!retry && job.kind === "process_mcube_call") {
        await env.DB.prepare("UPDATE mcube_calls SET status = 'failed', error = ?, updated_at = ? WHERE id = ?").bind(message, Date.now(), job.ref).run();
      }
      if (!retry && job.kind === "analyse_chat") {
        await env.DB.prepare("UPDATE chats SET status = 'failed', error = ?, updated_at = ? WHERE id = ?").bind(message, Date.now(), job.ref).run();
      }
      console.warn("job failed", job.kind, job.ref, message);
    }
  }
  return done;
}

/** 20:00 IST: one report per active rep for every company. */
/** The Indian day whose report is now due (from 20:00 IST), or null when it's too early or already sent. */
export function reportDayDue(now: number, sentDay: string | undefined): string | null {
  const day = istDay(now);
  return day !== sentDay && new Date(now + 330 * 60_000).getUTCHours() >= 20 ? day : null;
}

export async function runDailyReports(env: Env): Promise<void> {
  const companies = await env.DB.prepare("SELECT id FROM companies").all<{ id: string }>();
  for (const company of companies.results) await buildDailyReports(env, company.id, istDay(Date.now()));
}
