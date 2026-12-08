import { and, eq, isNull } from "drizzle-orm";
import { NextResponse, type NextRequest } from "next/server";
import { getDb } from "@/lib/db/client";
import type { Database } from "@/lib/db/client";
import { customEventRaw, eventRaw, site } from "@/lib/db/schema";
import { apiError } from "@/lib/errors";
import { classifyDevice, isBot } from "@/lib/ingest/device";
import { lookupCountry } from "@/lib/ingest/geo";
import { originMatchesDomain } from "@/lib/ingest/origin";
import { allowRequest } from "@/lib/ingest/rateLimit";
import {
  invalidateSite,
  lookupSite,
  markSiteVerified,
  type CachedSite,
} from "@/lib/ingest/siteCache";
import { reduceReferrer } from "@/lib/ingest/referrer";
import { MAX_BEACON_BYTES, validateBeacon } from "@/lib/ingest/validate";
import { getEnv } from "@/lib/env";
import { logger } from "@/lib/logger";
import { resolveClientIp } from "@/lib/net/clientIp";
import { getTodaySalt } from "@/lib/privacy/salt";
import { computeVisitorHash } from "@/lib/privacy/visitorHash";

export const dynamic = "force-dynamic";

/** 202 with no body and, crucially, no Set-Cookie. */
function accepted(): NextResponse {
  return new NextResponse(null, { status: 202 });
}

/** Read the fields ingest needs for one site; null when no such site. */
async function loadSite(publicId: string): Promise<CachedSite | null> {
  const found = await getDb()
    .select({
      id: site.id,
      domain: site.domain,
      verifiedAt: site.verifiedAt,
    })
    .from(site)
    .where(eq(site.publicId, publicId))
    .limit(1);
  return found[0] ?? null;
}

/** First accepted event verifies the site; idempotent (only when still null). */
async function markVerified(
  db: Database,
  publicId: string,
  matched: CachedSite,
): Promise<void> {
  if (matched.verifiedAt !== null) return;
  const at = new Date();
  await db
    .update(site)
    .set({ verifiedAt: at })
    .where(and(eq(site.id, matched.id), isNull(site.verifiedAt)));
  markSiteVerified(publicId, at);
}

/**
 * True for a foreign-key violation on insert: the cached site was deleted
 * (by another process, within the cache TTL) after it was looked up.
 */
function isMissingSiteError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const outer = err as Record<string, unknown>;
  const source = (
    outer.cause && typeof outer.cause === "object" ? outer.cause : outer
  ) as Record<string, unknown>;
  return source.code === "23503";
}

/**
 * Read the body as text, giving up as soon as it passes `limit` bytes; null
 * means too large. A chunked request carries no Content-Length, so without this
 * cap `req.text()` would buffer a body of any size before the check ran.
 */
async function readBodyCapped(
  req: NextRequest,
  limit: number,
): Promise<string | null> {
  if (!req.body) return "";
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  // TextDecoder matches req.text(): UTF-8, replacement characters, BOM dropped.
  return new TextDecoder().decode(Buffer.concat(chunks));
}

