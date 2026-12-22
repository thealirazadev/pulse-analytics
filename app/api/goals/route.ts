import { asc, eq } from "drizzle-orm";
import { NextResponse, type NextRequest } from "next/server";
import { readRequestSession } from "@/lib/auth/session";
import { rejectCrossOrigin } from "@/lib/auth/sameOrigin";
import { getDb, getSql } from "@/lib/db/client";
import { goal, site, type Goal } from "@/lib/db/schema";
import { apiError } from "@/lib/errors";
import { DASHBOARD_BODY_LIMIT, readJsonCapped } from "@/lib/http/body";
import { backfillGoal } from "@/lib/goals/backfill";
import { serializeGoal } from "@/lib/goals/serialize";
import { validateGoal } from "@/lib/goals/validate";
import { logger } from "@/lib/logger";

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

/** A `goal` row as returned by raw SQL on a transaction connection. */
interface GoalRowSql {
  id: number;
  site_id: number;
  name: string;
  kind: string;
  match_value: string;
  created_at: Date;
}

function toGoal(row: GoalRowSql): Goal {
  return {
    id: row.id,
    siteId: row.site_id,
    name: row.name,
    kind: row.kind,
    matchValue: row.match_value,
    createdAt: row.created_at,
  };
}

/** Resolve a public site id to its internal id, or null if unknown. */
async function resolveSiteId(publicId: string): Promise<number | null> {
  const rows = await getDb()
    .select({ id: site.id })
    .from(site)
    .where(eq(site.publicId, publicId))
    .limit(1);
  return rows[0]?.id ?? null;
}

export async function GET(req: NextRequest): Promise<NextResponse> {
  if (!(await readRequestSession(req))) return apiError("unauthorized");

  const publicId = req.nextUrl.searchParams.get("site");
  if (!publicId) return apiError("not_found");

  try {
    const siteId = await resolveSiteId(publicId);
    if (siteId === null) return apiError("not_found");
    const rows = await getDb()
      .select()
      .from(goal)
      .where(eq(goal.siteId, siteId))
      .orderBy(asc(goal.createdAt));
    return NextResponse.json({ goals: rows.map(serializeGoal) });
  } catch (err) {
    logger.error("goals_list_error", {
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
  const publicId = typeof record.site === "string" ? record.site : null;
  if (!publicId) return apiError("invalid_payload");

  const valid = validateGoal(record);
  if (!valid.ok) return apiError("invalid_payload");

  try {
    const siteId = await resolveSiteId(publicId);
    if (siteId === null) return apiError("not_found");

    const { kind, name, matchValue } = valid.value;
    // Insert and backfill in one transaction: a goal is either created with
    // its completions for the days raw data still covers, or not at all, so a
    // failed backfill never leaves a goal that silently reads zero for them.
    const { created, days } = await getSql().begin(async (tx) => {
      const rows = await tx<GoalRowSql[]>`
        INSERT INTO goal (site_id, kind, name, match_value)
        VALUES (${siteId}, ${kind}, ${name}, ${matchValue})
        RETURNING id, site_id, name, kind, match_value, created_at
      `;
      const row = toGoal(rows[0]!);
      return { created: row, days: await backfillGoal(tx, row.id) };
    });
    logger.info("goal_created", {
      siteId,
      goalId: created.id,
      backfilledDays: days.length,
    });
    return NextResponse.json(serializeGoal(created), { status: 201 });
  } catch (err) {
    const { code, constraint } = pgError(err);
    if (code === "23505" && constraint === "goal_site_kind_match_uq") {
      return apiError("conflict");
    }
    logger.error("goal_create_error", {
      message: err instanceof Error ? err.message : "unknown",
    });
    return apiError("internal");
  }
}
