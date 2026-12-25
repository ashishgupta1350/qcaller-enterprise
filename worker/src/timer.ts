// Background work: AI jobs every minute, reports every evening. Cron runs it (index.ts), or for a copy without a cron slot,
// this Durable Object's alarm. Its wall time limit is also 15 minutes.
import { DurableObject } from "cloudflare:workers";
import type { Env } from "./env";
import { reportDayDue, runDailyReports, runJobs } from "./jobs";
import { pollMcubeCalls } from "./mcube";
import { catchUpMetaLeads } from "./api/meta-leads";
import { purgeDeletedRecordings } from "./api/call-deletion";
import { runScheduledSalesSheet } from "./api/sales-sheet";

export async function minuteWork(env: Env): Promise<void> {
  await Promise.all([
    (async () => {
      await pollMcubeCalls(env).catch((err) => console.warn("MCube poll failed", (err as Error).message));
      await runJobs(env, 13 * 60_000);
    })(),
    purgeDeletedRecordings(env),
    catchUpMetaLeads(env),
  ]);
}

export async function dailyWork(env: Env): Promise<void> {
  await runDailyReports(env).catch((err) => console.warn("daily reports failed", (err as Error).message));
  await runScheduledSalesSheet(env).catch((err) => console.warn("sales sheet cron failed", (err as Error).message));
}

export class Timer extends DurableObject<Env> {
  /** Starts the every-minute alarm if it isn't running; `now` brings the next run forward. */
  async start(now: boolean): Promise<void> {
    if (now || (await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now() + (now ? 0 : 60_000));
  }

  async alarm(): Promise<void> {
    // Set first, so that a failure below never stops the timer. It waits for this run to end.
    await this.ctx.storage.setAlarm(Date.now() + 60_000);
    const day = reportDayDue(Date.now(), await this.ctx.storage.get<string>("reportDay"));
    if (day) {
      await this.ctx.storage.put("reportDay", day);
      await dailyWork(this.env);
    }
    await minuteWork(this.env).catch((err) => console.warn("background work failed", (err as Error).message));
  }
}

export async function startTimer(env: Env, now = false): Promise<void> {
  if (env.TIMER) await env.TIMER.get(env.TIMER.idFromName("timer")).start(now).catch((err) => console.warn("timer failed", (err as Error).message));
}
