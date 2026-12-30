import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { hasDirtyWork } from "../../shared/dirty-work";
import { installLayout } from "../../board/__tests__/media";
import { Harness } from "./harness";
import { deferred, makeSpies } from "./helpers";

// ALY-292.2 (AC-04, D-03): an open Composer with unsaved values (or a submit in flight) joins the dirty-work
// registry, so the stale-chunk reload never drops it; pristine, closed or unmounted it does not.

let restore: () => void;
beforeEach(() => {
  restore = installLayout("desktop");
});
afterEach(() => restore());

async function openComposer(spies = makeSpies()) {
  const user = userEvent.setup();
  const utils = render(<Harness spies={spies} />);
  await user.click(screen.getByRole("button", { name: "Open composer" }));
  const dialog = await screen.findByRole("dialog", { name: "new spec" });
  const titleInput = within(dialog).getByRole("textbox", { name: "Title" });
  await waitFor(() => expect(titleInput).toHaveFocus());
  return { ...utils, user, spies, dialog, titleInput };
}

describe("Composer dirty work", () => {
  it("is clean while closed and while pristine", async () => {
    render(<Harness spies={makeSpies()} />);
    expect(hasDirtyWork()).toBe(false);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Open composer" }));
    await screen.findByRole("dialog", { name: "new spec" });
    expect(hasDirtyWork()).toBe(false);
  });

  it("is dirty once a value changed, and clean again when the caller closes it", async () => {
    const { titleInput } = await openComposer();
    fireEvent.change(titleInput, { target: { value: "Half written" } });
    expect(hasDirtyWork()).toBe(true);
    // The caller closes it on its own (navigation, a parent): the modal hides the button from the a11y tree.
    fireEvent.click(screen.getByRole("button", { name: "Close composer", hidden: true }));
    await waitFor(() => expect(hasDirtyWork()).toBe(false));
  });

  it("is clean again when the value goes back to its opening value", async () => {
    const { titleInput } = await openComposer();
    fireEvent.change(titleInput, { target: { value: "x" } });
    expect(hasDirtyWork()).toBe(true);
    fireEvent.change(titleInput, { target: { value: "" } });
    expect(hasDirtyWork()).toBe(false);
  });

  it("stays dirty while a submit is in flight and clears after it resolves", async () => {
    const pending = deferred();
    const spies = makeSpies();
    spies.onSubmit.mockReturnValue(pending.promise);
    const { titleInput, dialog, user } = await openComposer(spies);
    fireEvent.change(titleInput, { target: { value: "Ship it" } });
    await user.click(within(dialog).getByRole("button", { name: "Create spec" }));
    await waitFor(() => expect(spies.onSubmit).toHaveBeenCalledTimes(1));
    expect(hasDirtyWork()).toBe(true);
    await act(async () => {
      pending.resolve();
      await pending.promise;
    });
    await waitFor(() => expect(hasDirtyWork()).toBe(false));
  });

  it("unregisters when the Composer unmounts while dirty", async () => {
    const { titleInput, unmount } = await openComposer();
    fireEvent.change(titleInput, { target: { value: "Half written" } });
    expect(hasDirtyWork()).toBe(true);
    unmount();
    expect(hasDirtyWork()).toBe(false);
  });
});
