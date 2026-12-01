/**
 * Per-site ingest rate limit, read from the environment once and cached.
 *
 * The defaults (10 events/s sustained, burst 50) suit a small or medium site.
 * A busy site can exceed them during ordinary traffic, and every event past the
 * limit is answered `429` and lost, so operators can raise them:
 *
 * - `INGEST_RATE_LIMIT_PER_SECOND` - sustained events per second per site.
 * - `INGEST_RATE_LIMIT_BURST` - bucket size, the most events a site can send at
 *   once after a quiet spell. Defaults to five seconds of the sustained rate,
 *   so raising only the rate scales the burst with it.
 *
 * Both are optional. A value that is not a whole number in range fails fast
 * with a clear message rather than silently falling back to the default.
 */

export interface IngestRateLimit {
  refillPerSecond: number;
  burst: number;
}

export const DEFAULT_INGEST_RATE_PER_SECOND = 10;
const DEFAULT_BURST_SECONDS = 5;
const MAX_RATE_PER_SECOND = 100_000;
const MAX_BURST = 1_000_000;

let cached: IngestRateLimit | undefined;

function parseWholeNumber(
  name: string,
  raw: string | undefined,
  max: number,
): number | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  const value = raw.trim();
  const n = Number(value);
  if (!/^\d+$/.test(value) || n < 1 || n > max) {
    throw new Error(
      `${name} must be a whole number from 1 to ${max}, got "${raw}".`,
    );
  }
  return n;
}

/** Resolve the limit from an environment, without caching. */
export function resolveIngestRateLimit(
  env: Record<string, string | undefined> = process.env,
): IngestRateLimit {
  const refillPerSecond =
    parseWholeNumber(
      "INGEST_RATE_LIMIT_PER_SECOND",
      env.INGEST_RATE_LIMIT_PER_SECOND,
      MAX_RATE_PER_SECOND,
    ) ?? DEFAULT_INGEST_RATE_PER_SECOND;

  const burst =
    parseWholeNumber(
      "INGEST_RATE_LIMIT_BURST",
      env.INGEST_RATE_LIMIT_BURST,
      MAX_BURST,
    ) ?? refillPerSecond * DEFAULT_BURST_SECONDS;

  return { refillPerSecond, burst };
}

/** The configured per-site limit, read once from `process.env`. */
export function getIngestRateLimit(): IngestRateLimit {
  cached ??= resolveIngestRateLimit();
  return cached;
}

/** Test-only: forget the cached limit so a changed process.env is re-read. */
export function resetIngestRateLimitConfig(): void {
  cached = undefined;
}
