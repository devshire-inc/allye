import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it } from "vitest";

import { HomeViewHeader } from "../HomeViewHeader";
import { formatSynced, parseHomeView, useHomeView } from "../home-view";
import { LocationProbe } from "./LocationProbe";

function Host({ syncedAt, teamName }: { syncedAt?: number; teamName?: string }) {
  const { view, setView } = useHomeView();
  return <HomeViewHeader view={view} onViewChange={setView} syncedAt={syncedAt} teamName={teamName} teamPrefix="ALLY" />;
}

function renderAt(url: string, props: { syncedAt?: number; teamName?: string } = {}) {
  return render(
    <MemoryRouter initialEntries={[url]}>
      <Host {...props} />
      <LocationProbe />
    </MemoryRouter>,
  );
}

describe("parseHomeView", () => {
  it("maps me to Me and everything else to Team", () => {
    expect(parseHomeView("me")).toBe("me");
    expect(parseHomeView(null)).toBe("team");
    expect(parseHomeView(undefined)).toBe("team");
    expect(parseHomeView("x")).toBe("team");
    expect(parseHomeView("ME")).toBe("team");
    expect(parseHomeView("")).toBe("team");
  });
});

describe("formatSynced", () => {
  it("counts seconds, minutes and hours from the client timestamp", () => {
    const now = 1_000_000_000;
    expect(formatSynced(undefined, now)).toBeNull();
    expect(formatSynced(now - 40_000, now)).toBe("synced 40s ago");
    expect(formatSynced(now - 5 * 60_000, now)).toBe("synced 5m ago");
    expect(formatSynced(now - 3 * 3_600_000, now)).toBe("synced 3h ago");
    expect(formatSynced(now + 5_000, now)).toBe("synced 0s ago");
  });
});

describe("HomeViewHeader", () => {
  it("shows Team without a view param, and for an unknown value", () => {
    const first = renderAt("/");
    expect(screen.getByRole("heading", { level: 1, name: "pipeline" })).toBeInTheDocument();
    expect(screen.getByText("$ allye / home")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "team" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: "me" })).toHaveAttribute("aria-pressed", "false");
    first.unmount();
    renderAt("/?view=x");
    expect(screen.getByRole("heading", { level: 1, name: "pipeline" })).toBeInTheDocument();
  });

  it("shows Me for ?view=me with its eyebrow and title", () => {
    renderAt("/?view=me");
    expect(screen.getByRole("heading", { level: 1, name: "pipeline · me" })).toBeInTheDocument();
    expect(screen.getByText("$ allye / home?view=me")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "me" })).toHaveAttribute("aria-pressed", "true");
  });

  it("toggles through the URL, keeps other params and never persists", async () => {
    renderAt("/home?todo=abc");
    await userEvent.click(screen.getByRole("button", { name: "me" }));
    expect(screen.getByTestId("location")).toHaveTextContent("/home");
    const search = new URLSearchParams(screen.getByTestId("search").textContent ?? "");
    expect(search.get("view")).toBe("me");
    expect(search.get("todo")).toBe("abc");
    expect(screen.getByRole("heading", { level: 1, name: "pipeline · me" })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "team" }));
    expect(screen.getByTestId("search")).toHaveTextContent("?todo=abc");
    expect(window.localStorage.length).toBe(0);
  });

  it("is operable by keyboard as a labelled group of toggle buttons", async () => {
    renderAt("/");
    expect(screen.getByRole("group", { name: "View" })).toBeInTheDocument();
    await userEvent.tab();
    expect(screen.getByRole("button", { name: "team" })).toHaveFocus();
    await userEvent.tab();
    await userEvent.keyboard("{Enter}");
    expect(screen.getByRole("button", { name: "me" })).toHaveAttribute("aria-pressed", "true");
  });

  it("draws no synced text without a timestamp and no chip without a team", () => {
    renderAt("/");
    expect(screen.queryByText(/synced/)).not.toBeInTheDocument();
    expect(screen.queryByText("ALLY")).not.toBeInTheDocument();
  });
});
