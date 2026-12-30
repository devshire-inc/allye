import type { MouseEvent } from "react";
import { Link } from "react-router-dom";

import { PixelIcon } from "@v2/assets";
import { FilterBar, type FilterBarValue, type FilterDefinition } from "@v2/patterns";
import { Avatar, Button, Card, DotGrid, EmptyState, ErrorState, MonoTitle, Pill, Skeleton, Tabs, TabsList, TabsTrigger } from "@v2/ui";
import { cn } from "@v2/ui/cn";
import { FOCUS_RING } from "@v2/ui/focus";
import { SKILL_CATEGORY_DEFS } from "@/types/skill";
import type { SkillCategory, SkillScope, TSkill } from "@/types/skills.types";

import { categoryName, ownerLabel, SCOPE_LABELS } from "./labels";
import { EMPTY_SKILL_FILTERS, type SkillsLibraryFilters, type SkillsLibraryScope } from "./contracts";

// v2 Skills library (ALY-75.6). Prototype Skills.dc.html list (header, search + scope
// + category filters, 3-column card grid, dashed empty box) and M-Skills.dc.html. Same data and behavior as
// v1 components/skills/SkillsLibrary.tsx; the scope tabs and the category select are FilterBar chips (the
// shared pattern), the cards are links to /skills/:id that select in place on a plain click.

export interface SkillsLibraryProps {
  skills: readonly TSkill[];
  total: number;
  filters: SkillsLibraryFilters;
  isLoading: boolean;
  /** The library load failure (any thrown value; mapped by ErrorState with toUserError). */
  error?: unknown;
  hasMore?: boolean;
  isLoadingMore?: boolean;
  navigationDisabled?: boolean;
  mobile: boolean;
  onFiltersChange: (filters: SkillsLibraryFilters) => void;
  onSelect: (id: string) => void;
  onCreate: () => void;
  onRetry: () => void;
  onLoadMore: () => void;
}

const SCOPE_TABS: ReadonlyArray<{ value: SkillsLibraryScope; label: string }> = [
  { value: "all", label: "All" },
  ...Object.entries(SCOPE_LABELS).map(([value, label]) => ({ value: value as SkillScope, label })),
];

const FILTERS: readonly FilterDefinition[] = [
  { id: "category", label: "Category", options: SKILL_CATEGORY_DEFS.map((c) => ({ value: c.id, label: c.name })) },
];

const SKELETON_CARDS = 6;
const CARD_ICON = 16 as const;
const EMPTY_ICON = 32 as const;
const ACTION_ICON = 12 as const;
const DASHED_ICON = 32 as const;

const isScopeTab = (v: string): v is SkillsLibraryScope => SCOPE_TABS.some((t) => t.value === v);
const isCategory = (v: string | undefined): v is SkillCategory => SKILL_CATEGORY_DEFS.some((c) => c.id === v);

function updatedLabel(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "Date unavailable";
  return `Updated ${new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    year: date.getFullYear() !== new Date().getFullYear() ? "numeric" : undefined,
  }).format(date)}`;
}

