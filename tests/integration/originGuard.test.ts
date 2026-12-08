import { NextRequest } from "next/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { POST as login } from "@/app/api/auth/login/route";
import { POST as logout } from "@/app/api/auth/logout/route";
import { POST as createGoal } from "@/app/api/goals/route";
import { DELETE as deleteGoal } from "@/app/api/goals/[id]/route";
import { GET as listSites, POST as createSite } from "@/app/api/sites/route";
import { DELETE as deleteSite } from "@/app/api/sites/[id]/route";
import { SESSION_COOKIE } from "@/lib/auth/constants";
import { resetLoginLimits } from "@/lib/auth/loginLimit";
import { createSession } from "@/lib/auth/session";
import { getDb, getSql } from "@/lib/db/client";
import { goal, site } from "@/lib/db/schema";
import { getEnv } from "@/lib/env";
import { closeDb, ensureMigrated, truncateAll } from "../helpers/db";

const appOrigin = () => new URL(getEnv().APP_URL).origin;
const sibling = () => {
  const u = new URL(getEnv().APP_URL);
  return `${u.protocol}//evil.${u.host}`;
};

function request(
  path: string,
  method: string,
  origin: string | null,
  body?: unknown,
  cookie = `${SESSION_COOKIE}=${createSession(getEnv().ADMIN_EMAIL)}`,
): NextRequest {
  return new NextRequest(`http://localhost:3000${path}`, {
    method,
    headers: {
      cookie,
      ...(origin ? { origin } : {}),
      ...(body ? { "content-type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
}

const idParams = (id: string) => ({ params: Promise.resolve({ id }) });

async function expectRefused(res: Response): Promise<void> {
  expect(res.status).toBe(403);
  await expect(res.json()).resolves.toMatchObject({
    error: { code: "origin_mismatch" },
  });
}

async function seedSite(): Promise<number> {
  const rows = await getDb()
    .insert(site)
    .values({ publicId: "pk_orig0001", domain: "example.com", name: "Ex" })
    .returning({ id: site.id });
  return rows[0]!.id;
}

describe("dashboard write requests are origin-checked", () => {
  beforeAll(ensureMigrated);
  beforeEach(async () => {
    await truncateAll();
    resetLoginLimits();
  });
  afterAll(closeDb);

  for (const origin of [() => "https://evil.example", sibling, () => "null"]) {
    it(`refuses writes from ${origin()} and changes nothing`, async () => {
      const siteId = await seedSite();
      const goalRows = await getDb()
        .insert(goal)
        .values({ siteId, name: "Signup", kind: "event", matchValue: "signup" })
        .returning({ id: goal.id });

      await expectRefused(
        await createSite(
          request("/api/sites", "POST", origin(), { domain: "new.example", name: "New" }),
        ),
      );
      await expectRefused(
        await deleteSite(
          request("/api/sites/pk_orig0001", "DELETE", origin()),
          idParams("pk_orig0001"),
        ),
      );
      await expectRefused(
        await createGoal(
          request("/api/goals", "POST", origin(), {
            site: "pk_orig0001",
            name: "Pricing",
            kind: "path",
            match: "/pricing",
          }),
        ),
      );
      await expectRefused(
        await deleteGoal(
          request(`/api/goals/${goalRows[0]!.id}`, "DELETE", origin()),
          idParams(String(goalRows[0]!.id)),
        ),
      );

      expect(await getDb().select().from(site)).toHaveLength(1);
      expect(await getDb().select().from(goal)).toHaveLength(1);
    });
  }

  it("refuses a cross-origin logout and keeps the session working", async () => {
    const cookie = `${SESSION_COOKIE}=${createSession(getEnv().ADMIN_EMAIL)}`;
    await expectRefused(
      await logout(request("/api/auth/logout", "POST", sibling(), undefined, cookie)),
    );
    const revoked = await getSql()`SELECT count(*)::int AS n FROM revoked_session`;
    expect(revoked[0]!.n).toBe(0);
    expect((await listSites(request("/api/sites", "GET", null, undefined, cookie))).status).toBe(200);
  });

  it("refuses a cross-origin login without setting a cookie", async () => {
    const res = await login(
      request("/api/auth/login", "POST", "https://evil.example", {
        email: "x@example.com",
        password: "x",
      }),
    );
    await expectRefused(res);
    expect(res.headers.get("set-cookie")).toBeNull();
  });

  it("accepts the same writes from the app's own origin", async () => {
    const created = await createSite(
      request("/api/sites", "POST", appOrigin(), { domain: "new.example", name: "New" }),
    );
    expect(created.status).toBe(201);
    const { id } = (await created.json()) as { id: string };
    const deleted = await deleteSite(
      request(`/api/sites/${id}`, "DELETE", appOrigin()),
      idParams(id),
    );
    expect(deleted.status).toBe(204);
  });

  it("still accepts non-browser clients that send no Origin", async () => {
    const created = await createSite(
      request("/api/sites", "POST", null, { domain: "cli.example", name: "Cli" }),
    );
    expect(created.status).toBe(201);
  });
});
