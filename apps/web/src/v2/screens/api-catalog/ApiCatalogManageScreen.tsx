import { formatDistanceToNow } from "date-fns";
import { useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";

import { Can } from "@v2/access";
import { PixelIcon } from "@v2/assets";
import { FilterBar, type FilterBarValue, type FilterDefinition } from "@v2/patterns";
import {
  Button,
  Checkbox,
  DotGrid,
  EmptyState,
  ErrorState,
  List,
  MonoTitle,
  notifyError,
  Select,
  Skeleton,
  Table,
  toast,
  useConfirm,
  type TableColumn,
} from "@v2/ui";

import { useIsMobile } from "@/hooks/use-mobile";
import type { ApiLifecycleStatus, TApiCatalogListItem } from "@/types/api-catalog.types";

import { useApiCatalogManage, type BulkOutcome } from "./hooks/use-api-catalog-manage";
import { ICON, ICON_SM, ICON_XL } from "./icon-sizes";
import { ImportWizard, type ImportedApi } from "./ImportWizard";
import { ManageRowMenu } from "./ManageRowMenu";
import { ApiStatusChip } from "./viewer/ApiStatusChip";
import { API_STATUS } from "./viewer/tones";

const STATUS_KEYS = Object.keys(API_STATUS) as ApiLifecycleStatus[];
const STATUS_FILTER_OPTIONS = STATUS_KEYS.map((value) => ({ value, label: API_STATUS[value].label }));
const BULK_STATUS_OPTIONS = STATUS_FILTER_OPTIONS;

/** Rows are never virtualized: a catalog is small and the page, not the table, scrolls. */
const NO_VIRTUALIZATION = Number.MAX_SAFE_INTEGER;

function updatedAgo(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? "-" : formatDistanceToNow(date, { addSuffix: true });
}

const versionOf = (api: TApiCatalogListItem) => (api.current_version ? `v${api.current_version.version}` : "");

/**
 * API Catalog manage (ALY-76.5, v1 `pages/ApiCatalogManage.tsx`; prototype ApiCatalog "manage"): table of every
 * API (cards on mobile) with search, status and team filters, selection, bulk status and bulk delete, a row menu
 * (View, Edit, Delete) and the import wizard. Edit and Delete are gated per row by owner team; bulk actions by
 * `api-catalog.bulk-status` / `api-catalog.bulk-delete`. Bulk results report the real outcome.
 */
export default function ApiCatalogManageScreen() {
  const mobile = useIsMobile();
  const navigate = useNavigate();
  const confirm = useConfirm();
  const [search, setSearch] = useState("");
  const [status, setStatus] = useState("all");
  const [team, setTeam] = useState("all");
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [importOpen, setImportOpen] = useState(false);

  const manage = useApiCatalogManage({ search, status, team });
  const { apis, isLoading, error, refetch } = manage;
  const hasFilters = search !== "" || status !== "all" || team !== "all";

  const chosen = useMemo(() => apis.filter((api) => selected.has(api.id)), [apis, selected]);
  const allChosen = apis.length > 0 && chosen.length === apis.length;

  const filters = useMemo<FilterDefinition[]>(
    () => [
      { id: "status", label: "status", options: STATUS_FILTER_OPTIONS },
      { id: "team", label: "team", options: manage.teams.map((t) => ({ value: t.id, label: t.name })) },
    ],
    [manage.teams],
  );
  const filterValue: FilterBarValue = {
    search,
    filters: { ...(status !== "all" ? { status } : {}), ...(team !== "all" ? { team } : {}) },
  };
  const onFilters = (next: FilterBarValue) => {
    setSearch(next.search);
    setStatus(next.filters.status ?? "all");
    setTeam(next.filters.team ?? "all");
  };

  const toggle = (id: string) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  const toggleAll = () => setSelected(allChosen ? new Set() : new Set(apis.map((api) => api.id)));
  const clearSelection = () => setSelected(new Set());
  /** Keep only the ids that failed selected; everything that went through leaves the selection. */
  const keepFailed = (failed: readonly string[]) => setSelected(new Set(failed));

  const onImported = (api: ImportedApi) => {
    toast.success(`${api.title} v${api.version} imported successfully`);
    navigate(`/api-catalog/${api.slug}`);
  };

  /** Success text when everything went through, otherwise the failed count (or the server message if all failed). */
  const report = (outcome: BulkOutcome, total: number, done: string, operation: string) => {
    if (outcome.failed.length === 0) {
      toast.success(done);
      clearSelection();
    } else if (outcome.succeeded.length === 0) {
      notifyError(outcome.error, { operation });
      keepFailed(outcome.failed);
    } else {
      toast.warning(`${outcome.succeeded.length} of ${total} APIs done, ${outcome.failed.length} failed`);
      keepFailed(outcome.failed);
    }
  };

  const changeStatus = async (value: string) => {
    if (!(value in API_STATUS) || chosen.length === 0) return;
    const next = value as ApiLifecycleStatus;
    const ids = chosen.map((api) => api.id);
    try {
      const outcome = await manage.changeStatus({ ids, status: next });
      report(outcome, ids.length, `Updated ${ids.length} APIs to ${API_STATUS[next].label}`, "api-catalog.bulk-status");
    } catch (failure) {
      notifyError(failure, { operation: "api-catalog.bulk-status" });
    }
  };

  const deleteSelected = async () => {
    const ids = chosen.map((api) => api.id);
    const ok = await confirm({
      title: `Delete ${ids.length} APIs?`,
      description: `This will permanently delete ${ids.length} APIs and all their versions. This action cannot be undone.`,
      confirmLabel: "Delete",
      tone: "danger",
    });
    if (!ok) return;
    try {
      const outcome = await manage.deleteMany(ids);
      report(outcome, ids.length, `Deleted ${ids.length} APIs`, "api-catalog.bulk-delete");
    } catch (failure) {
      notifyError(failure, { operation: "api-catalog.bulk-delete" });
    }
  };

  const deleteOne = async (api: TApiCatalogListItem) => {
    const ok = await confirm({
      title: "Delete API?",
      description: `This will permanently delete ${api.title} and all its versions. This action cannot be undone.`,
      confirmLabel: "Delete",
      tone: "danger",
    });
    if (!ok) return;
    try {
      await manage.deleteOne(api.id);
      toast.success(`${api.title} deleted`);
      setSelected((prev) => {
        const next = new Set(prev);
        next.delete(api.id);
        return next;
      });
    } catch (failure) {
      notifyError(failure, { operation: "api-catalog.delete", entityKey: api.slug });
    }
  };

  const columns: TableColumn<TApiCatalogListItem>[] = [
      {
        id: "select",
        width: "xs",
        header: (
          <Checkbox
            aria-label="Select all"
            checked={allChosen ? true : chosen.length > 0 ? "indeterminate" : false}
            onCheckedChange={toggleAll}
          />
        ),
        cell: (api) => <Checkbox aria-label={`Select ${api.title}`} checked={selected.has(api.id)} onCheckedChange={() => toggle(api.id)} />,
      },
      {
        id: "name",
        header: "name",
        cell: (api) => (
          <button
            type="button"
            onClick={() => navigate(`/api-catalog/${api.slug}`)}
            className="flex min-w-0 max-w-full cursor-pointer flex-col gap-ay-2 border-0 bg-transparent p-ay-0 text-left"
          >
            <span className="truncate text-ay-base font-semibold text-ay-t">{api.title}</span>
            <span className="truncate text-ay-sm text-ay-m">{api.description}</span>
          </button>
        ),
      },
      { id: "version", header: "version", width: "md", cell: (api) => <span className="font-mono text-ay-sm text-ay-t2">{versionOf(api)}</span> },
      { id: "status", header: "status", width: "md", cell: (api) => <ApiStatusChip status={api.lifecycle_status} /> },
      { id: "team", header: "team", width: "lg", cell: (api) => <span className="text-ay-t2">{api.team?.name || "-"}</span> },
      { id: "updated", header: "updated", width: "lg", cell: (api) => <span className="text-ay-m">{updatedAgo(api.updated_at)}</span> },
      { id: "actions", header: <span className="sr-only">Actions</span>, width: "xs", cell: (api) => <ManageRowMenu api={api} onDelete={deleteOne} /> },
  ];

  const importButton = (
    <Can gate="api-catalog.import">
      {mobile ? (
        <Button aria-label="Import API" size="sm" onClick={() => setImportOpen(true)}>
          <PixelIcon name="plus" size={ICON} />
        </Button>
      ) : (
        <Button leadingIcon={<PixelIcon name="plus" size={ICON} />} onClick={() => setImportOpen(true)}>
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
      <div role="status" aria-label="Loading APIs" className="flex flex-col gap-ay-8">
        {[0, 1, 2].map((i) => (
          <Skeleton key={i} className="h-ay-52 w-full rounded-ay-12" />
        ))}
      </div>
    );
  } else if (apis.length === 0) {
    body = (
      <EmptyState
        icon={<PixelIcon name={hasFilters ? "search" : "api"} size={ICON_XL} />}
        title={hasFilters ? "No APIs found" : "No APIs yet"}
        description={hasFilters ? "Try adjusting your search or filters" : "Import an OpenAPI specification to get started."}
        action={
          hasFilters ? (
            <Button variant="secondary" onClick={() => onFilters({ search: "", filters: {} })}>
              Clear filters
            </Button>
          ) : undefined
        }
      />
    );
  } else if (mobile) {
    body = (
      <List
        aria-label="APIs"
        rows={apis}
        getRowKey={(api) => api.id}
        rowHeight={52}
        virtualizeAbove={NO_VIRTUALIZATION}
        className="rounded-ay-16 border border-ay-b bg-ay-p"
        renderRow={(api) => (
          <div className="flex min-w-0 items-center gap-ay-10 px-ay-12">
            <Checkbox aria-label={`Select ${api.title}`} checked={selected.has(api.id)} onCheckedChange={() => toggle(api.id)} />
            <button
              type="button"
              onClick={() => navigate(`/api-catalog/${api.slug}`)}
              className="flex min-w-0 flex-1 cursor-pointer flex-col gap-ay-2 border-0 bg-transparent p-ay-0 text-left"
            >
              <span className="truncate text-ay-base font-semibold text-ay-t">{api.title}</span>
              <span className="flex items-center gap-ay-8">
                <ApiStatusChip status={api.lifecycle_status} />
                <span className="font-mono text-ay-xs text-ay-m">{versionOf(api)}</span>
              </span>
            </button>
            <ManageRowMenu api={api} onDelete={deleteOne} />
          </div>
        )}
      />
    );
  } else {
    body = (
      <Table
        aria-label="APIs"
        columns={columns}
        rows={apis}
        getRowKey={(api) => api.id}
        rowHeight={52}
        virtualizeAbove={NO_VIRTUALIZATION}
        className="rounded-ay-16 border border-ay-b bg-ay-p"
      />
    );
  }

  return (
    <div
      className={
        mobile
          ? "relative flex min-h-full flex-col gap-ay-14 px-ay-16 pb-ay-24 pt-ay-24"
          : "relative isolate flex min-h-full flex-col gap-ay-20 px-ay-40 pb-ay-dock-clear pt-ay-32"
      }
    >
      {mobile ? null : <DotGrid className="-z-10" />}
      <header className="flex animate-ay-rise items-end gap-ay-12 motion-reduce:animate-none">
        <div className="flex min-w-0 flex-1 flex-col gap-ay-10">
          <Button
            variant="secondary"
            size="sm"
            className="self-start rounded-ay-pill font-mono"
            leadingIcon={<PixelIcon name="arrowleft" size={ICON_SM} />}
            aria-label="Back to the catalog"
            onClick={() => navigate("/api-catalog")}
          >
            api-catalog
          </Button>
          <div className="flex items-baseline gap-ay-12">
            <MonoTitle size={mobile ? "3xl" : "5xl"} cursor className="leading-none">
              manage_apis
            </MonoTitle>
            {isLoading || error ? null : (
              <span aria-label={`${apis.length} APIs total`} className="font-mono text-ay-base font-medium text-ay-m">
                {`${apis.length} total`}
              </span>
            )}
          </div>
        </div>
        {importButton}
      </header>
      <FilterBar
        filters={filters}
        value={filterValue}
        onChange={onFilters}
        searchLabel="Search APIs"
        searchPlaceholder={mobile ? "Search APIs..." : "search apis…"}
      />
      {chosen.length > 0 ? (
        <div role="toolbar" aria-label="Selection" className="flex flex-wrap items-center gap-ay-8 rounded-ay-12 border border-ay-b bg-ay-r px-ay-12 py-ay-8">
          <span className="text-ay-md font-medium text-ay-t">{`${chosen.length} selected`}</span>
          <Button variant="ghost" size="sm" leadingIcon={<PixelIcon name="close" size={ICON_SM} />} onClick={clearSelection}>
            Clear
          </Button>
          <Can gate="api-catalog.bulk-status">
            <Select
              size="sm"
              aria-label="Change status"
              placeholder="Change status"
              value=""
              disabled={manage.changingStatus}
              onValueChange={(value) => void changeStatus(value)}
              options={BULK_STATUS_OPTIONS}
              wrapperClassName="w-auto"
            />
          </Can>
          <Can gate="api-catalog.bulk-delete">
            <Button
              variant="danger"
              size="sm"
              leadingIcon={<PixelIcon name="trash" size={ICON_SM} />}
              disabled={manage.deleting}
              onClick={() => void deleteSelected()}
            >
              Delete
            </Button>
          </Can>
        </div>
      ) : null}
      {body}
      <ImportWizard open={importOpen} onOpenChange={setImportOpen} onImported={onImported} />
    </div>
  );
}
