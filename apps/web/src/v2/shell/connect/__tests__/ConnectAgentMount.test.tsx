import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, useLocation, useNavigationType } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { connectStore } from "../../connect-store";
import { autoOpenedKey, writeLastHarness } from "../connect-prefs";
import { ConnectAgentMount } from "../ConnectAgentMount";

// ConnectAgentMount (ALY-254.3, AC-23, AC-24, BR-07, BR-09, D-17, D-20): the shell seam for the deep link, the one-time
// auto-open and the lazy dialog. The dialog chunk is stubbed; the data edges (grants, viewport, user) are mocks.

const env = vi.hoisted(() => ({
  mobile: false,
  userId: "u1" as string | null,
  grants: { status: "success" as "pending" | "error" | "success", count: 0 },
  chunkFails: false,
}));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => env.mobile }));
vi.mock("@/contexts/auth.context", () => ({
  useAuth: () => ({ user: env.userId ? { id: env.userId } : null, tenant: { id: "t1", name: "Acme" } }),
}));
vi.mock("@/hooks/use-connect-status", () => ({
  useConnectGrants: () => ({ ...env.grants, activeGrants: [] }),
}));
vi.mock("../ConnectAgentDialog", async () => {
  if (env.chunkFails) throw new Error("chunk failed");
  const { useConnectStore } = await import("../../connect-store");
  return {
    ConnectAgentDialog: function DialogStub() {
      const { harness, close } = useConnectStore();
      return (
        <div role="dialog" aria-label="stub dialog" data-harness={harness}>
          <button type="button" onClick={close}>
            close stub
          </button>
        </div>
      );
    },
  };
});

function Probe() {
  const location = useLocation();
  const type = useNavigationType();
  return <output data-testid="url" data-type={type}>{`${location.pathname}${location.search}${location.hash}`}</output>;
}

function renderMount(entry = "/projects") {
  return render(
    <MemoryRouter initialEntries={[entry]}>
      <ConnectAgentMount />
      <Probe />
      <p>shell stays</p>
    </MemoryRouter>,
  );
}
const url = () => screen.getByTestId("url").textContent;

beforeEach(() => {
  env.mobile = false;
  env.userId = "u1";
  env.grants = { status: "success", count: 0 };
  env.chunkFails = false;
  window.localStorage.clear();
  connectStore.reset();
});
afterEach(() => {
  connectStore.reset();
});

