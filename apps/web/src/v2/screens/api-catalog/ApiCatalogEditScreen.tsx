import { useEffect, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";

import { Can } from "@v2/access";
import { PixelIcon } from "@v2/assets";
import { Button, DotGrid, EmptyState, ErrorState, Field, Input, MonoTitle, notifyError, Pill, Select, Skeleton, Textarea, toast } from "@v2/ui";

import { useIsMobile } from "@/hooks/use-mobile";
import type { ApiLifecycleStatus } from "@/types/api-catalog.types";

import { parseTags, useApiCatalogEdit } from "./hooks/use-api-catalog-edit";
import { ICON, ICON_SM } from "./icon-sizes";
import { ApiStatusChip } from "./viewer/ApiStatusChip";
import { EndpointsList } from "./viewer/EndpointsList";
import { endpointsOf } from "./viewer/spec-utils";
import { API_STATUS } from "./viewer/tones";

const STATUS_OPTIONS = Object.entries(API_STATUS).map(([value, { label }]) => ({ value, label }));
const BANNER = "flex items-center gap-ay-8 rounded-ay-12 border px-ay-14 py-ay-10 text-ay-md";

/**
 * API Catalog edit (ALY-76.5, v1 `pages/ApiCatalogEdit.tsx`): Title, Description, Status and Tags (comma-separated)
 * of one API, a version select that drives the endpoints list, and Save (gated by `api-catalog.edit` with the
 * API's owner team, fail closed when unknown). v1 had no client-side validation, so none is added: the server's
 * message is shown on failure.
 */
export default function ApiCatalogEditScreen() {
  const { slug } = useParams<{ slug: string }>();
  const mobile = useIsMobile();
  const navigate = useNavigate();
  const edit = useApiCatalogEdit(slug);
  const { api } = edit;

  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [status, setStatus] = useState<ApiLifecycleStatus>("draft");
  const [tags, setTags] = useState("");

  // v1: the form follows the API whenever it loads or refreshes.
  useEffect(() => {
    if (!api) return;
    setTitle(api.title || "");
    setDescription(api.description || "");
    setStatus(api.lifecycle_status || "draft");
    setTags(api.tags?.join(", ") || "");
  }, [api]);

  // A failed background refetch (every save invalidates) keeps the form and says why, once per failure.
  const refreshError = api ? edit.error : null;
  useEffect(() => {
    if (refreshError) notifyError(refreshError, { operation: "api-catalog.edit", entityKey: slug });
  }, [refreshError, slug]);

  const toCatalog = () => navigate("/api-catalog");

  if (edit.loading) {
    return (
      <div role="status" aria-label="Loading API" className="flex flex-col gap-ay-16 p-ay-24">
        <Skeleton className="h-ay-40 w-full rounded-ay-12" />
        <Skeleton className="h-ay-52 w-full rounded-ay-12" />
        <Skeleton className="h-ay-52 w-full rounded-ay-12" />
      </div>
    );
  }

  const back = (label: string) => (
    <Button variant="secondary" leadingIcon={<PixelIcon name="arrowleft" size={ICON_SM} />} onClick={toCatalog}>
      {label}
    </Button>
  );

  if (edit.error && !api) {
    return (
      <div className="flex flex-col items-start gap-ay-12 p-ay-24">
        <ErrorState error={edit.error} context={{ operation: "api-catalog.edit", entityKey: slug }} onRetry={edit.refetch} className="w-full" />
        {back("Back to Catalog")}
      </div>
    );
  }

  if (!api) {
    return (
      <div className="p-ay-24">
        <EmptyState title="API not found" description="The API you're looking for doesn't exist." action={back("Back to Catalog")} />
      </div>
    );
  }

  const ownerTeamId = api.team_id ?? api.team?.id;
  const endpoints = endpointsOf(edit.spec);
  const versionOptions = edit.versions.map((v) => ({ value: v.id, label: `v${v.version}` }));

  const save = async () => {
    try {
      await edit.save({ title, description, lifecycle_status: status, tags: parseTags(tags) });
      toast.success("API updated successfully");
    } catch (failure) {
      notifyError(failure, { operation: "api-catalog.update", entityKey: api.slug });
    }
  };

  return (
    <div className="relative isolate flex min-h-full flex-col">
      <header className="relative flex flex-wrap items-center gap-ay-12 border-b border-ay-b bg-ay-as px-ay-20 py-ay-12">
        <DotGrid className="-z-10" />
        <Button variant="secondary" size="sm" leadingIcon={<PixelIcon name="arrowleft" size={ICON_SM} />} onClick={toCatalog}>
          Back
        </Button>
        <div className="flex min-w-0 flex-1 flex-col gap-ay-2">
          <div className="flex flex-wrap items-center gap-ay-8">
            <MonoTitle size="2xl" cursor className="truncate">
              {api.title}
            </MonoTitle>
            <ApiStatusChip status={status} />
            {edit.versionLabel ? (
              <Pill size="sm">
                {`v${edit.versionLabel}`}
              </Pill>
            ) : null}
          </div>
          <span className="text-ay-sm text-ay-m">Editing API specification</span>
        </div>
        {edit.versions.length > 0 ? (
          <Select
            aria-label="Version"
            size="sm"
            value={edit.versionId ?? ""}
            onValueChange={edit.setVersion}
            options={versionOptions}
            wrapperClassName="w-auto"
          />
        ) : null}
        <Button variant="secondary" size="sm" leadingIcon={<PixelIcon name="eye" size={ICON_SM} />} onClick={() => navigate(`/api-catalog/${slug}`)}>
          View Docs
        </Button>
      </header>

      <div className={mobile ? "flex flex-col gap-ay-24 px-ay-16 pb-ay-24 pt-ay-16" : "mx-auto flex w-full max-w-4xl flex-col gap-ay-24 px-ay-40 pb-ay-dock-clear pt-ay-32"}>
        {status === "deprecated" ? (
          <div role="status" className={`${BANNER} border-ay-warn bg-ay-ws text-ay-warn`}>
            <PixelIcon name="warning" size={ICON_SM} />
            This API is marked as deprecated. Users will see a warning when viewing the documentation.
          </div>
        ) : null}
        {status === "retired" ? (
          <div role="status" className={`${BANNER} border-ay-red bg-ay-rs text-ay-red`}>
            <PixelIcon name="close" size={ICON_SM} />
            This API is retired and no longer available for use.
          </div>
        ) : null}

        <section aria-label="API Details" className="flex flex-col gap-ay-16">
          <h2 className="m-ay-0 font-mono text-ay-xl font-bold text-ay-t">
            <span className="text-ay-b2">## </span>api_details
          </h2>
          <Field label="Title">
            <Input value={title} onChange={(e) => setTitle(e.target.value)} />
          </Field>
          <Field label="Description">
            <Textarea rows={3} value={description} onChange={(e) => setDescription(e.target.value)} />
          </Field>
          <div className={mobile ? "grid grid-cols-1 gap-ay-16" : "grid grid-cols-2 gap-ay-16"}>
            <Field label="Status">
              <Select value={status} onValueChange={(v) => setStatus(v as ApiLifecycleStatus)} options={STATUS_OPTIONS} />
            </Field>
            <Field label="Tags (comma-separated)">
              <Input value={tags} onChange={(e) => setTags(e.target.value)} placeholder="auth, users, payments" />
            </Field>
          </div>
        </section>

        <section aria-label="Endpoints" className="flex flex-col gap-ay-12">
          <h2 className="m-ay-0 font-mono text-ay-xl font-bold text-ay-t">
            <span className="text-ay-b2">## </span>
            {`endpoints (${endpoints.length})`}
          </h2>
          <EndpointsList endpoints={endpoints} groupByTag />
        </section>

        <div className="flex justify-end gap-ay-8 border-t border-ay-b pt-ay-16">
          <Button variant="secondary" onClick={() => navigate(`/api-catalog/${slug}`)}>
            Cancel
          </Button>
          <Can gate="api-catalog.edit" context={{ ownerTeamId }}>
            <Button loading={edit.saving} leadingIcon={<PixelIcon name="save" size={ICON} />} onClick={() => void save()}>
              {edit.saving ? "Saving..." : "Save Changes"}
            </Button>
          </Can>
        </div>
      </div>
    </div>
  );
}
