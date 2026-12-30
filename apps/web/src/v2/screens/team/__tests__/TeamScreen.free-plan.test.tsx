import { render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";

import TeamScreen from "../TeamScreen";

vi.mock("@/contexts/auth.context", () => ({
  useAuth: () => ({ tenant: { plan: { id: "1", name: "Free", type: "free" } } }),
}));
vi.mock("../hooks/use-team-members", () => ({
  useTeamMembers: () => {
    throw new Error("Team data must not load on the free plan");
  },
}));

describe("TeamScreen on the free plan", () => {
  it("redirects to Home without mounting the page or loading data", () => {
    render(
      <MemoryRouter initialEntries={["/team"]}>
        <Routes>
          <Route path="/" element={<p>home page</p>} />
          <Route path="/team" element={<TeamScreen />} />
        </Routes>
      </MemoryRouter>,
    );
    expect(screen.getByText("home page")).toBeInTheDocument();
  });
});
