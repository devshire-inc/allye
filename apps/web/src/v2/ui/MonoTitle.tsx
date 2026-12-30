import { cva, type VariantProps } from "class-variance-authority";
import type { HTMLAttributes } from "react";

import { cn } from "./cn";

// MonoTitle (ALY-69.1, AC-01). Prototype (App.dc.html h1 46px, h2 22px): JetBrains Mono 700, tight
// tracking, trailing accent `_`. Normalized: 46 -> 40 (5xl), 22 -> 20 (2xl), letter-spacing -0.03em ->
// tracking-tight; default 3xl (24) is the page-title size of the first consumers.
// 4xl (ALY-70.1): the Document title (KB-Note 34, P-Spec 30 -> 32).

const monoTitle = cva("m-ay-0 font-mono font-bold tracking-tight text-ay-t", {
  variants: {
    size: {
      "2xl": "text-ay-2xl",
      "3xl": "text-ay-3xl",
      "4xl": "text-ay-4xl",
      "5xl": "text-ay-5xl",
    },
  },
  defaultVariants: { size: "3xl" },
});

export interface MonoTitleProps
  extends Omit<HTMLAttributes<HTMLHeadingElement>, "children" | "dangerouslySetInnerHTML">,
    VariantProps<typeof monoTitle> {
  /** Rendered heading element (default h1). */
  as?: "h1" | "h2";
  /** Adds the trailing accent `_` (decorative, aria-hidden). */
  cursor?: boolean;
  children: string;
}

export function MonoTitle({ as: Tag = "h1", size, cursor = false, className, children, ...props }: MonoTitleProps) {
  return (
    <Tag {...props} className={cn(monoTitle({ size }), className)}>
      {children}
      {cursor ? (
        <span aria-hidden="true" className="text-ay-a">
          _
        </span>
      ) : null}
    </Tag>
  );
}
