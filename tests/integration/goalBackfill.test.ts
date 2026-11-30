import { NextRequest } from "next/server";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { POST as createGoal } from "@/app/api/goals/route";
import { SESSION_COOKIE } from "@/lib/auth/constants";
import { createSession } from "@/lib/auth/session";
import { getDb, getSql } from "@/lib/db/client";
import { customEventRaw, eventRaw, goal, site } from "@/lib/db/schema";
import { backfillDays } from "@/lib/goals/backfill";
import { runRollup } from "@/lib/rollup/job";
import { closeDb, ensureMigrated, truncateAll } from "../helpers/db";

// Lets one test make the backfill fail without touching the others.
const failBackfill = vi.hoisted(() => ({ on: false }));
vi.mock("@/lib/goals/backfill", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/goals/backfill")>();
  return {
    ...actual,
    backfillGoal: async (...args: Parameters<typeof actual.backfillGoal>) => {
      if (failBackfill.on) throw new Error("backfill failed");
      return actual.backfillGoal(...args);
    },
  };
});

const COOKIE = `${SESSION_COOKIE}=${createSession("admin@example.com")}`;
const SID = "pk_goal0002";
const DAY_MS = 86_400_000;

function create(body: Record<string, string>): Promise<Response> {
  return createGoal(
    new NextRequest("http://localhost:3000/api/goals", {
      method: "POST",
      headers: { cookie: COOKIE, "content-type": "application/json" },
      body: JSON.stringify({ site: SID, ...body }),
    }),
  );
}

async function seedSite(): Promise<number> {
  const rows = await getDb()
    .insert(site)
    .values({ publicId: SID, domain: "example.com", name: "Ex" })
    .returning({ id: site.id });
  return rows[0]!.id;
}

async function addPageview(siteId: number, ts: Date, path: string) {
  await getDb()
    .insert(eventRaw)
    .values({
      siteId,
      ts,
      path,
      device: "desktop",
      visitorHash: "b".repeat(32),
    });
}

async function addEvent(siteId: number, ts: Date, name: string) {
  await getDb().insert(customEventRaw).values({ siteId, ts, name });
}

/** day -> completions for one goal, as stored in rollup_goal_daily. */
async function storedCompletions(
  goalId: number,
): Promise<Record<string, number>> {
  const rows = await getSql()`
    SELECT to_char(day, 'YYYY-MM-DD') AS day, completions
    FROM rollup_goal_daily WHERE goal_id = ${goalId} ORDER BY day
  `;
  return Object.fromEntries(
    rows.map((r) => [String(r.day), Number(r.completions)]),
  );
}

const dayStart = (day: string) => new Date(`${day}T00:00:00Z`);

describe("goal backfill on create", () => {
  beforeAll(ensureMigrated);
  beforeEach(async () => {
    failBackfill.on = false;
    await truncateAll();
  });
  afterAll(closeDb);

  it("counts completions for every fully retained day as soon as the goal exists", async () => {
    const siteId = await seedSite();
    const days = backfillDays(new Date());
    // Two matching pageviews on each fully retained day (the first second of
    // the day is always in the past, today included) plus noise.
    for (const day of days) {
      await addPageview(siteId, dayStart(day), "/thank-you");
      await addPageview(siteId, dayStart(day), "/thank-you");
      await addPageview(siteId, dayStart(day), "/pricing");
    }
    // The day straddling the retention cutoff may already be partly pruned, so
    // a partial count must not be stored for it.
    const partialDay = new Date(dayStart(days[0]!).getTime() - 60_000);
    await addPageview(siteId, partialDay, "/thank-you");

    const res = await create({
      kind: "path",
      name: "Thanks",
      match: "/thank-you",
    });
    expect(res.status).toBe(201);
    const { id } = await res.json();

    expect(await storedCompletions(id)).toEqual(
      Object.fromEntries(days.map((d) => [d, 2])),
    );
  });

  it("backfills event goals from custom events", async () => {
    const siteId = await seedSite();
    const days = backfillDays(new Date());
    const yesterday = days[days.length - 2]!;
    await addEvent(siteId, dayStart(yesterday), "signup");
    await addEvent(siteId, dayStart(yesterday), "signup");
    await addEvent(siteId, dayStart(yesterday), "purchase");

    const res = await create({
      kind: "event",
      name: "Signups",
      match: "signup",
    });
    const { id } = await res.json();
    expect(await storedCompletions(id)).toEqual({ [yesterday]: 2 });
  });

  it("leaves other goals' rollups alone", async () => {
    const siteId = await seedSite();
    const days = backfillDays(new Date());
    const yesterday = days[days.length - 2]!;
    const [other] = await getDb()
      .insert(goal)
      .values({ siteId, kind: "path", name: "Old", matchValue: "/old" })
      .returning({ id: goal.id });
    // A stale value the job would correct; the backfill must not touch it.
    await getSql()`
      INSERT INTO rollup_goal_daily (goal_id, site_id, day, completions)
      VALUES (${other!.id}, ${siteId}, ${yesterday}::date, 99)
    `;
    await addPageview(siteId, dayStart(yesterday), "/old");

    await create({ kind: "path", name: "New", match: "/new" });
    expect(await storedCompletions(other!.id)).toEqual({ [yesterday]: 99 });
  });

  it("agrees with the rollup job when it later covers the same day", async () => {
    const siteId = await seedSite();
    const now = new Date();
    const today = backfillDays(now).at(-1)!;
    await addPageview(siteId, dayStart(today), "/thank-you");

    const res = await create({
      kind: "path",
      name: "Thanks",
      match: "/thank-you",
    });
    const { id } = await res.json();
    const before = await storedCompletions(id);
    const run = await runRollup(now);
    expect("locked" in run).toBe(false);
    expect(await storedCompletions(id)).toEqual(before);
    expect(before).toEqual({ [today]: 1 });
  });

  it("creates nothing when the backfill fails", async () => {
    const siteId = await seedSite();
    await addPageview(siteId, new Date(Date.now() - DAY_MS), "/thank-you");
    failBackfill.on = true;

    const res = await create({
      kind: "path",
      name: "Thanks",
      match: "/thank-you",
    });
    expect(res.status).toBe(500);
    expect(await getDb().select().from(goal)).toHaveLength(0);
  });

  it("still maps a duplicate goal to 409", async () => {
    await seedSite();
    const body = { kind: "path", name: "Thanks", match: "/thank-you" };
    expect((await create(body)).status).toBe(201);
    const dup = await create(body);
    expect(dup.status).toBe(409);
    expect(await dup.json()).toMatchObject({ error: { code: "conflict" } });
  });
});
