import { createElement, type ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { useHookCredentials } from "@/hooks/use-hook-credentials";
import { queryKeys } from "@/lib/query-keys";
import { hookCredentialsService } from "@/services/hook-credentials.service";

vi.mock("@/services/hook-credentials.service", () => ({
  hookCredentialsService: { list: vi.fn(), revoke: vi.fn() },
}));

function setup() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(QueryClientProvider, { client }, children);
  return { client, wrapper };
}

describe("useHookCredentials", () => {
  beforeEach(() => vi.clearAllMocks());

  it("lists credentials under queryKeys.devices.list()", async () => {
    const devices = [{ id: "d1" }];
    vi.mocked(hookCredentialsService.list).mockResolvedValue(devices as never);
    const { client, wrapper } = setup();
    const { result } = renderHook(() => useHookCredentials(), { wrapper });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data).toEqual(devices);
    expect(client.getQueryData(queryKeys.devices.list())).toEqual(devices);
  });

  it("exposes the error when the list fails", async () => {
    vi.mocked(hookCredentialsService.list).mockRejectedValue(new Error("boom"));
    const { wrapper } = setup();
    const { result } = renderHook(() => useHookCredentials(), { wrapper });
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(result.current.error).toBeInstanceOf(Error);
  });
});
