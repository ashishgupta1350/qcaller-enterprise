// Numbers behind the charts on the home screen.
import { median } from "../../../shared/domain";
import type { Env, User } from "../env";
import { scope } from "../auth";

const DAY = 86_400_000;
export const CHART_DAYS = 30;
const CALL_DAYS = 7;
const AD = /^Ad: (.+)$/m;

export interface Charts {
  /** One entry per lead of the last 30 days, so the page can filter all lead charts together. */
  arrivals: { at: number; source: string; ad: string | null; stage: string; called: boolean; archived: boolean }[];
  /** Calls made to leads, day by day, oldest first, with empty days included. */
  calls: { day: number; made: number; connected: number }[];
  not_called: number;
  open: number;
  /** Middle value of the time from enquiry to first outgoing call, over the last 30 days. */
  first_call_minutes: number | null;
}

/** [from] is the start (IST midnight) of the day shown on the home screen. */
export async function charts(env: Env, user: User, from: number): Promise<Charts> {
  const until = from + DAY;
  const leads = scope(user, "l.assigned_to");
  const callers = scope(user, "c.user_id");
  const [arrivals, open, calls] = await Promise.all([
    env.DB.prepare(
      `SELECT l.created_at, l.source, l.notes, l.stage, l.last_call_at, l.archived_at,
         (SELECT MIN(c.started_at) FROM calls c WHERE c.lead_id = l.id AND c.direction = 'out' AND c.started_at >= l.created_at) AS first_call_at
       FROM leads l WHERE l.company_id = ? AND ${leads.sql} AND l.created_at >= ? AND l.created_at < ? ORDER BY l.created_at DESC LIMIT 5000`,
    ).bind(user.company_id, ...leads.args, until - CHART_DAYS * DAY, until)
      .all<{ created_at: number; source: string; notes: string | null; stage: string; last_call_at: number | null; archived_at: number | null; first_call_at: number | null }>(),
    env.DB.prepare(
      `SELECT COUNT(*) AS open, SUM(l.last_call_at IS NULL) AS not_called FROM leads l
       WHERE l.company_id = ? AND ${leads.sql} AND l.archived_at IS NULL AND l.stage NOT IN ('booked', 'lost')`,
    ).bind(user.company_id, ...leads.args).first<{ open: number; not_called: number | null }>(),
    env.DB.prepare(
      `SELECT CAST((c.started_at - ?) / ${DAY} AS INTEGER) AS slot, COUNT(*) AS made, SUM(c.answered) AS connected FROM calls c
       WHERE c.company_id = ? AND ${callers.sql} AND c.direction = 'out' AND c.started_at >= ? AND c.started_at < ? GROUP BY slot`,
    ).bind(until - CALL_DAYS * DAY, user.company_id, ...callers.args, until - CALL_DAYS * DAY, until).all<{ slot: number; made: number; connected: number }>(),
  ]);
  return {
    arrivals: arrivals.results.map((l) => ({
      at: l.created_at, source: l.source, ad: l.notes?.match(AD)?.[1] ?? null, stage: l.stage, called: l.last_call_at != null, archived: l.archived_at != null,
    })),
    calls: Array.from({ length: CALL_DAYS }, (_, slot) => {
      const day = calls.results.find((c) => c.slot === slot);
      return { day: until - (CALL_DAYS - slot) * DAY, made: day?.made ?? 0, connected: day?.connected ?? 0 };
    }),
    not_called: open?.not_called ?? 0,
    open: open?.open ?? 0,
    first_call_minutes: median(arrivals.results.flatMap((l) => l.first_call_at == null ? [] : [(l.first_call_at - l.created_at) / 60_000])),
  };
}
