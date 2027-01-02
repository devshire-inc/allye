import { hasDirtyWork } from "@v2/patterns/shared/dirty-work";
import { ConfirmProvider } from "@v2/ui";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { renderWithProviders } from "@/test/render";

import SettingsScreen from "../SettingsScreen";
import { makeAuth } from "./harness";

const auth = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
const toasts = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
const svc = vi.hoisted(() => ({
  pats: { list: vi.fn() },
  profile: { updateProfile: vi.fn(), updateLanguage: vi.fn(), changePassword: vi.fn() },
  mfa: { getStatus: vi.fn() },
}));

vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
// What follows a password change has its own test (PasswordSignOut).
vi.mock("../leave-after-password-change", () => ({ leaveAfterPasswordChange: async () => undefined }));
vi.mock("@/contexts/auth.context", () => ({ useAuth: () => auth.current }));
vi.mock("@/contexts/sudo.context", () => ({ useSudo: () => ({ requestSudo: vi.fn().mockResolvedValue(true) }) }));
vi.mock("@/services/mfa.service", () => ({ mfaService: svc.mfa }));
vi.mock("@/services/pat.service", () => ({ patService: svc.pats }));
vi.mock("@/services/profile.service", () => ({ profileService: svc.profile }));
vi.mock("sonner", async (importOriginal) => ({
  ...(await importOriginal<typeof import("sonner")>()),
  toast: Object.assign(vi.fn(), toasts),
}));

function renderProfile() {
  return renderWithProviders(
    <ConfirmProvider>
      <SettingsScreen />
    </ConfirmProvider>,
    { routerProps: { initialEntries: ["/settings?tab=profile"] } },
  );
}

