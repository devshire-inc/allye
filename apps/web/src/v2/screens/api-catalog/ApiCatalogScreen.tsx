import { useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";

import { PixelIcon } from "@v2/assets";
import { Can } from "@v2/access";
import { FilterBar, type FilterBarValue, type FilterDefinition } from "@v2/patterns";
import { Button, DotGrid, EmptyState, ErrorState, MonoTitle, Skeleton, toast } from "@v2/ui";

import { useAuth } from "@/contexts/auth.context";
import { useIsMobile } from "@/hooks/use-mobile";
import { usePersistedState } from "@/hooks/use-persisted-state";

import { ApiCard } from "./ApiCard";
import { useApiCatalogList } from "./hooks/use-api-catalog-list";
import { ICON, ICON_XL } from "./icon-sizes";
import { ImportWizard, type ImportedApi } from "./ImportWizard";
import { API_STATUS } from "./viewer/tones";

const STATUS_KEY = "allye:apicatalog:status";

const STATUS_OPTIONS = Object.entries(API_STATUS).map(([value, { label }]) => ({ value, label }));


/**
 * API Catalog list (ALY-76.4, v1 `pages/ApiCatalog.tsx`). Search, status (persisted under
 * `allye:apicatalog:status`) and team filters; the list only ever shows one of the user's own teams, the
 * sidebar team by default (ALY-156 D-09); cards open `/api-catalog/{slug}`; Manage and Import are gated by
 * `@v2/access`; one binary breakpoint, the shell's `useIsMobile`.
 */
export default function ApiCatalogScreen() {
  const mobile = useIsMobile();
  const navigate = useNavigate();
  const { teams, currentTeamId, isLoading: authLoading } = useAuth();
  const [search, setSearch] = useState("");
  const [storedStatus, setStatus] = usePersistedState<string>(STATUS_KEY, "all");
  const [importOpen, setImportOpen] = useState(false);

  // The team is the sidebar team from the first render (the first request already carries it); a pick of another
  // own team is dropped when the sidebar team changes. "Any", a removed pill and Clear all return to the sidebar team.
  const selectedTeamId = currentTeamId ?? null;
  const [teamChoice, setTeamChoice] = useState<{ teamId: string; selectedTeamId: string | null } | null>(null);
  const team = teamChoice && teamChoice.selectedTeamId === selectedTeamId ? teamChoice.teamId : selectedTeamId;

  const status = storedStatus in API_STATUS ? storedStatus : "all";
  // Without a team nothing is sent (no unscoped request): the empty catalog shows "No APIs yet".
  const { apis, isLoading: listLoading, error, refetch } = useApiCatalogList(
    { search, status, team: team ?? "all" },
    { teamParam: "team_id", enabled: team !== null },
  );
  // The sidebar team is resolved asynchronously: until then neither empty message may flash.
  const isLoading = listLoading || Boolean(authLoading);

  // Only user-chosen filters count: the automatic sidebar team is the default, not a filter (QA-003).
  const hasFilters = search !== "" || status !== "all" || team !== selectedTeamId;

  const filters = useMemo<FilterDefinition[]>(
    () => [
      { id: "status", label: "status", options: STATUS_OPTIONS },
      { id: "team", label: "team", hideAny: true, options: (teams ?? []).map((t) => ({ value: t.id, label: t.name })) },
    ],
    [teams],
  );
  const filterValue: FilterBarValue = {
    search,
    filters: {
      ...(status !== "all" ? { status } : {}),
      ...(team !== null ? { team } : {}),
    },
  };
  const onFilters = (next: FilterBarValue) => {
    setSearch(next.search);
    setStatus(next.filters.status ?? "all");
    const picked = next.filters.team;
    setTeamChoice(picked !== undefined && picked !== selectedTeamId ? { teamId: picked, selectedTeamId } : null);
  };
  // Back to the default view (sidebar team), so the empty state returns to "No APIs yet".
  const clearFilters = () => onFilters({ search: "", filters: {} });

  const onImported = (api: ImportedApi) => {
    toast.success(`${api.title} v${api.version} imported successfully`);
    navigate(`/api-catalog/${api.slug}`);
  };

  const openImport = () => setImportOpen(true);

  const importButton = (
    <Can gate="api-catalog.import">
      {mobile ? (
        <Button aria-label="Import API" size="sm" onClick={openImport}>
          <PixelIcon name="plus" size={ICON} />
        </Button>
      ) : (
        <Button leadingIcon={<PixelIcon name="plus" size={ICON} />} onClick={openImport}>
          Import API
        </Button>
      )}
    </Can>
  );

  let body;
  if (error) {
    body = <ErrorState error={error} context={{ operation: "api-catalog.list" }} onRetry={() => void refetch()} />;
  } else if (isLoading) {
    body = (
      <div role="status" aria-label="Loading APIs" className="grid grid-cols-1 gap-ay-16 xl:grid-cols-2">
        {[0, 1, 2, 3].map((i) => (
          <Skeleton key={i} className="h-ay-52 w-full rounded-ay-16" />
        ))}
      </div>
    );
  } else if (apis.length === 0) {
    body = hasFilters ? (
      <EmptyState
        icon={<PixelIcon name="search" size={ICON_XL} />}
        title="No APIs found"
        description="Try adjusting your search or filters"
        action={
          <Button variant="secondary" onClick={clearFilters}>
            Clear filters
          </Button>
        }
      />
    ) : (
      <EmptyState
        icon={<PixelIcon name="api" size={ICON_XL} />}
        title="No APIs yet"
        description="Start by importing your first OpenAPI specification to make it discoverable by your team."
        action={
          <Can gate="api-catalog.import.empty-state">
            <Button leadingIcon={<PixelIcon name="plus" size={ICON} />} onClick={openImport}>
              Import your first API
            </Button>
          </Can>
        }
      />
    );
  } else {
    body = (
      <ul aria-label="APIs" className="m-ay-0 grid list-none grid-cols-1 gap-ay-16 p-ay-0 xl:grid-cols-2">
        {apis.map((api) => (
          <li key={api.id} className="flex min-w-0">
            <div className="flex min-w-0 flex-1">
              <ApiCard api={api} />
            </div>
          </li>
        ))}
      </ul>
    );
  }

  const bar = (
    <FilterBar
      filters={filters}
      value={filterValue}
      onChange={onFilters}
      searchLabel="Search APIs"
      searchPlaceholder={mobile ? "Search APIs..." : "search apis…"}
    />
  );

  return (
    <div
      className={
        mobile
          ? "relative flex min-h-full flex-col gap-ay-14 px-ay-16 pb-ay-24 pt-ay-24"
          : "relative isolate flex min-h-full flex-col gap-ay-24 px-ay-40 pb-ay-dock-clear pt-ay-32"
      }
    >
      {mobile ? null : <DotGrid page className="-z-10" />}
      <header className="flex animate-ay-rise items-end gap-ay-12 motion-reduce:animate-none">
        <div className="flex min-w-0 flex-1 flex-col gap-ay-10">
          <span className="font-mono text-ay-md text-ay-a">$ dev / api-catalog</span>
          <MonoTitle size={mobile ? "3xl" : "5xl"} cursor className="leading-none">
            api_catalog
          </MonoTitle>
        </div>
        {!isLoading && !error ? (
          <span aria-label={`${apis.length} APIs`} className="font-mono text-ay-base font-medium text-ay-m">
            {apis.length}
          </span>
        ) : null}
        {mobile ? null : (
          <Can gate="api-catalog.manage">
            <Button
              variant="secondary"
              leadingIcon={<PixelIcon name="settings" size={ICON} />}
              onClick={() => navigate("/api-catalog/manage")}
            >
              Manage
            </Button>
          </Can>
        )}
        {importButton}
      </header>
      {bar}
      {body}
      <ImportWizard open={importOpen} onOpenChange={setImportOpen} onImported={onImported} />
    </div>
  );
}
