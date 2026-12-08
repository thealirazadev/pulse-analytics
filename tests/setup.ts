import "@testing-library/jest-dom/vitest";
import { testDatabaseUrl } from "./helpers/testDatabase";

// Load local env vars for tests that need them. Missing file is fine; CI
// provides env directly.
try {
  process.loadEnvFile(".env");
} catch {
  // no .env file present; rely on process env
}

// Integration tests must never touch the dev database. Point the app's DB
// client at the disposable test database for the whole test process, falling
// back to the default test database (never to DATABASE_URL) when unset.
process.env.DATABASE_URL = testDatabaseUrl(process.env);
