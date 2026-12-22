import { timingSafeEqual } from "node:crypto";
import { NextResponse, type NextRequest } from "next/server";
import { SESSION_COOKIE, SESSION_MAX_AGE_SECONDS } from "@/lib/auth/constants";
import { allowLogin } from "@/lib/auth/loginLimit";
import { verifyPassword } from "@/lib/auth/password";
import { createSession } from "@/lib/auth/session";
import { rejectCrossOrigin } from "@/lib/auth/sameOrigin";
import { getEnv, isProductionUrl } from "@/lib/env";
import { apiError } from "@/lib/errors";
import { LOGIN_BODY_LIMIT, readJsonCapped } from "@/lib/http/body";
import { logger } from "@/lib/logger";
import { resolveClientIp } from "@/lib/net/clientIp";

export const dynamic = "force-dynamic";

/** Limiter key: the client IP as seen by the trusted proxy, held in memory only. */
function sourceKey(req: NextRequest): string {
  return resolveClientIp(req.headers, getEnv().TRUSTED_PROXY_HOPS) || "unknown";
}

function safeStringEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

export async function POST(req: NextRequest): Promise<NextResponse> {
  const crossOrigin = rejectCrossOrigin(req);
  if (crossOrigin) return crossOrigin;
  if (!allowLogin(sourceKey(req))) {
    return apiError("rate_limited");
  }

  // Capped: this route is reachable without a session, and an uncapped read
  // would buffer any body (and hand scrypt any password) a caller sends.
  const parsed = await readJsonCapped(req, LOGIN_BODY_LIMIT);
  if (!parsed.ok) {
    return parsed.reason === "too_large"
      ? apiError("payload_too_large")
      : apiError("invalid_credentials");
  }

  const record = (parsed.value ?? {}) as Record<string, unknown>;
  const email = typeof record.email === "string" ? record.email : "";
  const password = typeof record.password === "string" ? record.password : "";

  const env = getEnv();
  // Evaluate both factors regardless so the response cannot reveal which field
  // was wrong (and to keep timing uniform).
  const emailOk = safeStringEqual(email, env.ADMIN_EMAIL);
  const passwordOk = verifyPassword(password, env.ADMIN_PASSWORD_HASH);
  if (!emailOk || !passwordOk) {
    logger.info("login_failed", {});
    return apiError("invalid_credentials");
  }

  const token = createSession(env.ADMIN_EMAIL);
  const res = new NextResponse(null, { status: 204 });
  res.cookies.set(SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: "lax",
    path: "/",
    secure: isProductionUrl(),
    maxAge: SESSION_MAX_AGE_SECONDS,
  });
  logger.info("login_succeeded", {});
  return res;
}
