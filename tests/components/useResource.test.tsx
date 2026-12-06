// @vitest-environment jsdom
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useResource } from "@/components/dashboard/useResource";

function respond(body: unknown, ok = true): Promise<Response> {
  return Promise.resolve({
    ok,
    status: ok ? 200 : 500,
    json: async () => body,
  } as Response);
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("useResource", () => {
  it("loads, then keeps the last data visible while a reload is in flight", async () => {
    let resolveSecond: (r: Response) => void = () => {};
    const fetchMock = vi
      .fn()
      .mockImplementationOnce(() => respond({ n: 1 }))
      .mockImplementationOnce(
        () => new Promise<Response>((r) => (resolveSecond = r)),
      );
    vi.stubGlobal("fetch", fetchMock);

    const { result } = renderHook(() => useResource<{ n: number }>("/api/x"));
    expect(result.current.loading).toBe(true);
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.data).toEqual({ n: 1 });

    act(() => result.current.reload());
    expect(result.current.loading).toBe(true);
    expect(result.current.data).toEqual({ n: 1 });

    await act(async () => resolveSecond(await respond({ n: 2 })));
    expect(result.current).toMatchObject({
      loading: false,
      error: false,
      data: { n: 2 },
    });
  });

  it("reports an error and clears it on a successful retry", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockImplementationOnce(() => respond(null, false))
        .mockImplementationOnce(() => respond({ n: 3 })),
    );

    const { result } = renderHook(() => useResource<{ n: number }>("/api/x"));
    await waitFor(() => expect(result.current.error).toBe(true));
    expect(result.current.loading).toBe(false);

    act(() => result.current.reload());
    expect(result.current.error).toBe(false);
    await waitFor(() => expect(result.current.data).toEqual({ n: 3 }));
    expect(result.current.error).toBe(false);
  });
});
