import { useQuery } from "@tanstack/react-query";

import { queryKeys } from "@/lib/query-keys";
import { hookCredentialsService } from "@/services/hook-credentials.service";

export interface UseHookCredentialsOptions {
  /** Defaults to true; the connect status hook turns it on only while its dialog is open. */
  enabled?: boolean;
  /** Poll interval in ms; defaults to no polling. */
  refetchInterval?: number | false;
}

/** Paired devices (hook credentials) of the caller across organizations: no team in the key. */
export function useHookCredentials({ enabled = true, refetchInterval = false }: UseHookCredentialsOptions = {}) {
  return useQuery({
    queryKey: queryKeys.devices.list(),
    queryFn: () => hookCredentialsService.list(),
    enabled,
    refetchInterval,
    refetchIntervalInBackground: false,
  });
}
