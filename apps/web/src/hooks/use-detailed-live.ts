import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { markLiveFetchAuthoritative } from "@/hooks/use-live";
import { resetLiveRunEvents } from "@/hooks/use-live-run-events";
import { queryKeys } from "@/lib/query-keys";
import { settingsService, type UserSettings } from "@/services/settings.service";

export interface DetailedLiveState {
  /** The saved value; true while the server has not said otherwise (ALY-257 D-04 default). */
  value: boolean;
  isLoading: boolean;
  /** Set only when the load failed and nothing is cached. */
  loadError: unknown;
  isSaving: boolean;
  saveError: unknown;
  /** PATCHes `{detailedLive: next}` only. Never rejects: a failure is in `saveError`. Ignored while saving. */
  setDetailedLive: (next: boolean) => Promise<void>;
  refetch: () => void;
}

/**
 * "Detailed Live" (ALY-259 AC-13, AC-26, D-48): per user, no team in the key. No optimistic update: the switch
 * shows the saved value, taken from the PATCH response (or a refetch when it carries none). On success the Live
 * events pages, tails and PROGRESS phrases are reset and the snapshot is refetched, so no text of the previous
 * setting stays on screen.
 */
export function useDetailedLive(): DetailedLiveState {
  const queryClient = useQueryClient();
  const key = queryKeys.userSettings.detail();
  const query = useQuery({ queryKey: key, queryFn: () => settingsService.get() });
  const mutation = useMutation({
    mutationFn: (next: boolean) => settingsService.update({ detailedLive: next }),
    onSuccess: async (saved) => {
      resetLiveRunEvents(queryClient);
      // The first snapshot after a save replaces the cached run: a newer cached lastEventAt must not win (ALY-260 BR-01).
      markLiveFetchAuthoritative(queryClient);
      void queryClient.invalidateQueries({ queryKey: queryKeys.live.snapshot() });
      // A GET in flight must not overwrite the saved value with its older answer.
      await queryClient.cancelQueries({ queryKey: key });
      if (typeof saved.detailedLive === "boolean") {
        const detailedLive = saved.detailedLive;
        queryClient.setQueryData<UserSettings>(key, (current) => ({ ...current, detailedLive }));
      } else {
        await queryClient.invalidateQueries({ queryKey: key });
      }
    },
  });

  return {
    value: query.data?.detailedLive ?? true,
    isLoading: query.isLoading,
    // A failed background refetch keeps the cached value and the switch; only a first load failure is an error.
    loadError: query.isError && query.data === undefined ? query.error : null,
    isSaving: mutation.isPending,
    saveError: mutation.error,
    setDetailedLive: async (next) => {
      if (mutation.isPending) return;
      await mutation.mutateAsync(next).catch(() => undefined);
    },
    refetch: () => void query.refetch(),
  };
}