// First on purpose: vitest caches a successful module factory, so the failing load has to be the first one.
describe("lazy chunk failure (D-20)", () => {
  it("a chunk that fails to load shows a recoverable message and never takes the shell down", async () => {
    env.chunkFails = true;
    env.grants = { status: "success", count: 1 };
    renderMount();
    act(() => connectStore.openConnect());
    expect(await screen.findByText(/couldn't load the connect guide/i)).toBeInTheDocument();
    expect(screen.getByText("shell stays")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Close" }));
    await waitFor(() => expect(connectStore.getState().open).toBe(false));
  });
});

describe("deep link (AC-24, BR-09)", () => {
  it("opens on the requested harness, makes it the last selected, and closing removes only connect with a replace", async () => {
    renderMount("/projects?view=me&connect=codex#top");
    expect(await screen.findByRole("dialog", { name: "stub dialog" })).toHaveAttribute("data-harness", "codex");
    expect(window.localStorage.getItem("allye:connect:harness")).toBe("codex");
    expect(url()).toBe("/projects?view=me&connect=codex#top");

    await userEvent.click(screen.getByRole("button", { name: "close stub" }));
    await waitFor(() => expect(url()).toBe("/projects?view=me#top"));
    expect(screen.getByTestId("url")).toHaveAttribute("data-type", "REPLACE");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("an unknown or hostile id falls back to Claude Code", async () => {
    renderMount("/kb?connect=%3Cimg%20src%3Dx%3E");
    expect(await screen.findByRole("dialog", { name: "stub dialog" })).toHaveAttribute("data-harness", "claude-code");
    await userEvent.click(screen.getByRole("button", { name: "close stub" }));
    await waitFor(() => expect(url()).toBe("/kb"));
  });

  it("opens on a deep link even with a pending read and does not auto-open again after closing", async () => {
    renderMount("/todos?connect=pi");
    await userEvent.click(await screen.findByRole("button", { name: "close stub" }));
    await waitFor(() => expect(url()).toBe("/todos"));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(window.localStorage.getItem(autoOpenedKey("u1"))).toBeNull();
  });

  it("does nothing without the param", () => {
    window.localStorage.setItem(autoOpenedKey("u1"), "1");
    renderMount("/projects?view=me");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(connectStore.getState().open).toBe(false);
  });
});

describe("auto-open (AC-23, BR-07)", () => {
  it("opens once on the last selected harness when a desktop user has zero grants, and writes the flag", async () => {
    writeLastHarness("opencode");
    renderMount();
    expect(await screen.findByRole("dialog", { name: "stub dialog" })).toHaveAttribute("data-harness", "opencode");
    expect(window.localStorage.getItem(autoOpenedKey("u1"))).not.toBeNull();

    await userEvent.click(screen.getByRole("button", { name: "close stub" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it.each([
    ["the flag exists", () => window.localStorage.setItem(autoOpenedKey("u1"), "1")],
    ["a phone viewport", () => void (env.mobile = true)],
    ["the grants read is pending", () => void (env.grants = { status: "pending", count: 0 })],
    ["the grants read failed", () => void (env.grants = { status: "error", count: 0 })],
    ["an active grant exists", () => void (env.grants = { status: "success", count: 2 })],
    ["there is no signed-in user", () => void (env.userId = null)],
  ])("does not auto-open when %s", async (_name, arrange) => {
    arrange();
    renderMount();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(connectStore.getState().open).toBe(false);
  });

  it("opens when the read settles after mount, and not for another user's flag", async () => {
    window.localStorage.setItem(autoOpenedKey("someone-else"), "1");
    env.grants = { status: "pending", count: 0 };
    const view = renderMount();
    expect(screen.queryByRole("dialog")).toBeNull();
    env.grants = { status: "success", count: 0 };
    view.rerender(
      <MemoryRouter initialEntries={["/projects"]}>
        <ConnectAgentMount />
        <Probe />
      </MemoryRouter>,
    );
    expect(await screen.findByRole("dialog", { name: "stub dialog" })).toBeInTheDocument();
  });

  it("decides once per mount: a first read with grants never auto-opens later when the count drops to 0", async () => {
    env.grants = { status: "success", count: 1 };
    const view = renderMount();
    const again = () =>
      view.rerender(
        <MemoryRouter initialEntries={["/projects"]}>
          <ConnectAgentMount />
          <Probe />
          <p>shell stays</p>
        </MemoryRouter>,
      );
    env.grants = { status: "success", count: 0 };
    again();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(connectStore.getState().open).toBe(false);
    expect(window.localStorage.getItem(autoOpenedKey("u1"))).toBeNull();
  });

  it("a tenant switch that refetches 0 after a first read with grants does not auto-open", async () => {
    env.grants = { status: "success", count: 1 };
    const view = renderMount();
    const again = () =>
      view.rerender(
        <MemoryRouter initialEntries={["/projects"]}>
          <ConnectAgentMount />
          <Probe />
          <p>shell stays</p>
        </MemoryRouter>,
      );
    env.grants = { status: "pending", count: 0 };
    again();
    env.grants = { status: "success", count: 0 };
    again();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(connectStore.getState().open).toBe(false);
  });

  it("an auto-open storage failure is swallowed and still opens once", async () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("denied");
    });
    renderMount();
    expect(await screen.findByRole("dialog", { name: "stub dialog" })).toBeInTheDocument();
    vi.restoreAllMocks();
  });
});

describe("store wiring (BR-10)", () => {
  it("publishes the grants query into the store for the entry components", async () => {
    env.grants = { status: "success", count: 3 };
    renderMount();
    await waitFor(() => expect(connectStore.getState().grants).toEqual({ status: "success", count: 3 }));
  });

  it("opens the dialog when any entry point calls the store, and renders nothing while closed", async () => {
    env.grants = { status: "success", count: 1 };
    renderMount();
    expect(screen.queryByRole("dialog")).toBeNull();
    act(() => connectStore.openConnect());
    expect(await screen.findByRole("dialog", { name: "stub dialog" })).toBeInTheDocument();
  });
});

