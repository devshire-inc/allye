import { fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { installLayout } from "../../board/__tests__/media";
import { Harness } from "./harness";
import { makeSpies } from "./helpers";

// Bounded Composer (ALY-176, AC-02, AC-05, AC-06, BR-02..BR-05): the New spec epic row with many epics is
// searchable and capped, long labels truncate, and the phone sheet pins its header (close X) and submit.

const EPICS = Array.from({ length: 150 }, (_, i) => ({
  value: `e${i}`,
  label: i === 0 ? "ALY-1 · An extremely long epic title that cannot fit a four hundred pixel wide phone" : `ALY-${i + 1} · Epic ${i + 1}`,
}));

let restore: () => void;
afterEach(() => restore());

function renderEpicComposer() {
  return render(
    <Harness
      spies={makeSpies()}
      initialOpen
      overrides={{ fields: [{ id: "epic_id", label: "EPIC", value: "e5", onChange: () => {}, options: EPICS }] }}
    />,
  );
}

describe("Composer epic picker on a phone", () => {
  beforeEach(() => {
    restore = installLayout("mobile");
  });

  it("caps the chips, keeps the selected epic visible and searches locally (AC-06, BR-05)", async () => {
    renderEpicComposer();
    const sheet = await screen.findByRole("dialog", { name: "new spec" });
    const row = within(sheet).getByRole("radiogroup", { name: "EPIC" });
    expect(within(row).getAllByRole("radio").length).toBeLessThanOrEqual(8);
    expect(within(row).getByRole("radio", { name: "ALY-6 · Epic 6" })).toHaveAttribute("aria-checked", "true");
    fireEvent.change(within(sheet).getByRole("textbox", { name: "Search epic" }), { target: { value: "epic 120" } });
    expect(within(sheet).getByRole("radio", { name: "ALY-120 · Epic 120" })).toBeInTheDocument();
    fireEvent.change(within(sheet).getByRole("textbox", { name: "Search epic" }), { target: { value: "nothing" } });
    expect(within(sheet).getByText("No matches")).toBeInTheDocument();
  });

  it("truncates a long epic label with its title (BR-04)", async () => {
    renderEpicComposer();
    const sheet = await screen.findByRole("dialog", { name: "new spec" });
    const radio = within(sheet).getByRole("radio", { name: /An extremely long epic title/ });
    expect(radio).toHaveClass("min-w-ay-0", "max-w-full");
    expect(radio.firstElementChild).toHaveAttribute("title", expect.stringContaining("An extremely long"));
  });

});

describe("Composer epic search inside the form", () => {
  beforeEach(() => {
    restore = installLayout("mobile");
  });

  it("Enter in the search does not submit the form and the checked epic stays visible", async () => {
    const spies = makeSpies();
    render(
      <Harness
        spies={spies}
        initialOpen
        initialTitle="A spec"
        overrides={{ fields: [{ id: "epic_id", label: "EPIC", value: "e5", onChange: () => {}, options: EPICS }] }}
      />,
    );
    const sheet = await screen.findByRole("dialog", { name: "new spec" });
    const search = within(sheet).getByRole("textbox", { name: "Search epic" });
    fireEvent.change(search, { target: { value: "epic 120" } });
    expect(fireEvent.keyDown(search, { key: "Enter" })).toBe(false);
    expect(within(sheet).getByRole("radio", { name: "ALY-6 · Epic 6" })).toHaveAttribute("aria-checked", "true");
    expect(spies.onSubmit).not.toHaveBeenCalled();
  });
});
