import { desc } from "drizzle-orm";
import { NextResponse, type NextRequest } from "next/server";
import { readRequestSession } from "@/lib/auth/session";
import { rejectCrossOrigin } from "@/lib/auth/sameOrigin";
import { getDb } from "@/lib/db/client";
import { site } from "@/lib/db/schema";
import { apiError } from "@/lib/errors";
import { DASHBOARD_BODY_LIMIT, readJsonCapped } from "@/lib/http/body";
import { invalidateSite } from "@/lib/ingest/siteCache";
import { logger } from "@/lib/logger";
import { serializeSite } from "@/lib/sites/serialize";
import {
  generatePublicId,
  validateDomain,
  validateName,
} from "@/lib/sites/validate";

export const dynamic = "force-dynamic";

interface PgErrorFields {
  code?: string;
  constraint?: string;
}

/** Extract Postgres error code/constraint, unwrapping a drizzle wrapper. */
function pgError(err: unknown): PgErrorFields {
  if (!err || typeof err !== "object") return {};
  const outer = err as Record<string, unknown>;
  const source = (
    outer.cause && typeof outer.cause === "object" ? outer.cause : outer
  ) as Record<string, unknown>;
  return {
    code: typeof source.code === "string" ? source.code : undefined,
    constraint:
      typeof source.constraint_name === "string"
        ? source.constraint_name
        : undefined,
  };
}

export async function GET(req: NextRequest): Promise<NextResponse> {
  if (!(await readRequestSession(req))) return apiError("unauthorized");
  try {
    const rows = await getDb()
      .select()
      .from(site)
      .orderBy(desc(site.createdAt));
    return NextResponse.json({ sites: rows.map(serializeSite) });
  } catch (err) {
    logger.error("sites_list_error", {
      message: err instanceof Error ? err.message : "unknown",
    });
    return apiError("internal");
  }
}

export async function POST(req: NextRequest): Promise<NextResponse> {
  const crossOrigin = rejectCrossOrigin(req);
  if (crossOrigin) return crossOrigin;
  if (!(await readRequestSession(req))) return apiError("unauthorized");

  const parsed = await readJsonCapped(req, DASHBOARD_BODY_LIMIT);
  if (!parsed.ok) {
    return apiError(
      parsed.reason === "too_large" ? "payload_too_large" : "invalid_payload",
    );
  }

  const record = (parsed.value ?? {}) as Record<string, unknown>;
  const domain = validateDomain(record.domain);
  const name = validateName(record.name);
  if (!domain || !name) return apiError("invalid_payload");

  const db = getDb();
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const rows = await db
        .insert(site)
        .values({ publicId: generatePublicId(), domain, name })
        .returning();
      // Drop any cached "unknown site" answer for this id.
      invalidateSite(rows[0]!.publicId);
      logger.info("site_created", { siteId: rows[0]!.id });
      return NextResponse.json(serializeSite(rows[0]!), { status: 201 });
    } catch (err) {
      const { code, constraint } = pgError(err);
      if (code === "23505") {
        if (constraint === "site_domain_unique") return apiError("conflict");
        if (constraint === "site_public_id_unique") continue; // regenerate
      }
      logger.error("site_create_error", {
        message: err instanceof Error ? err.message : "unknown",
      });
      return apiError("internal");
    }
  }
  return apiError("internal");
}
