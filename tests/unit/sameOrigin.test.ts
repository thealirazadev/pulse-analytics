import { describe, expect, it } from "vitest";
import { isSameOriginRequest } from "@/lib/auth/sameOrigin";

const APP_URL = "https://stats.example.com";

function headers(h: Record<string, string>): Headers {
  return new Headers(h);
}

describe("isSameOriginRequest", () => {
  it("allows an Origin equal to APP_URL's origin", () => {
    expect(
      isSameOriginRequest(headers({ origin: "https://stats.example.com" }), APP_URL),
    ).toBe(true);
  });

  it("ignores a path or trailing slash on APP_URL", () => {
    expect(
      isSameOriginRequest(
        headers({ origin: "https://stats.example.com" }),
        "https://stats.example.com/",
      ),
    ).toBe(true);
  });

  it("allows an Origin whose host is the request's own Host", () => {
    expect(
      isSameOriginRequest(
        headers({ origin: "http://localhost:3000", host: "localhost:3000" }),
        APP_URL,
      ),
    ).toBe(true);
  });

  it("rejects another site", () => {
    expect(
      isSameOriginRequest(
        headers({ origin: "https://evil.example", host: "stats.example.com" }),
        APP_URL,
      ),
    ).toBe(false);
  });

  it("rejects a sibling subdomain, which SameSite=Lax does not stop", () => {
    expect(
      isSameOriginRequest(
        headers({ origin: "https://blog.example.com", host: "stats.example.com" }),
        APP_URL,
      ),
    ).toBe(false);
  });

  it("rejects the same host on another port", () => {
    expect(
      isSameOriginRequest(
        headers({ origin: "https://stats.example.com:8443", host: "stats.example.com" }),
        APP_URL,
      ),
    ).toBe(false);
  });

  it("rejects an opaque or unparsable Origin", () => {
    expect(isSameOriginRequest(headers({ origin: "null" }), APP_URL)).toBe(false);
    expect(isSameOriginRequest(headers({ origin: "not a url" }), APP_URL)).toBe(false);
  });

  it("falls back to Sec-Fetch-Site when Origin is absent", () => {
    expect(isSameOriginRequest(headers({ "sec-fetch-site": "same-origin" }), APP_URL)).toBe(true);
    expect(isSameOriginRequest(headers({ "sec-fetch-site": "none" }), APP_URL)).toBe(true);
    expect(isSameOriginRequest(headers({ "sec-fetch-site": "same-site" }), APP_URL)).toBe(false);
    expect(isSameOriginRequest(headers({ "sec-fetch-site": "cross-site" }), APP_URL)).toBe(false);
  });

  it("allows a request with neither header (curl, scripts: not a browser)", () => {
    expect(isSameOriginRequest(headers({}), APP_URL)).toBe(true);
  });
});
