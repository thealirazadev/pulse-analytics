import { hostMatchesDomain } from "./host";

/**
 * The write path is public but origin-checked: a beacon is only accepted when
 * the request's Origin (or, failing that, Referer) host matches the registered
 * site's domain, or its `www.` alias (see host.ts). Missing/unparsable headers
 * do not match.
 */
export function originMatchesDomain(
  origin: string | null,
  referer: string | null,
  siteDomain: string,
): boolean {
  for (const candidate of [origin, referer]) {
    if (!candidate) continue;
    try {
      const host = new URL(candidate).hostname;
      if (hostMatchesDomain(host, siteDomain)) return true;
    } catch {
      // ignore unparsable header, try the next
    }
  }
  return false;
}
