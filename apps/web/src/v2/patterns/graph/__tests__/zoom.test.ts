// @vitest-environment node
import { describe, expect, it } from "vitest";

import { FIT_MAX_ZOOM, ZOOM_MAX, ZOOM_MIN, clampZoom, fitZoom, isZoom } from "../zoom";

// Zoom numbers shared by the viewport and both engines (ALY-70.5, AC-07).
describe("graph zoom numbers", () => {
  it("fits a graph box in a surface with padding, never past 100%", () => {
    // (800 - 48) / 1000 = 0.752 wide wins over (600 - 48) / 400 = 1.38 high.
    expect(fitZoom(1000, 400, 800, 600)).toBe(0.752);
    expect(fitZoom(10, 10, 800, 600)).toBe(FIT_MAX_ZOOM);
    expect(fitZoom(1e6, 1e6, 800, 600)).toBe(ZOOM_MIN);
    // A single node (zero-size box) fits at 100%.
    expect(fitZoom(0, 0, 800, 600)).toBe(FIT_MAX_ZOOM);
  });

  it("fits nothing unless every size is finite and the surface has room", () => {
    const cases: [number, number, number, number][] = [
      [Number.NaN, 10, 800, 600],
      [10, Number.POSITIVE_INFINITY, 800, 600],
      [10, 10, Number.NaN, 600],
      [10, 10, 800, Number.NEGATIVE_INFINITY],
      [10, 10, 40, 600],
      [10, 10, 0, 0],
    ];
    for (const [width, height, viewWidth, viewHeight] of cases) {
      expect(fitZoom(width, height, viewWidth, viewHeight), String([width, height, viewWidth, viewHeight])).toBeUndefined();
    }
  });

  it("clamps and rounds zooms; only finite positive numbers are zooms", () => {
    expect(clampZoom(10)).toBe(ZOOM_MAX);
    expect(clampZoom(0.01)).toBe(ZOOM_MIN);
    expect(clampZoom(1.23456)).toBe(1.235);
    for (const value of [Number.NaN, 0, -1, Number.POSITIVE_INFINITY, "1"]) expect(isZoom(value), String(value)).toBe(false);
    expect(isZoom(0.5)).toBe(true);
  });
});
