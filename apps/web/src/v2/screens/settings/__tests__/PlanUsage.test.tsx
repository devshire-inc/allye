import { QueryClient } from "@tanstack/react-query";
import { act, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { renderWithProviders } from "@/test/render";
import type { PlanUsage as Usage, PlanUsageLimit } from "@/types/organization.types";

import { PlanUsage } from "../PlanUsage";

// ALY-343.3: the "Plan and usage" tab over a mocked usage read.
const svc = vi.hoisted(() => ({ getUsage: vi.fn() }));
vi.mock("@/services/organization.service", () => ({ organizationService: svc }));

const line = (feature: string, used: number, limit: number | null, over: Partial<PlanUsageLimit> = {}): PlanUsageLimit => ({
  feature,
  scope: "organization",
  unit: "count",
  used,
  limit,
  ...over,
});
const usage = (limits: PlanUsageLimit[], type = "free"): Usage => ({ plan: { name: "Free (alpha)", type }, limits });

const show = () => renderWithProviders(<PlanUsage mobile={false} />);
const rows = async () => within(await screen.findByRole("list", { name: "Limits" })).getAllByRole("listitem");

beforeEach(() => vi.clearAllMocks());

describe("PlanUsage", () => {
  it("shows the plan and the eight limits in the server's order, tokens marked as yours (AC-01, AC-04, BR-01, BR-04)", async () => {
    svc.getUsage.mockResolvedValue(
      usage([
        line("max_teams", 1, 1),
        line("max_members", 1, 1),
        line("max_projects", 2, 5),
        line("max_pats", 1, 5, { scope: "user" }),
        line("storage_mb", 300, 10240, { unit: "mb" }),
        line("max_memories", 1200, 10000),
        line("max_skills", 3, 10),
        line("max_kb_pages", 12, 50),
      ]),
    );
    show();
    const items = await rows();
    expect(screen.getByRole("heading", { name: "Free (alpha)" })).toBeInTheDocument();
    expect(items.map((item) => item.querySelector("[data-part=name]")?.textContent)).toEqual([
      "Teams",
      "People",
      "Active projects",
      "Access tokens (yours)",
      "Files",
      "Memories",
      "Skills",
      "Knowledge base pages",
    ]);
    expect(items[4]).toHaveTextContent("300 MB of 10 GB");
    expect(items[5]).toHaveTextContent("1,200 of 10,000");
    expect(screen.getByRole("progressbar", { name: "Access tokens (yours)" })).toHaveAttribute("aria-valuetext", "1 of 5");
  });

  it("marks 79, 80, 100 and 167% and a limit of 0 with words, and caps the bar (AC-03, BR-03)", async () => {
    svc.getUsage.mockResolvedValue(
      usage([line("max_memories", 79, 100), line("max_skills", 8, 10), line("max_teams", 1, 1), line("max_projects", 5, 3), line("max_members", 0, 0)]),
    );
    show();
    const [fine, almost, full, over, zero] = await rows();
    expect(fine).not.toHaveTextContent(/Almost full|Full|Over the limit/);
    expect(almost).toHaveTextContent("Almost full");
    expect(full).toHaveTextContent("Full");
    expect(full).not.toHaveTextContent("Everything stays available");
    expect(over).toHaveTextContent("5 of 3");
    expect(over).toHaveTextContent("Over the limit");
    expect(over).toHaveTextContent("Everything stays available. Only adding is stopped.");
    expect(within(over).getByRole("progressbar")).toHaveAttribute("aria-valuenow", "100");
    expect(within(over).getByRole("progressbar")).toHaveAttribute("aria-valuetext", "5 of 3, Over the limit");
    expect(zero).toHaveTextContent("Full");
    expect(within(zero).getByRole("progressbar")).toHaveAttribute("aria-valuenow", "100");
  });

  it("an unlimited item has no bar, and an unknown limit shows no internal name (AC-02, AC-10)", async () => {
    svc.getUsage.mockResolvedValue(usage([line("storage_mb", 1536, null, { unit: "mb" }), line("max_widgets", 2, 4)], "paid"));
    show();
    const [files, unknown] = await rows();
    expect(files).toHaveTextContent("1.5 GB · Unlimited");
    expect(within(files).queryByRole("progressbar")).not.toBeInTheDocument();
    expect(unknown).toHaveTextContent("Other limit");
    expect(document.body).not.toHaveTextContent("max_widgets");
  });

  it.each([
    ["free", true],
    ["paid", false],
  ])("a %s plan says paid plans are coming soon: %s, with no button (AC-11, BR-07)", async (type, soon) => {
    svc.getUsage.mockResolvedValue(usage([line("max_skills", 1, 10)], type));
    show();
    await rows();
    expect(screen.queryByText("Paid plans are coming soon.") !== null).toBe(soon);
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });

  it("a failed read shows an error and no numbers; Retry loads them (AC-05)", async () => {
    svc.getUsage.mockRejectedValueOnce(new Error("down"));
    svc.getUsage.mockResolvedValue(usage([line("max_skills", 1, 10)]));
    show();
    const alert = await screen.findByRole("alert");
    expect(screen.queryByRole("list")).not.toBeInTheDocument();
    expect(document.body).not.toHaveTextContent("Unlimited");
    await userEvent.click(within(alert).getByRole("button", { name: "Retry" }));
    expect(await rows()).toHaveLength(1);
  });

  it("a failed refresh keeps the last numbers with the error and Retry (R-04)", async () => {
    svc.getUsage.mockResolvedValueOnce(usage([line("max_skills", 1, 10)]));
    svc.getUsage.mockRejectedValue(new Error("down"));
    const client = new QueryClient();
    renderWithProviders(<PlanUsage mobile={false} />, { queryClient: client });
    await rows();
    await act(() => client.refetchQueries());
    expect(within(await screen.findByRole("alert")).getByRole("button", { name: "Retry" })).toBeInTheDocument();
    expect((await rows())[0]).toHaveTextContent("1 of 10");
  });

  it("shows MB when rounding to GB would make different amounts read the same (R-05)", async () => {
    svc.getUsage.mockResolvedValue(usage([line("storage_mb", 10250, 10240, { unit: "mb" })]));
    show();
    expect((await rows())[0]).toHaveTextContent("10,250 MB of 10,240 MB");
  });
});
