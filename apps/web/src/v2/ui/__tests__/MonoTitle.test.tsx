import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { MonoTitle } from "../MonoTitle";

describe("MonoTitle", () => {
  it("renders an h1 by default", () => {
    render(<MonoTitle>projects</MonoTitle>);
    expect(screen.getByRole("heading", { level: 1, name: "projects" })).toBeInTheDocument();
  });

  it("renders the requested element", () => {
    render(<MonoTitle as="h2">sign out</MonoTitle>);
    expect(screen.getByRole("heading", { level: 2 })).toBeInTheDocument();
  });

  it("shows a trailing hidden accent underscore with cursor", () => {
    render(<MonoTitle cursor>projects</MonoTitle>);
    const h = screen.getByRole("heading", { name: "projects" });
    const cur = h.querySelector("[aria-hidden='true']");
    expect(cur).toHaveTextContent("_");
    expect(cur?.className).toMatch(/text-ay-a/);
  });

  it("has no underscore without cursor", () => {
    render(<MonoTitle>projects</MonoTitle>);
    expect(screen.getByRole("heading").textContent).toBe("projects");
  });

});
