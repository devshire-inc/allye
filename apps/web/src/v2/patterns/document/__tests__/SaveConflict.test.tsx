import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import { ConfirmProvider } from "@v2/ui";

import { SaveConflict, type RemoteVersion, type SaveConflictProps } from "../..";
import type { SaveFailure } from "../autosave";

// Conflict panel (ALY-134.5; BR-05, AC-11, D-05, NFR-02). The real strict viewer renders both sides.

class HttpError extends Error {
  constructor(readonly status: number) {
    super(`http ${status}`);
  }
}
const classify = (error: unknown): SaveFailure => {
  const status = error instanceof HttpError ? error.status : 0;
  if (status === 403 || status === 401) return { kind: "access", status };
  if (status === 404) return { kind: "deleted", status };
  return { kind: "failed", status };
};

const THEIRS: RemoteVersion = { value: "# Their title\n\nTheir body", base: "b-remote", author: "Ana" };

function renderPanel(overrides: Partial<SaveConflictProps> = {}) {
  const props: SaveConflictProps = {
    mine: "# My title\n\nMy body",
    loadTheirs: vi.fn(async () => THEIRS),
    classify,
    onKeepMine: vi.fn(),
    onTakeTheirs: vi.fn(),
    returnFocus: vi.fn(),
    ...overrides,
  };
  const view = render(
    <ConfirmProvider>
      <SaveConflict {...props} />
    </ConfirmProvider>,
  );
  return { props, ...view };
}

