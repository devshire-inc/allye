import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { AllyeLogo } from "../AllyeLogo";
import { snapRadius, snapWordSize } from "../snap";
import { LOGO_BODY_PATH } from "../logo-body";

function mockReduced(matches: boolean) {
  const listeners = new Set<(e: { matches: boolean }) => void>();
  window.matchMedia = vi.fn().mockImplementation((q: string) => ({
    matches,
    media: q,
    addEventListener: (_: string, l: (e: { matches: boolean }) => void) => listeners.add(l),
    removeEventListener: (_: string, l: (e: { matches: boolean }) => void) => listeners.delete(l),
  })) as unknown as typeof window.matchMedia;
  return listeners;
}

beforeEach(() => {
  vi.useFakeTimers();
  mockReduced(false);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const root = (container: HTMLElement) => container.firstElementChild as HTMLElement;

describe("AllyeLogo variants (AC-12, BR-09)", () => {
  it("mark renders the 13x12 alien with an accessible name and no wordmark", () => {
    const { container } = render(<AllyeLogo />);
    expect(screen.getByRole("img", { name: "Allye" })).toBeTruthy();
    expect(container.querySelector("svg")?.getAttribute("viewBox")).toBe("0 0 13 12");
    expect(container.textContent).toBe("");
    expect(root(container).dataset.variant).toBe("mark");
  });

  it("lockup adds the allye_ wordmark", () => {
    const { container } = render(<AllyeLogo variant="lockup" />);
    expect(container.textContent).toBe("allye_");
    expect(container.querySelector('[data-part="mark"]')).toBeTruthy();
  });

  it("appicon wraps the mark in a tile", () => {
    const { container } = render(<AllyeLogo variant="appicon" />);
    expect(container.querySelector('[data-part="tile"] svg')).toBeTruthy();
  });

  it("is hidden from assistive tech when decorative and honors title", () => {
    const { container, rerender } = render(<AllyeLogo decorative />);
    expect(root(container).getAttribute("aria-hidden")).toBe("true");
    expect(root(container).getAttribute("role")).toBeNull();
    rerender(<AllyeLogo title="Allye home" />);
    expect(screen.getByRole("img", { name: "Allye home" })).toBeTruthy();
  });

  it("never emits inline px or raw colors", () => {
    const { container } = render(<AllyeLogo variant="lockup" motion="thrusters" />);
    // the only length is one grid unit (--ay-logo-u), the SVG pixel
    const html = container.innerHTML.replace(/--ay-logo-u:\s*1px/g, "");
    expect(html).not.toMatch(/\d+px|#[0-9a-f]{3,8}\b|rgb/i);
  });
});

describe("AllyeLogo motions", () => {
  it.each(["none", "idle", "thrusters", "launch"] as const)("sets data-motion=%s", (motion) => {
    const { container } = render(<AllyeLogo motion={motion} />);
    expect(root(container).dataset.motion).toBe(motion);
  });

  it("maps the launch boolean to the launch motion", () => {
    const { container } = render(<AllyeLogo launch />);
    expect(root(container).dataset.motion).toBe("launch");
  });

  it("idle is still until hovered, then fires thrusters", () => {
    const { container } = render(<AllyeLogo motion="idle" />);
    expect(root(container).dataset.hover).toBe("false");
    fireEvent.mouseEnter(root(container));
    expect(root(container).dataset.hover).toBe("true");
    fireEvent.mouseLeave(root(container));
    expect(root(container).dataset.hover).toBe("false");
  });

  it("reduced motion forces none for every motion", () => {
    mockReduced(true);
    for (const motion of ["none", "idle", "thrusters", "launch"] as const) {
      const { container, unmount } = render(<AllyeLogo motion={motion} />);
      expect(root(container).dataset.motion).toBe("none");
      unmount();
    }
    const { container } = render(<AllyeLogo launch />);
    expect(root(container).dataset.motion).toBe("none");
  });

  it("reacts to prefers-reduced-motion changes", () => {
    const listeners = mockReduced(false);
    const { container } = render(<AllyeLogo motion="thrusters" />);
    expect(root(container).dataset.motion).toBe("thrusters");
    act(() => listeners.forEach((l) => l({ matches: true })));
    expect(root(container).dataset.motion).toBe("none");
  });
});

describe("AllyeLogo wordmark timers", () => {
  it("blinks the cursor and underscore together", () => {
    const { container } = render(<AllyeLogo variant="lockup" />);
    const cursor = () => container.querySelector('svg [data-cursor]')?.getAttribute("data-cursor");
    const underscore = () => container.querySelector('[data-part="wordmark"] [data-cursor]')?.getAttribute("data-cursor");
    expect([cursor(), underscore()]).toEqual(["on", "on"]);
    act(() => void vi.advanceTimersByTime(650));
    expect([cursor(), underscore()]).toEqual(["off", "off"]);
    act(() => void vi.advanceTimersByTime(500));
    expect([cursor(), underscore()]).toEqual(["on", "on"]);
  });

  it("does not blink with blink=false or motion none", () => {
    const { container } = render(<AllyeLogo variant="lockup" blink={false} />);
    act(() => void vi.advanceTimersByTime(700));
    expect(container.querySelector("svg [data-cursor]")?.getAttribute("data-cursor")).toBe("on");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("retype is pure CSS: hover and launch set attributes, the prototype keyframes and delays are in the stylesheet", () => {
    const css = fs.readFileSync(path.resolve(import.meta.dirname, "../AllyeLogo.css"), "utf8");
    expect(css).toMatch(/@keyframes ay-logo-retype\s*{\s*0% { opacity: 0; color: var\(--ay-a\); }\s*50% { opacity: 1; color: var\(--ay-a\); }\s*100% { opacity: 1; color: var\(--ay-t\); }/);
    expect(css).toContain("animation: ay-logo-retype 0.3s steps(2) both;");
    expect(css).toContain("animation-delay: calc(var(--i) * 70ms);");
    expect(css).toContain("animation-delay: calc(1.8s + var(--i) * 80ms);");
    const { container } = render(<AllyeLogo variant="lockup" blink={false} />);
    const letters = Array.from(container.querySelectorAll<HTMLElement>(".ay-logo-ch"));
    expect(letters.map((l) => l.style.getPropertyValue("--i"))).toEqual(["0", "1", "2", "3", "4", "5"]);
    expect(root(container).dataset.idle).toBe("true");
    fireEvent.mouseEnter(root(container));
    expect(root(container).dataset.hover).toBe("true");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("launch sets data-launch and keeps hover retype when the base motion is idle", () => {
    const { container } = render(<AllyeLogo variant="lockup" launch blink={false} />);
    expect(root(container).dataset.launch).toBe("true");
    expect(root(container).dataset.idle).toBe("true");
  });

  it("launch over motion none has no idle effects (no tip, scan, shimmer, blink, hover retype)", () => {
    const { container } = render(<AllyeLogo variant="lockup" launch motion="none" />);
    expect(root(container).dataset.motion).toBe("launch");
    expect(root(container).dataset.launch).toBe("true");
    expect(root(container).dataset.idle).toBe("false");
    act(() => void vi.advanceTimersByTime(2000));
    expect(container.querySelector("svg [data-cursor]")?.getAttribute("data-cursor")).toBe("on");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("reduced motion is intentionally motion none with no idle, launch or blink (AC-09)", () => {
    mockReduced(true);
    const { container } = render(<AllyeLogo variant="lockup" launch motion="thrusters" />);
    expect(root(container).dataset.motion).toBe("none");
    expect(root(container).dataset.idle).toBe("false");
    expect(root(container).dataset.launch).toBe("false");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("the JS blink clock is intentional: one clock for visor cursor and underscore, 605ms on / 495ms off", () => {
    const { container } = render(<AllyeLogo variant="lockup" />);
    const cursor = () => container.querySelector("svg [data-cursor]")?.getAttribute("data-cursor");
    act(() => void vi.advanceTimersByTime(604));
    expect(cursor()).toBe("on");
    act(() => void vi.advanceTimersByTime(1));
    expect(cursor()).toBe("off");
    act(() => void vi.advanceTimersByTime(495));
    expect(cursor()).toBe("on");
  });

  it("leaves no timers after unmount", () => {
    const { unmount, container } = render(<AllyeLogo variant="lockup" />);
    fireEvent.mouseEnter(root(container));
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("AllyeLogo geometry and sizing", () => {
  it("the rendered body omits the antenna segment, which is a part of its own", () => {
    expect(LOGO_BODY_PATH).toContain("M5 0h3v1h-3z");
    const { container } = render(<AllyeLogo />);
    const d = container.querySelector("path")?.getAttribute("d");
    expect(d).toBe(LOGO_BODY_PATH.replace("M5 0h3v1h-3z", ""));
    expect(d).not.toContain("M5 0");
    const tip = container.querySelector("rect.ay-logo-tip");
    expect(["5", "0", "3", "1"]).toEqual(
      ["x", "y", "width", "height"].map((a) => tip?.getAttribute(a)),
    );
  });

  it("wordSize snaps to the type scale; default is 0.8 x size snapped", () => {
    expect(snapWordSize(41.6)).toBe("5xl");
    expect(snapWordSize(12.8)).toBe("md");
    expect(snapRadius(0.24 * 40)).toBe(8);
    const { container } = render(<AllyeLogo variant="lockup" size={32} />);
    expect(container.querySelector('[data-part="wordmark"]')?.className).toContain("text-ay-3xl");
    const { container: c2 } = render(<AllyeLogo variant="lockup" size={32} wordSize="lg" />);
    expect(c2.querySelector('[data-part="wordmark"]')?.className).toContain("text-ay-lg");
  });
});
