import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { renderWithProviders } from "@/test/render";

import { InviteCodesCard } from "../InviteCodesCard";

const api = vi.hoisted(() => ({ getInviteCodes: vi.fn() }));
const toasts = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock("@/lib/api/access", () => api);
vi.mock("sonner", async (importOriginal) => ({
  ...(await importOriginal<typeof import("sonner")>()),
  toast: Object.assign(vi.fn(), toasts),
}));

const MIXED = {
  max: 3,
  codes: [
    { code: "AAAA-BBBB-CCCC", status: "available", usedAt: null },
    { code: "DDDD-EEEE-FFFF", status: "used", usedAt: "2026-03-05T10:00:00.000Z" },
    { code: "GGGG-HHHH-JJJJ", status: "available", usedAt: null },
  ],
};

describe("InviteCodesCard", () => {
  let writeText: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    vi.clearAllMocks();
    writeText = vi.fn().mockResolvedValue(undefined);
    api.getInviteCodes.mockResolvedValue(MIXED);
  });

  it("shows a loading state first", () => {
    api.getInviteCodes.mockReturnValue(new Promise(() => {}));
    renderWithProviders(<InviteCodesCard />);
    expect(screen.getByRole("status", { name: "Loading..." })).toBeInTheDocument();
  });

  it("lists the codes with their status", async () => {
    renderWithProviders(<InviteCodesCard />);
    expect(await screen.findByText("AAAA-BBBB-CCCC")).toBeInTheDocument();
    expect(screen.getByText("DDDD-EEEE-FFFF")).toBeInTheDocument();
    expect(screen.getAllByText("available")).toHaveLength(2);
    expect(screen.getByText(/used/)).toBeInTheDocument();
    expect(screen.getByText(/Mar 5, 2026/)).toBeInTheDocument();
  });

  it("copies the code", async () => {
    const user = userEvent.setup();
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    renderWithProviders(<InviteCodesCard />);
    await user.click(await screen.findByRole("button", { name: "Copy invite code AAAA-BBBB-CCCC" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("AAAA-BBBB-CCCC"));
  });

  it("copies the share link", async () => {
    const user = userEvent.setup();
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    renderWithProviders(<InviteCodesCard />);
    await user.click(await screen.findByRole("button", { name: "Copy invite link AAAA-BBBB-CCCC" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    const url = new URL(writeText.mock.calls[0][0] as string);
    expect(url.origin).toBe(window.location.origin);
    expect(url.pathname.endsWith("/redeem-invite")).toBe(true);
    expect(url.searchParams.get("code")).toBe("AAAA-BBBB-CCCC");
  });

  it("offers no copy for a used code", async () => {
    renderWithProviders(<InviteCodesCard />);
    await screen.findByText("DDDD-EEEE-FFFF");
    expect(screen.queryByRole("button", { name: /DDDD-EEEE-FFFF/ })).not.toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: /Copy invite/ })).toHaveLength(4);
  });

  it("shows an error with retry", async () => {
    const user = userEvent.setup();
    api.getInviteCodes.mockRejectedValueOnce(new Error("boom"));
    renderWithProviders(<InviteCodesCard />);
    await user.click(await screen.findByRole("button", { name: /retry|try again/i }));
    expect(await screen.findByText("AAAA-BBBB-CCCC")).toBeInTheDocument();
  });

  it("shows an empty state", async () => {
    api.getInviteCodes.mockResolvedValue({ max: 3, codes: [] });
    renderWithProviders(<InviteCodesCard />);
    expect(await screen.findByText("No invite codes yet")).toBeInTheDocument();
  });

  it("hides the link button when the page has no http origin", async () => {
    const original = window.location;
    Object.defineProperty(window, "location", { value: { ...original, protocol: "file:", origin: "null" }, configurable: true });
    try {
      renderWithProviders(<InviteCodesCard />);
      await screen.findByText("AAAA-BBBB-CCCC");
      expect(screen.getByRole("button", { name: "Copy invite code AAAA-BBBB-CCCC" })).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: /Copy invite link/ })).not.toBeInTheDocument();
    } finally {
      Object.defineProperty(window, "location", { value: original, configurable: true });
    }
  });

  it("does not crash on an invalid usedAt", async () => {
    api.getInviteCodes.mockResolvedValue({ max: 3, codes: [{ code: "DDDD-EEEE-FFFF", status: "used", usedAt: "not-a-date" }] });
    renderWithProviders(<InviteCodesCard />);
    expect(await screen.findByText("DDDD-EEEE-FFFF")).toBeInTheDocument();
    expect(screen.getByText("used")).toBeInTheDocument();
  });
});
