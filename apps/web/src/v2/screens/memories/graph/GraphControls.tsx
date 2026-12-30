import { useId, useState } from "react";

import { PixelIcon } from "@v2/assets";
import { Button, IconButton, Input, Popover, PopoverContent, PopoverTrigger, Pill, Switch, Tabs, TabsList, TabsTrigger } from "@v2/ui";
import { cn } from "@v2/ui/cn";
import { FOCUS_RING } from "@v2/ui/focus";
import { SECTOR_ORDER } from "@/lib/memory-graph-v2/sectors";
import type { ClusterModeV2, LinkDensityV2, MemoryGraphV2Filters, MemoryScopeV2, MemorySectorV2 } from "@/types/memory-graph-v2.types";

import type { GraphView } from "./use-memory-graph-model";
import { SECTOR_TONE } from "./tones";

// Controls of the memory graph (ALY-75.4b). Prototype Memories.dc.html puts the mode / depth
// controls on the canvas; v1 FilterBar (sector pills, scope, search, view, options popover) is the behaviour, so
// the bar sits above the canvas. Mobile (M-Memories.dc.html has no controls on the graph): they fold behind one
// Filters button.

const ICON = 12 as const;
const SCOPES: ReadonlyArray<{ value: "both" | MemoryScopeV2; label: string }> = [
  { value: "both", label: "Both" },
  { value: "personal", label: "Personal" },
  { value: "team", label: "Team" },
];
const DENSITIES: ReadonlyArray<{ value: LinkDensityV2; label: string }> = [
  { value: "all", label: "All" },
  { value: "strong", label: "Strong" },
  { value: "strongest", label: "Strongest" },
];
const CLUSTERS: ReadonlyArray<{ value: ClusterModeV2; label: string }> = [
  { value: "sector", label: "By sector" },
  { value: "community", label: "Community" },
];
const VIEWS: ReadonlyArray<{ value: GraphView; label: string }> = [
  { value: "graph", label: "Graph" },
  { value: "list", label: "List" },
];

const pick = <T extends string>(options: ReadonlyArray<{ value: T }>, value: string): T | undefined =>
  options.find((option) => option.value === value)?.value;

export interface GraphControlsProps {
  filters: MemoryGraphV2Filters;
  onChange: (next: MemoryGraphV2Filters) => void;
  sectorCounts: Record<string, number>;
  view: GraphView;
  onViewChange: (view: GraphView) => void;
  clusterMode: ClusterModeV2;
  onClusterModeChange: (mode: ClusterModeV2) => void;
  search: { matches: number; index: number; next: () => void };
  mobile: boolean;
}

function Segmented<T extends string>({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: T;
  options: ReadonlyArray<{ value: T; label: string }>;
  onChange: (value: T) => void;
}) {
  return (
    <Tabs value={value} onValueChange={(next) => { const found = pick(options, next); if (found) onChange(found); }}>
      <TabsList aria-label={label}>
        {options.map((option) => (
          <TabsTrigger key={option.value} value={option.value}>
            {option.label}
          </TabsTrigger>
        ))}
      </TabsList>
    </Tabs>
  );
}

function SectorPills({ filters, onChange, sectorCounts }: Pick<GraphControlsProps, "filters" | "onChange" | "sectorCounts">) {
  const toggle = (sector: MemorySectorV2) => {
    const next = new Set(filters.sectors);
    if (next.has(sector)) next.delete(sector);
    else next.add(sector);
    onChange({ ...filters, sectors: next });
  };
  return (
    <div className="flex flex-wrap items-center gap-ay-6">
      {SECTOR_ORDER.map((sector) => {
        const active = filters.sectors.has(sector);
        return (
          <button
            key={sector}
            type="button"
            aria-pressed={active}
            onClick={() => toggle(sector)}
            className={cn("rounded-ay-pill transition-opacity duration-ay-dim ease-ay motion-reduce:transition-none", FOCUS_RING, !active && "opacity-50")}
          >
            <Pill size="sm" tone={SECTOR_TONE[sector]} state={active ? "open" : "default"} className="cursor-pointer font-mono">
              {`${sector} ${sectorCounts[sector] ?? 0}`}
            </Pill>
          </button>
        );
      })}
      {filters.sectors.size < SECTOR_ORDER.length ? (
        <Button variant="ghost" size="sm" aria-label="Clear sectors" onClick={() => onChange({ ...filters, sectors: new Set(SECTOR_ORDER) })}>
          clear
        </Button>
      ) : null}
    </div>
  );
}

