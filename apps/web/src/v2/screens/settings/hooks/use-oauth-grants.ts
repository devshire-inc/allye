import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useState } from "react";

import { runWithSudoRetry, toUserError, type UserError } from "@v2/ui";

import { useSudo } from "@/contexts/sudo.context";
import { queryKeys } from "@/lib/query-keys";
import { OAuthGrantsError, oauthService, type OAuthGrant } from "@/services/oauth.service";

const PAGE_SIZE = 50;

/** The grants service throws plain Errors whose message is meant for the user (S20, SE12). */
function grantsError(cause: unknown, operation: string): UserError | null {
  if (cause instanceof OAuthGrantsError) return { title: cause.message, isUnexpected: false };
  return toUserError(cause, { operation });
}

/**
 * Connected MCP applications (S20, SE9, SE12): first page, load more by cursor and revoke through the sudo
 * retry. Every load carries a request version, so a response that arrives after a newer load or an unmount is
 * dropped. Local state only (no query cache), as v1.
 */
export function useOAuthGrants() {
  const { requestSudo } = useSudo();
  const queryClient = useQueryClient();
  const [grants, setGrants] = useState<OAuthGrant[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadError, setLoadError] = useState<UserError | null>(null);
  const [moreError, setMoreError] = useState<UserError | null>(null);
  const [revokeError, setRevokeError] = useState<{ id: string; error: UserError } | null>(null);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const version = useRef(0);

  const loadInitial = useCallback(async () => {
    const mine = ++version.current;
    setLoading(true);
    setLoadError(null);
    setMoreError(null);
    setLoadingMore(false);
    try {
      const page = await oauthService.listGrants({ limit: PAGE_SIZE });
      if (mine !== version.current) return;
      setGrants(page.items);
      setNextCursor(page.nextCursor);
    } catch (cause) {
      if (mine !== version.current) return;
      setLoadError(grantsError(cause, "settings.oauth-grants.list"));
    } finally {
      if (mine === version.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadInitial();
    return () => {
      version.current += 1;
    };
  }, [loadInitial]);

  const loadMore = useCallback(async () => {
    if (!nextCursor || loadingMore) return;
    const mine = version.current;
    setLoadingMore(true);
    setMoreError(null);
    try {
      const page = await oauthService.listGrants({ cursor: nextCursor, limit: PAGE_SIZE });
      if (mine !== version.current) return;
      setGrants((current) => [...current, ...page.items]);
      setNextCursor(page.nextCursor);
    } catch (cause) {
      if (mine !== version.current) return;
      setMoreError(grantsError(cause, "settings.oauth-grants.more"));
    } finally {
      if (mine === version.current) setLoadingMore(false);
    }
  }, [nextCursor, loadingMore]);

  /** Resolves true when revoked; false when it failed (the error is in `revokeError`). */
  const revoke = useCallback(
    async (grant: OAuthGrant): Promise<boolean> => {
      if (revokingId) return false;
      setRevokingId(grant.id);
      setRevokeError(null);
      try {
        await runWithSudoRetry(() => oauthService.revokeGrant(grant.id), requestSudo);
        const revokedAt = new Date().toISOString();
        setGrants((current) => current.map((item) => (item.id === grant.id ? { ...item, revokedAt } : item)));
        // The nav entry reads the same grants through the query cache (ALY-254 D-12).
        void queryClient.invalidateQueries({ queryKey: queryKeys.oauth.all });
        return true;
      } catch (cause) {
        const error = grantsError(cause, "settings.oauth-grants.revoke");
        if (error) setRevokeError({ id: grant.id, error });
        return false;
      } finally {
        setRevokingId(null);
      }
    },
    [revokingId, requestSudo, queryClient],
  );

  return { grants, nextCursor, loading, loadingMore, loadError, moreError, revokeError, revokingId, loadInitial, loadMore, revoke };
}
