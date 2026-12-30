import { useMutation, useQueryClient } from "@tanstack/react-query";

import { runWithSudoRetry } from "@v2/ui";

import { useSudo } from "@/contexts/sudo.context";
import { queryKeys } from "@/lib/query-keys";
import { apiCatalogService } from "@/services/api-catalog.service";
import type { ApiLifecycleStatus } from "@/types/api-catalog.types";

import { useApiCatalogList, useCatalogTeams, type ApiCatalogListFilters } from "./use-api-catalog-list";

/** What a batch did: the ids that went through, the ids that failed and the first failure (for its message). */
export interface BulkOutcome {
  succeeded: string[];
  failed: string[];
  error: unknown;
}

/**
 * One call per id, each through `runWithSudoRetry`. The shared service's `bulkDelete` / `bulkUpdateStatus` swallow
 * per-item failures and only return counts, so v2 calls the same per-item requests itself (unchanged requests,
 * BR-02) and keeps the failed ids and the first failure. A refused re-verification is asked once per batch.
 */
async function runEach(
  ids: readonly string[],
  run: (id: string) => Promise<unknown>,
  requestSudo: () => Promise<boolean>,
): Promise<BulkOutcome> {
  let refused = false;
  const ask = async () => {
    if (refused) return false;
    let granted = false;
    try {
      granted = await requestSudo();
    } catch {
      granted = false;
    }
    if (!granted) refused = true;
    return granted;
  };
  const outcome: BulkOutcome = { succeeded: [], failed: [], error: undefined };
  for (const id of ids) {
    try {
      await runWithSudoRetry(() => run(id), ask);
      outcome.succeeded.push(id);
    } catch (error) {
      outcome.failed.push(id);
      outcome.error ??= error;
    }
  }
  return outcome;
}

/**
 * Manage screen data (ALY-76.5, v1 `pages/ApiCatalogManage.tsx`): the shared list and teams, plus v2-owned
 * mutations (delete, bulk delete, bulk status) that report the real outcome.
 */
export function useApiCatalogManage(filters: ApiCatalogListFilters) {
  const queryClient = useQueryClient();
  const { requestSudo } = useSudo();
  const list = useApiCatalogList(filters);
  const teams = useCatalogTeams();
  const settled = () => queryClient.invalidateQueries({ queryKey: queryKeys.apiCatalog.all });

  const remove = useMutation({
    mutationFn: (id: string) => runWithSudoRetry(() => apiCatalogService.delete(id), requestSudo),
    onSettled: settled,
  });
  const removeMany = useMutation({
    mutationFn: (ids: readonly string[]) => runEach(ids, (id) => apiCatalogService.delete(id), requestSudo),
    onSettled: settled,
  });
  const setStatus = useMutation({
    mutationFn: ({ ids, status }: { ids: readonly string[]; status: ApiLifecycleStatus }) =>
      runEach(ids, (id) => apiCatalogService.update(id, { lifecycle_status: status }), requestSudo),
    onSettled: settled,
  });

  return {
    ...list,
    teams: teams.data ?? [],
    deleteOne: remove.mutateAsync,
    deleteMany: removeMany.mutateAsync,
    changeStatus: setStatus.mutateAsync,
    deleting: remove.isPending || removeMany.isPending,
    changingStatus: setStatus.isPending,
  };
}
