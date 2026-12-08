import { NextRequest } from "next/server";
import { eq } from "drizzle-orm";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { POST } from "@/app/api/collect/route";
import { DELETE as deleteSite } from "@/app/api/sites/[id]/route";
import { SESSION_COOKIE } from "@/lib/auth/constants";
import { createSession } from "@/lib/auth/session";
import { getDb } from "@/lib/db/client";
import { eventRaw, site } from "@/lib/db/schema";
import { resetRateLimits } from "@/lib/ingest/rateLimit";
import { SITE_CACHE_TTL_MS } from "@/lib/ingest/siteCache";
import { closeDb, ensureMigrated, sql, truncateAll } from "../helpers/db";

const DOMAIN = "example.com";
const SID = "pk_test0001";
const DESKTOP_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36";
const CLIENT_IP = "203.0.113.77";

async function seedSite(): Promise<number> {
  const rows = await getDb()
    .insert(site)
    .values({ publicId: SID, domain: DOMAIN, name: "Example" })
    .returning({ id: site.id });
  return rows[0]!.id;
}

function collectRequest(
  bodyObj: unknown,
  headers: Record<string, string> = {},
  rawBody?: string,
): NextRequest {
  return new NextRequest("http://localhost:3000/api/collect", {
    method: "POST",
    headers: {
      "content-type": "text/plain",
      origin: `https://${DOMAIN}`,
      "user-agent": DESKTOP_UA,
      "x-forwarded-for": CLIENT_IP,
      ...headers,
    },
    body: rawBody ?? JSON.stringify(bodyObj),
  });
}

async function eventCount(): Promise<number> {
  const rows = await getDb().select().from(eventRaw);
  return rows.length;
}

