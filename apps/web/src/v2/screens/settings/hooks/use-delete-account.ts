import { isAxiosError } from "axios";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";

import { runWithReauthRetry, toUserError, type UserError } from "@v2/ui";

import { useAuth } from "@/contexts/auth.context";
import { clearAllCache } from "@/lib/cache";
import { accountService, type AccountDeleteResult } from "@/services/account.service";
import { setAuthRecoverySuspended } from "@/services/api";
import { Logger } from "@/services/logger.service";

import { useReauth } from "./use-reauth";

/**
 * `deleted` only after an observed 200; `error` for a mapped, specific failure (retry possible);
 * `unconfirmed` (terminal) when the outcome is unknown: the user must sign in again to check.
 */
export type DeleteAccountState = "closed" | "confirming" | "deleting" | "deleted" | "error" | "unconfirmed";

export interface DeleteAccount {
  state: DeleteAccountState;
  error: UserError | null;
  /** True when the API deleted the account but the sign-in provider cleanup is still pending. */
  pendingCleanup: boolean;
  open: () => void;
  /** Closes the dialog; in the deleted state it signs the user out (no redirect happens before that). */
  close: () => void;
  submit: (typedEmail: string) => Promise<void>;
  /** Unconfirmed state: signs out through the auth context so the user can sign in again and check. */
  signInAgain: () => void;
  /** The re-authentication prompt: render it inside the delete dialog (nested focus trap). */
  dialog: ReactNode;
}

// Codes the API answers for a deletion with a specific, actionable message (BR-06).
const MAPPED_CODES = new Set(["ACCOUNT_DELETE_CONFIRMATION_MISMATCH", "ACCOUNT_DELETE_SHARED_TENANT", "REAUTH_REQUIRED"]);

/** A mapped failure: the server answered (not 401, not 5xx) with a code we have exact copy for, or a rate limit. */
function mappedError(failure: unknown): UserError | null {
  if (!isAxiosError(failure) || !failure.response) return null;
  const status = failure.response.status;
  if (status === 401 || status >= 500) return null;
  const user = toUserError(failure, { operation: "account-delete" });
  if (!user || user.isUnexpected) return null;
  if (status === 429 || (user.code !== undefined && MAPPED_CODES.has(user.code))) return user;
  return null;
}

/**
 * Account deletion (ALY-246.3, C7b). The typed email is only an argument of one call: never stored or logged.
 * After a success the session is already gone on the server, so recovery of 401s is suspended (no refresh, no
 * redirect to login) until the user presses Close, which signs out through the auth context.
 */
export function useDeleteAccount(): DeleteAccount {
  const auth = useAuth();
  const queryClient = useQueryClient();
  const [state, setState] = useState<DeleteAccountState>("closed");
  const [error, setError] = useState<UserError | null>(null);
  const [pendingCleanup, setPendingCleanup] = useState(false);
  const inFlight = useRef(false);
  const { requestReauth, dialog } = useReauth({ tab: "security", action: "delete" });
  const mountedRef = useRef(true);
  const deletedRef = useRef(false);
  const loggedOutRef = useRef(false);
  const logoutRef = useRef(auth.logout);
  logoutRef.current = auth.logout;
  const accountEmail = auth.user?.email ?? "";

  // The session is gone on the server: sign out once, whichever way the user leaves (Close, Back, deep link).
  const signOut = useCallback(() => {
    if (loggedOutRef.current) return;
    loggedOutRef.current = true;
    logoutRef.current();
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (deletedRef.current) signOut();
    };
  }, [signOut]);

  const open = useCallback(() => {
    setError(null);
    setPendingCleanup(false);
    setState((current) => (current === "closed" ? "confirming" : current));
  }, []);

  const close = useCallback(() => {
    if (state === "deleting" || state === "unconfirmed") return;
    if (state === "deleted") {
      signOut();
      return;
    }
    setError(null);
    setState("closed");
  }, [state, signOut]);

  const submit = useCallback(
    async (typedEmail: string) => {
      if (inFlight.current || (state !== "confirming" && state !== "error")) return;
      if (!accountEmail || typedEmail !== accountEmail) return;
      inFlight.current = true;
      setError(null);
      setState("deleting");

      const deleted = (result: AccountDeleteResult | null) => {
        deletedRef.current = true;
        setAuthRecoverySuspended(true);
        void queryClient.cancelQueries();
        queryClient.clear();
        clearAllCache();
        setPendingCleanup(result?.status === "auth_cleanup_pending");
        if (!mountedRef.current) {
          signOut();
          return;
        }
        setState("deleted");
      };
      const failed = (user: UserError) => {
        setAuthRecoverySuspended(false);
        setError(user);
        setState("error");
      };
      const unconfirmed = () => {
        // No payload, email or typed email: the operation name only.
        Logger.warn("[v2] account deletion outcome not confirmed", { operation: "account-delete" });
        setState("unconfirmed");
      };

      try {
        deleted(await runWithReauthRetry(() => accountService.deleteAccount(typedEmail), requestReauth));
      } catch (failure) {
        const user = mappedError(failure);
        if (user) failed(user);
        else unconfirmed();
      } finally {
        inFlight.current = false;
      }
    },
    [state, accountEmail, requestReauth, queryClient, signOut],
  );

  return { state, error, pendingCleanup, open, close, submit, signInAgain: signOut, dialog };
}
