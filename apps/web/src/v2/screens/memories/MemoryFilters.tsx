import { useMemo, useState, type ReactNode } from "react";

import { PixelIcon } from "@v2/assets";
import { Button, Pill, Popover, PopoverContent, PopoverTrigger, toUserError } from "@v2/ui";
import { cn } from "@v2/ui/cn";
import { FOCUS_RING } from "@v2/ui/focus";
import { useMemoryReaderTags } from "@/hooks/use-memories";
import type { TMemoryImportance, TMemoryScope } from "@/types/memory.types";

import type { FiltersSlotContext, MemoriesPaneBase } from "./MemoriesReader";
import {
  activeFilterCount,
  MAX_TAGS,
  MEMORIES_IMPORTANCE,
  MEMORIES_SCOPES,
  MEMORY_SECTOR_IDS,
  type MemoriesUrlState,
} from "./memories-url";

// Filters popover and active-filter tokens (ALY-127.5; AC-08, AC-09, AC-25, BR-02, BR-03, D-19, D-20).
// Concept A: a `filters` button opens a popover with SCOPE, SECTOR, IMPORTANCE (at least: the API treats it as
// a threshold >=) and TAGS (any match, at most 20). Every change goes through `setState`, so the URL stays the
// source of truth. The count badge on the button is overlaid by MemoriesTopBar from `count`. Tag names come
// from the server and are UNTRUSTED: they are only ever rendered as React text children.

const ICON = 12 as const;

const CHIP =
  "inline-flex h-ay-28 items-center gap-ay-6 rounded-ay-pill border px-ay-10 font-mono text-ay-xs transition-colors duration-ay-dim ease-ay motion-reduce:transition-none";
const CHIP_ON = "border-ay-a bg-ay-as text-ay-a";
const CHIP_OFF = "border-ay-b2 bg-ay-p text-ay-t2 hover:text-ay-t";

interface ChipProps {
  label: string;
  pressed: boolean;
  disabled?: boolean;
  onToggle: () => void;
}

function Chip({ label, pressed, disabled, onToggle }: ChipProps) {
  return (
    <button
      type="button"
      aria-pressed={pressed}
      disabled={disabled}
      onClick={onToggle}
      className={cn(CHIP, pressed ? CHIP_ON : CHIP_OFF, "disabled:cursor-not-allowed disabled:opacity-50", FOCUS_RING)}
    >
      {label}
    </button>
  );
}

function Group({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div role="group" aria-label={label} className="flex flex-col gap-ay-8">
      <span aria-hidden="true" className="font-mono text-ay-xs font-bold uppercase text-ay-m">
        {label}
      </span>
      <div className="flex flex-wrap gap-ay-6">{children}</div>
    </div>
  );
}

function toggled(list: readonly string[], value: string): string[] {
  return list.includes(value) ? list.filter((item) => item !== value) : [...list, value];
}

