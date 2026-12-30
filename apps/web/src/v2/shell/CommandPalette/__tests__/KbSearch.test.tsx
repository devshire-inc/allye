import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { roleAuth } from "@v2/access/testing";
import { CommandPalette } from "../CommandPalette";
import { paletteStore } from "../../palette-store";
import { KB_UNAVAILABLE_NOTICE } from "../extension";

const auth = vi.hoisted(() => ({ value: {} as Record<string, unknown> }));
vi.mock("@/contexts/auth.context", () => ({ useAuth: () => auth.value }));
vi.mock("@/hooks/use-projects", () => ({ useProjects: () => ({ data: [] }) }));
vi.mock("@/hooks/use-specs", () => ({ useSpecs: () => ({ data: [] }) }));

const search = vi.fn();
vi.mock("@/services/kb.service", () => ({
  kbService: { getPage: vi.fn(), search: (p: unknown) => search(p) },
}));

const hit = (id: string, title: string, url_path: string) => ({
  id,
  title,
  url_path,
  space_key: "ALY",
  breadcrumb: "ALY > Docs",
  stale: false,
  heading_path: [],
  snippet: "",
  rank: 1,
  mode: "fts",
});

function setAuth(over: Record<string, unknown> = {}) {
  auth.value = { ...roleAuth("admin"), user: { id: "u1" }, tenant: { id: "t1" }, currentTeamId: "team-a", ...over };
}

const Where = () => <output data-testid="where">{useLocation().pathname}</output>;
const tree = () => (
  <MemoryRouter initialEntries={["/"]}>
    <CommandPalette />
    <Where />
  </MemoryRouter>
);
function view() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrap = (node: React.ReactNode) => <QueryClientProvider client={client}>{node}</QueryClientProvider>;
  const utils = render(wrap(tree()));
  return { ...utils, again: () => utils.rerender(wrap(tree())) };
}
const open = () => act(() => paletteStore.openPalette());
const kbOptions = () => within(screen.getByRole("group", { name: "NOTES" })).getAllByRole("option");

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  paletteStore.reset();
  setAuth();
  search.mockResolvedValue([hit("h1", "Release notes", "/kb/ALY/release-notes-abcdefghij")]);
});
afterEach(() => vi.unstubAllEnvs());

