import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState, type ReactNode } from "react";
import { BrowserRouter, HashRouter, MemoryRouter, useLocation, useNavigate } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ConfirmProvider } from "@v2/ui";

import { useDiscardGuard } from "../use-discard-guard";

// Unsaved-draft guard (ALY-127.8; AC-16, BR-05, D-25). A harness stands in for the reader: the form exists only
// while the URL says `?new=1` (so a router resync that wins would unmount it and lose the text).
function Form({ onDirty }: { onDirty: (dirty: boolean) => void }) {
  const [text, setText] = useState("");
  return (
    <textarea
      aria-label="draft"
      value={text}
      onChange={(event) => {
        setText(event.target.value);
        onDirty(event.target.value.length > 0);
      }}
    />
  );
}

function Harness() {
  const location = useLocation();
  const navigate = useNavigate();
  const { setDirty, guard, discardEpoch } = useDiscardGuard();
  return (
    <div>
      <output data-testid="url">{location.pathname + location.search}</output>
      <output data-testid="epoch">{discardEpoch}</output>
      {new URLSearchParams(location.search).has("new") ? <Form key={discardEpoch} onDirty={setDirty} /> : null}
      <button type="button" onClick={() => navigate("/m?new=1")}>raw new</button>
      <button type="button" onClick={() => navigate(`/m?new=1&x=${Number(new URLSearchParams(location.search).get("x") ?? 0) + 1}`)}>raw extra</button>
      <button type="button" onClick={() => guard(() => navigate("/m?memory=b"))}>switch</button>
      <button type="button" onClick={() => guard(() => navigate("/m"))}>close</button>
    </div>
  );
}

function wrap(children: ReactNode, Router: typeof BrowserRouter | typeof HashRouter | typeof MemoryRouter = BrowserRouter) {
  return (
    <Router>
      <ConfirmProvider>{children}</ConfirmProvider>
    </Router>
  );
}

