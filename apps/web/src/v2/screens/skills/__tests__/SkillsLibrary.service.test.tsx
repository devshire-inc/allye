import { screen } from "@testing-library/react";
import { Route, Routes } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ConfirmProvider } from "@v2/ui";
import { renderWithProviders } from "@/test/render";

// The real skills service over a mocked api (ALY-75.10). Library body of an unexpected shape.
vi.mock("@/hooks/use-media-query", () => ({ useMediaQuery: () => true }));
const env = vi.hoisted(() => ({ mobile: false }));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => env.mobile }));
vi.mock("@/contexts/auth.context", () => ({
  useAuth: () => ({ permissions: ["skills:select"], teams: [], currentTeamId: null, team: null, user: { id: "u1", name: "Test" } }),
}));
const api = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock("@/services/api", () => ({ default: api }));

import SkillsWorkspace from "../SkillsWorkspace";

const PAGE_GRID = 'div.pointer-events-none[data-tone="b"]';
const pageGrid = (root: ParentNode) => Array.from(root.querySelectorAll<HTMLElement>(PAGE_GRID)).filter((el) => el.style.backgroundSize === "22px 22px");

beforeEach(() => {
  vi.clearAllMocks();
  env.mobile = false;
});

function renderWorkspace() {
  return renderWithProviders(
    <ConfirmProvider>
      <Routes>
        <Route path="/skills" element={<SkillsWorkspace />} />
      </Routes>
    </ConfirmProvider>,
    { routerProps: { initialEntries: ["/skills"] } },
  );
}

describe("Skills library with a malformed body (SE2)", () => {
  it("renders the empty library instead of an error when the success body has an unexpected shape (ALY-84)", async () => {
    api.get.mockResolvedValue({ data: { unexpected: true } });
    renderWorkspace();
    expect(await screen.findByText("Your skill library is empty")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("draws the page grid on desktop and none on phones (ALY-130 AC-09)", async () => {
    api.get.mockResolvedValue({ data: { unexpected: true } });
    const view = renderWorkspace();
    await screen.findByText("Your skill library is empty");
    const grids = pageGrid(view.container);
    expect(grids).toHaveLength(1);
    expect(grids[0]).toHaveClass("-z-10");
    view.unmount();

    env.mobile = true;
    const phone = renderWorkspace();
    await screen.findByText("Your skill library is empty");
    expect(pageGrid(phone.container)).toHaveLength(0);
  });
});
