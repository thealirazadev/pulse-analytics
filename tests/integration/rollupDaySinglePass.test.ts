import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type postgres from "postgres";
import { getDb, getSql } from "@/lib/db/client";
import { eventRaw, site } from "@/lib/db/schema";
import { recomputeDay } from "@/lib/rollup/sql";
import { closeDb, ensureMigrated, truncateAll } from "../helpers/db";

type Queryable = postgres.ISql;

const DAY = "2026-05-15";
const DAILY_TABLES = [
  "rollup_daily",
  "rollup_page_daily",
  "rollup_referrer_daily",
  "rollup_country_daily",
  "rollup_device_daily",
] as const;

/**
 * The daily recompute as it was before it was merged into one statement: one
 * scan of the day's raw events per rollup table. Kept here as the reference the
 * merged query must match row for row.
 */
async function legacyRecomputeDay(sql: Queryable, day: string): Promise<void> {
  const dayStart = `${day}T00:00:00Z`;
  await sql`
    INSERT INTO rollup_daily (site_id, day, pageviews, visitors)
    SELECT site_id, ${day}::date, count(*)::int, count(DISTINCT visitor_hash)::int
    FROM event_raw
    WHERE ts >= ${dayStart}::timestamptz AND ts < ${dayStart}::timestamptz + interval '1 day'
    GROUP BY site_id
    ON CONFLICT (site_id, day)
      DO UPDATE SET pageviews = EXCLUDED.pageviews, visitors = EXCLUDED.visitors
  `;
  await sql`
    INSERT INTO rollup_page_daily (site_id, day, path, pageviews, visitors)
    SELECT site_id, ${day}::date, path, count(*)::int, count(DISTINCT visitor_hash)::int
    FROM event_raw
    WHERE ts >= ${dayStart}::timestamptz AND ts < ${dayStart}::timestamptz + interval '1 day'
    GROUP BY site_id, path
    ON CONFLICT (site_id, day, path)
      DO UPDATE SET pageviews = EXCLUDED.pageviews, visitors = EXCLUDED.visitors
  `;
  await sql`
    INSERT INTO rollup_referrer_daily (site_id, day, referrer_host, pageviews, visitors)
    SELECT site_id, ${day}::date, coalesce(referrer_host, ''),
           count(*)::int, count(DISTINCT visitor_hash)::int
    FROM event_raw
    WHERE ts >= ${dayStart}::timestamptz AND ts < ${dayStart}::timestamptz + interval '1 day'
    GROUP BY site_id, coalesce(referrer_host, '')
    ON CONFLICT (site_id, day, referrer_host)
      DO UPDATE SET pageviews = EXCLUDED.pageviews, visitors = EXCLUDED.visitors
  `;
  await sql`
    INSERT INTO rollup_country_daily (site_id, day, country, pageviews, visitors)
    SELECT site_id, ${day}::date, coalesce(country, 'ZZ'),
           count(*)::int, count(DISTINCT visitor_hash)::int
    FROM event_raw
    WHERE ts >= ${dayStart}::timestamptz AND ts < ${dayStart}::timestamptz + interval '1 day'
    GROUP BY site_id, coalesce(country, 'ZZ')
    ON CONFLICT (site_id, day, country)
      DO UPDATE SET pageviews = EXCLUDED.pageviews, visitors = EXCLUDED.visitors
  `;
  await sql`
    INSERT INTO rollup_device_daily (site_id, day, device, pageviews, visitors)
    SELECT site_id, ${day}::date, device, count(*)::int, count(DISTINCT visitor_hash)::int
    FROM event_raw
    WHERE ts >= ${dayStart}::timestamptz AND ts < ${dayStart}::timestamptz + interval '1 day'
    GROUP BY site_id, device
    ON CONFLICT (site_id, day, device)
      DO UPDATE SET pageviews = EXCLUDED.pageviews, visitors = EXCLUDED.visitors
  `;
}

async function seedSites(): Promise<number[]> {
  const rows = await getDb()
    .insert(site)
    .values([
      { publicId: "pk_merge0001", domain: "one.example", name: "One" },
      { publicId: "pk_merge0002", domain: "two.example", name: "Two" },
      { publicId: "pk_merge0003", domain: "three.example", name: "Three" },
    ])
    .returning({ id: site.id });
  return rows.map((r) => r.id);
}

