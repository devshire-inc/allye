// Shared fixtures of the create-flow tests (ALY-72.11). Not a test file: the vi.mock calls stay in each
// test file (they are hoisted per module).
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { MemoryRouter, useLocation } from "react-router-dom";

import { ConfirmProvider } from "@v2/ui";

import { CreateHost } from "../create/CreateHost";
import { closeCreateFlow, useCreateFlow, type CreateFlow } from "../create/create-flow";

let flow: CreateFlow | undefined;

function Opener() {
  flow = useCreateFlow();
  return null;
}

function LocationProbe() {
  const location = useLocation();
  return <output data-testid="location">{`${location.pathname}${location.search}`}</output>;
}

/** Renders the host under the providers the screens give it; `open` runs against the live store. */
export function renderHost(initialEntry = "/projects") {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  const tree = () => (
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[initialEntry]}>
        <ConfirmProvider>
          <Opener />
          <CreateHost />
          <LocationProbe />
        </ConfirmProvider>
      </MemoryRouter>
    </QueryClientProvider>
  );
  const view = render(tree());
  return {
    /** Renders again (a context the host reads, such as the auth mock, changed). */
    rerender: () => view.rerender(tree()),
    user: userEvent.setup(),
    open: (run: (create: CreateFlow) => void) => act(() => run(flow as CreateFlow)),
    location: () => screen.getByTestId("location").textContent,
  };
}

export function resetHost(): void {
  act(() => closeCreateFlow());
  cleanup();
}
