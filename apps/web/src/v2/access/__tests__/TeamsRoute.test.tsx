import { render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { TeamsRoute } from "../TeamsRoute";

const mockUseAuth = vi.fn();
vi.mock("@/contexts/auth.context", () => ({ useAuth: () => mockUseAuth() }));

function renderAt(tenant: unknown) {
  mockUseAuth.mockReturnValue({ tenant });
  return render(
    <MemoryRouter initialEntries={["/team"]}>
      <Routes>
        <Route path="/" element={<p>home page</p>} />
        <Route
          path="/team"
          element={
            <TeamsRoute>
              <p>team page</p>
            </TeamsRoute>
          }
        />
      </Routes>
    </MemoryRouter>,
  );
}

describe("TeamsRoute", () => {
  beforeEach(() => mockUseAuth.mockReset());

  it("redirects to Home on the free plan without rendering the page", () => {
    renderAt({ plan: { id: "1", name: "Free", type: "free" } });
    expect(screen.getByText("home page")).toBeInTheDocument();
    expect(screen.queryByText("team page")).not.toBeInTheDocument();
  });
  it("renders the page on a non-free plan", () => {
    renderAt({ plan: { id: "2", name: "Owner", type: "owner" } });
    expect(screen.getByText("team page")).toBeInTheDocument();
  });
  it("fails open when the plan is unknown", () => {
    renderAt(undefined);
    expect(screen.getByText("team page")).toBeInTheDocument();
  });
});
