import { eq } from "drizzle-orm";
import { NextResponse, type NextRequest } from "next/server";
import { readRequestSession } from "@/lib/auth/session";
import { rejectCrossOrigin } from "@/lib/auth/sameOrigin";
import { getDb } from "@/lib/db/client";
import { goal } from "@/lib/db/schema";
import { apiError } from "@/lib/errors";
import { logger } from "@/lib/logger";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

const MAX_SERIAL = 2_147_483_647;

export async function DELETE(
  req: NextRequest,
  { params }: Params,
): Promise<NextResponse> {
  const crossOrigin = rejectCrossOrigin(req);
  if (crossOrigin) return crossOrigin;
  if (!(await readRequestSession(req))) return apiError("unauthorized");
  const { id } = await params;
  // Goal ids are Postgres serials: a plain decimal from 1 to 2^31 - 1. Number()
  // alone takes "1e3" or "0x10" for another goal's id, and a value past the
  // int range made the delete fail in Postgres with a 500.
  const goalId = /^[1-9]\d{0,9}$/.test(id) ? Number(id) : NaN;
  if (!Number.isInteger(goalId) || goalId > MAX_SERIAL) {
    return apiError("not_found");
  }
  try {
    const deleted = await getDb()
      .delete(goal)
      .where(eq(goal.id, goalId))
      .returning({ id: goal.id });
    if (deleted.length === 0) return apiError("not_found");
    logger.info("goal_deleted", { goalId: deleted[0]!.id });
    return new NextResponse(null, { status: 204 });
  } catch (err) {
    logger.error("goal_delete_error", {
      message: err instanceof Error ? err.message : "unknown",
    });
    return apiError("internal");
  }
}