function SearchBox({ filters, onChange, search }: Pick<GraphControlsProps, "filters" | "onChange" | "search">) {
  const hasQuery = filters.search.trim().length > 0;
  return (
    <Input
      size="sm"
      type="search"
      aria-label="Search memories"
      placeholder="Search memories…"
      value={filters.search}
      wrapperClassName="min-w-ay-search max-w-ay-search flex-1"
      leading={<PixelIcon name="search" size={ICON} />}
      onChange={(event) => onChange({ ...filters, search: event.target.value })}
      onKeyDown={(event) => {
        if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
        event.preventDefault();
        search.next();
      }}
      trailing={
        filters.search ? (
          <span className="flex shrink-0 items-center gap-ay-4">
            <span className="whitespace-nowrap font-mono text-ay-xs text-ay-m">
              {hasQuery ? (search.matches === 0 ? "No matches" : `${search.index + 1} / ${search.matches}`) : null}
            </span>
            {search.matches > 0 ? (
              <IconButton size="sm" label="Next match" icon={<PixelIcon name="arrowdown" size={ICON} />} onClick={search.next} />
            ) : null}
            <IconButton size="sm" label="Clear search" icon={<PixelIcon name="close" size={ICON} />} onClick={() => onChange({ ...filters, search: "" })} />
          </span>
        ) : null
      }
    />
  );
}

function ViewOptions({ filters, onChange, view, clusterMode, onClusterModeChange }: Pick<GraphControlsProps, "filters" | "onChange" | "view" | "clusterMode" | "onClusterModeChange">) {
  const switchId = useId();
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button variant="secondary" size="sm" leadingIcon={<PixelIcon name="sliders" size={ICON} />}>
          View options
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" className="flex flex-col gap-ay-14 p-ay-12">
        <div className="flex flex-col gap-ay-6">
          <span className="font-mono text-ay-xs text-ay-m">LINK DENSITY</span>
          <Segmented label="Link density" value={filters.linkDensity} options={DENSITIES} onChange={(linkDensity) => onChange({ ...filters, linkDensity })} />
        </div>
        {view === "graph" ? (
          <div className="flex flex-col gap-ay-6">
            <span className="font-mono text-ay-xs text-ay-m">CLUSTER MODE</span>
            <Segmented label="Cluster mode" value={clusterMode} options={CLUSTERS} onChange={onClusterModeChange} />
          </div>
        ) : null}
        <div className="flex items-center justify-between gap-ay-12">
          <label htmlFor={switchId} className="text-ay-sm text-ay-t2">
            Include invalidated relations
          </label>
          <Switch id={switchId} checked={filters.includeInvalidated} onCheckedChange={(includeInvalidated) => onChange({ ...filters, includeInvalidated })} />
        </div>
      </PopoverContent>
    </Popover>
  );
}

export function GraphControls(props: GraphControlsProps) {
  const { filters, onChange, sectorCounts, view, onViewChange, mobile } = props;
  const [open, setOpen] = useState(false);
  const panelId = useId();

  const viewToggle = (
    <Tabs value={view} onValueChange={(next) => { const found = pick(VIEWS, next); if (found) onViewChange(found); }}>
      <TabsList aria-label="Memories display">
        {VIEWS.map((option) => (
          <TabsTrigger key={option.value} value={option.value} aria-label={`${option.label} view`}>
            {option.label}
          </TabsTrigger>
        ))}
      </TabsList>
    </Tabs>
  );
  const scope = <Segmented label="Scope" value={filters.scope} options={SCOPES} onChange={(value) => onChange({ ...filters, scope: value })} />;
  // In the list view the list owns its search box (M29): the graph search only highlights.
  const search = view === "graph" ? <SearchBox filters={filters} onChange={onChange} search={props.search} /> : null;
  const options = <ViewOptions {...props} />;

  if (mobile) {
    return (
      <div className="flex shrink-0 flex-col gap-ay-10 px-ay-16 pb-ay-10">
        <div className="flex items-center gap-ay-8">
          <Button
            variant="secondary"
            size="sm"
            aria-expanded={open}
            aria-controls={panelId}
            leadingIcon={<PixelIcon name="filter" size={ICON} />}
            onClick={() => setOpen((current) => !current)}
          >
            Filters
          </Button>
          <span className="flex-1" />
          {viewToggle}
        </div>
        {open ? (
          <div id={panelId} className="flex flex-col gap-ay-10">
            <SectorPills filters={filters} onChange={onChange} sectorCounts={sectorCounts} />
            {scope}
            {search}
            {options}
          </div>
        ) : null}
      </div>
    );
  }

  return (
    <div className="flex shrink-0 flex-col gap-ay-10 px-ay-40 pb-ay-10">
      <SectorPills filters={filters} onChange={onChange} sectorCounts={sectorCounts} />
      <div className="flex flex-wrap items-center gap-ay-12">
        {scope}
        {search}
        <span aria-hidden="true" className="h-ay-16 shrink-0 border-l border-ay-b" />
        {viewToggle}
        {options}
      </div>
    </div>
  );
}
