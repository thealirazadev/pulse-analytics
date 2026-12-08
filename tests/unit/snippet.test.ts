// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const SNIPPET_PATH = resolve("public/p.js");
const code = readFileSync(SNIPPET_PATH, "utf8");

describe("snippet budget and safety", () => {
  it("is at most 1536 bytes", () => {
    expect(Buffer.byteLength(code, "utf8")).toBeLessThanOrEqual(1536);
  });

  it("never touches cookies or storage", () => {
    expect(code).not.toMatch(/cookie/i);
    expect(code).not.toMatch(/localStorage/i);
    expect(code).not.toMatch(/sessionStorage/i);
  });
});

describe("snippet behavior", () => {
  const beacon = vi.fn<(url: string, body?: BodyInit | null) => boolean>();
  const nativePush = history.pushState.bind(history);
  const nativeReplace = history.replaceState.bind(history);

  function installScript() {
    document.querySelectorAll("script[data-site]").forEach((el) => el.remove());
    const s = document.createElement("script");
    s.setAttribute("data-site", "pk_test0001");
    s.src = "https://app.example/p.js";
    document.body.appendChild(s);
  }

  function run() {
    new Function(code)();
  }

  function setPrerendering(value: boolean) {
    Object.defineProperty(document, "prerendering", {
      value,
      configurable: true,
    });
  }

  /**
   * Run the snippet and return the prerenderingchange handler it registered.
   * Calling the handler directly (instead of dispatching the event) keeps
   * listeners left over from earlier runs in this shared document out of it.
   */
  function runCapturingPrerenderHandler(): () => void {
    const spy = vi.spyOn(document, "addEventListener");
    run();
    const call = spy.mock.calls.find(([type]) => type === "prerenderingchange");
    spy.mockRestore();
    expect(call).toBeDefined();
    return call![1] as () => void;
  }

  function lastBody(): { sid: string; p: string } {
    const call = beacon.mock.calls.at(-1)!;
    return JSON.parse(String(call[1]));
  }

  beforeEach(() => {
    beacon.mockReset().mockReturnValue(true);
    Object.defineProperty(navigator, "sendBeacon", {
      value: beacon,
      configurable: true,
    });
    Object.defineProperty(navigator, "doNotTrack", {
      value: null,
      configurable: true,
    });
    Object.defineProperty(navigator, "globalPrivacyControl", {
      value: undefined,
      configurable: true,
    });
    Object.defineProperty(navigator, "webdriver", {
      value: false,
      configurable: true,
    });
    setPrerendering(false);
    // undo any wrapping from a previous run before re-evaluating the snippet
    history.pushState = nativePush;
    history.replaceState = nativeReplace;
    history.replaceState({}, "", "/");
    document.body.innerHTML = "";
  });

  it("sends one beacon on load with the current path", () => {
    installScript();
    run();
    expect(beacon).toHaveBeenCalledTimes(1);
    const body = lastBody();
    expect(body.sid).toBe("pk_test0001");
    expect(body.p).toBe("/");
    expect(beacon.mock.calls[0]![0]).toBe("https://app.example/api/collect");
  });

  it("sends a beacon on pushState navigation", () => {
    installScript();
    run();
    history.pushState({}, "", "/pricing?x=1");
    expect(beacon).toHaveBeenCalledTimes(2);
    expect(lastBody().p).toBe("/pricing");
  });

  it("sends the document referrer with the landing pageview only", () => {
    Object.defineProperty(document, "referrer", {
      value: "https://www.google.com/",
      configurable: true,
    });
    try {
      installScript();
      run();
      expect(JSON.parse(String(beacon.mock.calls[0]![1])).r).toBe(
        "https://www.google.com/",
      );
      // In-app navigations came from the site itself, as in a multi-page
      // site, so they must not be credited to the external referrer again.
      history.pushState({}, "", "/pricing");
      history.pushState({}, "", "/docs");
      expect(beacon).toHaveBeenCalledTimes(3);
      for (const call of beacon.mock.calls.slice(1)) {
        expect(JSON.parse(String(call[1]))).not.toHaveProperty("r");
      }
    } finally {
      Object.defineProperty(document, "referrer", {
        value: "",
        configurable: true,
      });
    }
  });

  it("keeps the referrer for a prerendered page until it is shown", () => {
    Object.defineProperty(document, "referrer", {
      value: "https://news.example/",
      configurable: true,
    });
    try {
      setPrerendering(true);
      installScript();
      const onShown = runCapturingPrerenderHandler();
      setPrerendering(false);
      onShown();
      expect(beacon).toHaveBeenCalledTimes(1);
      expect(JSON.parse(String(beacon.mock.calls[0]![1])).r).toBe(
        "https://news.example/",
      );
    } finally {
      Object.defineProperty(document, "referrer", {
        value: "",
        configurable: true,
      });
    }
  });

  it("does not re-send for the same path", () => {
    installScript();
    run();
    history.pushState({}, "", "/");
    expect(beacon).toHaveBeenCalledTimes(1);
  });

  it("sends nothing when Do Not Track is enabled", () => {
    Object.defineProperty(navigator, "doNotTrack", {
      value: "1",
      configurable: true,
    });
    installScript();
    run();
    expect(beacon).not.toHaveBeenCalled();
  });

  it("sends nothing when Global Privacy Control is set", () => {
    Object.defineProperty(navigator, "globalPrivacyControl", {
      value: true,
      configurable: true,
    });
    installScript();
    run();
    expect(beacon).not.toHaveBeenCalled();
  });

  it("records a named custom event via the pulse API", () => {
    installScript();
    run();
    beacon.mockClear();
    (window as unknown as { pulse: (t: string, e: string) => void }).pulse(
      "event",
      "signup",
    );
    expect(beacon).toHaveBeenCalledTimes(1);
    const body = JSON.parse(String(beacon.mock.calls[0]![1]));
    expect(body).toEqual({ sid: "pk_test0001", n: "signup" });
    expect(beacon.mock.calls[0]![0]).toBe("https://app.example/api/collect");
  });

  it("ignores pulse calls with a wrong type or missing name", () => {
    installScript();
    run();
    beacon.mockClear();
    const p = (
      window as unknown as { pulse: (t?: string, e?: string) => void }
    ).pulse;
    p("event");
    p("nope", "signup");
    p();
    expect(beacon).not.toHaveBeenCalled();
  });

  it("defines pulse as a safe no-op under Do Not Track", () => {
    Object.defineProperty(navigator, "doNotTrack", {
      value: "1",
      configurable: true,
    });
    installScript();
    run();
    const w = window as unknown as { pulse: (t: string, e: string) => void };
    expect(typeof w.pulse).toBe("function");
    expect(() => w.pulse("event", "signup")).not.toThrow();
    expect(beacon).not.toHaveBeenCalled();
  });

  it("sends nothing from an automated (WebDriver) browser", () => {
    Object.defineProperty(navigator, "webdriver", {
      value: true,
      configurable: true,
    });
    installScript();
    run();
    history.pushState({}, "", "/pricing");
    (window as unknown as { pulse: (t: string, e: string) => void }).pulse(
      "event",
      "signup",
    );
    expect(beacon).not.toHaveBeenCalled();
  });

  it("waits for a prerendered page to be shown before counting it", () => {
    setPrerendering(true);
    installScript();
    const onShown = runCapturingPrerenderHandler();
    expect(beacon).not.toHaveBeenCalled();

    setPrerendering(false);
    onShown();
    expect(beacon).toHaveBeenCalledTimes(1);
    expect(lastBody().p).toBe("/");
  });

  it("drops custom events fired while the page is still prerendering", () => {
    setPrerendering(true);
    installScript();
    runCapturingPrerenderHandler();
    (window as unknown as { pulse: (t: string, e: string) => void }).pulse(
      "event",
      "signup",
    );
    expect(beacon).not.toHaveBeenCalled();
  });

  it("does not count a prerendered page that is never shown", () => {
    setPrerendering(true);
    installScript();
    runCapturingPrerenderHandler();
    history.pushState({}, "", "/pricing");
    expect(beacon).not.toHaveBeenCalled();
  });

  it("counts a page that was never prerendered exactly once", () => {
    installScript();
    const onShown = runCapturingPrerenderHandler();
    expect(beacon).toHaveBeenCalledTimes(1);
    // A stray prerenderingchange must not double count the same path.
    onShown();
    expect(beacon).toHaveBeenCalledTimes(1);
  });
});
