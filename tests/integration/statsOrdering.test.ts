import { NextRequest } from "next/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { GET as breakdown } from "@/app/api/stats/breakdown/route";
import { GET as events } from "@/app/api/stats/events/route";
import { SESSION_COOKIE } from "@/lib/auth/constants";
import { createSession } from "@/lib/auth/session";
import { getDb } from "@/lib/db/client";
import {
  rollupCustomEventDaily,
  rollupPageDaily,
  rollupReferrerDaily,
  site,
} from "@/lib/db/schema";
import { closeDb, ensureMigrated, truncateAll } from "../helpers/db";

const COOKIE = `${SESSION_COOKIE}=${createSession("admin@example.com")}`;
const SID = "pk_order001";
const today = new Date().toISOString().slice(0, 10);
const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);

function get(path: string): NextRequest {
  return new NextRequest(`http://localhost:3000${path}`, {
    headers: { cookie: COOKIE },
  });
}

async function seedSite(): Promise<number> {
  const rows = await getDb()
    .insert(site)
    .values({ publicId: SID, domain: "example.com", name: "Ex" })
    .returning({ id: site.id });
  return rows[0]!.id;
}

// Keys inserted in a shuffled order so neither insertion nor hash order
// happens to line up with the expected order.
const KEYS = Array.from(
  { length: 24 },
  (_, i) => `k${String(i).padStart(2, "0")}`,
);
const SHUFFLED = [...KEYS].sort(
  (a, b) => ((Number(a.slice(1)) * 7) % 24) - ((Number(b.slice(1)) * 7) % 24),
);

describe("stats ordering of tied rows", () => {
  beforeAll(ensureMigrated);
  beforeEach(truncateAll);
  afterAll(closeDb);

  it("breaks pageview ties by visitors, then by key, for a stable top-N", async () => {
    const siteId = await seedSite();
    // Every path ties on pageviews; /k05 and /k17 have more visitors.
    await getDb()
      .insert(rollupPageDaily)
      .values(
        SHUFFLED.map((k) => ({
          siteId,
          day: today,
          path: `/${k}`,
          pageviews: 10,
          visitors: k === "k05" || k === "k17" ? 8 : 4,
        })),
      );

    const body = await (
      await breakdown(
        get(
          `/api/stats/breakdown?site=${SID}&range=today&dimension=page&limit=5`,
        ),
      )
    ).json();
    expect(body.rows.map((r: { key: string }) => r.key)).toEqual([
      "/k05",
      "/k17",
      "/k00",
      "/k01",
      "/k02",
    ]);
  });

  it("orders ties the same way across a multi-day range", async () => {
    const siteId = await seedSite();
    // Spread each referrer's total over two days in different proportions;
    // the sums all tie at 10 pageviews / 5 visitors.
    await getDb()
      .insert(rollupReferrerDaily)
      .values(
        SHUFFLED.flatMap((k, i) => [
          {
            siteId,
            day: today,
            referrerHost: `${k}.example`,
            pageviews: i % 10,
            visitors: i % 5,
          },
          {
            siteId,
            day: yesterday,
            referrerHost: `${k}.example`,
            pageviews: 10 - (i % 10),
            visitors: 5 - (i % 5),
          },
        ]),
      );

    const body = await (
      await breakdown(
        get(
          `/api/stats/breakdown?site=${SID}&range=7d&dimension=referrer&limit=50`,
        ),
      )
    ).json();
    expect(body.rows.map((r: { key: string }) => r.key)).toEqual(
      KEYS.map((k) => `${k}.example`),
    );
  });

  it("breaks custom event count ties by name", async () => {
    const siteId = await seedSite();
    await getDb()
      .insert(rollupCustomEventDaily)
      .values(SHUFFLED.map((k) => ({ siteId, day: today, name: k, count: 3 })));

    const body = await (
      await events(get(`/api/stats/events?site=${SID}&range=today&limit=4`))
    ).json();
    expect(body.rows.map((r: { name: string }) => r.name)).toEqual([
      "k00",
      "k01",
      "k02",
      "k03",
    ]);
  });
});
