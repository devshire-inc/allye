import { act, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ThemeProvider } from "@/hooks/use-theme";
import { THEME_IDS, THEMES } from "@v2/tokens";

import { renderWithProviders } from "@/test/render";

import { AppearanceSection } from "../Appearance";

const settings = vi.hoisted(() => ({ get: vi.fn(), update: vi.fn() }));

vi.mock("@/services/settings.service", () => ({ settingsService: settings }));

const THEME_KEY = "allye-ui-theme";
const root = document.documentElement;

const themeButton = (name: string) => screen.getByRole("button", { name: (n) => n.replace(/ \u25CF.*$/, "") === name });

function renderAppearance(mobile = false) {
  return renderWithProviders(
    <ThemeProvider defaultTheme="dark">
      <AppearanceSection mobile={mobile} />
    </ThemeProvider>,
  );
}

describe("Appearance", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    root.removeAttribute("data-theme");
    root.classList.remove("light", "dark");
    settings.get.mockResolvedValue({});
    settings.update.mockResolvedValue({});
  });

  it("lists the 26 themes grouped dark and light and applies the selection", async () => {
    renderAppearance();
    const dark = THEME_IDS.filter((id) => !THEMES[id].light);
    const light = THEME_IDS.filter((id) => THEMES[id].light);
    expect(THEME_IDS).toHaveLength(26);
    const darkGroup = screen.getByRole("region", { name: "// DARK (17)" });
    const lightGroup = screen.getByRole("region", { name: "// LIGHT (9)" });
    expect(dark).toHaveLength(17);
    expect(light).toHaveLength(9);
    expect(within(darkGroup).getAllByRole("button")).toHaveLength(17);
    expect(within(lightGroup).getAllByRole("button")).toHaveLength(9);
    for (const id of THEME_IDS) {
      expect(themeButton(THEMES[id].name)).toBeInTheDocument();
    }

    const target = light[1];
    await userEvent.click(themeButton(THEMES[target].name));
    expect(themeButton(THEMES[target].name)).toHaveAttribute("aria-pressed", "true");
    expect(screen.getAllByRole("button", { pressed: true })).toHaveLength(1);
    expect(localStorage.getItem(THEME_KEY)).toBe(target);
    expect(root).toHaveAttribute("data-theme", target);
    expect(root).toHaveClass("light");
    expect(root).not.toHaveClass("dark");
  });

  it("marks the current theme as pressed", () => {
    localStorage.setItem(THEME_KEY, "dracula");
    renderAppearance();
    const pressed = screen.getAllByRole("button", { pressed: true });
    expect(pressed).toHaveLength(1);
    expect(pressed[0]).toHaveTextContent(THEMES.dracula.name);
    expect(pressed[0]).toHaveTextContent("active");
  });

  it("selects a theme with the keyboard", async () => {
    renderAppearance();
    const user = userEvent.setup();
    const nord = themeButton(THEMES.nord.name);
    nord.focus();
    await user.keyboard("{Enter}");
    await user.keyboard(" ");
    expect(themeButton(THEMES.nord.name)).toHaveAttribute("aria-pressed", "true");
    expect(localStorage.getItem(THEME_KEY)).toBe("nord");
    expect(root).toHaveAttribute("data-theme", "nord");
  });

  it("does not change the theme on hover or focus, only on click (no live preview)", async () => {
    const user = userEvent.setup();
    renderAppearance();
    const initial = root.getAttribute("data-theme");
    const card = themeButton(THEMES.nord.name);
    await user.hover(card);
    act(() => card.focus());
    await user.unhover(card);
    expect(root.getAttribute("data-theme")).toBe(initial);
    expect(localStorage.getItem(THEME_KEY)).toBeNull();
    expect(card).toHaveAttribute("aria-pressed", "false");
    expect(settings.update).not.toHaveBeenCalled();
    await user.click(card);
    expect(root).toHaveAttribute("data-theme", "nord");
    expect(localStorage.getItem(THEME_KEY)).toBe("nord");
  });

  it("has no New UI toggle nor per-screen override reset (retired by ALY-78)", () => {
    renderAppearance();
    expect(screen.queryByRole("switch")).toBeNull();
    expect(screen.queryByText(/New UI \(beta\)/)).toBeNull();
    expect(screen.queryByText(/Reset per-screen overrides/)).toBeNull();
    expect(screen.queryByText(/classic view/i)).toBeNull();
  });

  it("makes every theme card fill its grid cell (QA-007)", () => {
    renderAppearance();
    const cards = [
      ...within(screen.getByRole("region", { name: "// DARK (17)" })).getAllByRole("button"),
      ...within(screen.getByRole("region", { name: "// LIGHT (9)" })).getAllByRole("button"),
    ];
    expect(cards).toHaveLength(26);
    for (const card of cards) expect(card).toHaveClass("w-full");
  });

  it("uses the two-column mobile layout", () => {
    const { container } = renderAppearance(true);
    expect(container.querySelector("section[data-mobile='true']")).not.toBeNull();
    expect(container.querySelector("ul")?.className).toContain("grid-cols-2");
  });
});
