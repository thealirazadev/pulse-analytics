import { describe, expect, it } from "vitest";
import { normalizeIp, resolveClientIp } from "@/lib/net/clientIp";

function headers(init: Record<string, string>): Headers {
  return new Headers(init);
}

describe("resolveClientIp", () => {
  it("takes the entry appended by a single trusted proxy, not the spoofable left end", () => {
    // nginx $proxy_add_x_forwarded_for: client-sent value, then the real peer.
    const h = headers({ "x-forwarded-for": "6.6.6.6, 203.0.113.7" });
    expect(resolveClientIp(h, 1)).toBe("203.0.113.7");
  });

  it("walks further left for each additional trusted hop", () => {
    // spoofed, client, edge proxy (the app's own proxy appends the edge's IP)
    const h = headers({
      "x-forwarded-for": "6.6.6.6, 203.0.113.7, 10.0.0.5",
    });
    expect(resolveClientIp(h, 2)).toBe("203.0.113.7");
  });

  it("uses the leftmost entry when the chain is shorter than the hop count", () => {
    const h = headers({ "x-forwarded-for": "203.0.113.7" });
    expect(resolveClientIp(h, 3)).toBe("203.0.113.7");
  });

  it("ignores empty list entries", () => {
    const h = headers({ "x-forwarded-for": " , 203.0.113.7 ,, " });
    expect(resolveClientIp(h, 1)).toBe("203.0.113.7");
  });

  it("treats a hop count below one as one", () => {
    const h = headers({ "x-forwarded-for": "6.6.6.6, 203.0.113.7" });
    expect(resolveClientIp(h, 0)).toBe("203.0.113.7");
  });

  it("returns empty when the trusted entry is not an IP", () => {
    const h = headers({ "x-forwarded-for": "203.0.113.7, unknown" });
    expect(resolveClientIp(h, 1)).toBe("");
  });

  it("falls back to X-Real-IP only when X-Forwarded-For is absent", () => {
    expect(resolveClientIp(headers({ "x-real-ip": "198.51.100.4" }), 1)).toBe(
      "198.51.100.4",
    );
    expect(
      resolveClientIp(
        headers({
          "x-forwarded-for": "203.0.113.7",
          "x-real-ip": "198.51.100.4",
        }),
        1,
      ),
    ).toBe("203.0.113.7");
  });

  it("returns empty when no header is present", () => {
    expect(resolveClientIp(headers({}), 1)).toBe("");
  });
});

describe("normalizeIp", () => {
  it.each([
    ["203.0.113.7", "203.0.113.7"],
    ["203.0.113.7:51234", "203.0.113.7"],
    ["2001:DB8::1", "2001:db8::1"],
    ["[2001:db8::1]", "2001:db8::1"],
    ["[2001:db8::1]:443", "2001:db8::1"],
    ["::ffff:203.0.113.7", "::ffff:203.0.113.7"],
  ])("accepts %s", (input, expected) => {
    expect(normalizeIp(input)).toBe(expected);
  });

  it.each(["", "unknown", "_hidden", "999.1.1.1", "example.com", "1.2.3.4:abc"])(
    "rejects %s",
    (input) => {
      expect(normalizeIp(input)).toBeNull();
    },
  );
});
