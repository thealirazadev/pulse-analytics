import { eq } from "drizzle-orm";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { getDb } from "@/lib/db/client";
import { dailySalt } from "@/lib/db/schema";
import {
  destroyExpiredSalts,
  getTodaySalt,
  loadOrCreateSalt,
} from "@/lib/privacy/salt";
import { closeDb, ensureMigrated, truncateAll } from "../helpers/db";

// Both suites share the pool; close it once, after every test in the file.
afterAll(closeDb);

describe("daily salt lifecycle", () => {
  beforeAll(ensureMigrated);
  beforeEach(truncateAll);

  it("creates one row and is race-safe under concurrent calls", async () => {
    const day = "2026-03-01";
    // Bypass the in-memory copy so the database get-or-create itself races.
    const [a, b] = await Promise.all([
      loadOrCreateSalt(day),
      loadOrCreateSalt(day),
    ]);
    expect(a).toBe(b);

    const rows = await getDb()
      .select()
      .from(dailySalt)
      .where(eq(dailySalt.day, day));
    expect(rows).toHaveLength(1);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
  });

  it("returns the same salt on repeat calls for a day", async () => {
    const first = await getTodaySalt("2026-03-02");
    const second = await getTodaySalt("2026-03-02");
    expect(second).toBe(first);
  });

  it("destroys every salt before today, leaving only today", async () => {
    await getTodaySalt("2026-03-01");
    await getTodaySalt("2026-03-02");
    await getTodaySalt("2026-03-03");

    const destroyed = await destroyExpiredSalts("2026-03-03");
    expect(destroyed).toBe(2);

    const remaining = await getDb().select().from(dailySalt);
    expect(remaining).toHaveLength(1);
    expect(remaining[0]!.day).toBe("2026-03-03");
  });
});

describe("daily salt in-memory copy", () => {
  beforeAll(ensureMigrated);
  beforeEach(truncateAll);
  afterEach(() => vi.restoreAllMocks());

  function spyOnQueries() {
    const db = getDb();
    return {
      insert: vi.spyOn(db, "insert"),
      select: vi.spyOn(db, "select"),
    };
  }

  it("serves repeat lookups for the same day without touching the database", async () => {
    const first = await getTodaySalt("2026-04-01");
    const spies = spyOnQueries();
    for (let i = 0; i < 5; i++) {
      expect(await getTodaySalt("2026-04-01")).toBe(first);
    }
    expect(spies.insert).not.toHaveBeenCalled();
    expect(spies.select).not.toHaveBeenCalled();
  });

  it("shares one database lookup between concurrent first calls", async () => {
    const spies = spyOnQueries();
    const salts = await Promise.all(
      Array.from({ length: 10 }, () => getTodaySalt("2026-04-02")),
    );
    expect(new Set(salts).size).toBe(1);
    expect(spies.insert).toHaveBeenCalledTimes(1);
    expect(spies.select).toHaveBeenCalledTimes(1);
  });

  it("matches the committed row, so other processes derive the same hashes", async () => {
    const salt = await getTodaySalt("2026-04-03");
    const rows = await getDb()
      .select()
      .from(dailySalt)
      .where(eq(dailySalt.day, "2026-04-03"));
    expect(rows[0]!.salt).toBe(salt);
  });

  it("moves to the new day when the UTC day changes", async () => {
    const monday = await getTodaySalt("2026-04-06");
    const tuesday = await getTodaySalt("2026-04-07");
    expect(tuesday).not.toBe(monday);
    const spies = spyOnQueries();
    expect(await getTodaySalt("2026-04-07")).toBe(tuesday);
    expect(spies.select).not.toHaveBeenCalled();
  });

  it("forgets a past day's salt when expired salts are destroyed", async () => {
    const old = await getTodaySalt("2026-04-08");
    await destroyExpiredSalts("2026-04-09");
    const spies = spyOnQueries();
    // The destroyed salt is not served from memory; a lookup goes back to the
    // database (and, here, has to mint a fresh one).
    const again = await getTodaySalt("2026-04-08");
    expect(spies.select).toHaveBeenCalledTimes(1);
    expect(again).not.toBe(old);
  });
});
