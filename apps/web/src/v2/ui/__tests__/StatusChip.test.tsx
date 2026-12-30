import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import {
  EPIC_STATUS_CONFIG,
  PROJECT_STATUS_CONFIG,
  SPEC_STATUS_CONFIG,
  TASK_STATUS_CONFIG,
} from "@/lib/projects/constants";

import { StatusChip } from "../StatusChip";
import { statusTone } from "../status-tone";

const cases = [
  ["spec", SPEC_STATUS_CONFIG],
  ["task", TASK_STATUS_CONFIG],
  ["epic", EPIC_STATUS_CONFIG],
  ["project", PROJECT_STATUS_CONFIG],
] as const;

describe("StatusChip", () => {
  for (const [entity, config] of cases) {
    it(`renders every ${entity} status with its config label and mapped tone`, () => {
      for (const [status, visual] of Object.entries(config)) {
        const { unmount } = render(<StatusChip entity={entity} status={status} />);
        const chip = screen.getByText(visual.label).closest("[data-tone]");
        const tones = statusTone[entity] as Record<string, string>;
        expect(chip).toHaveAttribute("data-tone", tones[status]);
        unmount();
      }
    });
  }

  it("statusTone covers exactly the config statuses", () => {
    for (const [entity, config] of cases) {
      expect(Object.keys(statusTone[entity]).sort()).toEqual(Object.keys(config).sort());
    }
  });

  it("unknown status is neutral with the raw label", () => {
    render(<StatusChip entity="spec" status="weird_state" />);
    const chip = screen.getByText("weird_state").closest("[data-tone]");
    expect(chip).toHaveAttribute("data-tone", "neutral");
  });

  it("does not resolve inherited object keys as statuses", () => {
    render(<StatusChip entity="task" status="constructor" />);
    expect(screen.getByText("constructor")).toBeInTheDocument();
  });

  it("load-bearing tone pairs are literal", () => {
    const pairs: [Parameters<typeof StatusChip>[0]["entity"], string, string][] = [
      ["spec", "draft", "warn"],
      ["spec", "in_review", "cyan"],
      ["spec", "approved", "violet"],
      ["spec", "in_progress", "blue"],
      ["spec", "done", "green"],
      ["spec", "cancelled", "neutral"],
      ["task", "todo", "neutral"],
      ["project", "active", "green"],
      ["project", "archived", "neutral"],
    ];
    for (const [entity, status, tone] of pairs) {
      const { container, unmount } = render(<StatusChip entity={entity} status={status} />);
      expect(container.firstElementChild).toHaveAttribute("data-tone", tone);
      unmount();
    }
  });

  it("prototype keys are neutral with the raw label", () => {
    for (const status of ["constructor", "__proto__", "toString"]) {
      const { container, unmount } = render(<StatusChip entity="spec" status={status} />);
      expect(container.firstElementChild).toHaveAttribute("data-tone", "neutral");
      expect(container).toHaveTextContent(status);
      unmount();
    }
  });

  it("unknown entity does not throw", () => {
    const { container } = render(
      <StatusChip entity={"constructor" as never} status="done" />,
    );
    expect(container.firstElementChild).toHaveAttribute("data-tone", "neutral");
    expect(container).toHaveTextContent("done");
  });

  it("text appearance renders colored text without a dot", () => {
    const { container } = render(<StatusChip entity="task" status="done" appearance="text" />);
    const el = container.firstElementChild as HTMLElement;
    expect(el.className).toContain("text-ay-g");
    expect(el.children).toHaveLength(0);
  });
});
