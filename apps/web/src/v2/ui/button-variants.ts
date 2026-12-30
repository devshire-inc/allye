import { cva, type VariantProps } from "class-variance-authority";

import { FOCUS_RING } from "./focus";

// Button style variants (ALY-69.1, internal: Button and IconButton import it).
// Prototype (Auth.dc.html .btn): disabled opacity .5, :active scale .98, hover brightness 1.08.
// Normalized: active scale .98 -> scale-95 (nearest Tailwind step); hover brightness 1.08 -> opacity-90
// (filters are not motion tokens; only transform/opacity animate). Height 44 -> 40 (md), radius 10 -> 12.
// `coarse:` resolves every size to step 52 (>= 44px touch target, NFR-01).
export const buttonVariants = cva(
  [
    "inline-flex items-center justify-center gap-ay-8 font-semibold whitespace-nowrap select-none border",
    "transition-transform duration-ay-pop ease-ay motion-reduce:transition-none active:scale-95",
    FOCUS_RING,
    "disabled:cursor-not-allowed disabled:opacity-50 aria-disabled:cursor-not-allowed aria-disabled:opacity-50",
  ],
  {
    variants: {
      variant: {
        primary: "border-transparent bg-ay-a text-ay-ai hover:opacity-90",
        secondary: "border-ay-b2 bg-transparent text-ay-t hover:bg-ay-r",
        ghost: "border-transparent bg-transparent text-ay-t2 hover:bg-ay-r hover:text-ay-t",
        danger: "border-transparent bg-ay-red text-ay-ar hover:opacity-90",
      },
      size: {
        sm: "h-ay-32 coarse:h-ay-52 px-ay-12 text-ay-sm rounded-ay-8",
        md: "h-ay-40 coarse:h-ay-52 px-ay-16 text-ay-base rounded-ay-12",
        lg: "h-ay-52 px-ay-20 text-ay-base rounded-ay-12",
      },
    },
    defaultVariants: { variant: "primary", size: "md" },
  },
);

export type ButtonVariantProps = VariantProps<typeof buttonVariants>;
