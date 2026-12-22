import { NextRequest } from "next/server";
import { describe, expect, it } from "vitest";
import { readBodyCapped, readJsonCapped } from "@/lib/http/body";

function streamed(
  chunk: string,
  max: number,
): {
  req: NextRequest;
  pulls: () => number;
} {
  let pulls = 0;
  const bytes = new TextEncoder().encode(chunk);
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulls += 1;
      if (pulls > max) controller.close();
      else controller.enqueue(bytes);
    },
  });
  const init = { method: "POST", body, duplex: "half" as const };
  const req = new NextRequest("http://localhost:3000/x", init);
  return { req, pulls: () => pulls };
}

function posted(body: string, headers: Record<string, string> = {}) {
  return new NextRequest("http://localhost:3000/x", {
    method: "POST",
    headers,
    body,
  });
}

describe("readBodyCapped", () => {
  it("returns a body at the limit", async () => {
    await expect(readBodyCapped(posted("a".repeat(64)), 64)).resolves.toBe(
      "a".repeat(64),
    );
  });

  it("refuses a declared Content-Length over the limit", async () => {
    const req = posted("{}", { "content-length": "100000" });
    await expect(readBodyCapped(req, 64)).resolves.toBeNull();
  });

  it("stops reading a chunked body once it passes the limit", async () => {
    const { req, pulls } = streamed("a".repeat(100), 100_000);
    await expect(readBodyCapped(req, 1024)).resolves.toBeNull();
    expect(pulls()).toBeLessThan(20);
  });

  it("reads an absent body as empty", async () => {
    const req = new NextRequest("http://localhost:3000/x", { method: "POST" });
    await expect(readBodyCapped(req, 64)).resolves.toBe("");
  });
});

describe("readJsonCapped", () => {
  it("parses JSON within the limit", async () => {
    await expect(readJsonCapped(posted('{"a":1}'), 64)).resolves.toEqual({
      ok: true,
      value: { a: 1 },
    });
  });

  it("tells an oversized body from malformed JSON", async () => {
    await expect(readJsonCapped(posted("x".repeat(65)), 64)).resolves.toEqual({
      ok: false,
      reason: "too_large",
    });
    await expect(readJsonCapped(posted("{nope"), 64)).resolves.toEqual({
      ok: false,
      reason: "invalid",
    });
    await expect(readJsonCapped(posted(""), 64)).resolves.toEqual({
      ok: false,
      reason: "invalid",
    });
  });
});
