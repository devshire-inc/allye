import { useNavigate } from "react-router-dom";

import { useCan } from "@v2/access";
import { PixelIcon } from "@v2/assets";
import { RowMenu, type RowMenuEntry } from "@v2/ui";

import type { TApiCatalogListItem } from "@/types/api-catalog.types";

import { ICON_XS } from "./icon-sizes";

interface ManageRowMenuProps {
  api: TApiCatalogListItem;
  onDelete: (api: TApiCatalogListItem) => void;
}

/**
 * Row actions of the manage list (v1 dropdown): View docs always; Edit and Delete only when `api-catalog.edit` /
 * `api-catalog.delete` allow it for the API's owner team (`api.team_id ?? api.team?.id`, fail closed when
 * unknown). v1's Download JSON / YAML items did nothing there and are dropped (the view screen downloads).
 */
export function ManageRowMenu({ api, onDelete }: ManageRowMenuProps) {
  const navigate = useNavigate();
  const ownerTeamId = (api as { team_id?: string }).team_id ?? api.team?.id;
  const canEdit = useCan("api-catalog.edit", { ownerTeamId });
  const canDelete = useCan("api-catalog.delete", { ownerTeamId });

  const items: RowMenuEntry[] = [
    { id: "view", label: "View Docs", icon: <PixelIcon name="eye" size={ICON_XS} />, onSelect: () => navigate(`/api-catalog/${api.slug}`) },
  ];
  if (canEdit) {
    items.push({ id: "edit", label: "Edit", icon: <PixelIcon name="edit" size={ICON_XS} />, onSelect: () => navigate(`/api-catalog/${api.slug}/edit`) });
  }
  if (canDelete) {
    items.push(
      { type: "separator" },
      { id: "delete", label: "Delete", danger: true, icon: <PixelIcon name="trash" size={ICON_XS} />, onSelect: () => onDelete(api) },
    );
  }
  return <RowMenu label={`Actions for ${api.title}`} items={items} />;
}
