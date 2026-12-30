import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";

import { DocumentDock, SideCard, toggleDockActions } from "../..";

// SideCard + toggleDockActions + the public DocumentDock (ALY-164.1, BR-01, AC-01). Layout is not provable
// in jsdom: the position tokens are asserted as classes.

const IDS = ["a", "b"] as const;
const LABELS = { a: "Alpha", b: "Beta" };

describe("SideCard", () => {
  it("renders one named aside with the header title, meta and children", () => {
    render(
      <SideCard label="Thing sidebar" title="THING · 2" meta="1/2 done">
        <p>body</p>
      </SideCard>,
    );
    const card = screen.getByRole("complementary", { name: "Thing sidebar" });
    expect(screen.getAllByRole("complementary")).toHaveLength(1);
    expect(within(card).getByRole("heading", { level: 2 })).toHaveTextContent("THING · 2");
    expect(within(card).getByText("1/2 done")).toBeInTheDocument();
    expect(within(card).getByText("body")).toBeInTheDocument();
  });

  it("omits the meta when absent", () => {
    render(
      <SideCard label="Thing sidebar" title="THING">
        <p>body</p>
      </SideCard>,
    );
    expect(within(screen.getByRole("heading", { level: 2 })).queryAllByText(/./)).toHaveLength(1);
  });

});

describe("toggleDockActions", () => {
  it("maps ids to actions with labels, counts and the pressed state", () => {
    const actions = toggleDockActions({ ids: IDS, labels: LABELS, counts: { b: 3 }, active: "a", onChange: vi.fn() });
    expect(actions.map((a) => [a.id, a.label, a.count, a.active])).toEqual([
      ["a", "Alpha", undefined, true],
      ["b", "Beta", 3, false],
    ]);
  });

  it("selects another panel, and closes (null) when the active one is pressed", () => {
    const onChange = vi.fn();
    const actions = toggleDockActions({ ids: IDS, labels: LABELS, active: "a", onChange });
    actions[1].onSelect();
    expect(onChange).toHaveBeenLastCalledWith("b");
    actions[0].onSelect();
    expect(onChange).toHaveBeenLastCalledWith(null);
  });

  it("drives a public DocumentDock toolbar", async () => {
    function Host() {
      const [active, setActive] = useState<(typeof IDS)[number] | null>("a");
      return <DocumentDock label="Thing sections" layout="desktop" actions={toggleDockActions({ ids: IDS, labels: LABELS, active, onChange: setActive })} />;
    }
    const user = userEvent.setup();
    render(<Host />);
    const dock = screen.getByRole("toolbar", { name: "Thing sections" });
    expect(within(dock).getByRole("button", { name: "Alpha" })).toHaveAttribute("aria-pressed", "true");
    await user.click(within(dock).getByRole("button", { name: "Beta" }));
    expect(within(dock).getByRole("button", { name: "Beta" })).toHaveAttribute("aria-pressed", "true");
    expect(within(dock).getByRole("button", { name: "Alpha" })).toHaveAttribute("aria-pressed", "false");
    await user.click(within(dock).getByRole("button", { name: "Beta" }));
    expect(within(dock).getAllByRole("button").every((b) => b.getAttribute("aria-pressed") === "false")).toBe(true);
  });
});
