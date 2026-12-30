// Toolbar of the project tabs (ALY-72.4, P-Specs / PM-Specs; shared with the tasks tab): Board / List
// switch, the FilterBar, pressed toggles (My specs, Show done, ...) and the trailing actions. Presentational:
// the tab owns the URL state and passes intents in.
import type { ReactNode } from "react";

import { FilterBar, type FilterBarProps } from "@v2/patterns";
import { Button, Tabs, TabsList, TabsTrigger } from "@v2/ui";
import { cn } from "@v2/ui/cn";

/** Below md the switch and the toggles reach the tap-target token (ALY-178.2, BR-03, 40); desktop keeps its sizes. */
const TAP = "max-md:min-h-ay-40";

export interface ToolbarToggle {
  id: string;
  label: string;
  pressed: boolean;
  onChange: (pressed: boolean) => void;
}

export interface ListToolbarProps {
  view: string;
  views: readonly { value: string; label: string }[];
  onViewChange: (view: string) => void;
  viewLabel?: string;
  filterBar: FilterBarProps;
  toggles?: readonly ToolbarToggle[];
  actions?: ReactNode;
}

export function ListToolbar({ view, views, onViewChange, viewLabel = "View", filterBar, toggles = [], actions }: ListToolbarProps) {
  return (
    <div className="flex flex-col gap-ay-12 px-ay-16 py-ay-16 md:px-ay-24">
      <div className="flex flex-wrap items-center gap-ay-8">
        <Tabs value={view} onValueChange={onViewChange}>
          <TabsList aria-label={viewLabel}>
            {views.map((option) => (
              <TabsTrigger key={option.value} value={option.value} className={TAP}>
                {option.label}
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>
        <FilterBar {...filterBar} className={cn("w-full basis-full min-w-ay-0 md:flex-1 md:basis-0", filterBar.className)} />
        {actions ? <div className="flex items-center gap-ay-8">{actions}</div> : null}
      </div>
      {toggles.length > 0 ? (
        <div role="group" aria-label="Show" className="flex flex-wrap items-center gap-ay-8">
          {toggles.map((toggle) => (
            <Button
              key={toggle.id}
              size="sm"
              variant="secondary"
              aria-pressed={toggle.pressed}
              className={cn("rounded-ay-pill", TAP, toggle.pressed && "border-ay-a bg-ay-as text-ay-a")}
              onClick={() => toggle.onChange(!toggle.pressed)}
            >
              {toggle.label}
            </Button>
          ))}
        </div>
      ) : null}
    </div>
  );
}
