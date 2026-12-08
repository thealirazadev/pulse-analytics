import type { NextRequest, NextResponse } from "next/server";
import { getEnv } from "@/lib/env";
import { apiError, type ApiErrorBody } from "@/lib/errors";

/**
 * CSRF guard for the dashboard's cookie-authenticated write requests.
 *
 * The session cookie is `SameSite=Lax`, which a browser still sends on a POST
 * from a sibling subdomain (same site, different origin), so a page on
 * blog.example.com could drive the dashboard at stats.example.com. A write is
 * accepted only when the browser says it came from this app:
 *
 * - `Origin` present: it must equal `APP_URL`'s origin, or carry the same
 *   host (and port) as the request's own `Host` header. `null` never passes.
 * - no `Origin`: `Sec-Fetch-Site` must be `same-origin` or `none` when sent.
 * - neither header: not a browser (curl, scripts), which a forged cross-site
 *   request cannot be, so it is allowed.
 */
export function isSameOriginRequest(headers: Headers, appUrl: string): boolean {
  const origin = headers.get("origin");
  if (origin !== null) {
    let parsed: URL;
    try {
      parsed = new URL(origin);
    } catch {
      return false;
    }
    if (parsed.origin === "null") return false;
    try {
      if (parsed.origin === new URL(appUrl).origin) return true;
    } catch {
      // unparsable APP_URL: fall through to the Host comparison
    }
    const host = headers.get("host");
    return host !== null && parsed.host === host.toLowerCase();
  }

  const fetchSite = headers.get("sec-fetch-site");
  if (fetchSite !== null) {
    return fetchSite === "same-origin" || fetchSite === "none";
  }
  return true;
}

/** `403 origin_mismatch` for a cross-origin write, or null to carry on. */
export function rejectCrossOrigin(
  req: NextRequest,
): NextResponse<ApiErrorBody> | null {
  if (isSameOriginRequest(req.headers, getEnv().APP_URL)) return null;
  return apiError(
    "origin_mismatch",
    "Cross-origin requests to the dashboard API are not allowed.",
  );
}
