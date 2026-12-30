import { StrictMode, useRef, useState, type ReactNode } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { BrowserRouter, HashRouter, Link, MemoryRouter, Route, Routes, UNSAFE_NavigationContext, useLocation, useNavigate } from "react-router-dom";
import { useContext } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ConfirmProvider } from "@v2/ui";

import { targetsSkillsWorkspace, useUnsavedChangesGuard } from "../use-unsaved-changes-guard";

vi.mock("@v2/patterns/editor/lazy", async (importOriginal) => (await import("./editor-stub")).mockLazyEditor(importOriginal as never));

// Guard matrix (ALY-75.6). The probe mirrors how the workspace uses the hook.
const flags = { dirty: false, mutating: false, discarded: 0 };
// The guard arms its Back / link / beforeunload part from the RENDERED `dirty` (ALY-133.5): the probe re-renders when a test flips it.
let rerender: () => void = () => undefined;
const setMutating = async (value: boolean) => {
  flags.mutating = value;
  await act(async () => rerender());
};
const setDirty = async (value: boolean) => {
  flags.dirty = value;
  await act(async () => rerender());
};

function Probe() {
  const navigate = useNavigate();
  const location = useLocation();
  const { navigator } = useContext(UNSAFE_NavigationContext);
  const ref = useRef(flags);
  const [, setTick] = useState(0);
  rerender = () => setTick((tick) => tick + 1);
  useUnsavedChangesGuard({
    dirty: ref.current.dirty,
    mutating: ref.current.mutating,
    locationKey: location.key,
    isDirty: () => ref.current.dirty,
    isMutating: () => ref.current.mutating,
    isInternalTarget: targetsSkillsWorkspace,
    onDiscard: () => {
      ref.current.discarded += 1;
      ref.current.dirty = false;
      rerender();
    },
  });
  return (
    <div>
      <output data-testid="path">{location.pathname}</output>
      <Link to="/projects">link out</Link>
      <button onClick={() => navigate("/projects")}>to projects</button>
      <button onClick={() => navigate("/projects", { replace: true })}>replace projects</button>
      <button onClick={() => navigate("/skills/abc")}>to skill</button>
      <button onClick={() => navigate(-1)}>back</button>
      <button onClick={() => navigator.go(-1)}>go back</button>
    </div>
  );
}

function setup(wrapper: (children: ReactNode) => ReactNode) {
  return render(<ConfirmProvider>{wrapper(<Probe />)}</ConfirmProvider>);
}

const memory = (children: ReactNode) => (
  <MemoryRouter basename="/hq" initialEntries={["/hq/other", "/hq/skills"]} initialIndex={1}>
    <Routes>
      <Route path="*" element={children} />
    </Routes>
  </MemoryRouter>
);

const path = () => screen.getByTestId("path").textContent;

afterEach(() => {
  cleanup();
  Object.assign(flags, { dirty: false, mutating: false, discarded: 0 });
  window.history.replaceState(null, "", "/");
  window.location.hash = "";
  vi.restoreAllMocks();
});

describe("targetsSkillsWorkspace", () => {
  it("matches /skills and below under the basename only", () => {
    expect(targetsSkillsWorkspace("/hq/skills", "/hq")).toBe(true);
    expect(targetsSkillsWorkspace("/hq/skills/abc?x=1", "/hq/")).toBe(true);
    expect(targetsSkillsWorkspace({ pathname: "/hq/skills/abc" }, "/hq")).toBe(true);
    expect(targetsSkillsWorkspace("/hq/skillset", "/hq")).toBe(false);
    expect(targetsSkillsWorkspace("/hq/projects", "/hq")).toBe(false);
  });
});

