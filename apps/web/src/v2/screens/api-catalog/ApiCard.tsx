import { formatDistanceToNow } from "date-fns";
import { Link, useNavigate } from "react-router-dom";

import { PixelIcon } from "@v2/assets";
import { RowMenu, toast } from "@v2/ui";

import type { TApiCatalogListItem } from "@/types/api-catalog.types";

import { ICON_LG, ICON_XS } from "./icon-sizes";
import { ApiStatusChip } from "./viewer/ApiStatusChip";

const MAX_TAGS = 3;

const formatVersion = (version: string) => (version.startsWith("v") ? version : `v${version}`);

function copy(text: string, done: string) {
  void navigator.clipboard?.writeText(text);
  toast.success(done);
}

function updatedAgo(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? "" : formatDistanceToNow(date, { addSuffix: true });
}

/**
 * API card (v1 `ApiCard`; prototype ApiCatalog / M-ApiCatalog card): icon tile, title, version and OpenAPI
 * version, status, description (plain text), tags, team, updated, "view docs". The row menu (right click or
 * the ⋯ button) offers View docs, Copy title and Copy link.
 */
export function ApiCard({ api }: { api: TApiCatalogListItem }) {
  const navigate = useNavigate();
  const to = `/api-catalog/${api.slug}`;
  const tags = api.tags ?? [];
  const extra = tags.length - MAX_TAGS;
  const openapi = api.current_version?.openapi_version.replace(/^v/, "").replace("_", ".");
  const updated = updatedAgo(api.updated_at);
  return (
    <RowMenu
      label={`Actions for ${api.title}`}
      className="w-full min-w-0 items-start gap-ay-4"
      items={[
        { id: "view", label: "View docs", icon: <PixelIcon name="eye" size={ICON_XS} />, onSelect: () => navigate(to) },
        { type: "separator" },
        { id: "copy-title", label: "Copy title", icon: <PixelIcon name="copy" size={ICON_XS} />, onSelect: () => copy(api.title, "Title copied!") },
        { id: "copy-link", label: "Copy link", icon: <PixelIcon name="link" size={ICON_XS} />, onSelect: () => copy(`${window.location.origin}/hq${to}`, "Link copied!") },
      ]}
    >
      <Link
        to={to}
        className="group flex min-w-0 flex-col gap-ay-12 rounded-ay-16 border border-ay-b bg-ay-p p-ay-16 text-left text-ay-t transition-transform duration-ay-pop ease-ay hover:-translate-y-ay-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ay-a motion-reduce:transition-none motion-reduce:hover:translate-y-ay-0"
      >
        <span className="flex items-start gap-ay-12">
          <span className="flex h-ay-40 w-ay-40 shrink-0 items-center justify-center rounded-ay-12 bg-ay-as text-ay-a">
            <PixelIcon name="api" size={ICON_LG} />
          </span>
          <span className="flex min-w-0 flex-1 flex-col gap-ay-4">
            <span className="truncate text-ay-lg font-bold text-ay-t">{api.title}</span>
            {api.current_version ? (
              <span className="font-mono text-ay-xs text-ay-m">
                {formatVersion(api.current_version.version)} · OpenAPI {openapi}
              </span>
            ) : null}
          </span>
          <span className="shrink-0">
            <ApiStatusChip status={api.lifecycle_status} />
          </span>
        </span>
        <span className="line-clamp-2 text-ay-md text-ay-t2">{api.description || "No description available."}</span>
        {tags.length > 0 ? (
          <span className="flex flex-wrap gap-ay-6">
            {tags.slice(0, MAX_TAGS).map((tag) => (
              <span key={tag} className="rounded-ay-8 border border-ay-b bg-ay-r px-ay-8 font-mono text-ay-xs text-ay-t2">
                {tag}
              </span>
            ))}
            {extra > 0 ? <span className="rounded-ay-8 border border-ay-b px-ay-8 font-mono text-ay-xs text-ay-m">{`+${extra}`}</span> : null}
          </span>
        ) : null}
        <span className="flex min-w-0 flex-wrap items-center gap-x-ay-12 gap-y-ay-4 border-t border-ay-b pt-ay-10 text-ay-sm text-ay-m">
          {api.team ? <span>{api.team.name}</span> : null}
          {updated ? <span>{`· updated ${updated}`}</span> : null}
          <span className="flex-1" />
          <span className="shrink-0 font-mono text-ay-a">view docs →</span>
        </span>
      </Link>
    </RowMenu>
  );
}
