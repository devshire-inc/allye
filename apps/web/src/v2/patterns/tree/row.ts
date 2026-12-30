import { cva } from "class-variance-authority";

import { CURRENT_ITEM } from "@v2/ui/current-item";
import { FOCUS_RING } from "@v2/ui/focus";

import type { TreeVariant } from "./types";

// Row visuals (ALY-73.19). Prototype AppNav tree rows (ProjectTree): radius 8, gap 8, 13px text, accent-soft
// selected row, chevron 8, hover surface. Row height comes from the shared virtual-rows scale (32/40, 52 on
// touch); indent per depth is 16 + 12 steps on the spacing scale (prototype 16 + 14, normalized), capped.
//
// KB looks (ALY-253.1, D-25; KfA-Desk F8/F14/F17, KfA-Phone F36): min height 30 (touch 44), radius 7 snapped
// to the 8 step (touch: none), gap 2 and right padding 6, title t (depth 0 and selected 600).
//
// Selected (every look) is the shell nav current item (`CURRENT_ITEM`: subtle b border, accent-soft fill, accent
// text), never a bright accent outline: the board's 1.5 px accent ring was dropped so a
// selected row and a keyboard-focused row never show two bright boxes. Idle rows keep a transparent border (no
// shift) and the hover surface; focus is the shared focus-visible ring only (none on a mouse click).
export const treeRowVariants = cva(
  ["group relative flex w-full cursor-pointer items-center border text-ay-md outline-none", FOCUS_RING],
  {
    variants: {
      look: {
        default: "gap-ay-8 rounded-ay-8 pr-ay-8",
        kb: "min-h-ay-tree-row gap-ay-2 rounded-ay-8 pr-ay-6",
        "kb-touch": "min-h-ay-tree-row-touch gap-ay-2 pr-ay-6 text-ay-base",
      },
      tone: {
        default: "border-transparent hover:bg-ay-r",
        selected: CURRENT_ITEM,
      },
      weight: {
        regular: "",
        strong: "font-semibold",
      },
      drop: {
        none: "",
        before: "before:pointer-events-none before:absolute before:inset-x-ay-8 before:top-0 before:h-ay-2 before:rounded-ay-4 before:bg-ay-a",
        after: "after:pointer-events-none after:absolute after:inset-x-ay-8 after:bottom-0 after:h-ay-2 after:rounded-ay-4 after:bg-ay-a",
        inside: "bg-ay-as",
        forbidden: "cursor-not-allowed bg-ay-r opacity-60",
      },
      motion: {
        idle: "",
        dragging: "opacity-60",
      },
      availability: {
        enabled: "",
        disabled: "cursor-not-allowed opacity-60",
      },
      placement: {
        flow: "",
        virtual: "absolute inset-x-0 top-0",
      },
    },
    compoundVariants: [
      { look: "default", tone: "default", class: "text-ay-t2" },
      { look: ["kb", "kb-touch"], tone: "default", class: "text-ay-t" },
    ],
    defaultVariants: {
      look: "default",
      tone: "default",
      weight: "regular",
      drop: "none",
      motion: "idle",
      availability: "enabled",
      placement: "flow",
    },
  },
);

/** Chevron button (and the leaf spacer of the same width): 18 x 22 on desktop, 28 x 36 hit area on touch. */
export const treeChevronVariants = cva("flex shrink-0 items-center justify-center text-ay-m", {
  variants: {
    look: {
      kb: "h-ay-tree-chevron-h w-ay-tree-chevron",
      "kb-touch": "h-ay-tree-chevron-touch-h w-ay-28",
    },
  },
});

const INDENT = ["pl-ay-8", "pl-ay-20", "pl-ay-32", "pl-ay-40", "pl-ay-52"] as const;

// 4 + 14 x depth (desktop) and 10 + 18 x depth (touch), depth 0-8; exact spacing steps where they exist.
const KB_INDENT = [
  "pl-ay-4",
  "pl-ay-tree-indent-1",
  "pl-ay-32",
  "pl-ay-tree-indent-3",
  "pl-ay-tree-indent-4",
  "pl-ay-tree-indent-5",
  "pl-ay-tree-indent-6",
  "pl-ay-tree-indent-7",
  "pl-ay-tree-indent-8",
] as const;
const KB_TOUCH_INDENT = [
  "pl-ay-10",
  "pl-ay-28",
  "pl-ay-tree-indent-touch-2",
  "pl-ay-tree-indent-touch-3",
  "pl-ay-tree-indent-touch-4",
  "pl-ay-tree-indent-touch-5",
  "pl-ay-tree-indent-touch-6",
  "pl-ay-tree-indent-touch-7",
  "pl-ay-tree-indent-touch-8",
] as const;

const INDENTS: Record<TreeVariant, readonly string[]> = { default: INDENT, kb: KB_INDENT, "kb-touch": KB_TOUCH_INDENT };

export function indentClass(depth: number, variant: TreeVariant = "default"): string {
  const steps = INDENTS[variant];
  const safe = Number.isFinite(depth) ? Math.max(0, Math.floor(depth)) : 0;
  return steps[Math.min(safe, steps.length - 1)];
}
