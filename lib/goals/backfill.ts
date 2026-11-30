import type postgres from "postgres";
import { RAW_RETENTION_HOURS } from "@/lib/rollup/job";
import { recomputeGoalDay } from "@/lib/rollup/sql";
import { utcDayString } from "@/lib/privacy/salt";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

/**
 * The UTC days a goal registered at `now` can be backfilled for, oldest first:
 * every day from the first one that raw retention still holds *in full*
 * through today.
 *
 * Raw rows are pruned at `now - RAW_RETENTION_HOURS` at the latest (the job
 * may keep more when it is behind, never less), so a day starting at or after
 * that instant has every one of its rows. The day straddling the cutoff is
 * skipped on purpose: recomputing it would store a partial count that looks
 * like a complete one. Today is included and will be overwritten by the next
 * rollup run anyway, so completions show up straight away.
 */
export function backfillDays(now: Date): string[] {
  const oldestRetainedMs = now.getTime() - RAW_RETENTION_HOURS * HOUR_MS;
  const firstFullDayMs = Math.ceil(oldestRetainedMs / DAY_MS) * DAY_MS;
  const todayMs = Math.floor(now.getTime() / DAY_MS) * DAY_MS;

  const days: string[] = [];
  for (let d = firstFullDayMs; d <= todayMs; d += DAY_MS) {
    days.push(utcDayString(new Date(d)));
  }
  return days;
}

/**
 * Fill `rollup_goal_daily` for one newly registered goal from the raw events
 * still on hand. The rollup job only recomputes the days it is processing
 * (normally just today), so without this a new goal would show zero for every
 * earlier day in the dashboard even though the matching raw rows exist.
 *
 * Runs on the caller's connection so it can share the transaction that inserts
 * the goal. Uses the same recompute-and-overwrite SQL as the job, so a rollup
 * run that later covers one of these days converges to the same rows.
 */
export async function backfillGoal(
  sql: postgres.ISql,
  goalId: number,
  now: Date = new Date(),
): Promise<string[]> {
  const days = backfillDays(now);
  for (const day of days) {
    await recomputeGoalDay(sql, day, goalId);
  }
  return days;
}