export async function POST(req: NextRequest): Promise<NextResponse> {
  const start = Date.now();
  let sidForCleanup: string | null = null;
  try {
    // 1. Size cap before doing any work.
    const declared = req.headers.get("content-length");
    if (declared && Number(declared) > MAX_BEACON_BYTES) {
      logger.info("ingest_rejected", { code: "payload_too_large", status: 413 });
      return apiError("payload_too_large");
    }
    const rawBody = await readBodyCapped(req, MAX_BEACON_BYTES);
    if (rawBody === null) {
      logger.info("ingest_rejected", { code: "payload_too_large", status: 413 });
      return apiError("payload_too_large");
    }

    // 2. Shape and path validation.
    const validation = validateBeacon(rawBody);
    if (!validation.ok) {
      logger.info("ingest_rejected", { code: "invalid_payload", status: 400 });
      return apiError("invalid_payload");
    }
    const beacon = validation.value;
    sidForCleanup = beacon.sid;

    // 3. Resolve the site by public id, from a short-lived in-memory cache so
    // a flood is not a database query per request.
    const db = getDb();
    const matched = await lookupSite(beacon.sid, loadSite);
    if (!matched) {
      logger.info("ingest_rejected", { code: "unknown_site", status: 403 });
      return apiError("unknown_site");
    }

    // 4. Origin/Referer host must match the registered domain.
    if (
      !originMatchesDomain(
        req.headers.get("origin"),
        req.headers.get("referer"),
        matched.domain,
      )
    ) {
      logger.info("ingest_rejected", {
        code: "origin_mismatch",
        status: 403,
        siteId: matched.id,
      });
      return apiError("origin_mismatch");
    }

    // 5. Honor Do Not Track / Global Privacy Control: accept, store nothing.
    if (
      req.headers.get("dnt") === "1" ||
      req.headers.get("sec-gpc") === "1"
    ) {
      logger.info("ingest_accepted", {
        siteId: matched.id,
        status: 202,
        stored: false,
        reason: "dnt",
        durationMs: Date.now() - start,
      });
      return accepted();
    }

    // 6. Drop bots: accept, store nothing. This runs before the rate limit so
    // crawler beacons, which are never stored, cannot use up the site's budget
    // and get real visitors' pageviews refused.
    const userAgent = req.headers.get("user-agent") ?? "";
    if (isBot(userAgent)) {
      logger.info("ingest_accepted", {
        siteId: matched.id,
        status: 202,
        stored: false,
        reason: "bot",
        durationMs: Date.now() - start,
      });
      return accepted();
    }

    // 7. Rate limit per client and per site. The IP is held in memory only
    // (the limiter keeps a keyed hash of it) and never stored or logged.
    const ip = resolveClientIp(req.headers, getEnv().TRUSTED_PROXY_HOPS);
    if (!allowRequest(beacon.sid, ip)) {
      logger.info("ingest_rejected", {
        code: "rate_limited",
        status: 429,
        siteId: matched.id,
      });
      return apiError("rate_limited");
    }

    // 8a. Custom event: counts only. No device, no geo, no IP, no visitor hash.
    if (beacon.kind === "event") {
      await db
        .insert(customEventRaw)
        .values({ siteId: matched.id, name: beacon.name });
      await markVerified(db, beacon.sid, matched);

      logger.info("ingest_accepted", {
        siteId: matched.id,
        eventName: beacon.name,
        kind: "event",
        status: 202,
        stored: true,
        durationMs: Date.now() - start,
      });
      return accepted();
    }

    // 8b. Pageview: derive device, country, and visitor hash; the IP never
    // leaves this scope.
    const device = classifyDevice(userAgent);
    const referrerHost = reduceReferrer(beacon.referrer, matched.domain);
    const country = await lookupCountry(ip);
    const salt = await getTodaySalt();
    const visitorHash = computeVisitorHash(salt, matched.id, ip, userAgent);

    await db.insert(eventRaw).values({
      siteId: matched.id,
      path: beacon.path,
      referrerHost,
      country,
      device,
      visitorHash,
    });

    await markVerified(db, beacon.sid, matched);

    logger.info("ingest_accepted", {
      siteId: matched.id,
      path: beacon.path,
      device,
      country,
      status: 202,
      stored: true,
      durationMs: Date.now() - start,
    });
    return accepted();
  } catch (err) {
    if (isMissingSiteError(err)) {
      if (sidForCleanup) invalidateSite(sidForCleanup);
      logger.info("ingest_rejected", { code: "unknown_site", status: 403 });
      return apiError("unknown_site");
    }
    logger.error("ingest_error", {
      message: err instanceof Error ? err.message : "unknown",
      durationMs: Date.now() - start,
    });
    return apiError("internal");
  }
}
