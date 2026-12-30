import { useQuery } from "@tanstack/react-query";

import { getInviteCodes } from "@/lib/api/access";
import { queryKeys } from "@/lib/query-keys";

/** The signed-in user's invite codes (ALY-248, AC-10). Codes never go to logs or storage. */
export function useInviteCodes() {
  const query = useQuery({ queryKey: queryKeys.access.inviteCodes(), queryFn: getInviteCodes });
  return {
    codes: query.data?.codes ?? [],
    isLoading: query.isLoading,
    error: query.error,
    refetch: () => void query.refetch(),
  };
}
