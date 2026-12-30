import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { closeCreateFlow, getCreateFlowRequest, useCreateFlow } from "../create/create-flow";

afterEach(() => {
  act(() => closeCreateFlow());
});

describe("create flow store (ALY-72.1 contract)", () => {
  it("starts closed and opens each kind with its arguments", () => {
    const { result } = renderHook(() => useCreateFlow());
    expect(result.current.request).toBeNull();

    act(() => result.current.openProject());
    expect(result.current.request).toEqual({ kind: "project" });

    act(() => result.current.openEpic({ projectKey: "ALY" }));
    expect(result.current.request).toEqual({ kind: "epic", projectKey: "ALY" });

    act(() => result.current.openSpec({ projectKey: "ALY", epicKey: "ALY-3" }));
    expect(result.current.request).toEqual({ kind: "spec", projectKey: "ALY", epicKey: "ALY-3" });

    act(() => result.current.openSpec({ projectKey: "ALY" }));
    expect(result.current.request).toEqual({ kind: "spec", projectKey: "ALY", epicKey: undefined });

    act(() => result.current.openTask({ projectKey: "ALY", specKey: "ALY-7" }));
    expect(result.current.request).toEqual({ kind: "task", projectKey: "ALY", specKey: "ALY-7" });
    act(() => result.current.openTask({ projectKey: "ALY", specKey: "ALY-7", refs: ["AC-02"] }));
    expect(result.current.request).toEqual({ kind: "task", projectKey: "ALY", specKey: "ALY-7", refs: ["AC-02"] });

    act(() => result.current.close());
    expect(result.current.request).toBeNull();
  });

  it("shares the request between every consumer", () => {
    const opener = renderHook(() => useCreateFlow());
    const host = renderHook(() => useCreateFlow());
    act(() => opener.result.current.openTask({ projectKey: "ALY", specKey: "ALY-7" }));
    expect(host.result.current.request).toEqual({ kind: "task", projectKey: "ALY", specKey: "ALY-7" });
    expect(getCreateFlowRequest()).toEqual({ kind: "task", projectKey: "ALY", specKey: "ALY-7" });
  });
});
