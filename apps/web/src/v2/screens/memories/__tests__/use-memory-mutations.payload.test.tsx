import { act, renderHook } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { queryKeys } from "@/lib/query-keys";
import { createTestQueryClient } from "@/test/query-client";

// QA-018 end to end: real hooks and the REAL memoryService, only the shared api layer is mocked, so the
// request bodies the API receives cannot drift behind a mocked service.
const mockApi = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() }));
vi.mock("@/services/api", () => ({ default: mockApi }));
vi.mock("sonner", async (importOriginal) => ({
  ...(await importOriginal<typeof import("sonner")>()),
  toast: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }),
}));

import { useMemoryMutations } from "../use-memory-mutations";

const stored = { id: "m1", title: "T", content: "c", tags: ["a"], importance: "medium", status: "active", accessCount: 0, createdAt: "", updatedAt: "" };
const raw = { id: "m1", title: "T", content: "c", tags: ["a"], importance: "medium", status: "active", access_count: 0, created_at: "", updated_at: "" };

function setup() {
  const client = createTestQueryClient();
  client.setQueryData(queryKeys.memories.detail("m1"), stored);
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  return renderHook(() => useMemoryMutations(), { wrapper });
}

const patchBody = () => mockApi.patch.mock.calls[0]![1] as Record<string, unknown>;

beforeEach(() => {
  vi.clearAllMocks();
  mockApi.patch.mockResolvedValue({ data: { data: raw } });
  mockApi.post.mockResolvedValue({ data: { data: { ...raw, action: "created", memoryId: "m1" } } });
  mockApi.get.mockResolvedValue({ data: { data: [] } });
});

describe("memory request bodies through the real service (QA-018)", () => {
  it("a changed importance patches only priority_score", async () => {
    const { result } = setup();
    await act(async () => {
      await result.current.update("m1", { importance: "high" });
    });
    expect(mockApi.patch.mock.calls[0]![0]).toBe("/api/memories/m1");
    expect(patchBody()).toEqual({ priority_score: 0.7 });
  });

  it("an explicit current importance decides priority_score even with an empty cache (D-31)", async () => {
    const { result } = setup();
    await act(async () => {
      await result.current.update("zzz", { importance: "high" }, { current: "medium" });
    });
    expect(patchBody()).toEqual({ priority_score: 0.7 });
    mockApi.patch.mockClear();
    await act(async () => {
      await result.current.update("zzz", { importance: "high", title: "x" }, { current: "high" });
    });
    expect(patchBody()).toEqual({ title: "x" });
  });

  it("an unchanged importance sends no priority_score and no importance", async () => {
    const { result } = setup();
    await act(async () => {
      await result.current.update("m1", { importance: "medium", title: "x" });
    });
    expect(patchBody()).toEqual({ title: "x" });
  });

  it("an update body never contains importance or status", async () => {
    const { result } = setup();
    await act(async () => {
      await result.current.update("m1", { importance: "low", status: "archived", title: "x" });
    });
    expect(Object.keys(patchBody())).not.toContain("importance");
    expect(Object.keys(patchBody())).not.toContain("status");
  });

  it("an ifMatch update sends the exact ISO string as the If-Match header; without it no header (ALY-135.3, D-04)", async () => {
    const { result } = setup();
    const iso = "2026-10-19T12:34:56.789Z";
    await act(async () => {
      await result.current.update("m1", { content: "new body" }, { current: "medium", ifMatch: iso });
    });
    expect(patchBody()).toEqual({ content: "new body" });
    expect(mockApi.patch.mock.calls[0]![2]).toEqual({ headers: { "If-Match": iso } });
    mockApi.patch.mockClear();
    await act(async () => {
      await result.current.update("m1", { title: "x" });
    });
    expect(mockApi.patch.mock.calls[0]![2]).toEqual({ headers: {} });
  });

  it("create posts only title, content and tags (plus sector when set)", async () => {
    const { result } = setup();
    await act(async () => {
      await result.current.create({ title: "N", content: "b", tags: ["a"], importance: "high" });
    });
    expect(mockApi.post.mock.calls[0]![0]).toBe("/api/memories/save");
    expect(Object.keys(mockApi.post.mock.calls[0]![1] as object).sort()).toEqual(["content", "tags", "title"]);
    mockApi.post.mockClear();
    await act(async () => {
      await result.current.create({ title: "N", content: "b", tags: ["a"], sector: "decisions" });
    });
    expect(Object.keys(mockApi.post.mock.calls[0]![1] as object).sort()).toEqual(["content", "sector", "tags", "title"]);
  });
});
