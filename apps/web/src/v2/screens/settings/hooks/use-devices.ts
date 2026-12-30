import { useMutation, useQueryClient } from "@tanstack/react-query";

import { useHookCredentials } from "@/hooks/use-hook-credentials";
import { queryKeys } from "@/lib/query-keys";
import { hookCredentialsService, type HookDevice } from "@/services/hook-credentials.service";

/** Paired devices (hook credentials) of the caller across organizations (D-06, D-55): no team in the key. */
export function useDevices() {
  const queryClient = useQueryClient();
  const query = useHookCredentials();
  const revoke = useMutation({
    mutationFn: (id: string) => hookCredentialsService.revoke(id),
    onSuccess: async (_data, id) => {
      // Stop a refetch in flight first, so its stale answer cannot bring the card back.
      await queryClient.cancelQueries({ queryKey: queryKeys.devices.list() });
      queryClient.setQueryData<HookDevice[]>(queryKeys.devices.list(), (current) =>
        current?.filter((device) => device.id !== id),
      );
      void queryClient.invalidateQueries({ queryKey: queryKeys.devices.list() });
    },
  });
  return {
    devices: query.data ?? [],
    isLoading: query.isLoading,
    error: query.error,
    refetch: () => void query.refetch(),
    revoke: revoke.mutateAsync,
  };
}