export function MemoryFilters({ state, setState, count, clearFilters }: FiltersSlotContext) {
  const [open, setOpen] = useState(false);
  const tags = useMemoryReaderTags();
  const tagsError = useMemo(() => (tags.isError ? toUserError(tags.error) : null), [tags.isError, tags.error]);
  // Tags selected through the URL stay visible (and removable) even when the list does not carry them.
  const tagOptions = useMemo(() => [...new Set([...state.tags, ...(tags.data ?? [])])], [state.tags, tags.data]);
  const atCap = state.tags.length >= MAX_TAGS;

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          variant={count > 0 ? "secondary" : "ghost"}
          size="sm"
          aria-label={count > 0 ? `filters, ${count} active` : "filters"}
          className={cn("font-mono", count > 0 && "border-ay-a text-ay-a")}
          leadingIcon={<PixelIcon name="filter" size={ICON} />}
        >
          filters
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        aria-label="Filters"
        className="flex max-h-ay-palette-list-max w-ay-reader-list max-w-full flex-col gap-ay-14 overflow-y-auto p-ay-16"
      >
        <Group label="scope">
          {MEMORIES_SCOPES.map((scope: TMemoryScope) => (
            <Chip
              key={scope}
              label={scope}
              pressed={state.scope === scope}
              onToggle={() => setState({ scope: state.scope === scope ? undefined : scope })}
            />
          ))}
        </Group>
        <Group label="sector">
          {MEMORY_SECTOR_IDS.map((sector) => (
            <Chip
              key={sector}
              label={sector}
              pressed={state.sectors.includes(sector)}
              onToggle={() => setState({ sectors: toggled(state.sectors, sector) })}
            />
          ))}
        </Group>
        <Group label="importance at least">
          {[...MEMORIES_IMPORTANCE].reverse().map((imp: TMemoryImportance) => (
            <Chip
              key={imp}
              label={imp}
              pressed={state.imp === imp}
              onToggle={() => setState({ imp: state.imp === imp ? undefined : imp })}
            />
          ))}
        </Group>
        <div className="flex flex-col gap-ay-8">
          <Group label="tags (any match)">
            {tagOptions.map((tag) => {
              const pressed = state.tags.includes(tag);
              return (
                <Chip
                  key={tag}
                  label={`#${tag}`}
                  pressed={pressed}
                  disabled={atCap && !pressed}
                  onToggle={() => setState({ tags: toggled(state.tags, tag) })}
                />
              );
            })}
          </Group>
          {tags.isPending ? (
            <span role="status" className="text-ay-xs text-ay-m">
              Loading tags…
            </span>
          ) : null}
          {tagsError ? (
            <div role="alert" className="flex items-center gap-ay-8 text-ay-sm text-ay-red">
              <span className="min-w-ay-0 flex-1">{tagsError.title}</span>
              <Button variant="secondary" size="sm" disabled={tags.isFetching} onClick={() => void tags.refetch()}>
                Retry
              </Button>
            </div>
          ) : null}
          {!tagsError && !tags.isPending && tagOptions.length === 0 ? (
            <span className="text-ay-xs text-ay-m">No tags yet.</span>
          ) : null}
          {atCap ? (
            <span role="status" className="text-ay-xs text-ay-m">
              {`You can select up to ${MAX_TAGS} tags.`}
            </span>
          ) : null}
        </div>
        <div className="flex items-center justify-between border-t border-ay-b pt-ay-12">
          <Button variant="ghost" size="sm" className="font-mono text-ay-a" disabled={count === 0} onClick={clearFilters}>
            clear all
          </Button>
          <Button size="sm" onClick={() => setOpen(false)}>
            done
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  );
}

export interface MemoryFilterTokensProps {
  state: MemoriesUrlState;
  setState: MemoriesPaneBase["setState"];
  clearFilters: () => void;
}

/** One removable token per active filter (sectors together, each tag, importance, scope) plus Clear all. */
export function MemoryFilterTokens({ state, setState, clearFilters }: MemoryFilterTokensProps) {
  if (activeFilterCount(state) === 0) return null;
  return (
    <div role="group" aria-label="Active filters" className="flex flex-wrap items-center gap-ay-6 px-ay-16 pt-ay-10">
      {state.scope ? <Pill size="sm" onRemove={() => setState({ scope: undefined })}>{`scope: ${state.scope}`}</Pill> : null}
      {state.sectors.length ? (
        <Pill size="sm" onRemove={() => setState({ sectors: [] })}>{`sector: ${state.sectors.join(", ")}`}</Pill>
      ) : null}
      {state.imp ? <Pill size="sm" onRemove={() => setState({ imp: undefined })}>{`importance ≥ ${state.imp}`}</Pill> : null}
      {state.tags.map((tag) => (
        <Pill key={tag} size="sm" onRemove={() => setState({ tags: state.tags.filter((t) => t !== tag) })}>
          {`#${tag}`}
        </Pill>
      ))}
      <Button variant="ghost" size="sm" className="font-mono text-ay-a" onClick={clearFilters}>
        Clear all
      </Button>
    </div>
  );
}
