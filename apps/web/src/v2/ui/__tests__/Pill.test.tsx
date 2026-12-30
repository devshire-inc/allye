import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import { FOCUS_RING } from "../focus";
import { Pill, type PillTone } from "../Pill";
import { PILL_TONE_BG } from "../pill-tone";

describe("Pill", () => {
  it("draws each tone's dot from the PILL_TONE_BG map of pill-tone.ts (shared with the Board)", () => {
    const tones = Object.keys(PILL_TONE_BG) as PillTone[];
    expect(tones).toEqual(["neutral", "accent", "green", "blue", "warn", "red", "violet", "cyan"]);
    for (const tone of tones) {
      const { container, unmount } = render(<Pill tone={tone}>{tone}</Pill>);
      expect(container.querySelector('[aria-hidden="true"]')).toHaveClass(PILL_TONE_BG[tone]);
      unmount();
    }
    expect(PILL_TONE_BG.violet).toBe("bg-ay-vio");
  });

  it("renders its label and a tone dot", () => {
    const { container } = render(<Pill tone="green">Active</Pill>);
    expect(screen.getByText("Active")).toBeInTheDocument();
    expect(container.querySelector(".bg-ay-g")).not.toBeNull();
    expect(container.firstElementChild).toHaveAttribute("data-tone", "green");
  });

  it("has no remove control without onRemove", () => {
    render(<Pill>Tag</Pill>);
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("removable chip exposes 'Remove <label>' and calls onRemove", async () => {
    const onRemove = vi.fn();
    render(<Pill onRemove={onRemove}>Backend</Pill>);
    await userEvent.click(screen.getByRole("button", { name: "Remove Backend" }));
    expect(onRemove).toHaveBeenCalledTimes(1);
  });

  it("remove control activates with Enter and Space", async () => {
    const onRemove = vi.fn();
    render(<Pill onRemove={onRemove}>Tag</Pill>);
    const btn = screen.getByRole("button", { name: "Remove Tag" });
    btn.focus();
    await userEvent.keyboard("{Enter}");
    await userEvent.keyboard(" ");
    expect(onRemove).toHaveBeenCalledTimes(2);
  });

  it("remove click does not bubble to the parent", async () => {
    const parent = vi.fn();
    render(
      <div onClick={parent}>
        <Pill onRemove={() => {}}>Tag</Pill>
      </div>,
    );
    await userEvent.click(screen.getByRole("button", { name: "Remove Tag" }));
    expect(parent).not.toHaveBeenCalled();
  });

  it("open state uses the r background and a border", () => {
    const { container } = render(<Pill state="open">Status</Pill>);
    const cls = (container.firstElementChild as HTMLElement).className;
    expect(cls).toContain("bg-ay-r");
    expect(cls).toContain("border-ay-a");
  });

  it("trailing chevron renders a glyph", () => {
    const { container } = render(<Pill trailing="chevron">Status</Pill>);
    expect(container.querySelector('[data-glyph="chevrondown"]')).not.toBeNull();
  });

  it("remove control uses the shared focus ring", () => {
    render(<Pill onRemove={() => {}}>Tag</Pill>);
    const cls = screen.getByRole("button", { name: "Remove Tag" }).className;
    for (const c of FOCUS_RING.split(" ")) expect(cls).toContain(c);
  });

  it("remove control has a 24px hit area and a coarse-pointer step", () => {
    render(<Pill onRemove={() => {}}>Tag</Pill>);
    const cls = screen.getByRole("button", { name: "Remove Tag" }).className;
    expect(cls).toContain("p-ay-6");
    expect(cls).toContain("coarse:p-ay-16");
    // negative margin cancels the coarse padding growth so the pill keeps its height
    expect(cls).toContain("coarse:-m-ay-10");
  });

  it("callers cannot override data-tone", () => {
    const { container } = render(
      <Pill tone="green" {...({ "data-tone": "red" } as object)}>
        x
      </Pill>,
    );
    expect(container.firstElementChild).toHaveAttribute("data-tone", "green");
  });
});