describe("KB search section (AC-09, D-02)", () => {
  it("shows KB hits from the search service for the settled query", async () => {
    view();
    open();
    await userEvent.type(screen.getByRole("combobox"), "release");
    await waitFor(() => expect(kbOptions()).toHaveLength(1));
    expect(kbOptions()[0]).toHaveTextContent("Release notes");
    expect(search).toHaveBeenCalledTimes(1);
    expect(search).toHaveBeenCalledWith({ q: "release", include_personal: true, limit: 10 });
  });

  it("drops a stale answer: hits of an older query are not listed for a newer one", async () => {
    let resolveOld: (v: unknown) => void = () => undefined;
    search.mockImplementation(({ q }: { q: string }) =>
      q === "rel" ? new Promise((r) => (resolveOld = r)) : Promise.resolve([hit("h2", "Relay", "/kb/ALY/relay-abcdefghij")]),
    );
    view();
    open();
    await userEvent.type(screen.getByRole("combobox"), "rel");
    await waitFor(() => expect(search).toHaveBeenCalledWith(expect.objectContaining({ q: "rel" })));
    await userEvent.type(screen.getByRole("combobox"), "a");
    await waitFor(() => expect(kbOptions()[0]).toHaveTextContent("Relay"));
    await act(async () => resolveOld([hit("h1", "Release notes", "/kb/ALY/release-notes-abcdefghij")]));
    expect(screen.queryByText("Release notes")).toBeNull();
  });

  it("shows a Search unavailable row on failure while navigation results still show", async () => {
    search.mockRejectedValue(new Error("boom"));
    view();
    open();
    await userEvent.type(screen.getByRole("combobox"), "todos");
    await waitFor(() => expect(screen.getByText(KB_UNAVAILABLE_NOTICE)).toBeInTheDocument());
    expect(within(screen.getByRole("group", { name: "NAVIGATE" })).getAllByRole("option").length).toBeGreaterThan(0);
    expect(screen.queryByText(/no matches/)).toBeNull();
  });

  it("pauses searching after a rate-limit answer", async () => {
    search.mockRejectedValue({ status: 429 });
    view();
    open();
    await userEvent.type(screen.getByRole("combobox"), "ab");
    await waitFor(() => expect(screen.getByText(KB_UNAVAILABLE_NOTICE)).toBeInTheDocument());
    const calls = search.mock.calls.length;
    await userEvent.type(screen.getByRole("combobox"), "c");
    await act(async () => new Promise((r) => setTimeout(r, 400)));
    expect(search.mock.calls.length).toBe(calls);
  });

  it("rejects hits whose url_path is not an in-app /kb/ path", async () => {
    search.mockResolvedValue([
      hit("a", "Evil one", "https://evil.example/kb/x"),
      hit("b", "Evil two", "//evil.example/kb/x"),
      hit("c", "Evil three", "/other/page"),
      hit("d", "Evil four", "/kb/a\\b"),
      hit("e", "Good page", "/kb/ALY/good-abcdefghij"),
    ]);
    view();
    open();
    await userEvent.type(screen.getByRole("combobox"), "page");
    await waitFor(() => expect(kbOptions()).toHaveLength(1));
    expect(screen.queryByText(/Evil/)).toBeNull();
  });

  it("clears KB results when the team changes", async () => {
    const { again } = view();
    open();
    await userEvent.type(screen.getByRole("combobox"), "release");
    await waitFor(() => expect(kbOptions()).toHaveLength(1));
    setAuth({ currentTeamId: "team-b" });
    act(() => again());
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(paletteStore.getState().query).toBe("");
    open();
    expect(screen.queryByText("Release notes")).toBeNull();
  });

  it("plain Enter on a KB result navigates in-app and does not open a window", async () => {
    const winOpen = vi.spyOn(window, "open").mockReturnValue(null);
    view();
    open();
    await userEvent.type(screen.getByRole("combobox"), "release");
    await waitFor(() => expect(kbOptions()).toHaveLength(1));
    await userEvent.keyboard("{ArrowDown}{Enter}");
    await waitFor(() => expect(screen.getByTestId("where")).toHaveTextContent("/kb/ALY/release-notes-abcdefghij"));
    expect(winOpen).not.toHaveBeenCalled();
  });

  describe("Cmd/Ctrl+Enter opens a new tab", () => {
    const typeAndSelectKb = async () => {
      await userEvent.type(screen.getByRole("combobox"), "release");
      await waitFor(() => expect(kbOptions()).toHaveLength(1));
      await userEvent.hover(kbOptions()[0]);
    };

    it.each([
      ["ctrlKey", { ctrlKey: true }],
      ["metaKey", { metaKey: true }],
    ])("web: window.open with noopener,noreferrer (%s)", async (_n, mod) => {
      vi.stubEnv("VITE_KB_WEB_ORIGIN", "https://app.example/hq");
      const winOpen = vi.spyOn(window, "open").mockReturnValue(null);
      view();
      open();
      await typeAndSelectKb();
      fireEvent.keyDown(screen.getByRole("combobox"), { key: "Enter", ...mod });
      expect(winOpen).toHaveBeenCalledWith(
        "https://app.example/hq/kb/ALY/release-notes-abcdefghij",
        "_blank",
        "noopener,noreferrer",
      );
      expect(screen.getByTestId("where")).toHaveTextContent("/");
      expect(paletteStore.getState().open).toBe(false);
    });

    it("desktop: uses the configured web origin (the main process hands it to a window)", async () => {
      vi.stubEnv("VITE_KB_WEB_ORIGIN", "https://app.example/hq/");
      (window as unknown as { electronAPI: object }).electronAPI = { platform: "linux" };
      const winOpen = vi.spyOn(window, "open").mockReturnValue(null);
      try {
        view();
        open();
        await typeAndSelectKb();
        fireEvent.keyDown(screen.getByRole("combobox"), { key: "Enter", metaKey: true });
        expect(winOpen).toHaveBeenCalledWith(
          "https://app.example/hq/kb/ALY/release-notes-abcdefghij",
          "_blank",
          "noopener,noreferrer",
        );
      } finally {
        delete (window as unknown as { electronAPI?: object }).electronAPI;
      }
    });

    it("falls back to in-app navigation when no http(s) URL can be built", async () => {
      vi.stubEnv("VITE_KB_WEB_ORIGIN", "app://file/hq");
      const winOpen = vi.spyOn(window, "open").mockReturnValue(null);
      view();
      open();
      await typeAndSelectKb();
      fireEvent.keyDown(screen.getByRole("combobox"), { key: "Enter", ctrlKey: true });
      expect(winOpen).not.toHaveBeenCalled();
      await waitFor(() => expect(screen.getByTestId("where")).toHaveTextContent("/kb/ALY/release-notes-abcdefghij"));
    });

    it("also works for navigation results", async () => {
      vi.stubEnv("VITE_KB_WEB_ORIGIN", "https://app.example/hq");
      const winOpen = vi.spyOn(window, "open").mockReturnValue(null);
      view();
      open();
      await userEvent.type(screen.getByRole("combobox"), "todos");
      fireEvent.keyDown(screen.getByRole("combobox"), { key: "Enter", ctrlKey: true });
      expect(winOpen).toHaveBeenCalledWith("https://app.example/hq/todos", "_blank", "noopener,noreferrer");
    });
  });
});