export function SkillsLibrary({
  skills,
  total,
  filters,
  isLoading,
  error,
  hasMore,
  isLoadingMore,
  navigationDisabled = false,
  mobile,
  onFiltersChange,
  onSelect,
  onCreate,
  onRetry,
  onLoadMore,
}: SkillsLibraryProps) {
  const isFiltered = filters.query.trim().length > 0 || filters.scope !== "all" || filters.category !== "all";
  const failed = error !== undefined && error !== null;

  const barValue: FilterBarValue = {
    search: filters.query,
    filters: {
      ...(filters.category !== "all" ? { category: filters.category } : {}),
    },
  };
  const onBar = (next: FilterBarValue) =>
    onFiltersChange({
      query: next.search,
      scope: filters.scope,
      category: isCategory(next.filters.category) ? next.filters.category : "all",
    });

  const handleCardClick = (event: MouseEvent<HTMLAnchorElement>, id: string) => {
    if (navigationDisabled) {
      event.preventDefault();
      return;
    }
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    onSelect(id);
  };

  const newSkill = mobile ? (
    <Button
      aria-label="New skill"
      className="w-ay-40 px-ay-0"
      disabled={navigationDisabled}
      leadingIcon={<PixelIcon name="plus" size={ACTION_ICON} />}
      onClick={onCreate}
    />
  ) : (
    <Button aria-label="New skill" className="font-mono font-bold" disabled={navigationDisabled} onClick={onCreate}>
      + new skill
    </Button>
  );

  const scopeTabs = (
    <Tabs value={filters.scope} onValueChange={(v) => isScopeTab(v) && onFiltersChange({ ...filters, scope: v })}>
      <TabsList aria-label="Scope" className={mobile ? "grid w-full grid-cols-4" : undefined}>
        {SCOPE_TABS.map((tab) => (
          <TabsTrigger key={tab.value} value={tab.value}>
            {tab.label}
          </TabsTrigger>
        ))}
      </TabsList>
    </Tabs>
  );

  let body;
  if (isLoading) {
    body = (
      <div role="status" aria-label="Loading skills" className={cn("grid gap-ay-16", mobile ? "grid-cols-1" : "grid-cols-3")}>
        <span className="sr-only">Loading skills</span>
        {Array.from({ length: SKELETON_CARDS }, (_, i) => (
          <Skeleton key={i} shape="block" className="h-ay-cover" />
        ))}
      </div>
    );
  } else if (failed) {
    body = <ErrorState error={error} onRetry={onRetry} />;
  } else if (skills.length === 0) {
    body = (
      <EmptyState
        icon={<PixelIcon name="search" size={EMPTY_ICON} />}
        title={isFiltered ? "No skills match your filters" : "Your skill library is empty"}
        description={
          isFiltered
            ? "Clear the filters to see the full library."
            : "Create a skill to capture reusable instructions for your team."
        }
        action={
          isFiltered ? (
            <Button variant="secondary" size="sm" onClick={() => onFiltersChange(EMPTY_SKILL_FILTERS)}>
              Clear filters
            </Button>
          ) : (
            <Button
              size="sm"
              disabled={navigationDisabled}
              leadingIcon={<PixelIcon name="plus" size={ACTION_ICON} />}
              onClick={onCreate}
            >
              Create skill
            </Button>
          )
        }
      />
    );
  } else {
    body = (
      <ul aria-label="Skills" className={cn("m-ay-0 grid list-none gap-ay-16 p-ay-0", mobile ? "grid-cols-1" : "grid-cols-3")}>
        {skills.map((skill) => {
          const ownerName = skill.owner?.name ?? skill.author?.name;
          const owner = ownerLabel(skill);
          return (
            <li key={skill.id} className="min-w-ay-0">
              <Link
                to={`/skills/${encodeURIComponent(skill.id)}`}
                aria-disabled={navigationDisabled || undefined}
                tabIndex={navigationDisabled ? -1 : undefined}
                onClick={(event) => handleCardClick(event, skill.id)}
                onAuxClick={(event) => {
                  if (navigationDisabled) event.preventDefault();
                }}
                className={cn(
                  "block h-full rounded-ay-16 transition-transform duration-ay-dim ease-ay motion-reduce:transition-none",
                  FOCUS_RING,
                  navigationDisabled ? "cursor-not-allowed opacity-50" : "hover:-translate-y-ay-2",
                )}
              >
                <Card padding="24" className="h-full">
                  <span className="flex items-center gap-ay-10">
                    <span className="flex size-ay-32 shrink-0 items-center justify-center rounded-ay-8 bg-ay-as text-ay-a">
                      <PixelIcon name="skills" size={CARD_ICON} />
                    </span>
                    <Pill size="sm">{categoryName(skill.category)}</Pill>
                  </span>
                  <span className="break-words text-ay-xl font-bold text-ay-t">{skill.name}</span>
                  <span className="line-clamp-3 text-ay-md text-ay-m">{skill.description || "No description provided."}</span>
                  <span className="mt-auto flex min-w-ay-0 items-center gap-ay-8 border-t border-ay-b pt-ay-10 text-ay-sm text-ay-m">
                    {mobile ? null : <Avatar size="sm" name={ownerName ?? ""} aria-hidden="true" />}
                    <span className="min-w-ay-0 flex-1 truncate">
                      {SCOPE_LABELS[skill.scope] ?? skill.scope} · {owner}
                    </span>
                    <span className="shrink-0 font-mono text-ay-xs">{updatedLabel(skill.updatedAt)}</span>
                  </span>
                </Card>
              </Link>
            </li>
          );
        })}
        {mobile ? null : (
          <li className="min-w-ay-0">
            <button
              type="button"
              disabled={navigationDisabled}
              onClick={onCreate}
              className={cn(
                "flex h-full min-h-ay-cover w-full flex-col items-center justify-center gap-ay-10 rounded-ay-16 border border-dashed border-ay-b2 bg-transparent p-ay-24 text-ay-md text-ay-m transition-colors duration-ay-dim hover:bg-ay-r disabled:cursor-not-allowed disabled:opacity-50 motion-reduce:transition-none",
                FOCUS_RING,
              )}
            >
              <span className="text-ay-a">
                <PixelIcon name="plus" size={DASHED_ICON} />
              </span>
              Teach the agents a new skill
            </button>
          </li>
        )}
      </ul>
    );
  }

  return (
    <section aria-labelledby="skills-library-title" className={cn("relative isolate flex min-h-full flex-col", mobile ? "gap-ay-12 p-ay-16" : "gap-ay-20 p-ay-40")}>
      {mobile ? null : <DotGrid page className="-z-10" />}
      <header className="flex animate-ay-rise items-end justify-between gap-ay-12">
        <div className="flex flex-col gap-ay-10">
          <span className="font-mono text-ay-md text-ay-a">$ knowledge / skills</span>
          <div className="flex items-baseline gap-ay-12">
            <MonoTitle id="skills-library-title" size={mobile ? "4xl" : "5xl"} cursor aria-label="Skills">
              skills
            </MonoTitle>
            {isLoading ? null : (
              <span aria-label={`${total} ${total === 1 ? "skill" : "skills"}`} className="font-mono text-ay-lg font-medium text-ay-m">
                {total}
              </span>
            )}
          </div>
        </div>
        {newSkill}
      </header>
      <div className={cn("flex gap-ay-10", mobile ? "flex-col" : "flex-wrap items-start")}>
        <FilterBar
          filters={FILTERS}
          value={barValue}
          onChange={onBar}
          searchLabel="Search skills"
          searchPlaceholder="search skills…"
          resultsLabel={`Show ${total} ${total === 1 ? "skill" : "skills"}`}
        />
        {scopeTabs}
      </div>
      {body}
      {hasMore && !isLoading && !failed ? (
        <div className="flex justify-center">
          <Button variant="secondary" loading={isLoadingMore} onClick={onLoadMore}>
            Load more
          </Button>
        </div>
      ) : null}
    </section>
  );
}
