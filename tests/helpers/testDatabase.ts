/**
 * Which database the test process may use. Integration tests truncate every
 * table between cases, so they must never run against DATABASE_URL (the dev
 * database): when TEST_DATABASE_URL is unset they use the `pulse_test`
 * database of the documented local setup instead.
 */
export const DEFAULT_TEST_DATABASE_URL =
  "postgres://pulse:pulse@localhost:5432/pulse_test";

export function testDatabaseUrl(
  env: Record<string, string | undefined>,
): string {
  const configured = env.TEST_DATABASE_URL?.trim();
  return configured ? configured : DEFAULT_TEST_DATABASE_URL;
}
