import fs from "node:fs";
import path from "node:path";

import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { roleAuth } from "@v2/access/testing";
import { MoreScreen } from "@v2/shell/MoreScreen";
import { ConfirmProvider } from "@v2/ui";
import { MD_MEDIA_QUERY } from "@v2/tokens/scales";

import type { InstallState } from "@/lib/pwa/install";

import { contrast } from "../../../tokens/__tests__/contrast-util";
import { InstallSection } from "../InstallSection";

// ALY-272.8 NFR-01: the text the install UI renders reaches WCAG 4.5:1 in every theme. The pairs are not hard-coded:
// each is read from the classes of the rendered DOM (the nearest `text-ay-*` colour and the nearest `bg-ay-*` surface
// of every element that holds text), then checked against the tokens of themes.json.
const pwa = vi.hoisted(() => ({ state: "prompt" as InstallState }));
vi.mock("@/lib/pwa/install", async () => {
  const react = await import("react");
  return {
    useInstallState: () => react.useSyncExternalStore(() => () => {}, () => pwa.state),
    promptInstall: vi.fn(),
  };
});
vi.mock("@/contexts/auth.context", () => ({
  useAuth: () => ({
    ...roleAuth("admin"),
    user: { id: "u1", name: "Ada Lovelace", email: "ada@example.com" },
    tenant: { id: "tn", name: "Acme Dev", type: "org" },
    logout: vi.fn(),
  }),
}));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => true }));

type Themes = Record<string, { light: boolean; tokens: Record<string, string> }>;
const themes = JSON.parse(
  fs.readFileSync(path.resolve(import.meta.dirname, "../../../tokens/themes.json"), "utf8"),
) as Themes;
const entries = Object.entries(themes);
const tokenNames = new Set(Object.keys(entries[0]![1].tokens));

/** The page behind a Settings section has the `bg` surface (no class of its own). */
const PAGE_SURFACE = "bg";

function tokenClass(el: Element, prefix: "text" | "bg"): string | null {
  for (const cls of el.classList) {
    if (!cls.startsWith(`${prefix}-ay-`)) continue;
    const name = cls.slice(`${prefix}-ay-`.length);
    if (tokenNames.has(name)) return name;
  }
  return null;
}

function nearest(el: Element | null, prefix: "text" | "bg"): string | null {
  for (let node = el; node && node !== document.documentElement; node = node.parentElement) {
    const found = tokenClass(node, prefix);
    if (found) return found;
  }
  return null;
}

/** `fg|bg` token pairs of every element in `root` (and its portals) that holds non-empty text. */
function collectPairs(roots: Element[]): Set<string> {
  const pairs = new Set<string>();
  for (const root of roots) {
    const holders = [root, ...root.querySelectorAll("*")].filter((el) =>
      [...el.childNodes].some((n) => n.nodeType === Node.TEXT_NODE && n.textContent?.trim()),
    );
    for (const el of holders) {
      const fg = nearest(el, "text");
      expect(fg, `text colour of "${el.textContent?.trim()}"`).not.toBeNull();
      pairs.add(`${fg}|${nearest(el, "bg") ?? PAGE_SURFACE}`);
    }
  }
  return pairs;
}

const original = window.matchMedia;
function setViewport(wide: boolean) {
  window.matchMedia = ((query: string) => ({
    matches: query === MD_MEDIA_QUERY ? wide : false,
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
}

const observed = new Set<string>();

beforeAll(async () => {
  for (const state of ["installed", "manual", "prompt", "ios"] as const) {
    pwa.state = state;
    const { container, unmount } = render(<InstallSection mobile={false} />);
    if (state === "ios") {
      await userEvent.click(within(container).getByRole("button", { name: "How to install" }));
      await screen.findByRole("dialog", { name: "Install Allye" });
      collectPairs([container, document.body]).forEach((p) => observed.add(p));
    } else {
      collectPairs([container]).forEach((p) => observed.add(p));
    }
    unmount();
  }
  // The sheet in both renderings (drawer surface `bg`, bottom sheet surface `r`).
  for (const wide of [true, false]) {
    setViewport(wide);
    pwa.state = "ios";
    const { container, unmount } = render(<InstallSection mobile={!wide} />);
    await userEvent.click(within(container).getByRole("button", { name: "How to install" }));
    const dialog = await screen.findByRole("dialog", { name: "Install Allye" });
    collectPairs([dialog]).forEach((p) => observed.add(p));
    unmount();
    window.matchMedia = original;
  }
  // The More row, in the Account group.
  pwa.state = "prompt";
  const more = render(
    <MemoryRouter>
      <ConfirmProvider>
        <MoreScreen />
      </ConfirmProvider>
    </MemoryRouter>,
  );
  const row = within(screen.getByRole("group", { name: "Account" })).getByRole("button", { name: "Install app" });
  collectPairs([row]).forEach((p) => observed.add(p));
  more.unmount();
});

afterEach(() => {
  window.matchMedia = original;
});

describe("install UI contrast (NFR-01)", () => {
  it("reads real pairs from the rendered classes (text on page, card, drawer and bottom sheet surfaces)", () => {
    expect([...observed].sort()).toEqual(["m|bg", "m|p", "m|r", "t|bg", "t|p", "t|r"]);
  });

  it("covers the 26 themes", () => {
    expect(entries).toHaveLength(26);
  });

  for (const [id, { tokens }] of entries) {
    it(`${id}: every rendered text colour reaches 4.5:1 on its surface`, () => {
      for (const pair of observed) {
        const [fg, bg] = pair.split("|") as [string, string];
        expect(contrast(tokens[fg]!, tokens[bg]!), `${fg} on ${bg}`).toBeGreaterThanOrEqual(4.5);
      }
    });
  }
});
