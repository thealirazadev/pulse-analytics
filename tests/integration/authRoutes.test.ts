import { NextRequest } from "next/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { POST as login } from "@/app/api/auth/login/route";
import { POST as logout } from "@/app/api/auth/logout/route";
import { GET as listSites } from "@/app/api/sites/route";
import { SESSION_COOKIE } from "@/lib/auth/constants";
import { resetLoginLimits } from "@/lib/auth/loginLimit";
import { hashPassword } from "@/lib/auth/password";
import { createSession } from "@/lib/auth/session";
import { resetEnvCache } from "@/lib/env";
import { getSql } from "@/lib/db/client";
import { closeDb, ensureMigrated, truncateAll } from "../helpers/db";

const EMAIL = "admin@example.com";
const PASSWORD = "s3cret-pass-123";

function loginRequest(
  body: unknown,
  headers: Record<string, string> = {},
): NextRequest {
  return new NextRequest("http://localhost:3000/api/auth/login", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-forwarded-for": "10.0.0.1",
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

describe("auth routes", () => {
  beforeAll(async () => {
    process.env.ADMIN_EMAIL = EMAIL;
    process.env.ADMIN_PASSWORD_HASH = hashPassword(PASSWORD);
    resetEnvCache();
    await ensureMigrated();
  });
  beforeEach(async () => {
    resetLoginLimits();
    await truncateAll();
  });
  afterAll(closeDb);

  it("sets an HttpOnly SameSite=Lax cookie on correct credentials", async () => {
    const res = await login(loginRequest({ email: EMAIL, password: PASSWORD }));
    expect(res.status).toBe(204);
    const cookie = res.headers.get("set-cookie") ?? "";
    expect(cookie).toContain(`${SESSION_COOKIE}=`);
    expect(cookie.toLowerCase()).toContain("httponly");
    expect(cookie.toLowerCase()).toContain("samesite=lax");
  });

  it("rejects wrong credentials with 401 and no cookie", async () => {
    const res = await login(loginRequest({ email: EMAIL, password: "nope" }));
    expect(res.status).toBe(401);
    await expect(res.json()).resolves.toMatchObject({
      error: { code: "invalid_credentials" },
    });
    expect(res.headers.get("set-cookie")).toBeNull();
  });

  it("does not reveal which field was wrong", async () => {
    const wrongEmail = await login(
      loginRequest({ email: "someone@else.com", password: PASSWORD }),
    );
    const wrongPass = await login(
      loginRequest({ email: EMAIL, password: "bad" }),
    );
    const a = await wrongEmail.json();
    const b = await wrongPass.json();
    expect(a).toEqual(b);
  });

  it("rate limits after five attempts", async () => {
    let last = 200;
    for (let i = 0; i < 6; i++) {
      const res = await login(loginRequest({ email: EMAIL, password: "x" }));
      last = res.status;
    }
    expect(last).toBe(429);
  });

  it("refuses an oversized login body with 413 before checking it", async () => {
    const res = await login(
      loginRequest({ email: EMAIL, password: "p".repeat(64 * 1024) }),
    );
    expect(res.status).toBe(413);
    await expect(res.json()).resolves.toMatchObject({
      error: { code: "payload_too_large" },
    });
    expect(res.headers.get("set-cookie")).toBeNull();
  });

  it("stops reading a chunked login body once it passes the cap", async () => {
    let pulls = 0;
    const chunk = new TextEncoder().encode("a".repeat(512));
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        if (pulls > 10_000) controller.close();
        else controller.enqueue(chunk);
      },
    });
    // No Content-Length, as with Transfer-Encoding: chunked.
    const init = {
      method: "POST",
      headers: { "x-forwarded-for": "10.0.0.1" },
      body,
      duplex: "half" as const,
    };
    const res = await login(
      new NextRequest("http://localhost:3000/api/auth/login", init),
    );
    expect(res.status).toBe(413);
    expect(pulls).toBeLessThan(20);
  });

  it("answers a malformed login body with invalid_credentials", async () => {
    const res = await login(
      new NextRequest("http://localhost:3000/api/auth/login", {
        method: "POST",
        headers: { "x-forwarded-for": "10.0.0.1" },
        body: "{not json",
      }),
    );
    expect(res.status).toBe(401);
  });

  it("keeps rate limiting when the caller rotates a spoofed X-Forwarded-For", async () => {
    // Behind one proxy the caller controls everything left of the last entry,
    // so changing it must not reset the attempt budget.
    let last = 200;
    for (let i = 0; i < 6; i++) {
      const res = await login(
        loginRequest(
          { email: EMAIL, password: "x" },
          { "x-forwarded-for": `198.51.100.${i}, 10.0.0.1` },
        ),
      );
      last = res.status;
    }
    expect(last).toBe(429);
  });

  it("logout clears the cookie when authenticated", async () => {
    const token = createSession(EMAIL);
    const req = new NextRequest("http://localhost:3000/api/auth/logout", {
      method: "POST",
      headers: { cookie: `${SESSION_COOKIE}=${token}` },
    });
    const res = await logout(req);
    expect(res.status).toBe(204);
    const cookie = res.headers.get("set-cookie") ?? "";
    expect(cookie).toContain(`${SESSION_COOKIE}=`);
    expect(cookie.toLowerCase()).toMatch(/max-age=0|expires=/);
  });

  it("logout without a valid session returns 401", async () => {
    const req = new NextRequest("http://localhost:3000/api/auth/logout", {
      method: "POST",
    });
    const res = await logout(req);
    expect(res.status).toBe(401);
  });

  it("ends the session server-side, so a copied cookie stops working", async () => {
    const token = createSession(EMAIL);
    const withCookie = (url: string, method = "GET") =>
      new NextRequest(url, {
        method,
        headers: { cookie: `${SESSION_COOKIE}=${token}` },
      });

    const before = await listSites(
      withCookie("http://localhost:3000/api/sites"),
    );
    expect(before.status).toBe(200);

    const out = await logout(
      withCookie("http://localhost:3000/api/auth/logout", "POST"),
    );
    expect(out.status).toBe(204);

    // The browser drops the cookie, but anyone holding a copy must be refused.
    const after = await listSites(
      withCookie("http://localhost:3000/api/sites"),
    );
    expect(after.status).toBe(401);
    const again = await logout(
      withCookie("http://localhost:3000/api/auth/logout", "POST"),
    );
    expect(again.status).toBe(401);

    // Other sessions are unaffected.
    const other = createSession(EMAIL);
    const res = await listSites(
      new NextRequest("http://localhost:3000/api/sites", {
        headers: { cookie: `${SESSION_COOKIE}=${other}` },
      }),
    );
    expect(res.status).toBe(200);
  });

  it("prunes revocations whose sessions have expired", async () => {
    const sql = getSql();
    await sql`
      INSERT INTO revoked_session (sid, expires_at)
      VALUES ('stale', now() - interval '1 day')
    `;
    const token = createSession(EMAIL);
    const res = await logout(
      new NextRequest("http://localhost:3000/api/auth/logout", {
        method: "POST",
        headers: { cookie: `${SESSION_COOKIE}=${token}` },
      }),
    );
    expect(res.status).toBe(204);
    const rows = await sql<{ sid: string }[]>`SELECT sid FROM revoked_session`;
    expect(rows.map((r) => r.sid)).not.toContain("stale");
    expect(rows).toHaveLength(1);
  });
});
