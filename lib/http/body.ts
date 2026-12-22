import type { NextRequest } from "next/server";

/**
 * Route handlers get no body-size limit from Next.js, so `req.json()` or
 * `req.text()` buffers whatever a client sends, of any size, before the route
 * looks at it. Every route that reads a body goes through these helpers with a
 * ceiling sized well above its largest valid payload.
 */

/** Login: an email and a password. */
export const LOGIN_BODY_LIMIT = 4 * 1024;
/** Signed-in dashboard writes (a site, a goal). */
export const DASHBOARD_BODY_LIMIT = 16 * 1024;

/**
 * Read the body as text, giving up as soon as it passes `limit` bytes; null
 * means too large. A declared Content-Length over the limit is refused before
 * any byte is read, and a chunked request (no Content-Length) is abandoned as
 * soon as it passes the limit. Decodes like `req.text()`: UTF-8, replacement
 * characters, BOM dropped.
 */
export async function readBodyCapped(
  req: NextRequest,
  limit: number,
): Promise<string | null> {
  const declared = req.headers.get("content-length");
  if (declared && Number(declared) > limit) return null;
  if (!req.body) return "";
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

export type JsonBodyResult =
  { ok: true; value: unknown } | { ok: false; reason: "too_large" | "invalid" };

/** Read at most `limit` bytes and parse them as JSON. */
export async function readJsonCapped(
  req: NextRequest,
  limit: number,
): Promise<JsonBodyResult> {
  const text = await readBodyCapped(req, limit);
  if (text === null) return { ok: false, reason: "too_large" };
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch {
    return { ok: false, reason: "invalid" };
  }
}
