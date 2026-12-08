import { describe, expect, it } from "vitest";
import {
  DEFAULT_TEST_DATABASE_URL,
  testDatabaseUrl,
} from "../helpers/testDatabase";

describe("testDatabaseUrl", () => {
  it("uses TEST_DATABASE_URL when it is set", () => {
    expect(
      testDatabaseUrl({
        DATABASE_URL: "postgres://pulse:pulse@localhost:5432/pulse",
        TEST_DATABASE_URL: "postgres://pulse:pulse@localhost:5432/other_test",
      }),
    ).toBe("postgres://pulse:pulse@localhost:5432/other_test");
  });

  it("never falls back to DATABASE_URL, which the suite would truncate", () => {
    const env = { DATABASE_URL: "postgres://pulse:pulse@localhost:5432/pulse" };
    expect(testDatabaseUrl(env)).toBe(DEFAULT_TEST_DATABASE_URL);
    expect(testDatabaseUrl({ ...env, TEST_DATABASE_URL: "  " })).toBe(
      DEFAULT_TEST_DATABASE_URL,
    );
  });

  it("defaults to the pulse_test database of the documented local setup", () => {
    expect(DEFAULT_TEST_DATABASE_URL).toBe(
      "postgres://pulse:pulse@localhost:5432/pulse_test",
    );
  });
});
