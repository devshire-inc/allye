import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";

import { Tabs, TabsContent, TabsList, TabsTrigger } from "../Tabs";

function Demo({ variant }: { variant?: "segmented" | "pill" }) {
  return (
    <Tabs defaultValue="graph">
      <TabsList aria-label="View" variant={variant}>
        <TabsTrigger value="graph">Graph</TabsTrigger>
        <TabsTrigger value="overview">Overview</TabsTrigger>
        <TabsTrigger value="list">List</TabsTrigger>
      </TabsList>
      <TabsContent value="graph">graph panel</TabsContent>
      <TabsContent value="overview">overview panel</TabsContent>
      <TabsContent value="list">list panel</TabsContent>
    </Tabs>
  );
}

describe("Tabs", () => {
  it("exposes tablist, tab and tabpanel roles with the first tab selected", () => {
    render(<Demo />);
    expect(screen.getByRole("tablist", { name: "View" })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "Graph" })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("tabpanel")).toHaveTextContent("graph panel");
  });

  it("moves focus and selection with the arrow keys", async () => {
    const user = userEvent.setup();
    render(<Demo />);
    await user.click(screen.getByRole("tab", { name: "Graph" }));
    await user.keyboard("{ArrowRight}");
    expect(screen.getByRole("tab", { name: "Overview" })).toHaveFocus();
    expect(screen.getByRole("tab", { name: "Overview" })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("tabpanel")).toHaveTextContent("overview panel");
    await user.keyboard("{ArrowLeft}");
    expect(screen.getByRole("tab", { name: "Graph" })).toHaveFocus();
  });

  it("has no paint-property transition on triggers (AC-10)", () => {
    render(<Demo />);
    const cls = screen.getByRole("tab", { name: "Graph" }).className;
    expect(cls).not.toMatch(/transition/);
  });

  it("skips a disabled tab with the arrow keys", async () => {
    const user = userEvent.setup();
    render(
      <Tabs defaultValue="a">
        <TabsList aria-label="T">
          <TabsTrigger value="a">A</TabsTrigger>
          <TabsTrigger value="b" disabled>
            B
          </TabsTrigger>
          <TabsTrigger value="c">C</TabsTrigger>
        </TabsList>
      </Tabs>,
    );
    await user.click(screen.getByRole("tab", { name: "A" }));
    await user.keyboard("{ArrowRight}");
    expect(screen.getByRole("tab", { name: "C" })).toHaveFocus();
  });

  it("inverts arrows under dir=rtl", async () => {
    const user = userEvent.setup();
    render(
      <Tabs defaultValue="a" dir="rtl">
        <TabsList aria-label="T">
          <TabsTrigger value="a">A</TabsTrigger>
          <TabsTrigger value="b">B</TabsTrigger>
        </TabsList>
      </Tabs>,
    );
    await user.click(screen.getByRole("tab", { name: "A" }));
    await user.keyboard("{ArrowLeft}");
    expect(screen.getByRole("tab", { name: "B" })).toHaveFocus();
  });

  it("uses ArrowDown and ArrowUp when vertical, and Home/End", async () => {
    const user = userEvent.setup();
    render(
      <Tabs defaultValue="a" orientation="vertical">
        <TabsList aria-label="T">
          <TabsTrigger value="a">A</TabsTrigger>
          <TabsTrigger value="b">B</TabsTrigger>
          <TabsTrigger value="c">C</TabsTrigger>
        </TabsList>
      </Tabs>,
    );
    await user.click(screen.getByRole("tab", { name: "A" }));
    await user.keyboard("{ArrowDown}");
    expect(screen.getByRole("tab", { name: "B" })).toHaveFocus();
    await user.keyboard("{ArrowUp}");
    expect(screen.getByRole("tab", { name: "A" })).toHaveFocus();
    await user.keyboard("{End}");
    expect(screen.getByRole("tab", { name: "C" })).toHaveFocus();
    await user.keyboard("{Home}");
    expect(screen.getByRole("tab", { name: "A" })).toHaveFocus();
  });

});
