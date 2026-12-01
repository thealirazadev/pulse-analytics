import { beforeEach, describe, expect, it } from "vitest";
import {
  allowLogin,
  MAX_TRACKED_SOURCES,
  resetLoginLimits,
  trackedSourceCount,
} from "@/lib/auth/loginLimit";

describe("allowLogin", () => {
  beforeEach(resetLoginLimits);

  it("allows 5 attempts per minute then blocks the sixth", () => {
    const t = 1_000_000;
    const results = Array.from({ length: 6 }, () => allowLogin("1.2.3.4", t));
    expect(results).toEqual([true, true, true, true, true, false]);
  });

  it("recovers after the window passes", () => {
    const t = 2_000_000;
    for (let i = 0; i < 5; i++) allowLogin("5.6.7.8", t);
    expect(allowLogin("5.6.7.8", t)).toBe(false);
    expect(allowLogin("5.6.7.8", t + 61_000)).toBe(true);
  });

  it("tracks sources independently", () => {
    const t = 3_000_000;
    for (let i = 0; i < 5; i++) allowLogin("a", t);
    expect(allowLogin("a", t)).toBe(false);
    expect(allowLogin("b", t)).toBe(true);
  });

  it("never tracks more than the source cap", () => {
    const t = 4_000_000;
    for (let i = 0; i < MAX_TRACKED_SOURCES + 500; i++) {
      allowLogin(`source-${i}`, t);
    }
    expect(trackedSourceCount()).toBe(MAX_TRACKED_SOURCES);
  });

  it("drops sources whose attempts have aged out before evicting live ones", () => {
    const t = 5_000_000;
    for (let i = 0; i < 5; i++) allowLogin("attacker", t);
    for (let i = 0; i < MAX_TRACKED_SOURCES - 1; i++) {
      allowLogin(`stale-${i}`, t - 120_000);
    }
    // One more source pushes the map over the cap; the stale ones go first.
    allowLogin("newcomer", t);
    expect(trackedSourceCount()).toBe(2);
    expect(allowLogin("attacker", t)).toBe(false);
  });

  it("evicts the least recently seen source when every source is live", () => {
    const t = 6_000_000;
    for (let i = 0; i < 5; i++) allowLogin("blocked", t);
    for (let i = 0; i < MAX_TRACKED_SOURCES - 1; i++) {
      allowLogin(`live-${i}`, t);
    }
    // "blocked" is refreshed, so live-0 becomes the oldest entry.
    expect(allowLogin("blocked", t)).toBe(false);
    allowLogin("one-more", t);
    expect(trackedSourceCount()).toBe(MAX_TRACKED_SOURCES);
    expect(allowLogin("blocked", t)).toBe(false);
  });
});
