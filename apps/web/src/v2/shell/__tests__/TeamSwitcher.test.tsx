import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { paletteStore } from "../palette-store";
import { TeamSwitcher } from "../TeamSwitcher";

const mockSwitchTeam = vi.fn();
const env = vi.hoisted(() => ({
  teams: [
    { id: "t1", name: "Alpha", prefix: "AL", role: "owner" },
    { id: "t2", name: "Beta", prefix: "BT", role: "member" },
  ] as Array<{ id: string; name: string; prefix: string; role: string }>,
  plan: "free" as string,
}));

vi.mock("@/contexts/auth.context", () => ({
  useAuth: () => ({ teams: env.teams, currentTeamId: "t1",
    switchTeam: mockSwitchTeam,
    tenant: { plan: { type: env.plan } },
  }),
}));

describe("TeamSwitcher", () => {
  beforeEach(() => {
    mockSwitchTeam.mockClear();
    env.plan = "free";
    paletteStore.reset();
    env.teams = [
      { id: "t1", name: "Alpha", prefix: "AL", role: "owner" },
      { id: "t2", name: "Beta", prefix: "BT", role: "member" },
    ];
  });

  it("renders current team name and prefix", () => {
    render(<TeamSwitcher />);
    expect(screen.getByText("Alpha")).toBeInTheDocument();
    expect(screen.getByText("AL")).toBeInTheDocument();
  });

  it("hides text when collapsed", () => {
    render(<TeamSwitcher collapsed />);
    expect(screen.queryByText("Alpha")).not.toBeInTheDocument();
  });

  it("is a static tile without a dropdown for a single team", () => {
    env.teams = [env.teams[0]];
    render(<TeamSwitcher />);
    expect(screen.getByText("Alpha")).toBeInTheDocument();
    expect(screen.getByText("AL")).toBeInTheDocument();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("lists teams with their role and calls switchTeam once with the id, then clears the palette", async () => {
    paletteStore.setQuery("stale");
    paletteStore.openPalette();
    render(<TeamSwitcher />);
    await userEvent.click(screen.getByRole("button", { name: "Switch team" }));
    expect(screen.getByText("owner")).toBeInTheDocument();
    expect(screen.getByText("member")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("option", { name: /Beta/ }));
    expect(mockSwitchTeam).toHaveBeenCalledTimes(1);
    expect(mockSwitchTeam).toHaveBeenCalledWith("t2");
    expect(paletteStore.getState().open).toBe(false);
    expect(paletteStore.getState().query).toBe("");
  });

  it("does not switch when the current team is picked", async () => {
    render(<TeamSwitcher />);
    await userEvent.click(screen.getByRole("button", { name: "Switch team" }));
    await userEvent.click(screen.getByRole("option", { name: /Alpha/ }));
    expect(mockSwitchTeam).not.toHaveBeenCalled();
  });

  describe("create-team entry (ALY-239 AC-03)", () => {
    const CREATE = /new team|create|add team|manage teams/i;

    it.each(["free", "pro"])("lists and switches teams with no create entry on the %s plan", async (plan) => {
      env.plan = plan;
      render(<TeamSwitcher />);
      await userEvent.click(screen.getByRole("button", { name: "Switch team" }));
      expect(screen.getAllByRole("option")).toHaveLength(2);
      expect(screen.queryByText(CREATE)).toBeNull();
      expect(screen.queryByRole("button", { name: CREATE })).toBeNull();
      expect(screen.queryByRole("menuitem")).toBeNull();
      await userEvent.click(screen.getByRole("option", { name: /Beta/ }));
      expect(mockSwitchTeam).toHaveBeenCalledWith("t2");
    });

    it.each(["free", "pro"])("single team static tile has no create entry on the %s plan", (plan) => {
      env.plan = plan;
      env.teams = [env.teams[0]];
      render(<TeamSwitcher />);
      expect(screen.queryByText(CREATE)).toBeNull();
      expect(screen.queryByRole("button")).toBeNull();
      expect(screen.queryByRole("link")).toBeNull();
    });
  });
});
