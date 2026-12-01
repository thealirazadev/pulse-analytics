import { isIP } from "node:net";

/**
 * Resolve the client IP from proxy headers without trusting what the client
 * itself sent.
 *
 * A reverse proxy such as nginx (`$proxy_add_x_forwarded_for`) or Caddy
 * *appends* the address it saw to `X-Forwarded-For`, so the left of the list is
 * whatever the caller chose to send and only the right-hand entries were
 * written by infrastructure we trust. With `trustedHops` proxies in front of
 * the app, the client is the entry `trustedHops` positions from the right.
 * Reading the leftmost entry instead lets any caller pick their own IP, which
 * defeats the login attempt limiter and lets one client mint unlimited
 * "unique visitors".
 *
 * `X-Real-IP` is only consulted when `X-Forwarded-For` is absent. Next.js fills
 * `X-Forwarded-For` from the socket when no proxy set it, so in practice the
 * fallback only matters for unusual front ends.
 *
 * Returns a bare IPv4/IPv6 address, or "" when no usable address is present.
 * The value is only ever held in memory; callers must never store or log it.
 */
export function resolveClientIp(headers: Headers, trustedHops: number): string {
  const forwarded = headers.get("x-forwarded-for");
  if (forwarded !== null) {
    const entries = forwarded
      .split(",")
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0);
    if (entries.length > 0) {
      // Fewer entries than trusted hops means the request skipped part of the
      // chain; the leftmost entry is then the best (and only) information.
      const index = Math.max(0, entries.length - Math.max(1, trustedHops));
      return normalizeIp(entries[index]!) ?? "";
    }
  }

  const realIp = headers.get("x-real-ip");
  if (realIp !== null) return normalizeIp(realIp.trim()) ?? "";
  return "";
}

/**
 * Reduce a forwarded-for token to a bare address: strips IPv6 brackets and an
 * optional port (`[2001:db8::1]:443`, `203.0.113.7:51234`), lowercases IPv6,
 * and rejects anything that is not an IP literal (`unknown`, obfuscated
 * identifiers from RFC 7239, garbage).
 */
export function normalizeIp(token: string): string | null {
  let value = token;

  const bracketed = /^\[([^\]]+)\](?::\d{1,5})?$/.exec(value);
  if (bracketed) {
    value = bracketed[1]!;
  } else if (/^[\d.]+:\d{1,5}$/.test(value)) {
    // IPv4 with a port; a bare IPv6 address has several colons and no port.
    value = value.slice(0, value.lastIndexOf(":"));
  }

  const family = isIP(value);
  if (family === 4) return value;
  if (family === 6) return value.toLowerCase();
  return null;
}
