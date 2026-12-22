// @vitest-environment jsdom
import { render } from "@testing-library/react";
import type uPlotType from "uplot";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TimeseriesChart } from "@/components/dashboard/TimeseriesChart";

const created = vi.hoisted(() => {
  // uPlot reads the device pixel ratio through matchMedia when it loads.
  window.matchMedia ??= () =>
    ({ matches: false, addEventListener() {} }) as unknown as MediaQueryList;
  return [] as uPlotType.Options[];
});

vi.mock("uplot", async (importActual) => {
  const actual = (await importActual<{ default: typeof uPlotType }>()).default;
  class FakePlot {
    static tzDate = actual.tzDate;
    constructor(options: uPlotType.Options) {
      created.push(options);
    }
    setSize() {}
    destroy() {}
  }
  return { default: FakePlot };
});
vi.mock("uplot/dist/uPlot.min.css", () => ({}));

const originalTz = process.env.TZ;

afterEach(() => {
  process.env.TZ = originalTz;
  created.length = 0;
  vi.unstubAllGlobals();
});

describe("TimeseriesChart", () => {
  it("labels UTC buckets in UTC whatever the browser's zone", () => {
    process.env.TZ = "America/New_York";
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        disconnect() {}
      },
    );

    render(
      <TimeseriesChart
        interval="day"
        points={[{ bucket: "2026-12-20", pageviews: 3, visitors: 2 }]}
      />,
    );

    // Without tzDate, uPlot reads timestamps as local dates.
    const toDate = created[0]!.tzDate ?? ((ts: number) => new Date(ts * 1000));
    const shown = toDate(Date.UTC(2026, 11, 20) / 1000);
    expect([shown.getFullYear(), shown.getMonth(), shown.getDate()]).toEqual([
      2026, 11, 20,
    ]);
    expect(shown.getHours()).toBe(0);
  });
});
