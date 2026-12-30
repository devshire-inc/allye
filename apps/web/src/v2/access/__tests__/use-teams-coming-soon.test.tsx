import { renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useTeamsComingSoon } from "../use-teams-coming-soon";

const mockUseAuth = vi.fn();
vi.mock("@/contexts/auth.context", () => ({ useAuth: () => mockUseAuth() }));

function run(tenant: unknown): boolean {
  mockUseAuth.mockReturnValue({ tenant });
  return renderHook(() => useTeamsComingSoon()).result.current;
}

describe("useTeamsComingSoon", () => {
  beforeEach(() => mockUseAuth.mockReset());

  it("is true only for an explicit free plan", () => {
    expect(run({ plan: { id: "1", name: "Free", type: "free" } })).toBe(true);
  });
  it("is false for a paid plan", () => {
    expect(run({ plan: { id: "2", name: "Pro", type: "pro" } })).toBe(false);
  });
  it("is false for an unrelated string such as owner", () => {
    expect(run({ plan: { id: "2", name: "x", type: "owner" } })).toBe(false);
  });
  it("is false when the plan is missing", () => {
    expect(run({ id: "t" })).toBe(false);
  });
  it("is false when the tenant is undefined or null", () => {
    expect(run(undefined)).toBe(false);
    expect(run(null)).toBe(false);
  });
});
