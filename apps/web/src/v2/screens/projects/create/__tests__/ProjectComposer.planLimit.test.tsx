import { ConfirmProvider } from "@v2/ui";
import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { AxiosError, type AxiosResponse } from "axios";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { renderWithProviders } from "@/test/render";

import { ProjectComposer } from "../ProjectComposer";

// ALY-239.5 (AC-08, BR-05): max_projects PLAN_LIMIT_REACHED shows inline, the composer keeps its data.
const create = vi.hoisted(() => ({ mutateAsync: vi.fn() }));
const nav = vi.hoisted(() => ({ navigate: vi.fn(), close: vi.fn() }));

vi.mock("@/contexts/auth.context", () => ({
  useAuth: () => ({ teams: [{ id: "t1", name: "Dev" }], currentTeamId: "t1" }),
}));
vi.mock("@/hooks/use-projects", () => ({ useCreateProject: () => create }));
vi.mock("react-router-dom", async (orig) => ({ ...(await orig<typeof import("react-router-dom")>()), useNavigate: () => nav.navigate }));
vi.mock("../create-flow", () => ({ closeCreateFlow: nav.close }));

function planLimit(): AxiosError {
  const config = { url: "/api/projects", method: "post" } as never;
  const response = {
    status: 403,
    data: {
      error: {
        statusCode: 403,
        message: { code: "PLAN_LIMIT_REACHED", message: "x", details: { feature: "max_projects", limit: 5, current: 5 } },
      },
    },
    headers: {},
    config,
    statusText: "",
  } as AxiosResponse;
  return new AxiosError("Request failed", "ERR_BAD_REQUEST", config, {}, response);
}

describe("ProjectComposer plan limit", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.matchMedia = ((query: string) => ({
      matches: true,
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })) as unknown as typeof window.matchMedia;
    create.mutateAsync.mockRejectedValue(planLimit());
  });

  it("shows the limit message inline once and keeps the composer data", async () => {
    const user = userEvent.setup();
    renderWithProviders(
      <ConfirmProvider>
        <ProjectComposer />
      </ConfirmProvider>,
    );
    await user.type(await screen.findByRole("textbox", { name: /name/i }), "Allye Platform");
    await user.click(screen.getByRole("button", { name: /create project/i }));

    const text =
      "You have reached the limit of 5 projects (5 in use). Archive a project you no longer need, then try again.";
    expect(await screen.findAllByText(text)).toHaveLength(1);
    expect(screen.getByRole("textbox", { name: /name/i })).toHaveValue("Allye Platform");
    expect(nav.close).not.toHaveBeenCalled();
    expect(nav.navigate).not.toHaveBeenCalled();
    expect(document.body.textContent).not.toMatch(/PLAN_LIMIT|403/);
  });
});
