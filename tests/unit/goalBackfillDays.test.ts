import { describe, expect, it } from "vitest";
import { backfillDays } from "@/lib/goals/backfill";

describe("backfillDays", () => {
  it("covers the fully retained days through today, oldest first", () => {
    // Retention reaches back to 2026-05-12T12:30Z, so the 12th is partial.
    expect(backfillDays(new Date("2026-05-15T12:30:00Z"))).toEqual([
      "2026-05-13",
      "2026-05-14",
      "2026-05-15",
    ]);
  });

  it("includes the oldest day when retention starts exactly at its midnight", () => {
    expect(backfillDays(new Date("2026-05-15T00:00:00Z"))).toEqual([
      "2026-05-12",
      "2026-05-13",
      "2026-05-14",
      "2026-05-15",
    ]);
  });

  it("drops a day once the cutoff has moved one millisecond into it", () => {
    expect(backfillDays(new Date("2026-05-15T00:00:00.001Z"))).toEqual([
      "2026-05-13",
      "2026-05-14",
      "2026-05-15",
    ]);
  });

  it("crosses month and year boundaries in UTC", () => {
    expect(backfillDays(new Date("2027-01-01T08:00:00Z"))).toEqual([
      "2026-12-30",
      "2026-12-31",
      "2027-01-01",
    ]);
  });
});
