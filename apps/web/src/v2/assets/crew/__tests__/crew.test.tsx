import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { LIVE_SUBAGENT_ROLES } from "@/types/live.types";
import { CREW_GLYPHS, CrewGlyph, GENERIC_SHIP } from "../index";

const pathOf = (role: string | null) => {
  const { container } = render(<CrewGlyph role={role} />);
  return container.querySelector("path")?.getAttribute("d");
};

describe("CrewGlyph (BR-07, AC-08, AC-09)", () => {
  it("has a glyph for each of the 13 roles, one per member of the crew of seven, none the generic ship", () => {
    expect(LIVE_SUBAGENT_ROLES).toHaveLength(13);
    const paths = LIVE_SUBAGENT_ROLES.map((role) => pathOf(role));
    for (const p of paths) expect(p).toBeTruthy();
    expect(new Set([...paths, GENERIC_SHIP]).size).toBe(8);
    expect(Object.keys(CREW_GLYPHS).sort()).toEqual([...LIVE_SUBAGENT_ROLES].sort());
  });

  it("renders the generic ship for null, unknown, markup-like and prototype-name roles", () => {
    for (const role of [null, "", "unknown", "<img onerror=alert(1)>", "constructor", "__proto__", "toString", "hasOwnProperty"]) {
      expect(pathOf(role), String(role)).toBe(GENERIC_SHIP);
    }
  });

  it("is decorative by default and named when a title is given", () => {
    const { container, rerender } = render(<CrewGlyph role="pilot" />);
    const svg = container.querySelector("svg")!;
    expect(svg.getAttribute("aria-hidden")).toBe("true");
    expect(svg.getAttribute("role")).toBeNull();
    expect(container.querySelector("title")).toBeNull();
    rerender(<CrewGlyph role="pilot" title="Pilot" />);
    const named = container.querySelector("svg")!;
    expect(named.getAttribute("role")).toBe("img");
    expect(named.getAttribute("aria-label")).toBe("Pilot");
    expect(named.getAttribute("aria-hidden")).toBeNull();
    expect(container.querySelector("title")?.textContent).toBe("Pilot");
  });

  it("marks the generic ship in data-role and never injects markup", () => {
    const { container } = render(<CrewGlyph role="<img onerror=alert(1)>" />);
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("svg")?.getAttribute("data-role")).toBe("generic");
  });

});