const url = () => screen.getByTestId("url").textContent;
const goBack = async (steps = -1) => {
  await act(async () => {
    window.history.go(steps);
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
};

async function openDraft(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole("button", { name: "raw new" }));
  const draft = await screen.findByRole("textbox", { name: "draft" });
  await user.type(draft, "important text");
  return draft;
}

afterEach(() => {
  window.history.replaceState(null, "", "/");
  window.location.hash = "";
});

describe.each([
  ["BrowserRouter", BrowserRouter, () => window.history.replaceState(null, "", "/m")],
  ["HashRouter", HashRouter, () => window.history.replaceState(null, "", "/#/m")],
] as const)("browser Back under %s", (_name, Router, start) => {
  beforeEach(() => start());

  it("asks once, keeps the draft on Keep editing and restores the URL", async () => {
    const user = userEvent.setup();
    render(wrap(<Harness />, Router));
    const draft = await openDraft(user);
    expect(url()).toBe("/m?new=1");

    await goBack();
    // One prompt, the form is still the very same mounted element with its text.
    expect(await screen.findAllByRole("button", { name: "Discard" })).toHaveLength(1);
    expect(screen.getByRole("textbox", { name: "draft", hidden: true })).toBe(draft);
    await waitFor(() => expect(url()).toBe("/m?new=1"));

    await user.click(screen.getByRole("button", { name: "Keep editing" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Discard" })).toBeNull());
    expect(screen.getByRole("textbox", { name: "draft", hidden: true })).toHaveValue("important text");
    expect(url()).toBe("/m?new=1");
    expect(window.location.href).toContain(Router === HashRouter ? "#/m?new=1" : "/m?new=1");
  });

  it("goes back and drops the draft on Discard", async () => {
    const user = userEvent.setup();
    render(wrap(<Harness />, Router));
    await openDraft(user);
    await goBack();
    await user.click(await screen.findByRole("button", { name: "Discard" }));
    await waitFor(() => expect(url()).toBe("/m"));
    expect(screen.queryByRole("textbox", { name: "draft", hidden: true })).toBeNull();
    expect(screen.getByTestId("epoch")).toHaveTextContent("1");
  });

  it("does not ask when the draft is clean", async () => {
    const user = userEvent.setup();
    render(wrap(<Harness />, Router));
    await user.click(screen.getByRole("button", { name: "raw new" }));
    await screen.findByRole("textbox", { name: "draft" });
    await goBack();
    await waitFor(() => expect(url()).toBe("/m"));
    expect(screen.queryByRole("button", { name: "Discard" })).toBeNull();
  });

  it("asks once when Back is pressed twice before answering", async () => {
    const user = userEvent.setup();
    render(wrap(<Harness />, Router));
    await openDraft(user);
    await goBack();
    await screen.findByRole("button", { name: "Discard" });
    await goBack();
    expect(screen.getAllByRole("button", { name: "Discard" })).toHaveLength(1);
    await user.click(screen.getByRole("button", { name: "Keep editing" }));
    await waitFor(() => expect(url()).toBe("/m?new=1"));
    expect(screen.getByRole("textbox", { name: "draft", hidden: true })).toHaveValue("important text");
  });
});

describe("in-reader navigation (MemoryRouter)", () => {
  async function dirty(user: ReturnType<typeof userEvent.setup>) {
    render(wrap(<Harness />, MemoryRouter));
    await openDraft(user);
  }

  it.each(["switch", "close"])("%s asks first, Keep editing leaves everything in place", async (name) => {
    const user = userEvent.setup();
    await dirty(user);
    await user.click(screen.getByRole("button", { name }));
    expect(await screen.findAllByRole("button", { name: "Discard" })).toHaveLength(1);
    await user.click(screen.getByRole("button", { name: "Keep editing" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Discard" })).toBeNull());
    expect(url()).toBe("/m?new=1");
    expect(screen.getByRole("textbox", { name: "draft", hidden: true })).toHaveValue("important text");
  });

  it("switch proceeds on Discard", async () => {
    const user = userEvent.setup();
    await dirty(user);
    await user.click(screen.getByRole("button", { name: "switch" }));
    await user.click(await screen.findByRole("button", { name: "Discard" }));
    await waitFor(() => expect(url()).toBe("/m?memory=b"));
  });

  it("runs at once when clean", async () => {
    const user = userEvent.setup();
    render(wrap(<Harness />, MemoryRouter));
    await user.click(screen.getByRole("button", { name: "switch" }));
    expect(url()).toBe("/m?memory=b");
    expect(screen.queryByRole("button", { name: "Discard" })).toBeNull();
  });
});

describe("beforeunload", () => {
  function unload() {
    const event = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(event);
    return event.defaultPrevented;
  }

  it("is registered only while dirty and removed after", async () => {
    const user = userEvent.setup();
    window.history.replaceState(null, "", "/m");
    render(wrap(<Harness />));
    expect(unload()).toBe(false);
    await user.click(screen.getByRole("button", { name: "raw new" }));
    const draft = await screen.findByRole("textbox", { name: "draft" });
    expect(unload()).toBe(false);
    await user.type(draft, "x");
    expect(unload()).toBe(true);
    await user.clear(draft);
    await waitFor(() => expect(unload()).toBe(false));
  });
});

describe("restore distance and index", () => {
  beforeEach(() => window.history.replaceState(null, "", "/m"));

  async function withExtras(user: ReturnType<typeof userEvent.setup>, extras: number) {
    render(wrap(<Harness />));
    await user.click(screen.getByRole("button", { name: "raw new" }));
    await screen.findByRole("textbox", { name: "draft" });
    for (let n = 0; n < extras; n += 1) await user.click(screen.getByRole("button", { name: "raw extra" }));
    await user.type(screen.getByRole("textbox", { name: "draft" }), "important text");
  }

  it("restores a multi-step Back (go(-3)) to the exact entry, Keep editing keeps the draft", async () => {
    const user = userEvent.setup();
    await withExtras(user, 3);
    expect(url()).toBe("/m?new=1&x=3");
    await goBack(-3);
    await user.click(await screen.findByRole("button", { name: "Keep editing" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Discard" })).toBeNull());
    expect(url()).toBe("/m?new=1&x=3");
    expect(window.location.search).toBe("?new=1&x=3");
    expect(screen.getByRole("textbox", { name: "draft" })).toHaveValue("important text");
  });

  it("Discard of a multi-step Back repeats the whole distance", async () => {
    const user = userEvent.setup();
    await withExtras(user, 3);
    await goBack(-4);
    await user.click(await screen.findByRole("button", { name: "Discard" }));
    await waitFor(() => expect(url()).toBe("/m"));
    expect(window.location.search).toBe("");
  });

  it("restores Forward with the opposite sign", async () => {
    const user = userEvent.setup();
    render(wrap(<Harness />));
    await user.click(screen.getByRole("button", { name: "raw new" }));
    await screen.findByRole("textbox", { name: "draft" });
    await user.click(screen.getByRole("button", { name: "raw extra" }));
    await goBack(-1); // clean: no prompt
    await waitFor(() => expect(url()).toBe("/m?new=1"));
    await user.type(screen.getByRole("textbox", { name: "draft" }), "important text");
    await goBack(1); // Forward while dirty
    await user.click(await screen.findByRole("button", { name: "Keep editing" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Discard" })).toBeNull());
    expect(window.location.search).toBe("?new=1");
    expect(screen.getByRole("textbox", { name: "draft" })).toHaveValue("important text");
  });

  it("falls back to one step when the target entry has no router index", async () => {
    const user = userEvent.setup();
    render(wrap(<Harness />));
    window.history.replaceState(null, "", "/m"); // the entry we will go back to carries no idx
    await user.click(screen.getByRole("button", { name: "raw new" }));
    await screen.findByRole("textbox", { name: "draft" });
    await user.type(screen.getByRole("textbox", { name: "draft" }), "important text");
    await goBack();
    await user.click(await screen.findByRole("button", { name: "Keep editing" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Discard" })).toBeNull());
    expect(window.location.search).toBe("?new=1");
  });

  it("an unguarded push while dirty keeps the restore right", async () => {
    const user = userEvent.setup();
    await withExtras(user, 0);
    await user.click(screen.getByRole("button", { name: "raw extra" })); // e.g. a filter write
    expect(url()).toBe("/m?new=1&x=1");
    await goBack();
    expect(await screen.findAllByRole("button", { name: "Discard" })).toHaveLength(1);
    await user.click(screen.getByRole("button", { name: "Keep editing" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Discard" })).toBeNull());
    expect(window.location.search).toBe("?new=1&x=1");
    expect(screen.getByRole("textbox", { name: "draft" })).toHaveValue("important text");
  });
});

describe("restore latch", () => {
  it("a popstate that is not the restore is swallowed too while the latch is armed", async () => {
    const user = userEvent.setup();
    window.history.replaceState(null, "", "/");
    window.history.pushState(null, "", "/m");
    render(wrap(<Harness />));
    await user.click(screen.getByRole("button", { name: "raw new" }));
    await user.type(await screen.findByRole("textbox", { name: "draft" }), "important text");
    const draft = screen.getByRole("textbox", { name: "draft" });
    const go = vi.spyOn(window.history, "go").mockImplementation(() => undefined); // the restore never happens
    await act(async () => {
      window.history.back();
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    await screen.findByRole("button", { name: "Discard" });
    await act(async () => {
      window.history.back(); // a second Back before the restore: lands elsewhere than the draft's entry
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    go.mockRestore();
    expect(screen.getByRole("textbox", { name: "draft", hidden: true })).toBe(draft);
    expect(url()).toBe("/m?new=1");
    expect(screen.getAllByRole("button", { name: "Discard" })).toHaveLength(1);
  });

  it("a restore that never arrives cannot swallow a later Back", async () => {
    const user = userEvent.setup();
    window.history.replaceState(null, "", "/");
    window.history.pushState(null, "", "/m");
    render(wrap(<Harness />));
    await user.click(screen.getByRole("button", { name: "raw new" }));
    await user.type(await screen.findByRole("textbox", { name: "draft" }), "important text");

    const go = vi.spyOn(window.history, "go").mockImplementation(() => undefined); // the restore never happens
    await act(async () => {
      window.history.back();
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    fireEvent.click(await screen.findByRole("button", { name: "Keep editing" }));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1100)); // the latch times out
    });
    expect(go).toHaveBeenCalled();
    go.mockRestore();
    // A later real Back (to the entry before /m) must ask again.
    await act(async () => {
      window.history.back();
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(await screen.findAllByRole("button", { name: "Discard" })).toHaveLength(1);
  }, 15000);

  it("does not repeat the navigation after the guard was cleaned up during the prompt", async () => {
    const user = userEvent.setup();
    window.history.replaceState(null, "", "/m");
    render(wrap(<Harness />));
    await user.click(screen.getByRole("button", { name: "raw new" }));
    await user.type(await screen.findByRole("textbox", { name: "draft" }), "important text");
    await goBack();
    const discard = await screen.findByRole("button", { name: "Discard" });
    const go = vi.spyOn(window.history, "go");
    // The draft turns clean while the prompt is open: the guard's effect is cleaned up.
    fireEvent.change(screen.getByRole("textbox", { name: "draft", hidden: true }), { target: { value: "" } });
    go.mockClear();
    fireEvent.click(discard);
    await act(async () => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(go).not.toHaveBeenCalled();
    go.mockRestore();
  });
});

describe("beforeunload lifecycle", () => {
  it("sets returnValue while dirty and is removed on unmount", async () => {
    const user = userEvent.setup();
    window.history.replaceState(null, "", "/m");
    const view = render(wrap(<Harness />));
    await user.click(screen.getByRole("button", { name: "raw new" }));
    await user.type(await screen.findByRole("textbox", { name: "draft" }), "x");
    const fire = () => {
      const event = new Event("beforeunload", { cancelable: true });
      const set = vi.fn();
      Object.defineProperty(event, "returnValue", { set, configurable: true });
      window.dispatchEvent(event);
      return { prevented: event.defaultPrevented, set };
    };
    const dirty = fire();
    expect(dirty.prevented).toBe(true);
    expect(dirty.set).toHaveBeenCalledWith("");
    view.unmount();
    expect(fire().prevented).toBe(false);
  });
});
