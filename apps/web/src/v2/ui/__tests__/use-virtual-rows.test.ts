import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ROW_HEIGHT_CLASS, useVirtualRows, warnDuplicates, type RowHeight } from "../use-virtual-rows";
import { installMatchMedia } from "./virtual-viewport";

const rows = (n: number) => Array.from({ length: n }, (_, i) => i);
const key = (n: number) => String(n);

describe("useVirtualRows", () => {
  afterEach(() => vi.restoreAllMocks());

  it("virtualizes strictly above the threshold and sanitizes it", () => {
    const at = (n: number, virtualizeAbove?: number) =>
      renderHook(() => useVirtualRows({ rows: rows(n), getRowKey: key, rowHeight: 40, virtualizeAbove })).result.current
        .virtualized;
    expect(at(100)).toBe(false);
    expect(at(101)).toBe(true);
    expect(at(101, Number.NaN)).toBe(true);
    expect(at(100, Number.POSITIVE_INFINITY)).toBe(false);
    expect(at(11, 10)).toBe(true);
  });

  it("falls back to the default row height for an invalid value", () => {
    const { result } = renderHook(() =>
      useVirtualRows({ rows: rows(3), getRowKey: key, rowHeight: Number.NaN as unknown as RowHeight }),
    );
    expect(result.current.rowHeight).toBe(40);
  });

  it("returns the row height steps as token classes", () => {
    expect(ROW_HEIGHT_CLASS).toEqual({ 32: "h-ay-32", 40: "h-ay-40", 52: "h-ay-52" });
  });

  it("raises interactive rows to 52 on coarse pointers and listens for changes", () => {
    const media = installMatchMedia(false);
    try {
      const { result } = renderHook(() =>
        useVirtualRows({ rows: rows(3), getRowKey: key, rowHeight: 32, keyboardNav: true }),
      );
      expect(result.current.rowHeight).toBe(32);
      act(() => media.setCoarse(true));
      expect(result.current.rowHeight).toBe(52);
    } finally {
      media.restore();
    }
  });

  it("does not raise non-interactive rows on coarse pointers", () => {
    const media = installMatchMedia(true);
    try {
      const { result } = renderHook(() => useVirtualRows({ rows: rows(3), getRowKey: key, rowHeight: 32 }));
      expect(result.current.rowHeight).toBe(32);
    } finally {
      media.restore();
    }
  });

  it("warnDuplicates warns once for repeated keys and not for unique ones", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    warnDuplicates("X", ["a", "b"]);
    expect(warn).not.toHaveBeenCalled();
    warnDuplicates("X", ["a", "b", "a", "b"]);
    expect(warn).toHaveBeenCalledTimes(1);
  });
});
