import { useState } from "react";

import { useApiCatalogBySlug, useApiEnvironments, useApiVersions, useOpenApiSpec } from "@/hooks/use-api-catalog";

/**
 * One API by slug with its versions, environments and the OpenAPI document of the viewed version.
 * `version` is the explicit pick, else the `?version=` param, else the current version.
 */
export function useApiCatalogView(slug: string | undefined, versionParam: string | null) {
  const apiQuery = useApiCatalogBySlug(slug);
  const api = apiQuery.data;
  const versionsQuery = useApiVersions(api?.id);
  const environmentsQuery = useApiEnvironments(api?.id);
  const versions = versionsQuery.data ?? [];

  const [picked, setPicked] = useState<string | null>(null);
  const version = picked ?? versionParam ?? api?.current_version?.version ?? null;
  const versionId = versions.find((v) => v.version === version)?.id;
  const specQuery = useOpenApiSpec(api?.id, versionId);

  return {
    api,
    apiQuery,
    versions,
    versionsQuery,
    environments: environmentsQuery.data ?? [],
    environmentsQuery,
    spec: specQuery.data,
    specQuery,
    version,
    setVersion: setPicked,
    loading: apiQuery.isLoading || versionsQuery.isLoading || specQuery.isLoading,
    error: apiQuery.error ?? specQuery.error ?? null,
    refetch: () => {
      void apiQuery.refetch();
      if (specQuery.error) void specQuery.refetch();
    },
  };
}
