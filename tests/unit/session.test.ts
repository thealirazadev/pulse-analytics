import { afterEach, describe, expect, it } from "vitest";
import { hashPassword } from "@/lib/auth/password";
import { createSession, verifySession } from "@/lib/auth/session";
import { resetEnvCache } from "@/lib/env";

// SESSION_SECRET is provided by tests/setup.ts via .env.

describe("session cookie", () => {
  const original = {
    email: process.env.ADMIN_EMAIL,
    hash: process.env.ADMIN_PASSWORD_HASH,
  };
  afterEach(() => {
    process.env.ADMIN_EMAIL = original.email;
    process.env.ADMIN_PASSWORD_HASH = original.hash;
    resetEnvCache();
  });

  it("signs and verifies a valid token", () => {
    const token = createSession(process.env.ADMIN_EMAIL!);
    const payload = verifySession(token);
    expect(payload?.sub).toBe(process.env.ADMIN_EMAIL);
    expect(typeof payload?.exp).toBe("number");
  });

  it("rejects a tampered payload", () => {
    const token = createSession("admin@example.com");
    const [body, sig] = token.split(".");
    const forgedBody = Buffer.from(
      JSON.stringify({ sub: "attacker", exp: Date.now() + 10_000 }),
    ).toString("base64url");
    expect(verifySession(`${forgedBody}.${sig}`)).toBeNull();
    // flip one signature char
    const flipped = (sig![0] === "a" ? "b" : "a") + sig!.slice(1);
    expect(verifySession(`${body}.${flipped}`)).toBeNull();
  });

  it("rejects an expired token", () => {
    const past = Date.now() - 8 * 24 * 60 * 60 * 1000;
    const token = createSession("admin@example.com", past);
    expect(verifySession(token)).toBeNull();
  });

  it("rejects empty, malformed, and undefined tokens", () => {
    expect(verifySession(undefined)).toBeNull();
    expect(verifySession("")).toBeNull();
    expect(verifySession("no-dot-here")).toBeNull();
    expect(verifySession(".")).toBeNull();
  });

  it("rejects sessions issued before the admin password changed", () => {
    const token = createSession(process.env.ADMIN_EMAIL!);
    expect(verifySession(token)).not.toBeNull();

    process.env.ADMIN_PASSWORD_HASH = hashPassword("a-new-password");
    resetEnvCache();
    expect(verifySession(token)).toBeNull();
    // A session issued under the new password works.
    expect(
      verifySession(createSession(process.env.ADMIN_EMAIL!)),
    ).not.toBeNull();
  });

  it("rejects sessions issued before the admin email changed", () => {
    const token = createSession(process.env.ADMIN_EMAIL!);
    process.env.ADMIN_EMAIL = "new-admin@example.com";
    resetEnvCache();
    expect(verifySession(token)).toBeNull();
  });

  it("rejects a signed token whose subject is not the admin", () => {
    expect(verifySession(createSession("someone-else@example.com"))).toBeNull();
  });

  it("gives every session its own id", () => {
    const a = verifySession(createSession(process.env.ADMIN_EMAIL!));
    const b = verifySession(createSession(process.env.ADMIN_EMAIL!));
    expect(a?.sid).toBeTruthy();
    expect(a?.sid).not.toBe(b?.sid);
  });
});
