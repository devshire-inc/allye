import { forwardRef, type HTMLAttributes, type ReactNode } from "react";

import { Card } from "./Card";
import { cn } from "./cn";

// EmptyState (ALY-69.3, AC-02, D-07): one component for every empty state. Prototype (Skills): dashed
// b2 box, padding 36, radius 20, gap 12, centered, icon 36, mono 18 bold title, muted text.
// Normalized: 36 -> 40 (padding, icon via PixelIcon size), radius 20 -> 16 (Card).
export interface EmptyStateProps extends Omit<HTMLAttributes<HTMLDivElement>, "title"> {
  icon?: ReactNode;
  title: ReactNode;
  description?: ReactNode;
  action?: ReactNode;
}

export const EmptyState = forwardRef<HTMLDivElement, EmptyStateProps>(function EmptyState(
  { icon, title, description, action, className, ...props },
  ref,
) {
  return (
    <Card
      ref={ref}
      tone="dashed"
      padding="40"
      className={cn("items-center text-center", className)}
      {...props}
    >
      {icon ? <span className="text-ay-m">{icon}</span> : null}
      <span className="font-mono text-ay-xl font-bold text-ay-t">{title}</span>
      {description ? <p className="text-ay-md text-ay-m">{description}</p> : null}
      {action}
    </Card>
  );
});
