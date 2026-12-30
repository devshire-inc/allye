import { screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { renderWithProviders } from "@/test/render";

import { ImportWizard } from "../ImportWizard";

vi.mock("@/contexts/sudo.context", () => ({ useSudo: () => ({ requestSudo: vi.fn() }) }));
vi.mock("@/services/api-catalog.service", () => ({ apiCatalogService: { importFromFile: vi.fn() } }));

describe("ImportWizard restyle (ALY-120.3, QA-019d)", () => {
  it("keeps the pinned titles and shows a hidden mono prompt", () => {
    renderWithProviders(<ImportWizard open onOpenChange={vi.fn()} />);
    const title = screen.getByText("Import API Specification");
    expect(title).toHaveClass("font-mono", "text-ay-a");
    expect(title.querySelector('[aria-hidden="true"]')?.textContent).toBe("> ");
    expect(screen.getByRole("button", { name: /Validate & Preview/ })).toBeInTheDocument();
  });

});
