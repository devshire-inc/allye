import type { TApiCatalogListItem } from "@/types/api-catalog.types";

import { makeApi } from "./harness";

/** Three APIs of the matrix teams: two owned by the user's team, one by another team. */
export function makeManageApis(): TApiCatalogListItem[] {
  return [
    makeApi({ id: "a1", slug: "petstore", title: "Petstore", lifecycle_status: "published" }),
    makeApi({ id: "a2", slug: "billing", title: "Billing", description: "Invoices", lifecycle_status: "draft", current_version: { version: "2.1.0", openapi_version: "v3_0" } }),
    makeApi({ id: "a3", slug: "orders", title: "Orders", team: { id: "team-other", name: "Other team" }, lifecycle_status: "deprecated" }),
  ];
}