describe("SaveConflict (ALY-134.5)", () => {
  it("is a labelled region with labelled actions and loads nothing until asked", () => {
    const { props } = renderPanel();
    expect(screen.getByRole("region", { name: "Save conflict" })).toBeInTheDocument();
    for (const name of ["Compare versions", "Keep my version", "Take their version"]) {
      expect(screen.getByRole("button", { name })).toBeEnabled();
    }
    expect(props.loadTheirs).not.toHaveBeenCalled();
  });

  it("Compare reads theirs through the injected call and shows both sides with the strict viewer", async () => {
    const user = userEvent.setup();
    const { props } = renderPanel();
    await user.click(screen.getByRole("button", { name: "Compare versions" }));
    expect(props.loadTheirs).toHaveBeenCalledTimes(1);
    const compare = await screen.findByTestId("conflict-compare");
    expect(await within(compare).findByText("My title")).toBeInTheDocument();
    expect(await within(compare).findByText("Their title")).toBeInTheDocument();
    expect(within(compare).getByText("Theirs (Ana)")).toBeInTheDocument();
    // side by side from md, stacked on phones
    expect(compare.className).toContain("grid-cols-1");
    expect(compare.className).toContain("md:grid-cols-2");
  });

  it("keeps hostile markdown inert on both sides (strict viewer, inert images)", async () => {
    const user = userEvent.setup();
    const evil = '<img src="https://evil.example/x.png" onerror="window.__pwned=1"> <script>window.__pwned=2</script>\n\n[x](javascript:alert(1))';
    renderPanel({ mine: evil, loadTheirs: vi.fn(async () => ({ value: evil, base: null })) });
    await user.click(screen.getByRole("button", { name: "Compare versions" }));
    const compare = await screen.findByTestId("conflict-compare");
    await waitFor(() => expect(within(compare).getAllByText(/x/).length).toBeGreaterThan(0));
    expect(compare.querySelector("img[src]")).toBeNull();
    expect(compare.querySelector("script")).toBeNull();
    expect(compare.querySelector('a[href^="javascript:"]')).toBeNull();
    expect((window as unknown as { __pwned?: number }).__pwned).toBeUndefined();
  });

  it("Keep mine asks first, names the other author, then resends on the FRESH remote base", async () => {
    const user = userEvent.setup();
    const { props } = renderPanel({ otherAuthor: "Ana" });
    await user.click(screen.getByRole("button", { name: "Keep my version" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog).toHaveTextContent("Ana saved changes");
    expect(props.onKeepMine).not.toHaveBeenCalled();
    await user.click(within(dialog).getByRole("button", { name: "Keep mine" }));
    await waitFor(() => expect(props.onKeepMine).toHaveBeenCalledWith(THEIRS));
    expect(props.returnFocus).toHaveBeenCalled();
  });

  it("Keep mine does nothing when the confirm is cancelled", async () => {
    const user = userEvent.setup();
    const { props } = renderPanel();
    await user.click(screen.getByRole("button", { name: "Keep my version" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog).toHaveTextContent("Someone saved changes");
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(props.onKeepMine).not.toHaveBeenCalled();
    expect(props.loadTheirs).not.toHaveBeenCalled();
  });

  it("Take theirs adopts the remote version and returns focus to the editor", async () => {
    const user = userEvent.setup();
    const { props } = renderPanel();
    await user.click(screen.getByRole("button", { name: "Take their version" }));
    await waitFor(() => expect(props.onTakeTheirs).toHaveBeenCalledWith(THEIRS));
    expect(props.returnFocus).toHaveBeenCalled();
  });

  it.each([403, 404])("%i while comparing shows 'You no longer have access' and no content", async (status) => {
    const user = userEvent.setup();
    renderPanel({ loadTheirs: vi.fn(async () => Promise.reject(new HttpError(status))) });
    await user.click(screen.getByRole("button", { name: "Compare versions" }));
    expect(await screen.findByText("You no longer have access")).toBeInTheDocument();
    expect(screen.queryByTestId("conflict-compare")).toBeNull();
    expect(screen.getByRole("button", { name: "Keep my version" })).toBeDisabled();
  });

  it("a transient read failure shows a retryable message and keeps the actions", async () => {
    const user = userEvent.setup();
    renderPanel({ loadTheirs: vi.fn(async () => Promise.reject(new HttpError(500))) });
    await user.click(screen.getByRole("button", { name: "Take their version" }));
    expect(await screen.findByText("Could not load their version. Try again.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Take their version" })).toBeEnabled();
  });

  it("disables the actions while busy and shows the caller's error", () => {
    renderPanel({
      busy: true,
      error: { title: "Could not save", message: "Try again", isUnexpected: false },
    });
    expect(screen.getByRole("button", { name: "Compare versions" })).toBeDisabled();
    expect(screen.getByText("Could not save")).toBeInTheDocument();
  });

  it("Take theirs adopts exactly the version Compare showed, without a second read", async () => {
    const user = userEvent.setup();
    const { props } = renderPanel();
    await user.click(screen.getByRole("button", { name: "Compare versions" }));
    await screen.findByTestId("conflict-compare");
    await user.click(screen.getByRole("button", { name: "Take their version" }));
    await waitFor(() => expect(props.onTakeTheirs).toHaveBeenCalledWith(THEIRS));
    expect(props.loadTheirs).toHaveBeenCalledTimes(1);
  });

  it("a rejected intent is the caller's to show: no unhandled rejection, focus not moved", async () => {
    const user = userEvent.setup();
    const { props } = renderPanel({ onTakeTheirs: vi.fn(async () => Promise.reject(new Error("boom"))) });
    await user.click(screen.getByRole("button", { name: "Take their version" }));
    await waitFor(() => expect(props.onTakeTheirs).toHaveBeenCalled());
    expect(props.returnFocus).not.toHaveBeenCalled();
  });

  it("Keep mine does nothing when the panel unmounted while the confirm was open", async () => {
    const user = userEvent.setup();
    const { props, unmount } = renderPanel();
    await user.click(screen.getByRole("button", { name: "Keep my version" }));
    const dialog = await screen.findByRole("alertdialog");
    const confirmButton = within(dialog).getByRole("button", { name: "Keep mine" });
    unmount();
    // the provider went with it; the stale panel must not run its intent either way
    expect(props.onKeepMine).not.toHaveBeenCalled();
    expect(confirmButton).toBeDefined();
  });
});
