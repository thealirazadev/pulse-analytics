/**
 * Short-lived, bounded in-memory cache of the site row the ingest endpoint
 * needs (internal id, domain, verified flag), keyed by public id. Without it
 * every beacon, including each one in a flood that the rate limit will refuse,
 * costs a database query before any check can run.
 *
 * Entries live for SITE_CACHE_TTL_MS. Unknown ids are cached too, so a flood
 * of a bad id is one query per TTL rather than one per request. The site API
 * calls `invalidateSite` after a create or delete, so this process sees the
 * change at once; other processes see it within the TTL. Concurrent misses
 * for one id share a single load, and a failed load is not kept.
 */

export interface CachedSite {
  id: number;
  domain: string;
  verifiedAt: Date | null;
}

export const SITE_CACHE_TTL_MS = 10_000;
export const SITE_CACHE_MAX_ENTRIES = 10_000;

interface Entry {
  expiresAt: number;
  value: Promise<CachedSite | null>;
}

const entries = new Map<string, Entry>();

export async function lookupSite(
  publicId: string,
  load: (publicId: string) => Promise<CachedSite | null>,
  now: number = Date.now(),
): Promise<CachedSite | null> {
  const hit = entries.get(publicId);
  if (hit && hit.expiresAt > now) return hit.value;
  if (hit) entries.delete(publicId);

  // Map iteration is insertion order, so the first key is the oldest entry.
  while (entries.size >= SITE_CACHE_MAX_ENTRIES) {
    const oldest = entries.keys().next().value as string;
    entries.delete(oldest);
  }

  const entry: Entry = { expiresAt: now + SITE_CACHE_TTL_MS, value: load(publicId) };
  entries.set(publicId, entry);
  try {
    return await entry.value;
  } catch (err) {
    if (entries.get(publicId) === entry) entries.delete(publicId);
    throw err;
  }
}

/** Record on the cached entry that the site is now verified. */
export function markSiteVerified(publicId: string, at: Date): void {
  const entry = entries.get(publicId);
  if (!entry) return;
  const next = entry.value.then((site) =>
    site && site.verifiedAt === null ? { ...site, verifiedAt: at } : site,
  );
  // A pending load that fails is reported to its own callers; don't also
  // raise it here as an unhandled rejection.
  next.catch(() => undefined);
  entry.value = next;
}

/** Drop a site's entry, e.g. after it was created or deleted. */
export function invalidateSite(publicId: string): void {
  entries.delete(publicId);
}

/** Number of cached ids (tests). */
export function cachedSiteCount(): number {
  return entries.size;
}

/** Empty the cache (tests, and after the site table is wiped). */
export function resetSiteCache(): void {
  entries.clear();
}
