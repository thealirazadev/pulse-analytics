import { beforeEach, describe, expect, it } from "vitest";
import {
  allowRequest,
  resetRateLimits,
  trackedClientCount,
} from "@/lib/ingest/rateLimit";

/** Fire `n` requests at one instant; return how many were allowed. */
function burst(site: string, ip: string, n: number, t: number): number {
  let allowed = 0;
  for (let i = 0; i < n; i++) {
    if (allowRequest(site, ip, t)) allowed++;
  }
  return allowed;
}

/** One request from each of `count` distinct IPs; return how many passed. */
function spread(
  site: string,
  count: number,
  t: number,
  prefix = "10.0",
): number {
  let allowed = 0;
  for (let i = 0; i < count; i++) {
    const ip = `${prefix}.${Math.floor(i / 250)}.${(i % 250) + 1}`;
    if (allowRequest(site, ip, t)) allowed++;
  }
  return allowed;
}

describe("allowRequest per-client bucket", () => {
  beforeEach(resetRateLimits);

  it("allows a client a burst of 20 then blocks it", () => {
    const t = 1_000_000;
    expect(burst("pk_aaaaaaaa", "198.51.100.1", 30, t)).toBe(20);
    expect(allowRequest("pk_aaaaaaaa", "198.51.100.1", t)).toBe(false);
  });

  it("refills a client at 2 per second", () => {
    const t = 2_000_000;
    burst("pk_bbbbbbbb", "198.51.100.2", 20, t);
    expect(allowRequest("pk_bbbbbbbb", "198.51.100.2", t)).toBe(false);
    expect(burst("pk_bbbbbbbb", "198.51.100.2", 5, t + 1000)).toBe(2);
  });

  it("does not let one flooding client block other visitors of the site", () => {
    const t = 3_000_000;
    // The flooder exhausts its own bucket...
    expect(burst("pk_cccccccc", "203.0.113.66", 500, t)).toBe(20);
    // ...but its rejected requests did not drain the site budget, so the
    // remaining 30 tokens of the site burst serve other visitors.
    expect(spread("pk_cccccccc", 30, t)).toBe(30);
  });

  it("keeps a flooder from starving the site under sustained load", () => {
    let t = 4_000_000;
    let realAllowed = 0;
    let realSent = 0;
    for (let second = 0; second < 30; second++) {
      t += 1000;
      // The flooder sends 200 requests every second.
      burst("pk_dddddddd", "203.0.113.66", 200, t);
      // Five real visitors send one pageview each per second.
      realAllowed += spread("pk_dddddddd", 5, t, `10.${second}`);
      realSent += 5;
    }
    expect(realAllowed).toBe(realSent);
  });

  it("keeps separate client buckets per site", () => {
    const t = 5_000_000;
    burst("pk_eeeeeeee", "198.51.100.5", 20, t);
    expect(allowRequest("pk_eeeeeeee", "198.51.100.5", t)).toBe(false);
    expect(allowRequest("pk_ffffffff", "198.51.100.5", t)).toBe(true);
  });

  it("skips the client level when no IP is known", () => {
    const t = 6_000_000;
    expect(burst("pk_gggggggg", "", 60, t)).toBe(50);
    expect(trackedClientCount()).toBe(0);
  });
});

describe("allowRequest per-site ceiling", () => {
  beforeEach(resetRateLimits);

  it("allows a site a burst of 50 across clients then blocks", () => {
    const t = 7_000_000;
    expect(spread("pk_hhhhhhhh", 60, t)).toBe(50);
    expect(allowRequest("pk_hhhhhhhh", "192.0.2.200", t)).toBe(false);
  });

  it("refills a site at 10 per second and recovers over time", () => {
    const t = 8_000_000;
    spread("pk_iiiiiiii", 50, t);
    expect(allowRequest("pk_iiiiiiii", "192.0.2.201", t)).toBe(false);
    expect(spread("pk_iiiiiiii", 15, t + 1000, "10.9")).toBe(10);
  });

  it("does not charge a client token when the site is full", () => {
    const t = 9_000_000;
    spread("pk_jjjjjjjj", 50, t);
    // Site exhausted: this client is refused but keeps all 20 of its tokens.
    expect(burst("pk_jjjjjjjj", "198.51.100.9", 5, t)).toBe(0);
    expect(burst("pk_jjjjjjjj", "198.51.100.9", 30, t + 5000)).toBe(20);
  });

  it("keeps separate site buckets", () => {
    const t = 10_000_000;
    spread("pk_kkkkkkkk", 50, t);
    expect(allowRequest("pk_kkkkkkkk", "192.0.2.202", t)).toBe(false);
    expect(allowRequest("pk_llllllll", "192.0.2.202", t)).toBe(true);
  });
});

describe("allowRequest client bucket memory", () => {
  beforeEach(resetRateLimits);

  it("forgets client buckets once they have idled back to full", () => {
    const t = 11_000_000;
    spread("pk_mmmmmmmm", 40, t);
    expect(trackedClientCount()).toBe(40);
    // Well past the 10 s full-refill time, each call sweeps a few idle buckets.
    for (let i = 0; i < 20; i++) {
      allowRequest("pk_mmmmmmmm", "192.0.2.250", t + 60_000);
    }
    expect(trackedClientCount()).toBe(1);
  });

  it("keeps buckets that are still refilling", () => {
    const t = 12_000_000;
    burst("pk_nnnnnnnn", "198.51.100.12", 20, t);
    for (let i = 0; i < 20; i++) {
      allowRequest("pk_nnnnnnnn", `192.0.2.${i + 1}`, t + 1000);
    }
    // The drained bucket must survive the sweep or the flooder would get a
    // fresh burst just by waiting a moment.
    expect(burst("pk_nnnnnnnn", "198.51.100.12", 10, t + 1000)).toBe(2);
  });
});
