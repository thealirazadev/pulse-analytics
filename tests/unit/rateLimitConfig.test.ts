import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { allowRequest, resetRateLimits } from "@/lib/ingest/rateLimit";
import {
  getIngestRateLimit,
  resetIngestRateLimitConfig,
  resolveIngestRateLimit,
} from "@/lib/ingest/rateLimitConfig";

describe("resolveIngestRateLimit", () => {
  it("defaults to 10 per second with a burst of 50", () => {
    expect(resolveIngestRateLimit({})).toEqual({
      refillPerSecond: 10,
      burst: 50,
    });
  });

  it("treats blank values as unset", () => {
    expect(
      resolveIngestRateLimit({
        INGEST_RATE_LIMIT_PER_SECOND: "  ",
        INGEST_RATE_LIMIT_BURST: "",
      }),
    ).toEqual({ refillPerSecond: 10, burst: 50 });
  });

  it("scales the default burst with a raised rate", () => {
    expect(
      resolveIngestRateLimit({ INGEST_RATE_LIMIT_PER_SECOND: "200" }),
    ).toEqual({ refillPerSecond: 200, burst: 1000 });
  });

  it("uses an explicit burst as given", () => {
    expect(
      resolveIngestRateLimit({
        INGEST_RATE_LIMIT_PER_SECOND: " 50 ",
        INGEST_RATE_LIMIT_BURST: "20",
      }),
    ).toEqual({ refillPerSecond: 50, burst: 20 });
  });

  it.each(["0", "-5", "1.5", "1e3", "ten", "0x10", "100001"])(
    "rejects INGEST_RATE_LIMIT_PER_SECOND=%s",
    (raw) => {
      expect(() =>
        resolveIngestRateLimit({ INGEST_RATE_LIMIT_PER_SECOND: raw }),
      ).toThrow(/INGEST_RATE_LIMIT_PER_SECOND must be a whole number/);
    },
  );

  it.each(["0", "2.5", "lots", "1000001"])(
    "rejects INGEST_RATE_LIMIT_BURST=%s",
    (raw) => {
      expect(() =>
        resolveIngestRateLimit({ INGEST_RATE_LIMIT_BURST: raw }),
      ).toThrow(/INGEST_RATE_LIMIT_BURST must be a whole number/);
    },
  );
});

describe("allowRequest with a configured limit", () => {
  // One request to a site's bucket at time t. Kept in one place so the call
  // shape only has to change here if the limiter grows more keys.
  const hit = (siteKey: string, t: number) => allowRequest(siteKey, t);

  const saved = {
    rate: process.env.INGEST_RATE_LIMIT_PER_SECOND,
    burst: process.env.INGEST_RATE_LIMIT_BURST,
  };

  function restore(name: string, value: string | undefined) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }

  beforeEach(() => {
    resetIngestRateLimitConfig();
    resetRateLimits();
  });

  afterEach(() => {
    restore("INGEST_RATE_LIMIT_PER_SECOND", saved.rate);
    restore("INGEST_RATE_LIMIT_BURST", saved.burst);
    resetIngestRateLimitConfig();
    resetRateLimits();
  });

  it("lets a busy site burst past the old fixed ceiling", () => {
    process.env.INGEST_RATE_LIMIT_PER_SECOND = "100";
    delete process.env.INGEST_RATE_LIMIT_BURST;

    const t = 5_000_000;
    let allowed = 0;
    for (let i = 0; i < 600; i++) {
      if (hit("pk_busysite", t)) allowed++;
    }
    expect(allowed).toBe(500);
  });

  it("refills at the configured rate", () => {
    process.env.INGEST_RATE_LIMIT_PER_SECOND = "40";
    process.env.INGEST_RATE_LIMIT_BURST = "40";

    const t = 6_000_000;
    for (let i = 0; i < 40; i++) hit("pk_refill01", t);
    expect(hit("pk_refill01", t)).toBe(false);

    let allowed = 0;
    for (let i = 0; i < 60; i++) {
      if (hit("pk_refill01", t + 500)) allowed++;
    }
    expect(allowed).toBe(20);
  });

  it("reads the environment once and caches it", () => {
    process.env.INGEST_RATE_LIMIT_PER_SECOND = "30";
    expect(getIngestRateLimit().refillPerSecond).toBe(30);
    process.env.INGEST_RATE_LIMIT_PER_SECOND = "60";
    expect(getIngestRateLimit().refillPerSecond).toBe(30);
  });
});
