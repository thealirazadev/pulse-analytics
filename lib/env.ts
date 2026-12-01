/**
 * Validated, server-only environment access. Reads once, caches, and fails
 * fast with a single clear message listing every missing required variable.
 * Never expose any of these to the client; there are no NEXT_PUBLIC_ vars.
 */

export interface Env {
  DATABASE_URL: string;
  SESSION_SECRET: string;
  ADMIN_EMAIL: string;
  ADMIN_PASSWORD_HASH: string;
  CRON_SECRET: string;
  /** Empty string disables geo lookup; everything else must be an absolute path. */
  GEOIP_DB_PATH: string;
  APP_URL: string;
  /**
   * Number of reverse proxies in front of the app that append to
   * X-Forwarded-For. The client IP is read that many entries from the right.
   * Optional; defaults to 1 (one proxy such as nginx or Caddy).
   */
  TRUSTED_PROXY_HOPS: number;
}

export const DEFAULT_TRUSTED_PROXY_HOPS = 1;
const MAX_TRUSTED_PROXY_HOPS = 10;

const REQUIRED: Array<keyof Env> = [
  "DATABASE_URL",
  "SESSION_SECRET",
  "ADMIN_EMAIL",
  "ADMIN_PASSWORD_HASH",
  "CRON_SECRET",
  "APP_URL",
];

let cached: Env | undefined;

export function getEnv(): Env {
  if (cached) return cached;

  const missing: string[] = [];
  for (const key of REQUIRED) {
    const value = process.env[key];
    if (value === undefined || value.trim() === "") {
      missing.push(key);
    }
  }

  if (missing.length > 0) {
    throw new Error(
      `Missing required environment variables: ${missing.join(", ")}. ` +
        `Copy .env.example to .env and fill in real values.`,
    );
  }

  const trustedProxyHops = parseTrustedProxyHops(process.env.TRUSTED_PROXY_HOPS);

  cached = {
    DATABASE_URL: process.env.DATABASE_URL as string,
    SESSION_SECRET: process.env.SESSION_SECRET as string,
    ADMIN_EMAIL: process.env.ADMIN_EMAIL as string,
    ADMIN_PASSWORD_HASH: process.env.ADMIN_PASSWORD_HASH as string,
    CRON_SECRET: process.env.CRON_SECRET as string,
    GEOIP_DB_PATH: process.env.GEOIP_DB_PATH ?? "",
    APP_URL: process.env.APP_URL as string,
    TRUSTED_PROXY_HOPS: trustedProxyHops,
  };

  return cached;
}

/**
 * Parse TRUSTED_PROXY_HOPS. Unset or blank means the default; anything that is
 * not a whole number in 1..10 fails fast rather than silently trusting the
 * wrong header entry.
 */
function parseTrustedProxyHops(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === "") return DEFAULT_TRUSTED_PROXY_HOPS;
  const value = raw.trim();
  const n = Number(value);
  if (!/^\d+$/.test(value) || n < 1 || n > MAX_TRUSTED_PROXY_HOPS) {
    throw new Error(
      `TRUSTED_PROXY_HOPS must be a whole number from 1 to ${MAX_TRUSTED_PROXY_HOPS}, got "${raw}".`,
    );
  }
  return n;
}

/** True when APP_URL is https, used to decide the Secure cookie flag. */
export function isProductionUrl(): boolean {
  return getEnv().APP_URL.startsWith("https://");
}

/** Test-only: clear the cache so a changed process.env is re-read. */
export function resetEnvCache(): void {
  cached = undefined;
}
