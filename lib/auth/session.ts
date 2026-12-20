import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { cookies } from "next/headers";
import type { NextRequest } from "next/server";
import { getSql } from "@/lib/db/client";
import { getEnv } from "@/lib/env";
import { SESSION_COOKIE, SESSION_MAX_AGE_SECONDS } from "./constants";

/**
 * The session cookie is a self-contained, HMAC-signed token: base64url(payload)
 * "." hex(signature). The signature and the embedded expiry carry the session,
 * so there is no session store; tampered or expired tokens verify to null.
 *
 * The signing key is derived from SESSION_SECRET together with the current
 * ADMIN_EMAIL and ADMIN_PASSWORD_HASH, so changing the admin password (or
 * email) invalidates every session issued under the old credentials without
 * having to rotate SESSION_SECRET.
 *
 * Each token carries a random session id. Logout records that id in
 * `revoked_session`, and the request/server-component readers reject it, so a
 * cookie copied before logout stops working at logout rather than at expiry.
 */

export interface SessionPayload {
  sub: string;
  sid: string;
  exp: number; // epoch milliseconds
}

function signingKey(): Buffer {
  const env = getEnv();
  return createHmac("sha256", env.SESSION_SECRET)
    .update(`pulse_session\0${env.ADMIN_EMAIL}\0${env.ADMIN_PASSWORD_HASH}`)
    .digest();
}

function sign(body: string): string {
  return createHmac("sha256", signingKey()).update(body).digest("hex");
}

function safeHexEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  try {
    return timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"));
  } catch {
    return false;
  }
}

export function createSession(sub: string, now: number = Date.now()): string {
  const payload: SessionPayload = {
    sub,
    sid: randomBytes(16).toString("base64url"),
    exp: now + SESSION_MAX_AGE_SECONDS * 1000,
  };
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${body}.${sign(body)}`;
}

export function verifySession(
  token: string | undefined | null,
  now: number = Date.now(),
): SessionPayload | null {
  if (!token) return null;
  const dot = token.indexOf(".");
  if (dot === -1) return null;
  const body = token.slice(0, dot);
  const signature = token.slice(dot + 1);
  if (!body || !signature) return null;
  if (!safeHexEqual(signature, sign(body))) return null;

  let payload: SessionPayload;
  try {
    payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (
    !payload ||
    typeof payload.sub !== "string" ||
    typeof payload.sid !== "string" ||
    payload.sid === "" ||
    typeof payload.exp !== "number"
  ) {
    return null;
  }
  if (now >= payload.exp) return null;
  if (payload.sub !== getEnv().ADMIN_EMAIL) return null;
  return payload;
}

/** True if logout has ended the session with this id. */
async function isRevoked(sid: string): Promise<boolean> {
  const rows = await getSql()<{ one: number }[]>`
    SELECT 1 AS one FROM revoked_session WHERE sid = ${sid}
  `;
  return rows.length > 0;
}

/** Verify a token and check that logout has not ended it. */
export async function verifyActiveSession(
  token: string | undefined | null,
  now: number = Date.now(),
): Promise<SessionPayload | null> {
  const payload = verifySession(token, now);
  if (!payload) return null;
  return (await isRevoked(payload.sid)) ? null : payload;
}

/**
 * End a session server-side: record its id until its own expiry, and prune
 * entries whose sessions would have expired anyway.
 */
export async function revokeSession(payload: SessionPayload): Promise<void> {
  const sql = getSql();
  await sql`
    INSERT INTO revoked_session (sid, expires_at)
    VALUES (${payload.sid}, ${new Date(payload.exp).toISOString()}::timestamptz)
    ON CONFLICT (sid) DO NOTHING
  `;
  await sql`DELETE FROM revoked_session WHERE expires_at < now()`;
}

/** Read and verify the session from a route handler's request. */
export function readRequestSession(
  req: NextRequest,
): Promise<SessionPayload | null> {
  return verifyActiveSession(req.cookies.get(SESSION_COOKIE)?.value);
}

/** Read and verify the session in a server component. */
export async function getServerSession(): Promise<SessionPayload | null> {
  const store = await cookies();
  return verifyActiveSession(store.get(SESSION_COOKIE)?.value);
}
