import { describe, expect, it } from "vitest";
import { canonicalHost, hostMatchesDomain } from "@/lib/ingest/host";

describe("canonicalHost", () => {
  it.each([
    ["example.com", "example.com"],
    ["WWW.Example.COM", "example.com"],
    ["www.example.com.", "example.com"],
    ["example.com.", "example.com"],
    ["www.co.uk", "co.uk"],
    // No dotted name would remain, so the label is the name itself.
    ["www.com", "www.com"],
    ["blog.example.com", "blog.example.com"],
    ["www.www.example.com", "www.example.com"],
  ])("%s -> %s", (input, expected) => {
    expect(canonicalHost(input)).toBe(expected);
  });
});

describe("hostMatchesDomain", () => {
  it("treats the apex and its www alias as one site, in both directions", () => {
    expect(hostMatchesDomain("www.example.com", "example.com")).toBe(true);
    expect(hostMatchesDomain("example.com", "www.example.com")).toBe(true);
    expect(hostMatchesDomain("example.com", "example.com")).toBe(true);
  });

  it("does not match other subdomains or look-alike hosts", () => {
    expect(hostMatchesDomain("blog.example.com", "example.com")).toBe(false);
    expect(hostMatchesDomain("wwwexample.com", "example.com")).toBe(false);
    expect(hostMatchesDomain("www.example.com.evil.net", "example.com")).toBe(
      false,
    );
    expect(hostMatchesDomain("example.co", "example.com")).toBe(false);
  });

  it("never matches an empty host", () => {
    expect(hostMatchesDomain("", "example.com")).toBe(false);
    expect(hostMatchesDomain("example.com", "")).toBe(false);
  });
});
