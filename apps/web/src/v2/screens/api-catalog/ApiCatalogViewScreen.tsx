import { useSearchParams, useNavigate, useParams } from "react-router-dom";

import { Can } from "@v2/access";
import { PixelIcon } from "@v2/assets";
import { Button, DotGrid, EmptyState, ErrorState, MonoTitle, Select, Skeleton } from "@v2/ui";

import { useIsMobile } from "@/hooks/use-mobile";

import { useApiCatalogView } from "./hooks/use-api-catalog-view";
import { ICON_SM } from "./icon-sizes";
import { ApiStatusChip } from "./viewer/ApiStatusChip";
import { DownloadMenu } from "./viewer/DownloadMenu";
import { SpecViewer } from "./viewer/SpecViewer";
import { endpointsOf } from "./viewer/spec-utils";


const BANNER = "flex items-center gap-ay-8 border-b px-ay-20 py-ay-10 text-ay-md";

/**
 * API Catalog entry by slug (ALY-76.4, v1 `pages/ApiCatalogView.tsx`): header with status, team, endpoints,
 * version select, Edit (gated by `api-catalog.edit` with the API's owner team, fail closed when unknown) and
 * Download; environments; the OpenAPI specification and its endpoints. Descriptions render as strict markdown.
 */
export default function ApiCatalogViewScreen() {
  const { slug } = useParams<{ slug: string }>();
  const mobile = useIsMobile();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const view = useApiCatalogView(slug, params.get("version"));
  const { api, versions, environments, spec, version } = view;

  const toCatalog = () => navigate("/api-catalog");

  if (view.loading) {
    return (
      <div role="status" aria-label="Loading API documentation..." className="flex flex-col gap-ay-16 p-ay-24">
        <Skeleton className="h-ay-40 w-full rounded-ay-12" />
        <Skeleton className="h-ay-52 w-full rounded-ay-12" />
        <Skeleton className="h-ay-52 w-full rounded-ay-12" />
        <span className="sr-only">Loading API documentation...</span>
      </div>
    );
  }

  if (view.error) {
    return (
      <div className="flex flex-col items-start gap-ay-12 p-ay-24">
        <ErrorState error={view.error} context={{ operation: "api-catalog.view", entityKey: slug }} onRetry={view.refetch} className="w-full" />
        <Button variant="secondary" leadingIcon={<PixelIcon name="arrowleft" size={ICON_SM} />} onClick={toCatalog}>
          Back to Catalog
        </Button>
      </div>
    );
  }

  if (!api) {
    return (
      <div className="p-ay-24">
        <EmptyState
          title="API not found"
          description="The API you're looking for doesn't exist."
          action={
            <Button variant="secondary" leadingIcon={<PixelIcon name="arrowleft" size={ICON_SM} />} onClick={toCatalog}>
              Back to Catalog
            </Button>
          }
        />
      </div>
    );
  }

  const endpointsCount = api.endpointsCount ?? endpointsOf(spec).length;
  const ownerTeamId = api.team_id ?? api.team?.id;
  const versionOptions = versions.map((v) => ({ value: v.version, label: `v${v.version}${v.is_current ? " (current)" : ""}` }));
  const showVersions = versions.length > 1;
  const download = <DownloadMenu spec={spec} filename={`${api.slug}-${version ?? "spec"}`} mobile={mobile} />;
  const edit = (
    <Can gate="api-catalog.edit" context={{ ownerTeamId }}>
      <Button variant="secondary" size="sm" leadingIcon={<PixelIcon name="edit" size={ICON_SM} />} onClick={() => navigate(`/api-catalog/${api.slug}/edit`)}>
        Edit
      </Button>
    </Can>
  );
  const back = (
    <Button variant="secondary" size="sm" leadingIcon={<PixelIcon name="arrowleft" size={ICON_SM} />} onClick={toCatalog}>
      Back
    </Button>
  );

  return (
    <div className="relative isolate flex min-h-full flex-col">
      <header className="relative flex flex-wrap items-center gap-ay-12 border-b border-ay-b bg-ay-as px-ay-20 py-ay-12">
        <DotGrid className="-z-10" />
        {back}
        <div className="flex min-w-0 flex-1 flex-col gap-ay-2">
          <div className="flex flex-wrap items-center gap-ay-8">
            <MonoTitle size="2xl" cursor className="truncate">
              {api.title}
            </MonoTitle>
            <ApiStatusChip status={api.lifecycle_status} />
          </div>
          <span className="text-ay-sm text-ay-m">{`${api.team?.name ? `${api.team.name} · ` : ""}${endpointsCount} endpoints`}</span>
        </div>
        {showVersions && version ? (
          <Select
            aria-label="Version"
            size="sm"
            value={version}
            onValueChange={view.setVersion}
            options={versionOptions}
            wrapperClassName="w-auto"
          />
        ) : null}
        {mobile ? null : edit}
        {download}
        {mobile ? edit : null}
      </header>

      {api.lifecycle_status === "deprecated" ? (
        <div role="status" className={`${BANNER} border-ay-warn bg-ay-ws text-ay-warn`}>
          <PixelIcon name="warning" size={ICON_SM} />
          This API is deprecated. Consider migrating to a newer version.
        </div>
      ) : null}
      {api.lifecycle_status === "retired" ? (
        <div role="status" className={`${BANNER} border-ay-red bg-ay-rs text-ay-red`}>
          <PixelIcon name="close" size={ICON_SM} />
          This API has been retired and is no longer available for use.
        </div>
      ) : null}

      <div className={mobile ? "flex flex-col gap-ay-24 px-ay-16 pb-ay-24 pt-ay-16" : "flex flex-col gap-ay-24 px-ay-40 pb-ay-dock-clear pt-ay-32"}>
        <section aria-label="Environments" className="flex flex-col gap-ay-8">
          <h3 className="m-ay-0 font-mono text-ay-xl font-bold text-ay-t">
            <span className="text-ay-b2">## </span>environments
          </h3>
          {environments.length === 0 ? (
            <p className="m-ay-0 text-ay-md text-ay-m">No environments configured.</p>
          ) : (
            <ul className="m-ay-0 flex list-none flex-col gap-ay-6 p-ay-0">
              {environments.map((env) => (
                <li key={env.id} className="flex flex-wrap items-center gap-ay-12 rounded-ay-12 border border-ay-b bg-ay-p px-ay-12 py-ay-10">
                  <span className="text-ay-md font-semibold text-ay-t">{env.name}</span>
                  <span className="min-w-0 break-all font-mono text-ay-sm text-ay-t2">{env.base_url}</span>
                </li>
              ))}
            </ul>
          )}
        </section>
        <SpecViewer spec={spec} version={version} />
      </div>
    </div>
  );
}
