import * as TabsPrimitive from "@radix-ui/react-tabs";
import { cva } from "class-variance-authority";
import { createContext, forwardRef, useContext, type ComponentPropsWithoutRef, type ElementRef } from "react";

import { cn } from "./cn";
import { FOCUS_RING } from "./focus";

// Tabs (ALY-69.3, AC-02, D-07) on Radix: arrow keys move focus and selection.
// Segmented (Memories board): list padding 3, radius 10, bg p, border b; trigger h30, radius 8,
// 12.5px; on = bg as, text a, border b2, semibold. Pill (Todos board): trigger h34, radius 999, 13px;
// on = bg a, text ai. Normalized: padding 3 -> 4, list radius 10 -> 12, heights 30/34 -> 32, 12.5 -> 12.
export type TabsVariant = "segmented" | "pill";

const VariantContext = createContext<TabsVariant>("segmented");

const listVariants = cva("inline-flex items-center", {
  variants: {
    variant: {
      segmented: "p-ay-4 rounded-ay-12 bg-ay-p border border-ay-b",
      pill: "gap-ay-8",
    },
  },
  defaultVariants: { variant: "segmented" },
});

const triggerVariants = cva(
  `inline-flex h-ay-32 items-center justify-center gap-ay-6 whitespace-nowrap border font-sans disabled:pointer-events-none disabled:opacity-50 ${FOCUS_RING}`,
  {
    variants: {
      variant: {
        segmented:
          "px-ay-12 rounded-ay-8 text-ay-sm border-transparent bg-transparent text-ay-t2 data-[state=active]:bg-ay-as data-[state=active]:text-ay-a data-[state=active]:border-ay-b2 data-[state=active]:font-semibold",
        pill: "px-ay-14 rounded-ay-pill text-ay-md bg-ay-p border-ay-b text-ay-t2 data-[state=active]:bg-ay-a data-[state=active]:border-ay-a data-[state=active]:text-ay-ai data-[state=active]:font-semibold",
      },
    },
    defaultVariants: { variant: "segmented" },
  },
);

export const Tabs = TabsPrimitive.Root;

export interface TabsListProps extends ComponentPropsWithoutRef<typeof TabsPrimitive.List> {
  variant?: TabsVariant;
}

export const TabsList = forwardRef<ElementRef<typeof TabsPrimitive.List>, TabsListProps>(function TabsList(
  { variant = "segmented", className, ...props },
  ref,
) {
  return (
    <VariantContext.Provider value={variant}>
      <TabsPrimitive.List ref={ref} className={cn(listVariants({ variant }), className)} {...props} />
    </VariantContext.Provider>
  );
});

export const TabsTrigger = forwardRef<
  ElementRef<typeof TabsPrimitive.Trigger>,
  ComponentPropsWithoutRef<typeof TabsPrimitive.Trigger>
>(function TabsTrigger({ className, ...props }, ref) {
  const variant = useContext(VariantContext);
  return <TabsPrimitive.Trigger ref={ref} className={cn(triggerVariants({ variant }), className)} {...props} />;
});

export const TabsContent = forwardRef<
  ElementRef<typeof TabsPrimitive.Content>,
  ComponentPropsWithoutRef<typeof TabsPrimitive.Content>
>(function TabsContent({ className, ...props }, ref) {
  return (
    <TabsPrimitive.Content
      ref={ref}
      className={cn(FOCUS_RING, className)}
      {...props}
    />
  );
});