describe("Profile", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    auth.current = makeAuth();
    svc.pats.list.mockResolvedValue([]);
    svc.mfa.getStatus.mockResolvedValue({ enrolled: false, passkeys: 0 });
    svc.profile.updateProfile.mockResolvedValue({ message: "ok", user: {} });
    svc.profile.updateLanguage.mockResolvedValue({ message: "ok", user: {} });
    svc.profile.changePassword.mockResolvedValue({ message: "ok" });
  });

  it("shows the read-only account, organization and plan information", async () => {
    renderProfile();
    expect(await screen.findByText("bento@example.com")).toBeInTheDocument();
    expect(screen.getByText("active")).toBeInTheDocument();
    expect(screen.getByText("Acme Dev")).toBeInTheDocument();
    expect(screen.getByText("individual")).toBeInTheDocument();
    expect(screen.getByText("Free")).toBeInTheDocument();
    expect(screen.getByText("free")).toBeInTheDocument();
    expect(screen.getByText("Development")).toBeInTheDocument();
    expect(screen.getByText("Default team")).toBeInTheDocument();
    expect(screen.getByText("August 30, 2025")).toBeInTheDocument();
    expect(screen.getByText("August 17, 2026")).toBeInTheDocument();
  });

  it("the password dialog reminds a person with passkeys that they stay, and nobody else", async () => {
    const user = userEvent.setup();
    renderProfile();
    await user.click(await screen.findByRole("button", { name: "Change" }));
    const dialog = await screen.findByRole("dialog", { name: "Change Password" });
    await waitFor(() => expect(svc.mfa.getStatus).toHaveBeenCalledTimes(1));
    expect(dialog).not.toHaveTextContent(/passkey/);
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    svc.mfa.getStatus.mockResolvedValue({ enrolled: false, passkeys: 1 });
    await user.click(screen.getByRole("button", { name: "Change" }));
    expect(
      await screen.findByText("Your passkeys still work. Check them in Settings > Security and remove those of lost devices and any you did not add."),
    ).toBeInTheDocument();
  });

  it("edits the name inline with an optimistic update", async () => {
    const user = userEvent.setup();
    let finish: (value: unknown) => void = () => {};
    svc.profile.updateProfile.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    renderProfile();
    await user.click(await screen.findByRole("button", { name: "Edit name" }));
    const input = screen.getByRole("textbox", { name: "Name" });
    expect(input).toHaveValue("Bento Ferreira");
    await user.clear(input);
    await user.type(input, "Bento F.");
    await user.click(screen.getByRole("button", { name: "Save name" }));
    // the new value shows while the request is still pending, with a saving indicator
    expect(await screen.findByText("Bento F.")).toBeInTheDocument();
    expect(screen.getByRole("status", { name: "Saving name" })).toBeInTheDocument();
    expect(svc.profile.updateProfile).toHaveBeenCalledWith({ name: "Bento F." });
    finish({ message: "ok", user: {} });
    await waitFor(() => expect(screen.queryByRole("status", { name: "Saving name" })).not.toBeInTheDocument());
  });

  it("cancels the inline edit with Escape", async () => {
    const user = userEvent.setup();
    renderProfile();
    await user.click(await screen.findByRole("button", { name: "Edit name" }));
    await user.type(screen.getByRole("textbox", { name: "Name" }), "x{Escape}");
    expect(screen.getByText("Bento Ferreira")).toBeInTheDocument();
    expect(svc.profile.updateProfile).not.toHaveBeenCalled();
  });

  it("changes the language optimistically", async () => {
    const user = userEvent.setup();
    let finish: (value: unknown) => void = () => {};
    svc.profile.updateLanguage.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    renderProfile();
    const select = await screen.findByRole("combobox", { name: "Language" });
    expect(select).toHaveValue("en-US");
    expect(Array.from((select as HTMLSelectElement).options).map((o) => o.textContent)).toEqual(["English", "Português", "Español"]);
    await user.selectOptions(select, "pt-BR");
    expect(select).toHaveValue("pt-BR");
    expect(select).toBeDisabled();
    expect(svc.profile.updateLanguage).toHaveBeenCalledWith({ language: "pt-BR" });
    finish({ message: "ok", user: {} });
    await waitFor(() => expect(select).toBeEnabled());
  });

  it("validates and changes the password", async () => {
    const user = userEvent.setup();
    const view = renderProfile();
    await user.click(await screen.findByRole("button", { name: "Change" }));
    await user.click(await screen.findByRole("button", { name: "Change Password" }));
    expect(await screen.findByText("Current password is required")).toBeInTheDocument();
    expect(screen.getByText("New password is required")).toBeInTheDocument();

    await user.type(screen.getByLabelText("Current Password"), "old-secret");
    await user.type(screen.getByLabelText("New Password"), "short");
    await user.type(screen.getByLabelText("Confirm New Password"), "other");
    await user.click(screen.getByRole("button", { name: "Change Password" }));
    expect(await screen.findByText("Password must be at least 8 characters")).toBeInTheDocument();
    expect(screen.getByText("Passwords do not match")).toBeInTheDocument();
    expect(svc.profile.changePassword).not.toHaveBeenCalled();

    await user.clear(screen.getByLabelText("New Password"));
    await user.type(screen.getByLabelText("New Password"), "new-secret-1");
    await user.clear(screen.getByLabelText("Confirm New Password"));
    await user.type(screen.getByLabelText("Confirm New Password"), "new-secret-1");
    await user.click(screen.getByRole("button", { name: "Change Password" }));
    await waitFor(() => expect(svc.profile.changePassword).toHaveBeenCalledWith({ currentPassword: "old-secret", newPassword: "new-secret-1" }));
    await waitFor(() => expect(toasts.success).toHaveBeenCalledWith("Password changed successfully"));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(JSON.stringify(toasts.success.mock.calls)).not.toContain("secret");

    // the passwords are not kept as mutation variables
    await waitFor(() => expect(JSON.stringify(view.queryClient.getMutationCache().getAll().map((m) => [m.options, m.state]))).not.toContain("secret"));
    // reopening shows empty fields
    await user.click(screen.getByRole("button", { name: "Change" }));
    expect(await screen.findByLabelText("Current Password")).toHaveValue("");
  });

  // ALY-292.2 (AC-04, D-03): unsaved text in these forms holds the stale-chunk reload back.
  describe("dirty work", () => {
    it("is dirty while the name edit differs from the saved name, clean on Escape, unchanged text or unmount", async () => {
      const user = userEvent.setup();
      const view = renderProfile();
      await user.click(await screen.findByRole("button", { name: "Edit name" }));
      expect(hasDirtyWork()).toBe(false);
      const input = screen.getByRole("textbox", { name: "Name" });
      await user.type(input, "x");
      expect(hasDirtyWork()).toBe(true);
      await user.clear(input);
      await user.type(input, "Bento Ferreira");
      expect(hasDirtyWork()).toBe(false);
      await user.type(input, "y");
      expect(hasDirtyWork()).toBe(true);
      await user.keyboard("{Escape}");
      expect(hasDirtyWork()).toBe(false);
      await user.click(await screen.findByRole("button", { name: "Edit name" }));
      await user.type(screen.getByRole("textbox", { name: "Name" }), "z");
      expect(hasDirtyWork()).toBe(true);
      view.unmount();
      expect(hasDirtyWork()).toBe(false);
    });

    it("is clean again once the edited name is saved", async () => {
      const user = userEvent.setup();
      renderProfile();
      await user.click(await screen.findByRole("button", { name: "Edit name" }));
      await user.type(screen.getByRole("textbox", { name: "Name" }), "!");
      expect(hasDirtyWork()).toBe(true);
      await user.click(screen.getByRole("button", { name: "Save name" }));
      await waitFor(() => expect(svc.profile.updateProfile).toHaveBeenCalledWith({ name: "Bento Ferreira!" }));
      expect(hasDirtyWork()).toBe(false);
    });

    it("the password dialog is dirty once any field has text and clean when it closes", async () => {
      const user = userEvent.setup();
      const view = renderProfile();
      await user.click(await screen.findByRole("button", { name: "Change" }));
      await screen.findByLabelText("Current Password");
      expect(hasDirtyWork()).toBe(false);
      await user.type(screen.getByLabelText("Confirm New Password"), "a");
      expect(hasDirtyWork()).toBe(true);
      await user.clear(screen.getByLabelText("Confirm New Password"));
      expect(hasDirtyWork()).toBe(false);
      await user.type(screen.getByLabelText("Current Password"), "old-secret");
      expect(hasDirtyWork()).toBe(true);
      await user.keyboard("{Escape}");
      await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
      expect(hasDirtyWork()).toBe(false);
      await user.click(screen.getByRole("button", { name: "Change" }));
      await user.type(await screen.findByLabelText("New Password"), "typing");
      expect(hasDirtyWork()).toBe(true);
      view.unmount();
      expect(hasDirtyWork()).toBe(false);
    });
  });
});
