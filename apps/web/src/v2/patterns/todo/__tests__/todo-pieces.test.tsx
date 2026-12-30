import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ChecklistTicks, DueChip, PriorityMark, TodoCheck } from "../index";

const originalMatchMedia = window.matchMedia;

function setReducedMotion(reduced: boolean) {
  window.matchMedia = ((query: string) => ({
    matches: reduced && query.includes("prefers-reduced-motion"),
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  })) as typeof window.matchMedia;
}

afterEach(() => {
  window.matchMedia = originalMatchMedia;
  vi.useRealTimers();
});

describe("TodoCheck", () => {
  it("is a checkbox with a state-aware accessible name and reports the next state", () => {
    const onToggle = vi.fn();
    const { rerender } = render(<TodoCheck done={false} priority="high" onToggle={onToggle} />);
    const box = screen.getByRole("checkbox", { name: "Mark as done" });
    expect(box).toHaveAttribute("aria-checked", "false");
    fireEvent.click(box);
    expect(onToggle).toHaveBeenCalledWith(true);
    rerender(<TodoCheck done priority="high" onToggle={onToggle} />);
    const checked = screen.getByRole("checkbox", { name: "Mark as not done" });
    expect(checked).toHaveAttribute("aria-checked", "true");
    fireEvent.click(checked);
    expect(onToggle).toHaveBeenLastCalledWith(false);
  });

  it("outlines by priority, switches to the in-progress outline and fills when done", () => {
    const { rerender } = render(<TodoCheck done={false} priority="urgent" onToggle={() => {}} />);
    expect(screen.getByRole("checkbox")).toHaveAttribute("data-tone", "urgent");
    rerender(<TodoCheck done={false} inProgress priority="urgent" onToggle={() => {}} />);
    expect(screen.getByRole("checkbox")).toHaveAttribute("data-tone", "in-progress");
    rerender(<TodoCheck done inProgress priority="urgent" onToggle={() => {}} />);
    expect(screen.getByRole("checkbox")).toHaveAttribute("data-tone", "done");
  });

  it("plays the pixel burst when it turns done, then removes it", () => {
    vi.useFakeTimers();
    setReducedMotion(false);
    const { rerender, container } = render(<TodoCheck done={false} priority="low" onToggle={() => {}} />);
    expect(container.querySelectorAll("[data-burst-particle]")).toHaveLength(0);
    rerender(<TodoCheck done priority="low" onToggle={() => {}} />);
    expect(container.querySelectorAll("[data-burst-particle]")).toHaveLength(4);
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(container.querySelectorAll("[data-burst-particle]")).toHaveLength(0);
  });

  it("leaves no particles when it is undone within the burst window", () => {
    vi.useFakeTimers();
    setReducedMotion(false);
    const { rerender, container } = render(<TodoCheck done={false} priority="low" onToggle={() => {}} />);
    rerender(<TodoCheck done priority="low" onToggle={() => {}} />);
    rerender(<TodoCheck done={false} priority="low" onToggle={() => {}} />);
    expect(container.querySelectorAll("[data-burst-particle]")).toHaveLength(0);
  });

  it("does not burst on first render of a done todo", () => {
    setReducedMotion(false);
    const { container } = render(<TodoCheck done priority="low" onToggle={() => {}} />);
    expect(container.querySelectorAll("[data-burst-particle]")).toHaveLength(0);
  });

  it("skips the burst under prefers-reduced-motion", () => {
    setReducedMotion(true);
    const { rerender, container } = render(<TodoCheck done={false} priority="low" onToggle={() => {}} />);
    rerender(<TodoCheck done priority="low" onToggle={() => {}} />);
    expect(container.querySelectorAll("[data-burst-particle]")).toHaveLength(0);
    expect(screen.getByRole("checkbox")).toHaveAttribute("aria-checked", "true");
  });

  it("does not toggle while disabled and accepts a custom label", () => {
    const onToggle = vi.fn();
    render(<TodoCheck done={false} priority="low" disabled label="Complete Ship it" onToggle={onToggle} />);
    fireEvent.click(screen.getByRole("checkbox", { name: "Complete Ship it" }));
    expect(onToggle).not.toHaveBeenCalled();
  });
});

describe("PriorityMark", () => {
  it("shows the glyph and label for every priority", () => {
    const { rerender } = render(<PriorityMark priority="urgent" />);
    expect(screen.getByText("Urgent")).toBeInTheDocument();
    expect(screen.getByText("▲▲")).toHaveAttribute("aria-hidden", "true");
    rerender(<PriorityMark priority="high" />);
    expect(screen.getByText("High")).toBeInTheDocument();
    rerender(<PriorityMark priority="medium" />);
    expect(screen.getByText("Medium")).toBeInTheDocument();
    rerender(<PriorityMark priority="low" />);
    expect(screen.getByText("Low")).toBeInTheDocument();
  });

  it("keeps an accessible name when the label is hidden", () => {
    render(<PriorityMark priority="high" showLabel={false} />);
    expect(screen.getByText("High")).toHaveClass("sr-only");
  });
});

describe("DueChip", () => {
  it("is red when overdue, accent for today, neutral otherwise", () => {
    const { rerender } = render(<DueChip label="Overdue 3d" overdue />);
    expect(screen.getByText("Overdue 3d")).toHaveAttribute("data-tone", "overdue");
    rerender(<DueChip label="Today" today />);
    expect(screen.getByText("Today")).toHaveAttribute("data-tone", "today");
    rerender(<DueChip label="Oct 16" />);
    expect(screen.getByText("Oct 16")).toHaveAttribute("data-tone", "default");
  });

  it("is never red once the todo is done", () => {
    render(<DueChip label="Jun 18" overdue done />);
    expect(screen.getByText("Jun 18")).toHaveAttribute("data-tone", "default");
  });

  it("renders the label as text only", () => {
    render(<DueChip label="<b>x</b>" />);
    expect(screen.getByText("<b>x</b>")).toBeInTheDocument();
  });
});

describe("ChecklistTicks", () => {
  it("shows one tick per item and n/m with an accessible summary", () => {
    const { container } = render(<ChecklistTicks done={1} total={3} />);
    expect(screen.getByText("1/3")).toBeInTheDocument();
    expect(screen.getByLabelText("Checklist: 1 of 3 done")).toBeInTheDocument();
    const ticks = container.querySelectorAll("[data-tick]");
    expect(ticks).toHaveLength(3);
    expect(container.querySelectorAll('[data-tick="done"]')).toHaveLength(1);
  });

  it("renders nothing for an empty checklist and clamps done to total", () => {
    const { container, rerender } = render(<ChecklistTicks done={0} total={0} />);
    expect(container).toBeEmptyDOMElement();
    rerender(<ChecklistTicks done={9} total={2} />);
    expect(screen.getByText("2/2")).toBeInTheDocument();
  });

  it("caps the drawn ticks but keeps the true count", () => {
    const { container } = render(<ChecklistTicks done={3} total={40} />);
    expect(container.querySelectorAll("[data-tick]").length).toBeLessThanOrEqual(12);
    expect(screen.getByText("3/40")).toBeInTheDocument();
  });
});
