import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";

import { runWithSudoRetry } from "@v2/ui";

import { useSudo } from "@/contexts/sudo.context";
import { useApiCatalogBySlug, useApiVersions, useOpenApiSpec } from "@/hooks/use-api-catalog";
import { queryKeys } from "@/lib/query-keys";
import { apiCatalogService } from "@/services/api-catalog.service";
import type { TApiCatalogUpdate } from "@/types/api-catalog.types";

/** v1 saved `tags` as the comma-separated field split, trimmed, empties dropped. */
export function parseTags(value: string): string[] {
  return value
    .split(",")
    .map((tag) => tag.trim())
    .filter(Boolean);
}

/**
 * Edit screen data (ALY-76.5, v1 `pages/ApiCatalogEdit.tsx`): the API by slug, its versions and the spec of the
 * chosen version (the current one by default), and a v2-owned update through `runWithSudoRetry`.
 */
export function useApiCatalogEdit(slug: string | undefined) {
  const queryClient = useQueryClient();
  const { requestSudo } = useSudo();
  const apiQuery = useApiCatalogBySlug(slug);
  const api = apiQuery.data;
  const versionsQuery = useApiVersions(api?.id);
  const versions = versionsQuery.data ?? [];

  const [picked, setPicked] = useState<string | undefined>();
  const versionId = picked ?? api?.current_version_id ?? versions.find((v) => v.is_current)?.id;
  const specQuery = useOpenApiSpec(api?.id, versionId);
  const selected = versions.find((v) => v.id === versionId);

  const update = useMutation({
    mutationFn: (data: TApiCatalogUpdate) => {
      if (!api) throw new Error("API not loaded");
      return runWithSudoRetry(() => apiCatalogService.update(api.id, data), requestSudo);
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: queryKeys.apiCatalog.all }),
  });

  return {
    api,
    versions,
    versionId,
    versionLabel: selected?.version ?? api?.current_version?.version,
    setVersion: setPicked,
    spec: specQuery.data,
    loading: apiQuery.isLoading,
    error: apiQuery.error ?? null,
    refetch: () => void apiQuery.refetch(),
    save: update.mutateAsync,
    saving: update.isPending,
  };
}
