import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { StrictMode, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeDraftMirror, resetLocalDraftsForTests } from "@/lib/local-drafts";
import { Logger } from "@/services/logger.service";
import { ROUTE_IDS } from "@v2/switch/route-ids";
import { RouteErrorBoundary } from "../RouteErrorBoundary";

const SECRET = "secret-token-xyz at file:///home/u/app/index.js";

function Bomb({ message = SECRET, name }: { message?: string; name?: string }): never {
  const error = new Error(message);
  if (name) error.name = name;
  throw error;
}

function Harness({ initial = "/a", strict = false }: { initial?: string; strict?: boolean }) {
  const [path, setPath] = useState(initial);
  const body = (
    <>
      <button onClick={() => setPath("/b")}>go b</button>
      <RouteErrorBoundary resetKey={path} routeId={ROUTE_IDS.todos}>
        {path === "/a" ? <Bomb /> : <p>next route</p>}
      </RouteErrorBoundary>
    </>
  );
  return strict ? <StrictMode>{body}</StrictMode> : body;
}

describe("RouteErrorBoundary", () => {
  let log: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    log = vi.spyOn(Logger, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  });
  afterEach(() => vi.restoreAllMocks());

  it("shows ErrorState without error text and logs once with the route id", () => {
    render(<Harness strict />);
    expect(screen.getByRole("alert")).toBeInTheDocument();
    expect(screen.queryByText(/secret-token/)).toBeNull();
    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Reload" })).toBeInTheDocument();
    expect(log).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(log.mock.calls[0])).toContain(ROUTE_IDS.todos);
    expect(JSON.stringify(log.mock.calls[0])).not.toContain("file:///home");
  });

  it("renders the next route after navigation", () => {
    render(<Harness />);
    fireEvent.click(screen.getByText("go b"));
    expect(screen.getByText("next route")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("Retry re-renders the children", () => {
    let fail = true;
    function Flaky() {
      if (fail) throw new Error("boom");
      return <p>recovered</p>;
    }
    render(
      <RouteErrorBoundary resetKey="/x" routeId={ROUTE_IDS.todos}>
        <Flaky />
      </RouteErrorBoundary>,
    );
    fail = false;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(screen.getByText("recovered")).toBeInTheDocument();
  });

  it("Reload reloads the page", async () => {
    const reload = vi.fn();
    vi.stubGlobal("location", { ...window.location, reload });
    render(<Harness />);
    fireEvent.click(screen.getByRole("button", { name: "Reload" }));
    await waitFor(() => expect(reload).toHaveBeenCalled());
    vi.unstubAllGlobals();
  });

  it("Reload runs the registered flushers before the reload (ALY-273.5, BR-03)", async () => {
    const order: string[] = [];
    const reload = vi.fn(() => order.push("reload"));
    vi.stubGlobal("location", { ...window.location, reload });
    makeDraftMirror({ tenant: "t1", user: "u1", team: "tm1", entity: "spec-1", field: "content", kind: "spec" }).registerFlush(
      async () => {
        await Promise.resolve();
        order.push("flush");
      },
    );
    render(<Harness />);
    fireEvent.click(screen.getByRole("button", { name: "Reload" }));
    await waitFor(() => expect(order).toEqual(["flush", "reload"]));
    vi.unstubAllGlobals();
    resetLocalDraftsForTests();
  });

  it("offers no classic view action (retired by ALY-78)", () => {
    render(<Harness />);
    expect(screen.queryByRole("button", { name: /classic view/i })).toBeNull();
    expect(screen.queryByText(/classic view/i)).toBeNull();
    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Reload" })).toBeInTheDocument();
  });

  it("keeps ChunkErrorState for chunk load failures", () => {
    render(
      <RouteErrorBoundary resetKey="/x" routeId={ROUTE_IDS.todos}>
        <Bomb message="Failed to fetch dynamically imported module: file:///x/y.js" />
      </RouteErrorBoundary>,
    );
    expect(screen.getByText("This screen could not be loaded.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
  });
});
