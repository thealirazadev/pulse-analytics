import { getSql } from "@/lib/db/client";
import { logger } from "@/lib/logger";
import { destroyExpiredSalts, utcDayString } from "@/lib/privacy/salt";
import {
  pruneCustomEventRawOlderThan,
  pruneRawOlderThan,
  recomputeCustomEventDay,
  recomputeDay,
  recomputeGoalDay,
  recomputeHour,
} from "./sql";

const HOUR_MS = 3_600_000;
export const RAW_RETENTION_HOURS = 72;
const GRACE_MS = 5 * 60 * 1000;
const MAX_BUCKETS_PER_RUN = 78;
// Fixed key so only one rollup run proceeds at a time (advisory lock).
export const ROLLUP_LOCK_KEY = 428_913_570;

export interface RollupSummary {
  hoursProcessed: number;
  daysRecomputed: number;
  /** Days whose daily recompute failed; the watermark stays on the earliest. */
  daysFailed: number;
  rawPruned: number;
  saltsDestroyed: number;
  finalizedThrough: string;
}

export interface RollupLocked {
  locked: true;
}

function floorHour(ms: number): number {
  return Math.floor(ms / HOUR_MS) * HOUR_MS;
}

/**
 * Recompute-and-overwrite aggregation. Idempotent and catch-up safe: it always
 * processes "watermark to now", so missed runs self-heal on the next tick. The
 * advisory lock guarantees a single concurrent run; a second caller gets a
 * "locked" result and the route maps it to 409.
 */
export async function runRollup(
  now: Date = new Date(),
): Promise<RollupSummary | RollupLocked> {
  const sql = getSql();
  const reserved = await sql.reserve();
  try {
    const lockRows = await reserved<
      { locked: boolean }[]
    >`SELECT pg_try_advisory_lock(${ROLLUP_LOCK_KEY}) AS locked`;
    if (!lockRows[0]?.locked) {
      return { locked: true };
    }

    try {
      return await execute(now);
    } finally {
      await reserved`SELECT pg_advisory_unlock(${ROLLUP_LOCK_KEY})`;
    }
  } finally {
    reserved.release();
  }
}

async function execute(now: Date): Promise<RollupSummary> {
  const sql = getSql();
  const nowMs = now.getTime();
  const currentHourMs = floorHour(nowMs);

  // Read or bootstrap the watermark. Bootstrap starts one retention window back
  // so the first run folds in all raw data still on hand.
  const wmRows = await sql<
    { finalized_through: string | Date }[]
  >`SELECT finalized_through FROM rollup_watermark WHERE id = 1`;

  let finalizedThroughMs: number;
  if (wmRows.length === 0) {
    finalizedThroughMs = currentHourMs - RAW_RETENTION_HOURS * HOUR_MS;
    await sql`
      INSERT INTO rollup_watermark (id, finalized_through)
      VALUES (1, ${new Date(finalizedThroughMs).toISOString()}::timestamptz)
      ON CONFLICT (id) DO NOTHING
    `;
  } else {
    finalizedThroughMs = floorHour(
      new Date(wmRows[0]!.finalized_through).getTime(),
    );
  }

  // Hour buckets from the watermark through the current partial hour, capped.
  const buckets: Date[] = [];
  for (
    let s = finalizedThroughMs;
    s <= currentHourMs && buckets.length < MAX_BUCKETS_PER_RUN;
    s += HOUR_MS
  ) {
    buckets.push(new Date(s));
  }

  const processed: Date[] = [];
  for (const bucket of buckets) {
    try {
      await sql.begin((tx) => recomputeHour(tx, bucket));
      processed.push(bucket);
    } catch (err) {
      logger.error("rollup_bucket_failed", {
        bucket: bucket.toISOString(),
        message: err instanceof Error ? err.message : "unknown",
      });
      break;
    }
  }

  const touchedDays = new Set(processed.map((b) => utcDayString(b)));
  const failedDays: string[] = [];
  for (const day of touchedDays) {
    try {
      // Pageview, custom-event, and goal rollups for the day share one
      // transaction so the day's read-path state advances atomically.
      await sql.begin(async (tx) => {
        await recomputeDay(tx, day);
        await recomputeCustomEventDay(tx, day);
        await recomputeGoalDay(tx, day);
      });
    } catch (err) {
      failedDays.push(day);
      logger.error("rollup_day_failed", {
        day,
        message: err instanceof Error ? err.message : "unknown",
      });
    }
  }

  // Advance the watermark to the end of the newest hour that is both processed
  // and over by at least the grace period (guards in-flight inserts).
  //
  // A day whose daily recompute failed holds the watermark back to that day's
  // start (never behind where this run began). Days are only recomputed when
  // the run touches one of their hours, so letting the watermark move past a
  // failed day would leave its daily rollups stale for good, and the prune
  // step below would then delete the raw rows needed to repair them. Holding
  // it back makes the next run re-cover that day and retry the recompute.
  const graceBoundaryMs = floorHour(nowMs - GRACE_MS);
  const lastProcessedEndMs =
    processed.length > 0
      ? processed[processed.length - 1]!.getTime() + HOUR_MS
      : finalizedThroughMs;
  const firstFailedDayStartMs =
    failedDays.length > 0
      ? Math.min(...failedDays.map((d) => Date.parse(`${d}T00:00:00Z`)))
      : Number.POSITIVE_INFINITY;
  const newFinalizedMs = Math.max(
    finalizedThroughMs,
    Math.min(graceBoundaryMs, lastProcessedEndMs, firstFailedDayStartMs),
  );
  const newFinalized = new Date(newFinalizedMs);

  await sql`
    UPDATE rollup_watermark
    SET finalized_through = ${newFinalized.toISOString()}::timestamptz
    WHERE id = 1
  `;

  // Housekeeping: prune raw past retention and destroy salts for days before
  // today. Raw on a UTC day the watermark has not finished is kept even past
  // retention: a later run recomputes that whole day from raw, and pruning part
  // of it would overwrite its daily rollups with a partial count. This only
  // bites when the job has fallen far behind; normally the retention cutoff is
  // the earlier of the two.
  const finalizedDayStartMs = Date.parse(
    `${utcDayString(newFinalized)}T00:00:00Z`,
  );
  const cutoff = new Date(
    Math.min(nowMs - RAW_RETENTION_HOURS * HOUR_MS, finalizedDayStartMs),
  );
  // rawPruned is the total rows removed from both raw tables (pageviews and
  // custom events), which share the same 72-hour retention window.
  const rawPruned =
    (await pruneRawOlderThan(sql, cutoff)) +
    (await pruneCustomEventRawOlderThan(sql, cutoff));
  const saltsDestroyed = await destroyExpiredSalts(utcDayString(now));

  const summary: RollupSummary = {
    hoursProcessed: processed.length,
    daysRecomputed: touchedDays.size - failedDays.length,
    daysFailed: failedDays.length,
    rawPruned,
    saltsDestroyed,
    finalizedThrough: newFinalized.toISOString(),
  };
  logger.info("rollup_run", { ...summary });
  return summary;
}
