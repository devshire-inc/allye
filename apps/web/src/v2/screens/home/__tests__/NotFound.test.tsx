import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";

import NotFound from "../NotFound";

const env = vi.hoisted(() => ({ mobile: false }));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => env.mobile }));

const at = (path: string) =>
  render(
    <MemoryRouter initialEntries={[path]}>
      <NotFound />
    </MemoryRouter>,
  );

describe("v2 NotFound", () => {
  it("shows the mono heading with the accent cursor and a way back to the dashboard", () => {
    at("/zzz");
    const heading = screen.getByRole("heading", { level: 1 });
    expect(heading).toHaveTextContent("Page not found");
    expect(heading.querySelector("[aria-hidden]")).toHaveTextContent("_");
    expect(screen.getByRole("link", { name: "Go to dashboard" })).toHaveAttribute("href", "/");
  });

  it("never echoes the unknown path", () => {
    const { container } = at("/secret-project-KEY/never-show-this");
    expect(container).not.toHaveTextContent(/secret-project-KEY|never-show-this/);
    expect(container.innerHTML).not.toMatch(/secret-project-KEY|never-show-this/);
  });

  it("points to the sidebar on desktop and to the tabs on phones, which have no sidebar (ALY-178.3)", () => {
    env.mobile = false;
    const desktop = at("/zzz");
    expect(desktop.container).toHaveTextContent(/sidebar/i);
    desktop.unmount();
    env.mobile = true;
    const phone = at("/zzz");
    expect(phone.container).not.toHaveTextContent(/sidebar/i);
    expect(phone.container).toHaveTextContent(/tabs below/i);
    expect(screen.getByRole("link", { name: "Go to Home" })).toHaveAttribute("href", "/");
    env.mobile = false;
  });
});
