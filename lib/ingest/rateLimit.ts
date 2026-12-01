import { createHmac, randomBytes } from "node:crypto";
import { getIngestRateLimit, type IngestRateLimit } from "./rateLimitConfig";

/**
 * In-memory token buckets for the ingest endpoint, at two levels:
 *
 * - **Per client** (site + client IP): sustained 2 req/s, burst 20. A real
 *   visitor cannot keep navigating faster than that, so this is what stops a
 *   single flooding client.
 * - **Per site**: sustained 10 req/s, burst 50 by default, configurable
 *   through the environment (see `rateLimitConfig.ts`). The ceiling that
 *   protects the database however many clients a site has.
 *
 * A request must find a token in both buckets and is charged to both only when
 * it is allowed, so a client throttled by its own bucket never drains the
 * site's budget. Before the per-client level existed, one flooder could empty
 * the shared site bucket and every real visitor of that site got 429s.
 *
 * Correct for this single-instance, self-hosted deployment; a restart resets
 * the buckets (harmless) and a multi-instance deployment would need a shared
 * store (out of scope). The per-client limit is a constant; it bounds one
 * visitor, which does not change with how busy the site is.
 */

type Limit = IngestRateLimit;

const CLIENT_LIMIT: Limit = { refillPerSecond: 2, burst: 20 };

/**
 * Hard cap on tracked client buckets. Past it the least recently used bucket
 * is dropped; a dropped bucket simply starts full again next time, which is
 * the same state an idle client reaches on its own.
 */
const MAX_CLIENT_BUCKETS = 50_000;

/** How long an untouched client bucket takes to refill completely. */
const CLIENT_IDLE_FULL_MS =
  (CLIENT_LIMIT.burst / CLIENT_LIMIT.refillPerSecond) * 1000;

/** Idle client buckets examined for eviction on each call (amortised sweep). */
const SWEEP_PER_CALL = 4;

interface Bucket {
  tokens: number;
  updatedAt: number;
}

const siteBuckets = new Map<string, Bucket>();
// Insertion order is kept as recency order (touched buckets are re-inserted),
// so the first entries are always the least recently used.
const clientBuckets = new Map<string, Bucket>();

// Per-process key so the client map holds an HMAC of the IP rather than the
// address itself. It is never persisted and changes on every restart.
const CLIENT_KEY_SECRET = randomBytes(32);

function clientKey(siteKey: string, clientIp: string): string {
  return createHmac("sha256", CLIENT_KEY_SECRET)
    .update(siteKey)
    .update("\0")
    .update(clientIp)
    .digest("base64url");
}

/** Bring a bucket's token count up to `now` without consuming anything. */
function refill(bucket: Bucket, limit: Limit, now: number): void {
  const elapsedSeconds = Math.max(0, (now - bucket.updatedAt) / 1000);
  bucket.tokens = Math.min(
    limit.burst,
    bucket.tokens + elapsedSeconds * limit.refillPerSecond,
  );
  bucket.updatedAt = Math.max(bucket.updatedAt, now);
}

/** Drop client buckets that have sat idle long enough to be full again. */
function sweepIdleClients(now: number): void {
  let examined = 0;
  for (const [key, bucket] of clientBuckets) {
    if (examined++ >= SWEEP_PER_CALL) break;
    if (now - bucket.updatedAt < CLIENT_IDLE_FULL_MS) break;
    clientBuckets.delete(key);
  }
}

function getClientBucket(key: string, now: number): Bucket {
  const existing = clientBuckets.get(key);
  if (existing) {
    // Re-insert to mark it most recently used.
    clientBuckets.delete(key);
    clientBuckets.set(key, existing);
    return existing;
  }
  const bucket = { tokens: CLIENT_LIMIT.burst, updatedAt: now };
  clientBuckets.set(key, bucket);
  while (clientBuckets.size > MAX_CLIENT_BUCKETS) {
    const oldest = clientBuckets.keys().next().value;
    if (oldest === undefined) break;
    clientBuckets.delete(oldest);
  }
  return bucket;
}

/**
 * Consume one token for a request to `siteKey` from `clientIp`. Returns true
 * if allowed, false if either the client's or the site's bucket is empty. Both
 * refill over time and recover on their own once traffic drops.
 *
 * An empty `clientIp` (no address could be resolved) skips the per-client
 * level: lumping every such request into one bucket would turn it into a
 * second, stricter site-wide limit.
 *
 * The IP is only ever held in memory, and only as a keyed hash.
 */
export function allowRequest(
  siteKey: string,
  clientIp: string,
  now: number = Date.now(),
): boolean {
  sweepIdleClients(now);

  const siteLimit = getIngestRateLimit();
  let site = siteBuckets.get(siteKey);
  if (!site) {
    site = { tokens: siteLimit.burst, updatedAt: now };
    siteBuckets.set(siteKey, site);
  }
  refill(site, siteLimit, now);

  const client =
    clientIp === "" ? null : getClientBucket(clientKey(siteKey, clientIp), now);
  if (client) refill(client, CLIENT_LIMIT, now);

  if (site.tokens < 1 || (client && client.tokens < 1)) return false;

  site.tokens -= 1;
  if (client) client.tokens -= 1;
  return true;
}

/** Test-only: number of client buckets currently tracked. */
export function trackedClientCount(): number {
  return clientBuckets.size;
}

/** Test-only: clear all buckets. */
export function resetRateLimits(): void {
  siteBuckets.clear();
  clientBuckets.clear();
}
