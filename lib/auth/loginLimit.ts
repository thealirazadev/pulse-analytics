/**
 * In-memory login attempt limiter: at most 5 attempts per minute per source.
 * The key (a source identifier) is held only in memory and never stored.
 *
 * Memory is bounded. Sources whose attempts have all aged out of the window
 * are dropped, and the map never holds more than MAX_TRACKED_SOURCES keys: past
 * that, the least recently seen source is evicted. Without the cap, a caller
 * cycling through source keys would grow the map without limit.
 */

const WINDOW_MS = 60_000;
const MAX_ATTEMPTS = 5;
export const MAX_TRACKED_SOURCES = 10_000;

// Insertion order doubles as recency order: every attempt re-inserts its key,
// so the first key in iteration order is the least recently seen source.
const attempts = new Map<string, number[]>();

/** Record an attempt for `key`; return false once the window is saturated. */
export function allowLogin(key: string, now: number = Date.now()): boolean {
  const recent = (attempts.get(key) ?? []).filter((t) => now - t < WINDOW_MS);
  attempts.delete(key);

  const allowed = recent.length < MAX_ATTEMPTS;
  if (allowed) recent.push(now);
  attempts.set(key, recent);

  if (attempts.size > MAX_TRACKED_SOURCES) evict(now);
  return allowed;
}

/**
 * Drop sources with no attempt inside the window, then, if still over the cap,
 * the least recently seen ones. Runs only when the cap is exceeded, so the
 * normal path stays O(attempts per key).
 */
function evict(now: number): void {
  for (const [key, times] of attempts) {
    const newest = times[times.length - 1];
    if (newest === undefined || now - newest >= WINDOW_MS) attempts.delete(key);
  }
  for (const key of attempts.keys()) {
    if (attempts.size <= MAX_TRACKED_SOURCES) break;
    attempts.delete(key);
  }
}

/** Test-only: number of sources currently tracked. */
export function trackedSourceCount(): number {
  return attempts.size;
}

/** Test-only: clear all counters. */
export function resetLoginLimits(): void {
  attempts.clear();
}
