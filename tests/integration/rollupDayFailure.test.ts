import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getDb, getSql } from "@/lib/db/client";
import { eventRaw, site } from "@/lib/db/schema";
import { runRollup, type RollupSummary } from "@/lib/rollup/job";
import { closeDb, ensureMigrated, truncateAll } from "../helpers/db";

// Fail the daily recompute for chosen days, leaving everything else real.
const failing = vi.hoisted(() => ({ days: new Set<string>() }));

vi.mock("@/lib/rollup/sql", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/rollup/sql")>();
  return {
    ...actual,
    recomputeDay: async (...args: Parameters<typeof actual.recomputeDay>) => {
      if (failing.days.has(args[1])) {
        throw new Error(`injected failure for ${args[1]}`);
      }
      return actual.recomputeDay(...args);
    },
  };
});

const NOW = new Date("2026-05-15T12:30:00Z");

async function seedSite(): Promise<number> {
  const rows = await getDb()
    .insert(site)
    .values({ publicId: "pk_test0001", domain: "example.com", name: "Ex" })
    .returning({ id: site.id });
  return rows[0]!.id;
}

async function insertRaw(siteId: number, iso: string, hash: string) {
  await getDb()
    .insert(eventRaw)
    .values({
      siteId,
      ts: new Date(iso),
      path: "/",
      device: "desktop",
      visitorHash: hash,
    });
}

async function setWatermark(iso: string): Promise<void> {
  await getSql()`
    INSERT INTO rollup_watermark (id, finalized_through)
    VALUES (1, ${new Date(iso).toISOString()}::timestamptz)
    ON CONFLICT (id) DO UPDATE SET finalized_through = EXCLUDED.finalized_through`;
}

async function dailyPageviews(day: string): Promise<number | null> {
  const rows = await getSql()`
    SELECT pageviews FROM rollup_daily WHERE day = ${day}::date`;
  return rows.length === 0 ? null : Number(rows[0]!.pageviews);
}

function summary(r: RollupSummary | { locked: true }): RollupSummary {
  if ("locked" in r) throw new Error("unexpected lock");
  return r;
}

describe("rollup job with a failing day recompute", () => {
  beforeAll(ensureMigrated);
  beforeEach(async () => {
    failing.days.clear();
    await truncateAll();
  });
  afterAll(closeDb);

  it("keeps the watermark on the failed day so the next run repairs it", async () => {
    const s = await seedSite();
    await setWatermark("2026-05-14T20:00:00Z");
    await insertRaw(s, "2026-05-14T21:00:00Z", "a".repeat(32));
    await insertRaw(s, "2026-05-14T23:00:00Z", "b".repeat(32));
    await insertRaw(s, "2026-05-15T09:00:00Z", "c".repeat(32));

    failing.days.add("2026-05-14");
    const first = summary(await runRollup(NOW));
    expect(first.daysFailed).toBe(1);
    expect(first.daysRecomputed).toBe(1);
    // Not advanced past the failed day; the run started at 20:00 on that day.
    expect(first.finalizedThrough).toBe("2026-05-14T20:00:00.000Z");
    expect(await dailyPageviews("2026-05-14")).toBeNull();

    failing.days.clear();
    const second = summary(await runRollup(NOW));
    expect(second.daysFailed).toBe(0);
    expect(second.daysRecomputed).toBe(2);
    expect(second.finalizedThrough).toBe("2026-05-15T12:00:00.000Z");
    expect(await dailyPageviews("2026-05-14")).toBe(2);
    expect(await dailyPageviews("2026-05-15")).toBe(1);
  });

  it("does not prune raw rows of a day whose recompute failed", async () => {
    const s = await seedSite();
    // Far enough behind that the failed day is past the 72h retention cutoff.
    await setWatermark("2026-05-11T22:00:00Z");
    await insertRaw(s, "2026-05-11T23:00:00Z", "a".repeat(32));
    await insertRaw(s, "2026-05-12T01:00:00Z", "b".repeat(32));

    failing.days.add("2026-05-11");
    const first = summary(await runRollup(NOW));
    expect(first.daysFailed).toBe(1);
    expect(first.finalizedThrough).toBe("2026-05-11T22:00:00.000Z");
    expect(first.rawPruned).toBe(0);
    expect(await getDb().select().from(eventRaw)).toHaveLength(2);

    failing.days.clear();
    summary(await runRollup(NOW));
    expect(await dailyPageviews("2026-05-11")).toBe(1);
    expect(await dailyPageviews("2026-05-12")).toBe(1);
  });

  it("never moves the watermark backwards when a run starts mid-day", async () => {
    const s = await seedSite();
    await setWatermark("2026-05-15T10:00:00Z");
    await insertRaw(s, "2026-05-15T10:30:00Z", "a".repeat(32));

    failing.days.add("2026-05-15");
    const res = summary(await runRollup(NOW));
    expect(res.daysFailed).toBe(1);
    expect(res.finalizedThrough).toBe("2026-05-15T10:00:00.000Z");
  });
});