/** Small deterministic PRNG so the generated fixture is the same every run. */
function mulberry32(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type RawRow = typeof eventRaw.$inferInsert;

/** Hand-picked edge cases plus a seeded random spread over three days. */
function fixture(siteIds: number[]): RawRow[] {
  const [a, b] = siteIds as [number, number, number];
  const hash = (c: string) => c.repeat(32);
  const rows: RawRow[] = [
    // Day boundaries: the last instant of the day before, the first and last
    // of the day, and the first of the day after.
    { siteId: a, ts: new Date("2026-05-14T23:59:59.999Z"), path: "/", device: "desktop", visitorHash: hash("a") },
    { siteId: a, ts: new Date("2026-05-15T00:00:00.000Z"), path: "/", device: "desktop", visitorHash: hash("a") },
    { siteId: a, ts: new Date("2026-05-15T23:59:59.999Z"), path: "/", device: "desktop", visitorHash: hash("b") },
    { siteId: a, ts: new Date("2026-05-16T00:00:00.000Z"), path: "/", device: "desktop", visitorHash: hash("b") },
    // NULL and empty referrer share the '' sentinel; NULL country maps to 'ZZ'
    // and must merge with a stored 'ZZ'.
    { siteId: b, ts: new Date("2026-05-15T10:00:00Z"), path: "/p", referrerHost: null, country: null, device: "mobile", visitorHash: hash("c") },
    { siteId: b, ts: new Date("2026-05-15T10:05:00Z"), path: "/p", referrerHost: "", country: "ZZ", device: "mobile", visitorHash: hash("d") },
    { siteId: b, ts: new Date("2026-05-15T10:10:00Z"), path: "/p", referrerHost: "news.example", country: "DE", device: "tablet", visitorHash: hash("c") },
  ];

  const rand = mulberry32(20261208);
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)]!;
  const paths = ["/", "/pricing", "/blog/a", "/blog/b", "/docs"] as const;
  const referrers = [null, "", "google.com", "news.example", "t.co"] as const;
  const countries = [null, "US", "DE", "FR", "ZZ"] as const;
  const devices = ["desktop", "mobile", "tablet"] as const;
  const dayStart = Date.parse("2026-05-14T00:00:00Z");
  for (let i = 0; i < 600; i++) {
    rows.push({
      siteId: pick(siteIds),
      ts: new Date(dayStart + Math.floor(rand() * 3 * 86_400_000)),
      path: pick(paths),
      referrerHost: pick(referrers),
      country: pick(countries),
      device: pick(devices),
      visitorHash: hash(pick(["a", "b", "c", "d", "e", "f", "0", "1"])),
    });
  }
  return rows;
}

/** Rows that already sit in the rollups: stale values to overwrite, and keys
 * absent from today's raw that a recompute must leave alone. */
async function seedExistingRollups(siteIds: number[]): Promise<void> {
  const [a, , c] = siteIds as [number, number, number];
  const sql = getSql();
  await sql`INSERT INTO rollup_daily VALUES (${a}, ${DAY}::date, 999, 999), (${c}, '2026-05-01'::date, 7, 7)`;
  await sql`INSERT INTO rollup_page_daily VALUES (${a}, ${DAY}::date, '/', 999, 999), (${a}, ${DAY}::date, '/gone', 5, 5)`;
  await sql`INSERT INTO rollup_referrer_daily VALUES (${a}, ${DAY}::date, '', 999, 999), (${a}, ${DAY}::date, 'old.example', 5, 5)`;
  await sql`INSERT INTO rollup_country_daily VALUES (${a}, ${DAY}::date, 'ZZ', 999, 999), (${a}, ${DAY}::date, 'JP', 5, 5)`;
  await sql`INSERT INTO rollup_device_daily VALUES (${a}, ${DAY}::date, 'desktop', 999, 999), (${a}, ${DAY}::date, 'tv', 5, 5)`;
}

async function clearDailyRollups(): Promise<void> {
  await getSql().unsafe(
    `TRUNCATE ${DAILY_TABLES.map((t) => `"${t}"`).join(", ")}`,
  );
}

async function snapshot(): Promise<Record<string, unknown[]>> {
  const out: Record<string, unknown[]> = {};
  for (const table of DAILY_TABLES) {
    const rows = await getSql().unsafe(`SELECT * FROM "${table}"`);
    out[table] = rows.map((r) => JSON.stringify(r)).sort();
  }
  return out;
}

/** Wrap a client so each tagged-template statement it runs is counted. */
function countingClient(sql: Queryable): { client: Queryable; count: () => number } {
  let n = 0;
  const client = ((strings: TemplateStringsArray, ...values: unknown[]) => {
    n++;
    return (sql as unknown as (s: TemplateStringsArray, ...v: unknown[]) => unknown)(
      strings,
      ...values,
    );
  }) as unknown as Queryable;
  return { client, count: () => n };
}

describe("recomputeDay single pass", () => {
  beforeAll(ensureMigrated);
  beforeEach(truncateAll);
  afterAll(closeDb);

  it("writes exactly what the five separate passes wrote", async () => {
    const siteIds = await seedSites();
    await getDb().insert(eventRaw).values(fixture(siteIds));

    for (const day of ["2026-05-14", DAY, "2026-05-16", "2026-05-20"]) {
      await clearDailyRollups();
      await seedExistingRollups(siteIds);
      await getSql().begin((tx) => legacyRecomputeDay(tx, day));
      const expected = await snapshot();
      if (day === DAY) {
        // The fixture must exercise every table with more than stale rows.
        for (const table of DAILY_TABLES) {
          expect(expected[table]!.length).toBeGreaterThan(3);
        }
      }

      await clearDailyRollups();
      await seedExistingRollups(siteIds);
      await getSql().begin((tx) => recomputeDay(tx, day));
      const actual = await snapshot();

      expect(actual).toEqual(expected);
    }
  });

  it("matches on a server whose session time zone is not UTC", async () => {
    const siteIds = await seedSites();
    await getDb().insert(eventRaw).values(fixture(siteIds));

    await getSql().begin(async (tx) => {
      await tx`SET LOCAL TimeZone = 'Pacific/Kiritimati'`;
      await legacyRecomputeDay(tx, DAY);
    });
    const expected = await snapshot();

    await clearDailyRollups();
    await getSql().begin(async (tx) => {
      await tx`SET LOCAL TimeZone = 'Pacific/Kiritimati'`;
      await recomputeDay(tx, DAY);
    });
    expect(await snapshot()).toEqual(expected);
  });

  it("reads the day's raw events in one statement instead of five", async () => {
    const siteIds = await seedSites();
    await getDb().insert(eventRaw).values(fixture(siteIds));

    await getSql().begin(async (tx) => {
      const { client, count } = countingClient(tx);
      await recomputeDay(client, DAY);
      expect(count()).toBe(1);
    });
  });
});