describe("useUnsavedChangesGuard with MemoryRouter basename /hq", () => {
  it("does nothing while clean", async () => {
    setup(memory);
    fireEvent.click(screen.getByText("to projects"));
    await waitFor(() => expect(path()).toBe("/projects"));
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("blocks push when dirty, then proceeds and discards on confirm", async () => {
    flags.dirty = true;
    setup(memory);
    fireEvent.click(screen.getByText("to projects"));
    expect(await screen.findByText("Discard changes?")).toBeTruthy();
    expect(path()).toBe("/skills");
    fireEvent.click(screen.getByRole("button", { name: "Discard changes" }));
    await waitFor(() => expect(path()).toBe("/projects"));
    expect(flags.discarded).toBe(1);
  });

  it("blocks replace when dirty", async () => {
    flags.dirty = true;
    setup(memory);
    fireEvent.click(screen.getByText("replace projects"));
    await screen.findByText("Discard changes?");
    expect(path()).toBe("/skills");
    fireEvent.click(screen.getByRole("button", { name: "Discard changes" }));
    await waitFor(() => expect(path()).toBe("/projects"));
  });

  it("blocks go when dirty and replays it on confirm", async () => {
    flags.dirty = true;
    setup(memory);
    fireEvent.click(screen.getByText("go back"));
    await screen.findByText("Discard changes?");
    expect(path()).toBe("/skills");
    fireEvent.click(screen.getByRole("button", { name: "Discard changes" }));
    await waitFor(() => expect(path()).toBe("/other"));
  });

  it("keeps the edits and the location on Keep editing", async () => {
    flags.dirty = true;
    setup(memory);
    fireEvent.click(screen.getByText("to projects"));
    await screen.findByText("Discard changes?");
    fireEvent.click(screen.getByRole("button", { name: "Keep editing" }));
    await waitFor(() => expect(screen.queryByText("Discard changes?")).toBeNull());
    expect(path()).toBe("/skills");
    expect(flags.dirty).toBe(true);
    expect(flags.discarded).toBe(0);
  });

  it("does not block /hq/skills/:id", async () => {
    flags.dirty = true;
    setup(memory);
    fireEvent.click(screen.getByText("to skill"));
    await waitFor(() => expect(path()).toBe("/skills/abc"));
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("a palette or breadcrumb style navigate to /projects goes through the same guard", async () => {
    flags.dirty = true;
    setup(memory);
    fireEvent.click(screen.getByText("to projects"));
    expect(await screen.findByRole("alertdialog")).toBeTruthy();
  });

  it("swallows navigation without a dialog while a mutation is pending", async () => {
    flags.dirty = true;
    flags.mutating = true;
    setup(memory);
    fireEvent.click(screen.getByText("to projects"));
    fireEvent.click(screen.getByText("replace projects"));
    fireEvent.click(screen.getByText("go back"));
    await act(async () => {});
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(path()).toBe("/skills");
  });

  it("restores the navigator on unmount, also after a StrictMode double mount", () => {
    type Nav = { push: unknown; replace: unknown; go: unknown };
    let nav: Nav | undefined;
    let original: Nav | undefined;
    function Capture() {
      nav = useContext(UNSAFE_NavigationContext).navigator as unknown as Nav;
      // First render happens before any effect patched the navigator.
      original ??= { push: nav.push, replace: nav.replace, go: nav.go };
      return null;
    }
    const { unmount } = render(
      <StrictMode>
        <ConfirmProvider>
          <MemoryRouter basename="/hq" initialEntries={["/hq/skills"]}>
            <Capture />
            <Probe />
          </MemoryRouter>
        </ConfirmProvider>
      </StrictMode>,
    );
    expect(nav!.push).not.toBe(original!.push);
    unmount();
    expect(nav!.push).toBe(original!.push);
    expect(nav!.replace).toBe(original!.replace);
    expect(nav!.go).toBe(original!.go);
  });
});

describe("in-app link click (AC-07, BR-06)", () => {
  it("passes through while clean", async () => {
    setup(memory);
    fireEvent.click(screen.getByText("link out"));
    await waitFor(() => expect(path()).toBe("/projects"));
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("asks while dirty and goes on Discard", async () => {
    setup(memory);
    await setDirty(true);
    fireEvent.click(screen.getByText("link out"));
    expect(await screen.findByText("Discard changes?")).toBeTruthy();
    expect(path()).toBe("/skills");
    fireEvent.click(screen.getByRole("button", { name: "Discard changes" }));
    await waitFor(() => expect(path()).toBe("/projects"));
    expect(flags.discarded).toBe(1);
  });

  it("dirty with a save pending: the click is swallowed silently (no prompt, no discard)", async () => {
    setup(memory);
    await setDirty(true);
    await setMutating(true);
    fireEvent.click(screen.getByText("link out"));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(path()).toBe("/skills");
    expect(flags.discarded).toBe(0);
  });

  it("stays on Keep editing and keeps the edits", async () => {
    setup(memory);
    await setDirty(true);
    fireEvent.click(screen.getByText("link out"));
    await screen.findByText("Discard changes?");
    fireEvent.click(screen.getByRole("button", { name: "Keep editing" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(path()).toBe("/skills");
    expect(flags.dirty).toBe(true);
    expect(flags.discarded).toBe(0);
  });
});

describe("beforeunload", () => {
  const fire = () => {
    const event = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(event);
    return event.defaultPrevented;
  };

  it("is prevented only while dirty or saving", async () => {
    setup(memory);
    expect(fire()).toBe(false);
    await setDirty(true);
    expect(fire()).toBe(true);
    await setDirty(false);
    flags.mutating = true;
    expect(fire()).toBe(true);
    flags.mutating = false;
    expect(fire()).toBe(false);
  });

  it("is not registered after unmount", () => {
    flags.dirty = true;
    const { unmount } = setup(memory);
    unmount();
    expect(fire()).toBe(false);
  });
});

describe("popstate under a real history", () => {
  const routers: Array<[string, (c: ReactNode) => ReactNode, () => void]> = [
    ["BrowserRouter basename /hq", (c) => <BrowserRouter basename="/hq">{c}</BrowserRouter>, () => window.history.replaceState(null, "", "/hq/skills")],
    ["HashRouter", (c) => <HashRouter>{c}</HashRouter>, () => { window.location.hash = "#/skills"; }],
  ];

  for (const [name, wrap, start] of routers) {
    describe(name, () => {
      const prep = async () => {
        start();
        setup(wrap);
        // two entries so back has somewhere to go
        fireEvent.click(screen.getByText("to skill"));
        await waitFor(() => expect(path()).toBe("/skills/abc"));
      };
      const goBack = async () => {
        await act(async () => {
          window.history.back();
          await new Promise((r) => setTimeout(r, 30));
        });
      };

      it("replays a browser back after confirm", async () => {
        await prep();
        await setDirty(true);
        await goBack();
        expect(await screen.findByText("Discard changes?")).toBeTruthy();
        expect(path()).toBe("/skills/abc");
        fireEvent.click(screen.getByRole("button", { name: "Discard changes" }));
        await waitFor(() => expect(path()).toBe("/skills"));
        expect(flags.discarded).toBe(1);
      });

      it("stays put on Keep editing", async () => {
        await prep();
        await setDirty(true);
        await goBack();
        await screen.findByText("Discard changes?");
        fireEvent.click(screen.getByRole("button", { name: "Keep editing" }));
        await act(async () => {
          await new Promise((r) => setTimeout(r, 30));
        });
        expect(path()).toBe("/skills/abc");
        expect(flags.dirty).toBe(true);
      });

      it("a pending mutation undoes the back without a dialog", async () => {
        await prep();
        flags.mutating = true;
        await goBack();
        expect(screen.queryByRole("alertdialog")).toBeNull();
        expect(path()).toBe("/skills/abc");
      });

      it("dirty with a save pending: Back is undone silently, no prompt, nothing discarded", async () => {
        await prep();
        await setDirty(true);
        await setMutating(true);
        await goBack();
        await act(async () => {
          await new Promise((r) => setTimeout(r, 60));
        });
        expect(screen.queryByRole("alertdialog")).toBeNull();
        expect(screen.queryByText("Discard changes?")).toBeNull();
        expect(path()).toBe("/skills/abc");
        expect(flags.discarded).toBe(0);
        expect(flags.dirty).toBe(true);
      });

      it("a clean back passes through", async () => {
        await prep();
        await goBack();
        await waitFor(() => expect(path()).toBe("/skills"));
      });
    });
  }
});