describe("POST /api/collect", () => {
  beforeAll(ensureMigrated);
  beforeEach(async () => {
    await truncateAll();
    resetRateLimits();
  });
  afterAll(closeDb);

  it("accepts a valid beacon and stores exactly one row", async () => {
    const siteId = await seedSite();
    const res = await POST(collectRequest({ sid: SID, p: "/pricing?x=1#h" }));
    expect(res.status).toBe(202);
    expect(res.headers.get("set-cookie")).toBeNull();

    const rows = await getDb()
      .select()
      .from(eventRaw)
      .where(eq(eventRaw.siteId, siteId));
    expect(rows).toHaveLength(1);
    const row = rows[0]!;
    expect(row.path).toBe("/pricing");
    expect(row.device).toBe("desktop");
    expect(row.country).toBeNull();
    expect(row.visitorHash).toMatch(/^[0-9a-f]{32}$/);
  });

  it("marks the site verified on the first accepted event", async () => {
    const siteId = await seedSite();
    let rows = await getDb().select().from(site).where(eq(site.id, siteId));
    expect(rows[0]!.verifiedAt).toBeNull();

    await POST(collectRequest({ sid: SID, p: "/" }));

    rows = await getDb().select().from(site).where(eq(site.id, siteId));
    expect(rows[0]!.verifiedAt).not.toBeNull();
  });

  it("gives the same visitor hash for identical inputs on the same day", async () => {
    await seedSite();
    await POST(collectRequest({ sid: SID, p: "/" }));
    await POST(collectRequest({ sid: SID, p: "/" }));
    const rows = await getDb().select().from(eventRaw);
    expect(rows).toHaveLength(2);
    expect(rows[0]!.visitorHash).toBe(rows[1]!.visitorHash);
  });

  it("hashes the proxy-appended IP, so a spoofed X-Forwarded-For prefix is ignored", async () => {
    await seedSite();
    await POST(collectRequest({ sid: SID, p: "/" }));
    await POST(
      collectRequest(
        { sid: SID, p: "/" },
        { "x-forwarded-for": `198.51.100.9, ${CLIENT_IP}` },
      ),
    );
    await POST(
      collectRequest(
        { sid: SID, p: "/" },
        { "x-forwarded-for": `192.0.2.44, ${CLIENT_IP}` },
      ),
    );
    const rows = await getDb().select().from(eventRaw);
    expect(rows).toHaveLength(3);
    expect(new Set(rows.map((r) => r.visitorHash)).size).toBe(1);
  });

  it("rejects a mismatched origin with 403 and stores nothing", async () => {
    await seedSite();
    const res = await POST(
      collectRequest({ sid: SID, p: "/" }, { origin: "https://evil.com" }),
    );
    expect(res.status).toBe(403);
    await expect(res.json()).resolves.toMatchObject({
      error: { code: "origin_mismatch" },
    });
    expect(await eventCount()).toBe(0);
  });

  it("rejects an unknown site with 403", async () => {
    const res = await POST(collectRequest({ sid: "pk_missing0", p: "/" }));
    expect(res.status).toBe(403);
    await expect(res.json()).resolves.toMatchObject({
      error: { code: "unknown_site" },
    });
  });

  it("rejects malformed json and missing fields with 400", async () => {
    await seedSite();
    const bad = await POST(collectRequest(undefined, {}, "{not json"));
    expect(bad.status).toBe(400);
    const missing = await POST(collectRequest({ p: "/" }));
    expect(missing.status).toBe(400);
    expect(await eventCount()).toBe(0);
  });

  it("rejects a path with a NUL or other control character with 400", async () => {
    await seedSite();
    // Postgres text cannot hold U+0000, so this used to reach the insert and
    // fail there with a 500. A browser's location.pathname never contains raw
    // control characters (they are percent-encoded), so they are invalid input.
    for (const p of ["/a\u0000b", "/a\nb", "/a\u007fb"]) {
      const res = await POST(collectRequest({ sid: SID, p }));
      expect(res.status).toBe(400);
    }
    expect(await eventCount()).toBe(0);
  });

  it("rejects an oversized body with 413", async () => {
    await seedSite();
    const big = "/" + "a".repeat(2000);
    const res = await POST(collectRequest({ sid: SID, p: big }));
    expect(res.status).toBe(413);
    expect(await eventCount()).toBe(0);
  });

  it("stops reading a chunked body once it passes the cap", async () => {
    await seedSite();
    let pulls = 0;
    const chunk = new TextEncoder().encode("a".repeat(512));
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        if (pulls > 10_000) controller.close();
        else controller.enqueue(chunk);
      },
    });
    // No Content-Length, as with Transfer-Encoding: chunked.
    const init = {
      method: "POST",
      headers: { origin: `https://${DOMAIN}`, "user-agent": DESKTOP_UA },
      body,
      duplex: "half" as const,
    };
    const res = await POST(
      new NextRequest("http://localhost:3000/api/collect", init),
    );

    expect(res.status).toBe(413);
    expect(pulls).toBeLessThan(20);
    expect(await eventCount()).toBe(0);
  });

  it("drops DNT and GPC requests with 202 and stores nothing", async () => {
    await seedSite();
    const dnt = await POST(collectRequest({ sid: SID, p: "/" }, { dnt: "1" }));
    expect(dnt.status).toBe(202);
    const gpc = await POST(
      collectRequest({ sid: SID, p: "/" }, { "sec-gpc": "1" }),
    );
    expect(gpc.status).toBe(202);
    expect(await eventCount()).toBe(0);
  });

  it("drops bot user agents with 202 and stores nothing", async () => {
    await seedSite();
    const res = await POST(
      collectRequest({ sid: SID, p: "/" }, { "user-agent": "Googlebot/2.1" }),
    );
    expect(res.status).toBe(202);
    expect(await eventCount()).toBe(0);
  });

  it("does not let crawler traffic use up the site's rate limit", async () => {
    await seedSite();
    // A rendering crawler runs the snippet from many addresses at once. Its
    // beacons are dropped anyway, so they must not drain the site's bucket
    // (default burst 50) and get real visitors' pageviews refused.
    for (let i = 0; i < 60; i++) {
      const res = await POST(
        collectRequest(
          { sid: SID, p: `/crawled/${i}` },
          {
            "user-agent": "Mozilla/5.0 (compatible; Googlebot/2.1)",
            "x-forwarded-for": `192.0.2.${i + 1}`,
          },
        ),
      );
      expect(res.status).toBe(202);
    }

    const res = await POST(collectRequest({ sid: SID, p: "/" }));
    expect(res.status).toBe(202);
    expect(await eventCount()).toBe(1);
  });

  it("rate limits sustained traffic with 429", async () => {
    await seedSite();
    let sawLimit = false;
    for (let i = 0; i < 60; i++) {
      const res = await POST(collectRequest({ sid: SID, p: "/" }));
      if (res.status === 429) {
        sawLimit = true;
        break;
      }
    }
    expect(sawLimit).toBe(true);
  });

  it("throttles a flooding client without blocking other visitors", async () => {
    await seedSite();
    let flooderLimited = false;
    for (let i = 0; i < 60; i++) {
      const res = await POST(collectRequest({ sid: SID, p: "/flood" }));
      if (res.status === 429) {
        flooderLimited = true;
        break;
      }
    }
    expect(flooderLimited).toBe(true);

    const before = await eventCount();
    const res = await POST(
      collectRequest(
        { sid: SID, p: "/" },
        { "x-forwarded-for": "198.51.100.23" },
      ),
    );
    expect(res.status).toBe(202);
    expect(await eventCount()).toBe(before + 1);
  });

  it("never writes the ip or raw user agent to logs", async () => {
    await seedSite();
    const lines: string[] = [];
    const log = vi.spyOn(console, "log").mockImplementation((l) => {
      lines.push(String(l));
    });
    const err = vi.spyOn(console, "error").mockImplementation((l) => {
      lines.push(String(l));
    });

    await POST(collectRequest({ sid: SID, p: "/secret" }));

    log.mockRestore();
    err.mockRestore();
    const joined = lines.join("\n");
    expect(joined).not.toContain(CLIENT_IP);
    expect(joined).not.toContain(DESKTOP_UA);
    expect(joined).not.toContain("Mozilla");
  });

  it("accepts a beacon from the www alias of the registered domain", async () => {
    const siteId = await seedSite();
    const res = await POST(
      collectRequest(
        { sid: SID, p: "/", r: "https://www.example.com/landing" },
        { origin: `https://www.${DOMAIN}` },
      ),
    );
    expect(res.status).toBe(202);
    const rows = await getDb()
      .select()
      .from(eventRaw)
      .where(eq(eventRaw.siteId, siteId));
    expect(rows).toHaveLength(1);
    // Internal navigation between the apex and www is not external traffic.
    expect(rows[0]!.referrerHost).toBeNull();
  });

  it("reads the site row once per TTL, not once per beacon", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-05-15T12:00:00Z"));
      await seedSite();
      expect((await POST(collectRequest({ sid: SID, p: "/" }))).status).toBe(202);

      // Another process moves the site to a new domain. Until the cached row
      // expires this process keeps the old one, which shows it did not query.
      await getDb().execute(sql`UPDATE site SET domain = 'moved.example'`);
      vi.setSystemTime(Date.now() + SITE_CACHE_TTL_MS - 1);
      expect((await POST(collectRequest({ sid: SID, p: "/a" }))).status).toBe(202);

      vi.setSystemTime(Date.now() + 1);
      const res = await POST(collectRequest({ sid: SID, p: "/b" }));
      expect(res.status).toBe(403);
      await expect(res.json()).resolves.toMatchObject({
        error: { code: "origin_mismatch" },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("refuses beacons as soon as the site is deleted through the api", async () => {
    await seedSite();
    expect((await POST(collectRequest({ sid: SID, p: "/" }))).status).toBe(202);

    const del = await deleteSite(
      new NextRequest(`http://localhost:3000/api/sites/${SID}`, {
        method: "DELETE",
        headers: {
          cookie: `${SESSION_COOKIE}=${createSession("admin@example.com")}`,
        },
      }),
      { params: Promise.resolve({ id: SID }) },
    );
    expect(del.status).toBe(204);

    const res = await POST(collectRequest({ sid: SID, p: "/" }));
    expect(res.status).toBe(403);
    await expect(res.json()).resolves.toMatchObject({
      error: { code: "unknown_site" },
    });
  });

  it("answers 403, not 500, for a cached site another process deleted", async () => {
    await seedSite();
    expect((await POST(collectRequest({ sid: SID, p: "/" }))).status).toBe(202);
    await getDb().execute(sql`DELETE FROM site`);

    for (const body of [{ sid: SID, p: "/" }, { sid: SID, n: "signup" }]) {
      const res = await POST(collectRequest(body));
      expect(res.status).toBe(403);
      await expect(res.json()).resolves.toMatchObject({
        error: { code: "unknown_site" },
      });
    }
  });
});
