import { NextResponse, type NextRequest } from "next/server";
import { SESSION_COOKIE } from "@/lib/auth/constants";
import { readRequestSession, revokeSession } from "@/lib/auth/session";
import { rejectCrossOrigin } from "@/lib/auth/sameOrigin";
import { isProductionUrl } from "@/lib/env";
import { apiError } from "@/lib/errors";
import { logger } from "@/lib/logger";

export const dynamic = "force-dynamic";

export async function POST(req: NextRequest): Promise<NextResponse> {
  const crossOrigin = rejectCrossOrigin(req);
  if (crossOrigin) return crossOrigin;
  const session = await readRequestSession(req);
  if (!session) {
    return apiError("unauthorized");
  }

  let res: NextResponse;
  try {
    await revokeSession(session);
    res = new NextResponse(null, { status: 204 });
  } catch (err) {
    // The cookie is still cleared below, but the session id could not be
    // recorded, so a copy of the cookie would stay valid: report the failure.
    logger.error("logout_revoke_error", {
      message: err instanceof Error ? err.message : "unknown",
    });
    res = apiError("internal");
  }
  res.cookies.set(SESSION_COOKIE, "", {
    httpOnly: true,
    sameSite: "lax",
    path: "/",
    secure: isProductionUrl(),
    maxAge: 0,
  });
  return res;
}
