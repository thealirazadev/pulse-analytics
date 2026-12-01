import { randomBytes } from "node:crypto";
import { eq, lt } from "drizzle-orm";
import { getDb } from "@/lib/db/client";
import { dailySalt } from "@/lib/db/schema";

/** UTC calendar day as YYYY-MM-DD (matches the daily_salt.day date column). */
export function utcDayString(date: Date = new Date()): string {
  return date.toISOString().slice(0, 10);
}

/**
 * Process-local copy of the current day's salt. The ingest path needs the salt
 * on every pageview, and a day's salt never changes once it is committed, so
 * after the first lookup the hot path skips two statements per beacon (the
 * get-or-create INSERT and its SELECT). Only one day is ever held: a new day
 * replaces the old entry, and destroyExpiredSalts clears it, so a past day's
 * salt does not outlive its database row in memory either.
 */
let cached: { day: string; salt: string } | undefined;
// Concurrent first lookups for a day share one database round trip.
let inflight: { day: string; promise: Promise<string> } | undefined;

/**
 * Get the salt for `day` (default: the current UTC day), creating it if
 * absent. Served from memory after the first call for that day.
 */
export async function getTodaySalt(
  day: string = utcDayString(),
): Promise<string> {
  if (cached?.day === day) return cached.salt;
  if (inflight?.day === day) return inflight.promise;

  const entry = { day, promise: loadOrCreateSalt(day) };
  inflight = entry;
  try {
    const salt = await entry.promise;
    // Only the newest lookup publishes: a slower lookup for an older day (or
    // one started before resetSaltCache) must not replace a newer entry.
    if (inflight === entry) cached = { day, salt };
    return salt;
  } finally {
    if (inflight === entry) inflight = undefined;
  }
}

/**
 * Get-or-create the salt row for a day, bypassing the in-memory copy. Race-safe
 * across processes: INSERT ... ON CONFLICT DO NOTHING means at most one row is
 * created for a day, and every caller then reads the single committed salt.
 */
export async function loadOrCreateSalt(day: string): Promise<string> {
  const db = getDb();
  const candidate = randomBytes(32).toString("hex");

  await db
    .insert(dailySalt)
    .values({ day, salt: candidate })
    .onConflictDoNothing();

  const rows = await db
    .select({ salt: dailySalt.salt })
    .from(dailySalt)
    .where(eq(dailySalt.day, day));

  const row = rows[0];
  if (!row) {
    // Should be unreachable: we just inserted-or-found the row.
    throw new Error(`daily_salt row missing for ${day} after get-or-create`);
  }
  return row.salt;
}

/**
 * Destroy every salt for a day before today. Past rollups are recomputed from
 * already-materialized hashes and never need old salts, so once a day ends its
 * salt has no legitimate use; deleting it makes cross-day linkage impossible
 * even with full database access.
 */
export async function destroyExpiredSalts(
  today: string = utcDayString(),
): Promise<number> {
  if (cached && cached.day < today) cached = undefined;
  const db = getDb();
  const deleted = await db
    .delete(dailySalt)
    .where(lt(dailySalt.day, today))
    .returning({ day: dailySalt.day });
  return deleted.length;
}

/** Test-only: forget the in-memory salt, e.g. after truncating daily_salt. */
export function resetSaltCache(): void {
  cached = undefined;
  inflight = undefined;
}
