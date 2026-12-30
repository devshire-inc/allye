import { useMutation, useQueryClient } from "@tanstack/react-query";
import { runWithSudoRetry } from "@v2/ui";

import { useSudo } from "@/contexts/sudo.context";
import { useRevokePat, usePats } from "@/hooks/use-pats";
import { queryKeys } from "@/lib/query-keys";
import { patService } from "@/services/pat.service";
import type { TCreatePatRequest, TCreatePatResponse } from "@/types/pat.types";

export type TokensState = ReturnType<typeof useTokens>;

/** The token list and revoke (S3, S9). Revoke goes through the sudo retry (SE9). */
export function useTokens() {
  const query = usePats();
  const revoke = useRevokePat();
  const { requestSudo } = useSudo();
  return {
    pats: query.data ?? [],
    isLoading: query.isLoading,
    error: query.error,
    refetch: () => void query.refetch(),
    revoke: (id: string): Promise<void> => runWithSudoRetry(() => revoke.mutateAsync(id), requestSudo),
  };
}

/**
 * Creates a token (S5, S6). The one-time value is returned to the caller (the reveal area keeps it in
 * its own state) and is not kept elsewhere: the mutation has `gcTime: 0` and is reset as soon as the
 * promise settles, so the response does not linger in the mutation cache (AC-10, BR-06). The list query
 * is invalidated and only ever holds the prefix.
 */
export function useCreateToken() {
  const queryClient = useQueryClient();
  const { requestSudo } = useSudo();
  const mutation = useMutation({
    mutationFn: (input: TCreatePatRequest) => patService.create(input),
    gcTime: 0,
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.pats.all });
    },
  });
  const { mutateAsync, reset } = mutation;
  const create = async (input: TCreatePatRequest): Promise<TCreatePatResponse> => {
    try {
      return await runWithSudoRetry(() => mutateAsync(input), requestSudo);
    } finally {
      reset();
    }
  };
  return { create, pending: mutation.isPending };
}