// Shortcut precedence (AC-09): v1's KbCommandPalette listens on `window` for Cmd/Ctrl+K with no focus
// check and skips events already `defaultPrevented`; the KB editor binds no Mod-K. So inside the editor
// Cmd/Ctrl+K opens the palette unless the editor (ProseMirror) handled and prevented the key, and with
// the v1 palette mounted exactly one of the two opens because the first to run marks the event handled.
describe("Cmd/Ctrl+K precedence", () => {
  const key = (target: Element, init: KeyboardEventInit = { key: "k", ctrlKey: true }) => {
    const event = new KeyboardEvent("keydown", { ...init, bubbles: true, cancelable: true });
    act(() => {
      target.dispatchEvent(event);
    });
    return event;
  };

  it("opens from inside a contenteditable editor, like v1", () => {
    view();
    const editor = document.createElement("div");
    editor.setAttribute("contenteditable", "true");
    editor.className = "ProseMirror";
    document.body.appendChild(editor);
    key(editor);
    expect(paletteStore.getState().open).toBe(true);
    editor.remove();
  });

  it("does not steal a key the editor already handled (defaultPrevented)", () => {
    view();
    const editor = document.createElement("div");
    editor.setAttribute("contenteditable", "true");
    editor.addEventListener("keydown", (e) => e.preventDefault());
    document.body.appendChild(editor);
    key(editor);
    expect(paletteStore.getState().open).toBe(false);
    editor.remove();
  });

  it.each(["before", "after"] as const)("exactly one palette opens with the v1 listener registered %s", (order) => {
    let v1Opened = 0;
    const v1 = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing) return;
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        v1Opened += 1;
      }
    };
    if (order === "before") window.addEventListener("keydown", v1);
    view();
    if (order === "after") window.addEventListener("keydown", v1);
    key(document.body);
    window.removeEventListener("keydown", v1);
    expect(v1Opened + (paletteStore.getState().open ? 1 : 0)).toBe(1);
  });

  it("ignores the key during IME composition", () => {
    view();
    key(document.body, { key: "k", ctrlKey: true, isComposing: true });
    expect(paletteStore.getState().open).toBe(false);
  });

  it("Esc closes and IME Enter does not select", async () => {
    view();
    open();
    await userEvent.type(screen.getByRole("combobox"), "todos");
    fireEvent.keyDown(screen.getByRole("combobox"), { key: "Enter", keyCode: 229, ctrlKey: true });
    expect(screen.getByTestId("where")).not.toHaveTextContent("/todos");
    await userEvent.keyboard("{Escape}");
    expect(paletteStore.getState().open).toBe(false);
  });
});
