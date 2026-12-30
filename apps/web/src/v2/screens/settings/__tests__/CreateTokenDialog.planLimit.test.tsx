import { ConfirmProvider } from "@v2/ui";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { AxiosError, type AxiosResponse } from "axios";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { renderWithProviders } from "@/test/render";

import SettingsScreen from "../SettingsScreen";
import { LocationProbe } from "./LocationProbe";
import { makeAuth, makePat } from "./harness";

// ALY-239.5 (AC-07, BR-05): a 403 PLAN_LIMIT_REACHED on token create shows the one sentence in the dialog.
const AC07 =
  "You have reached the limit of 5 personal access tokens. Revoke a token you no longer use in Settings, then try again.";

const auth = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
const sudo = vi.hoisted(() => ({ requestSudo: vi.fn() }));
const svc = vi.hoisted(() => ({ pats: { list: vi.fn(), create: vi.fn(), revoke: vi.fn() } }));

vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
vi.mock("@/contexts/auth.context", () => ({ useAuth: () => auth.current }));
vi.mock("@/contexts/sudo.context", () => ({ useSudo: () => sudo }));
vi.mock("@/services/pat.service", () => ({ patService: svc.pats }));

function planLimit(details: Record<string, unknown>): AxiosError {
  const config = { url: "/api/pats", method: "post" } as never;
  const response = {
    status: 403,
    data: { error: { statusCode: 403, message: { code: "PLAN_LIMIT_REACHED", message: "x", details } } },
    headers: {},
    config,
    statusText: "",
  } as AxiosResponse;
  return new AxiosError("Request failed", "ERR_BAD_REQUEST", config, {}, response);
}

describe("CreateTokenDialog plan limit", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    auth.current = makeAuth();
    svc.pats.list.mockResolvedValue([makePat()]);
    svc.pats.create.mockRejectedValue(planLimit({ feature: "max_pats", limit: 5, current: 5 }));
  });

  it("shows the AC-07 sentence once in the open dialog and keeps the form", async () => {
    const user = userEvent.setup();
    renderWithProviders(
      <ConfirmProvider>
        <SettingsScreen />
        <LocationProbe />
      </ConfirmProvider>,
      { routerProps: { initialEntries: ["/settings?tab=pat"] } },
    );
    await user.click(await screen.findByRole("button", { name: /create token|new token/i }));
    await user.type(await screen.findByRole("textbox", { name: "Name *" }), "Deploy bot");
    await user.click(screen.getByRole("checkbox", { name: "Read Memories" }));
    await user.click(screen.getByRole("button", { name: "Create Token" }));

    const dialog = await screen.findByRole("dialog");
    expect(await screen.findAllByText(AC07)).toHaveLength(1);
    expect(dialog).toHaveTextContent(AC07);
    expect(screen.getByRole("textbox", { name: "Name *" })).toHaveValue("Deploy bot");
    expect(screen.getByRole("checkbox", { name: "Read Memories" })).toBeChecked();
    expect(sudo.requestSudo).not.toHaveBeenCalled();
    expect(dialog.textContent).not.toMatch(/PLAN_LIMIT|403/);

    // ALY-343 (R-02, BR-06): the link asks before the typed form is lost.
    await user.click(screen.getByRole("link", { name: "Plan and usage" }));
    await user.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Keep editing" }));
    expect(screen.getByRole("textbox", { name: "Name *" })).toHaveValue("Deploy bot");
    expect(screen.getByTestId("location")).toHaveTextContent("/settings?tab=pat");
    await user.click(screen.getByRole("link", { name: "Plan and usage" }));
    await user.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Discard" }));
    await waitFor(() => expect(screen.getByTestId("location")).toHaveTextContent("/settings?tab=plan"));
  });
});
