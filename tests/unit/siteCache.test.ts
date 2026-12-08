import { beforeEach, describe, expect, it } from "vitest";
import {
  SITE_CACHE_MAX_ENTRIES,
  SITE_CACHE_TTL_MS,
  cachedSiteCount,
  invalidateSite,
  lookupSite,
  markSiteVerified,
  resetSiteCache,
  type CachedSite,
} from "@/lib/ingest/siteCache";

const SITE: CachedSite = { id: 1, domain: "example.com", verifiedAt: null };

/** A loader that counts its calls and answers from a mutable table. */
function fakeLoader(table: Record<string, CachedSite | null>) {
  const calls: string[] = [];
  const load = async (publicId: string) => {
    calls.push(publicId);
    return table[publicId] ?? null;
  };
  return { load, calls };
}

describe("site lookup cache", () => {
  beforeEach(resetSiteCache);

  it("loads a site once and serves repeat lookups from memory", async () => {
    const { load, calls } = fakeLoader({ pk_a: SITE });
    const t = 1_000_000;
    for (let i = 0; i < 50; i++) {
      expect(await lookupSite("pk_a", load, t + i)).toEqual(SITE);
    }
    expect(calls).toEqual(["pk_a"]);
  });

  it("reloads once the entry is older than the TTL", async () => {
    const table: Record<string, CachedSite | null> = { pk_a: SITE };
    const { load, calls } = fakeLoader(table);
    const t = 1_000_000;
    await lookupSite("pk_a", load, t);
    table.pk_a = { ...SITE, domain: "moved.example" };
    expect((await lookupSite("pk_a", load, t + SITE_CACHE_TTL_MS - 1))?.domain).toBe(
      "example.com",
    );
    expect((await lookupSite("pk_a", load, t + SITE_CACHE_TTL_MS))?.domain).toBe(
      "moved.example",
    );
    expect(calls).toHaveLength(2);
  });

  it("keeps the TTL short", () => {
    expect(SITE_CACHE_TTL_MS).toBeGreaterThan(0);
    expect(SITE_CACHE_TTL_MS).toBeLessThanOrEqual(30_000);
  });

  it("caches unknown sites too, so a flood of a bad id is not a query each", async () => {
    const { load, calls } = fakeLoader({});
    const t = 1_000_000;
    for (let i = 0; i < 20; i++) {
      expect(await lookupSite("pk_nope", load, t)).toBeNull();
    }
    expect(calls).toEqual(["pk_nope"]);
  });

  it("shares one load between concurrent misses", async () => {
    const { load, calls } = fakeLoader({ pk_a: SITE });
    const results = await Promise.all(
      Array.from({ length: 10 }, () => lookupSite("pk_a", load, 1_000_000)),
    );
    expect(results.every((r) => r?.id === 1)).toBe(true);
    expect(calls).toHaveLength(1);
  });

  it("does not keep a failed load", async () => {
    let fail = true;
    const calls: string[] = [];
    const load = async (publicId: string) => {
      calls.push(publicId);
      if (fail) throw new Error("db down");
      return SITE;
    };
    await expect(lookupSite("pk_a", load, 1_000_000)).rejects.toThrow("db down");
    fail = false;
    expect(await lookupSite("pk_a", load, 1_000_001)).toEqual(SITE);
    expect(calls).toHaveLength(2);
  });

  it("forgets a site when it is invalidated", async () => {
    const table: Record<string, CachedSite | null> = { pk_a: SITE };
    const { load, calls } = fakeLoader(table);
    await lookupSite("pk_a", load, 1_000_000);
    delete table.pk_a;
    invalidateSite("pk_a");
    expect(await lookupSite("pk_a", load, 1_000_001)).toBeNull();
    expect(calls).toHaveLength(2);
  });

  it("records verification on the cached entry", async () => {
    const { load } = fakeLoader({ pk_a: SITE });
    await lookupSite("pk_a", load, 1_000_000);
    const at = new Date("2026-05-15T12:00:00Z");
    markSiteVerified("pk_a", at);
    expect((await lookupSite("pk_a", load, 1_000_001))?.verifiedAt).toEqual(at);
    // The loader's own object is not mutated.
    expect(SITE.verifiedAt).toBeNull();
  });

  it("stays bounded, dropping the oldest entries first", async () => {
    const { load, calls } = fakeLoader({});
    const t = 1_000_000;
    for (let i = 0; i < SITE_CACHE_MAX_ENTRIES + 25; i++) {
      await lookupSite(`pk_${i}`, load, t);
    }
    expect(cachedSiteCount()).toBe(SITE_CACHE_MAX_ENTRIES);
    calls.length = 0;
    await lookupSite("pk_0", load, t); // evicted: loads again
    await lookupSite(`pk_${SITE_CACHE_MAX_ENTRIES + 24}`, load, t); // newest: cached
    expect(calls).toEqual(["pk_0"]);
  });
});
