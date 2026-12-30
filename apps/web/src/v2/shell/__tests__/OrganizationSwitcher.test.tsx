import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { AxiosError, CanceledError } from "axios";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { useLeaveGuard } from "@v2/patterns/document/use-leave-guard";
import { OrganizationSwitcher } from "../OrganizationSwitcher";

// ALY-331 AC-08, AC-09, AC-12

const switchOrganization = vi.fn();
const requestSudo = vi.fn();
const mockUseAuth = vi.fn();
const toastError = vi.hoisted(() => vi.fn());
vi.mock("@/contexts/auth.context", () => ({ useAuth: () => mockUseAuth() }));
vi.mock("@/contexts/sudo.context", () => ({ useSudo: () => ({ requestSudo }) }));
vi.mock("sonner", async (original) => {
  const real = await original<typeof import("sonner")>();
  return { ...real, toast: Object.assign(vi.fn(), real.toast, { error: toastError }) };
});

const A = { id: "org-a", name: "Acme" };
const B = { id: "org-b", name: "Bravo" };

function refusal(status: number, code: string, message: string): AxiosError {
  return new AxiosError("refused", "ERR_BAD_REQUEST", undefined, undefined, {
    status, statusText: "", headers: {}, config: { headers: {} } as never, data: { error: { statusCode: status, message: { code, message } } },
  });
}

function mount(surface: "menu" | "screen" = "screen") {
  return render(<MemoryRouter><OrganizationSwitcher surface={surface} /></MemoryRouter>);
}
const row = (name: string) => screen.getByRole("button", { name });

beforeEach(() => {
  vi.resetAllMocks();
  mockUseAuth.mockReturnValue({ tenant: { id: "org-a", name: "Acme", type: "org" }, organizations: [A, B], switchOrganization });
});

describe("OrganizationSwitcher", () => {
  it("lists the organizations with the current one marked", () => {
    mount();
    expect(screen.getAllByRole("button").map((b) => [b.getAttribute("aria-label"), b.getAttribute("aria-pressed")])).toEqual([["Acme", "true"], ["Bravo", "false"]]);
  });

  it.each([["one organization", [A]], ["no list yet", undefined]])("shows nothing with %s", (_name, organizations) => {
    mockUseAuth.mockReturnValue({ tenant: A, organizations, switchOrganization });
    const { container } = mount();
    expect(container).toBeEmptyDOMElement();
  });

  it("opens another organization once, and the current one never", async () => {
    switchOrganization.mockReturnValue(new Promise(() => {}));
    mount();
    await userEvent.click(row("Acme"));
    expect(switchOrganization).not.toHaveBeenCalled();
    await userEvent.click(row("Bravo"));
    await userEvent.click(row("Bravo"));
    expect(switchOrganization.mock.calls).toEqual([["org-b"]]);
    expect(row("Bravo")).toHaveTextContent("opening…");
  });

  it("asks over unsaved text and stays on cancel", async () => {
    const confirm = vi.fn().mockResolvedValue(false);
    function Dirty() {
      useLeaveGuard(true, { confirm });
      return null;
    }
    render(<MemoryRouter><Dirty /><OrganizationSwitcher surface="screen" /></MemoryRouter>);
    await userEvent.click(row("Bravo"));
    await waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
    expect(switchOrganization).not.toHaveBeenCalled();
  });

  it("says why a switch was refused, and can be used again", async () => {
    const message = "This organization requires two-step verification. Turn it on in Settings, then switch.";
    switchOrganization.mockRejectedValueOnce(refusal(403, "MFA_ENROLLMENT_REQUIRED", message));
    mount();
    await userEvent.click(row("Bravo"));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith(message, expect.anything()));
    await userEvent.click(row("Bravo"));
    expect(switchOrganization).toHaveBeenCalledTimes(2);
  });

  it("asks for the code and repeats the switch; a closed dialog says nothing more", async () => {
    switchOrganization.mockRejectedValue(refusal(403, "SUDO_REQUIRED", "Sudo verification required"));
    requestSudo.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    switchOrganization.mockRejectedValueOnce(refusal(403, "SUDO_REQUIRED", "Sudo verification required")).mockRejectedValueOnce(new CanceledError());
    mount();
    await userEvent.click(row("Bravo"));
    await waitFor(() => expect(switchOrganization).toHaveBeenCalledTimes(2));
    await userEvent.click(row("Bravo"));
    await waitFor(() => expect(requestSudo).toHaveBeenCalledTimes(2));
    expect(switchOrganization).toHaveBeenCalledTimes(3);
    expect(toastError).not.toHaveBeenCalled();
  });
});
